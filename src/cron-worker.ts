/**
 * Cron checker worker thread.
 *
 * Runs a setInterval in a separate Bun Worker thread, completely independent
 * of the main thread's event loop.  On each tick it reads the triggers.json
 * for every known objective folder from disk, evaluates cron expressions, and
 * posts messages to the main thread for any triggers that are due.
 *
 * The `doCronTick` function is also exported so it can be unit-tested directly
 * without spinning up a real Worker.
 */

import { readFile, stat } from 'fs/promises';
import { join } from 'path';
import { parseExpression } from 'cron-parser';
import { readStateFile } from './owning-project';
import {
  CRON_CHECK_INTERVAL_MS,
  ONE_SHOT_THRESHOLD_MS,
  cronParseOptions,
  cronStateKey,
  parseTriggersFile,
  wallClockMinute,
  type TriggerConfig,
} from './triggers';
import type { QueueItem } from './types';
import { logger } from './logger';

// ---------------------------------------------------------------------------
// Message protocol
// ---------------------------------------------------------------------------

export interface ObjectiveInfo {
  objectiveId: string;
  projectId: string;
  objectiveFolder: string;
}

/** Messages sent from the Worker to the main thread. */
export type CronWorkerOutMessage =
  | {
      type: 'fire';
      item: QueueItem;
      /** State key and scheduled occurrence (ms) the main thread persists once the fire is enqueued. */
      cronKey?: string;
      occurrenceMs?: number;
    }
  | { type: 'cron_seed'; entries: Array<{ cronKey: string; occurrenceMs: number }> }
  | { type: 'remove_trigger'; objectiveId: string; expression: string; timezone?: string; objectiveFolder: string };

/** Messages sent from the main thread to the Worker. */
export type CronWorkerInMessage =
  | { type: 'init'; objectives: ObjectiveInfo[]; intervalMs?: number; /** Persisted last fired occurrence per cron state key (ms). */ firedAt?: Record<string, number> }
  | { type: 'add_objective'; objectiveId: string; projectId: string; objectiveFolder: string };

// ---------------------------------------------------------------------------
// Core tick logic — exported for unit testing
// ---------------------------------------------------------------------------

/** triggers.json path → mtime for which rejected entries were last logged (avoids per-tick spam). */
const loggedRejections = new Map<string, number>();

/** Upper bound of the default catch-up window. */
const CATCH_UP_MAX_DEFAULT_MS = 6 * 60 * 60 * 1000;

type CronTrigger = Extract<TriggerConfig, { type: 'cron' }>;

/**
 * Latest occurrence at or before `now`. cron-parser's `prev()` misses the occurrence shifted
 * forward across a spring-forward gap, so a zoned trigger walks forward with `next()` from it,
 * which is also what the look-ahead uses.
 */
function previousOccurrence(trigger: CronTrigger, now: Date): Date {
  const options = { currentDate: now, ...cronParseOptions(trigger) };
  const prev = parseExpression(trigger.expression, options).prev().toDate();
  if (!trigger.timezone) return prev;
  let latest = prev;
  const it = parseExpression(trigger.expression, { ...options, currentDate: prev });
  for (let i = 0; i < 1500; i++) {
    const next = it.next().toDate();
    if (next.getTime() > now.getTime()) break;
    latest = next;
  }
  return latest;
}

/**
 * True when `occurrence` is the one `recorded` already fired. A zoned trigger also counts the
 * same local wall-clock minute (a time that happens twice when clocks go back runs once).
 */
function alreadyFired(trigger: CronTrigger, recorded: number, occurrence: Date): boolean {
  if (recorded === occurrence.getTime()) return true;
  return trigger.timezone !== undefined
    && wallClockMinute(recorded, trigger.timezone) === wallClockMinute(occurrence.getTime(), trigger.timezone);
}

/**
 * Evaluate cron triggers for all given objective folders.
 *
 * Besides the look-ahead fire (next occurrence within one tick), a missed
 * occurrence is caught up once: when the latest past occurrence `prev` is newer
 * than the recorded one and not older than the catch-up window (default
 * min(6 h, half the interval around it); `max_lateness_minutes` overrides it;
 * `catch_up: false` opts out). A trigger without a record is seeded with `prev`
 * and does not fire, so first deploys and new triggers cause no storm.
 *
 * @param objectives  - list of objective folders to scan
 * @param now         - current time (injectable for tests; defaults to `new Date()`)
 * @param firedAt     - mutable map of `cronStateKey` → last fired (or seeded) occurrence time (ms).
 *                      Keyed on the scheduled occurrence time, not wall-clock fire time,
 *                      so the guard deduplicates only the exact same occurrence and never
 *                      suppresses a subsequent one — even for sub-minute crons.
 * @param seeded      - optional out-map receiving the seeds recorded this tick, so the caller can persist them
 * @returns messages to post to the main thread (fire events + one-shot removals)
 */
export async function doCronTick(
  objectives: ObjectiveInfo[],
  now: Date = new Date(),
  firedAt: Map<string, number> = new Map(),
  seeded?: Map<string, number>,
): Promise<CronWorkerOutMessage[]> {
  const messages: CronWorkerOutMessage[] = [];

  for (const obj of objectives) {
    // Skip non-active objectives — no cron triggers should fire for them.
    // A missing or unreadable state.json falls through to the trigger check.
    const state = await readStateFile(obj.objectiveFolder);
    const status = state?.status;
    if (status && status !== 'active') {
      logger.trace({ objectiveId: obj.objectiveId, status }, 'Skipping cron tick for non-active objective');
      continue;
    }

    const triggersPath = join(obj.objectiveFolder, '.agent', 'triggers.json');
    logger.trace({ type: "doCronTick", timestamp: now }, triggersPath);
    let raw: string;
    try {
      raw = await readFile(triggersPath, 'utf-8');
    } catch {
      continue; // Missing or unreadable (e.g. mid-write) — skip this tick
    }

    let parsed: ReturnType<typeof parseTriggersFile>;
    try {
      parsed = parseTriggersFile(JSON.parse(raw));
    } catch {
      continue; // Invalid JSON — skip
    }
    if (parsed.fileError) continue;

    if (parsed.rejected.length > 0) {
      const mtimeMs = await stat(triggersPath).then((st) => st.mtimeMs).catch(() => -1);
      if (loggedRejections.get(triggersPath) !== mtimeMs) {
        loggedRejections.set(triggersPath, mtimeMs);
        for (const r of parsed.rejected) {
          logger.warn({ triggersPath, objectiveId: obj.objectiveId, index: r.index, issue: r.issue }, 'Invalid trigger entry skipped');
        }
      }
    } else {
      loggedRejections.delete(triggersPath);
    }

    for (const trigger of parsed.triggers) {
      if (trigger.type !== 'cron') continue;
      if (trigger.disabled) continue;

      const firedKey = cronStateKey(obj.objectiveId, trigger.expression, trigger.context, trigger.timezone);

      let nextRun: Date;
      let prev: Date;
      try {
        // currentDate = now: next() is the first occurrence after now, prev() the latest one before it.
        nextRun = parseExpression(trigger.expression, { currentDate: now, ...cronParseOptions(trigger) }).next().toDate();
        prev = previousOccurrence(trigger, now);
      } catch {
        continue; // Invalid expression — skip
      }

      // Lookahead: fire the next occurrence when it is within the next tick window.
      const lookahead = nextRun.getTime() - now.getTime() <= CRON_CHECK_INTERVAL_MS;
      const recorded = firedAt.get(firedKey);

      let occurrence: Date;
      let lateMinutes: number | undefined;
      if (lookahead) {
        // Belt-and-suspenders: skip if this exact occurrence was already fired.
        // Keyed on the occurrence time so only the identical occurrence is deduplicated —
        // the next scheduled occurrence (different nextRun) always passes through.
        if (recorded !== undefined && alreadyFired(trigger, recorded, nextRun)) continue;
        occurrence = nextRun;
      } else if (recorded === undefined) {
        // No record yet: remember the latest past occurrence so a later restart can tell what it missed.
        firedAt.set(firedKey, prev.getTime());
        seeded?.set(firedKey, prev.getTime());
        continue;
      } else {
        if (trigger.catch_up === false) continue;
        if (recorded >= prev.getTime() || alreadyFired(trigger, recorded, prev)) continue; // prev already fired (or seeded)
        const latenessMs = now.getTime() - prev.getTime();
        const windowMs = trigger.max_lateness_minutes !== undefined
          ? trigger.max_lateness_minutes * 60_000
          : Math.min(CATCH_UP_MAX_DEFAULT_MS, (nextRun.getTime() - prev.getTime()) / 2);
        if (latenessMs > windowMs) continue;
        occurrence = prev;
        lateMinutes = Math.round(latenessMs / 60_000);
      }

      firedAt.set(firedKey, occurrence.getTime());

      messages.push({
        type: 'fire',
        cronKey: firedKey,
        occurrenceMs: occurrence.getTime(),
        item: {
          id: crypto.randomUUID(),
          objectiveId: obj.objectiveId,
          projectId: obj.projectId,
          priority: trigger.priority,
          enqueuedAt: now.toISOString(),
          triggerEvent: {
            type: 'cron_triggered',
            timestamp: now.toISOString(),
            payload: {
              expression: trigger.expression,
              ...(trigger.context ? { context: trigger.context } : {}),
              ...(trigger.agent_cmd ? { agent_cmd: trigger.agent_cmd } : {}),
              ...(trigger.agent_model ? { agent_model: trigger.agent_model } : {}),
              ...(trigger.tier ? { tier: trigger.tier } : {}),
              ...(trigger.skip_eval ? { skip_eval: true } : {}),
              ...(lateMinutes !== undefined
                ? { late: true, scheduled_for: occurrence.toISOString(), late_minutes: lateMinutes }
                : {}),
            },
          },
          attempts: 0,
        },
      });

      // One-shot detection: check the occurrence AFTER the fired one.
      // If it's more than ONE_SHOT_THRESHOLD_MS away the cron won't meaningfully
      // repeat — signal the main thread to remove it from triggers.json.
      try {
        const following = lookahead
          ? parseExpression(trigger.expression, { currentDate: nextRun, ...cronParseOptions(trigger) }).next().toDate()
          : nextRun; // a catch-up fired `prev`, so the occurrence after it is nextRun
        if (following.getTime() - now.getTime() > ONE_SHOT_THRESHOLD_MS) {
          messages.push({
            type: 'remove_trigger',
            objectiveId: obj.objectiveId,
            expression: trigger.expression,
            ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
            objectiveFolder: obj.objectiveFolder,
          });
        }
      } catch {
        // Cannot determine one-shot status — leave on disk.
      }
    }
  }

  return messages;
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

// `self` is the worker global scope; declare it locally since the ESNext lib
// does not include WebWorker types.
declare const self: {
  onmessage: ((ev: MessageEvent) => void) | null;
  postMessage(data: unknown): void;
};

const workerObjectives: ObjectiveInfo[] = [];

/** Replace an existing entry (if any) so re-registrations stay up to date. */
function upsertObjective(obj: ObjectiveInfo): void {
  const idx = workerObjectives.findIndex((o) => o.objectiveId === obj.objectiveId);
  if (idx >= 0) workerObjectives.splice(idx, 1);
  workerObjectives.push(obj);
}
/** Last-fired occurrence times: seeded from the main thread's persisted state at init, kept across ticks so the dedup guard works cross-tick. */
const workerFiredAt = new Map<string, number>();
let cronInterval: ReturnType<typeof setInterval> | null = null;

self.onmessage = (event: MessageEvent): void => {
  try {
    const msg = event.data as CronWorkerInMessage;

    if (msg.type === 'init') {
      for (const obj of msg.objectives) upsertObjective(obj);
      for (const [key, ms] of Object.entries(msg.firedAt ?? {})) {
        if (Number.isFinite(ms)) workerFiredAt.set(key, ms);
      }
      const intervalMs = msg.intervalMs ?? CRON_CHECK_INTERVAL_MS;

      if (cronInterval) clearInterval(cronInterval);
      cronInterval = setInterval((): void => {
        const tickNow = new Date();
        const seeded = new Map<string, number>();
        void doCronTick(workerObjectives, tickNow, workerFiredAt, seeded).then((messages) => {
          for (const m of messages) {
            self.postMessage(m);
          }
          if (seeded.size > 0) {
            const seedMsg: CronWorkerOutMessage = {
              type: 'cron_seed',
              entries: [...seeded].map(([cronKey, occurrenceMs]) => ({ cronKey, occurrenceMs })),
            };
            self.postMessage(seedMsg);
          }
        }).catch((err) => {
          logger.error({ err }, 'doCronTick failed');
        });
      }, intervalMs);
    } else if (msg.type === 'add_objective') {
      upsertObjective({
        objectiveId: msg.objectiveId,
        projectId: msg.projectId,
        objectiveFolder: msg.objectiveFolder,
      });
    } else {
      logger.warn({ data: event.data }, 'Unknown worker message type');
    }
  } catch (err) {
    logger.error({ err, data: event.data }, 'cron-worker onmessage handler threw');
  }
};
