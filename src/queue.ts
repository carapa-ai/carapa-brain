import { join } from 'path';
import { mkdir, writeFile, readFile, rename, unlink, access, appendFile } from 'fs/promises';
import { createHash } from 'crypto';
import type { QueueItem, PersistedQueueState, BrainEvent } from './types';
import { config } from './config';
import { logger } from './logger';
import { uniqueTmpPath } from './atomic-tmp';

const queueFile = () => join(config.GROUP_DIR, 'queue.json');

/** An item is ready unless it has a parseable notBefore still in the future. */
export function isReady(item: QueueItem, now: number = Date.now()): boolean {
  const notBefore = item.notBefore ? Date.parse(item.notBefore) : 0;
  return !Number.isFinite(notBefore) || notBefore <= now;
}

/** Allowed self_reminder chain names (`brain-emit --chain`). */
const CHAIN_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidChainName(value: unknown): value is string {
  return typeof value === 'string' && CHAIN_NAME_RE.test(value);
}

/** Chain name of a self_reminder item, or undefined when unnamed or invalid. */
function chainOf(item: QueueItem): string | undefined {
  if (item.triggerEvent?.type !== 'self_reminder') return undefined;
  const chain = item.triggerEvent.payload?.['chain'];
  return isValidChainName(chain) ? chain : undefined;
}

/** Composite dedup key: same objective + same agent config = same queue slot. */
function agentKey(item: QueueItem): string {
  // A named chain has one slot per objective, whatever the agent config or delay.
  const chain = chainOf(item);
  if (chain) return `${item.objectiveId}::chain::${chain}`;
  const cmd = (item.triggerEvent?.payload?.['agent_cmd'] as string | undefined) ?? '';
  const model = (item.triggerEvent?.payload?.['agent_model'] as string | undefined) ?? '';
  const tier = (item.triggerEvent?.payload?.['tier'] as string | undefined) ?? '';
  // Delayed self_reminders get a slot per time; immediate ones keep the plain key.
  const slot = item.triggerEvent?.type === 'self_reminder' && item.notBefore
    ? `::self_reminder::${item.notBefore}`
    : '';
  // tier is appended only when set so existing keys are unchanged.
  return `${item.objectiveId}::${cmd}::${model}${tier ? `::tier::${tier}` : ''}${slot}`;
}

/** Maximum number of pending events to retain per queue entry. */
const MAX_PENDING_EVENTS = 50;

/** Stable identity of a trigger event, used to avoid logging it to events.jsonl twice. */
export function eventLogKey(event: BrainEvent): string {
  return createHash('sha1').update(JSON.stringify(event)).digest('hex');
}

const MAX_LOGGED_EVENT_KEYS = 500;

/** An in-flight item is re-enqueued this many times after a shutdown; the next one dead-letters it. */
export const MAX_INTERRUPTED_RESTARTS = 3;

/** Interrupted-restart count of an item; a missing, non-finite or negative stored value counts as 0. */
function interruptedOf(item: QueueItem): number {
  const n = item.interruptedCount;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const deadLetterFile = () => join(config.GROUP_DIR, 'dead-letter.jsonl');

/** Persist health shown by `GET /status`. */
export interface PersistHealth {
  /** Consecutive failed persists; 0 after a successful one. */
  consecutiveFailures: number;
  /** Message of the latest failure of the current episode, null when the last persist succeeded. */
  lastError: string | null;
}

/** Why load() could not use queue.json, and where the unreadable file went. */
export interface QueueLoadFailure {
  error: string;
  /** Path the file was moved to, or null when the rename failed (the original is still in place). */
  quarantinedTo: string | null;
  /** ISO time of the failure. */
  at: string;
}

const NOT_OVERWRITING_MESSAGE = 'queue.json could not be loaded or quarantined; not overwriting';

/** Parse queue.json and check its shape; throws on invalid JSON or a wrong structure. */
function parsePersistedQueue(raw: string): PersistedQueueState & { currentItems: QueueItem[] } {
  const state = JSON.parse(raw) as PersistedQueueState | null;
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('queue.json is not an object');
  }
  const items = state.items ?? [];
  const currentItems = state.currentItems ?? [];
  const isItem = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!Array.isArray(items) || !Array.isArray(currentItems) || !items.every(isItem) || !currentItems.every(isItem)) {
    throw new Error('queue.json items/currentItems are not arrays of objects');
  }
  return { ...state, items, currentItems };
}

export class PriorityQueue {
  private items: QueueItem[] = [];
  /** Items currently being processed. Persisted so they are re-enqueued on restart. */
  private currentItems: QueueItem[] = [];
  /** Tail of the serialised persist() calls; persistNow never rejects. */
  private persistChain: Promise<void> = Promise.resolve();
  private persistFailures = 0;
  private lastPersistError: string | null = null;
  /** Items dead-lettered by load(), waiting for the Processor to alert the user and ack their task events. */
  private deadLettered: QueueItem[] = [];
  /** Set by load() when queue.json was unusable; stays visible in `GET /status` until restart. */
  private loadFailure: QueueLoadFailure | null = null;
  /** True until takeLoadFailure() has handed the record to the Processor. */
  private loadFailureUntaken = false;
  /** queue.json is unreadable and could not be moved aside: persist must not overwrite it. */
  private persistBlocked = false;

  /**
   * Insert an item into the queue.
   *
   * Deduplication key: (objectiveId, agent_cmd, agent_model, tier). Events for the
   * same objective AND same agent accumulate into `pendingEvents` on the existing
   * item so the agent sees all of them in a single run. Events for the same
   * objective but a DIFFERENT agent create a separate queue entry.
   *
   * On a collision, every event the incoming item carries (its `pendingEvents`,
   * or its `triggerEvent` if it has none) is appended, skipping exact duplicate
   * task events (same type, timestamp and payload.task_id).
   *
   * Named self_reminder chains (`payload.chain`) get one slot per (objectiveId, chain): a newer
   * item REPLACES the queued one (no pendingEvents), unless the queued one has a strictly newer
   * triggerEvent.timestamp (a restart/retry re-enqueue of an older hop), which is then kept.
   *
   * Priority: when accumulating, if the new event has strictly lower priority
   * (higher urgency) the existing item's priority and triggerEvent are updated.
   */
  enqueue(item: QueueItem): void {
    const key = agentKey(item);
    // A chain key could textually equal an ordinary key (agent_cmd "chain", agent_model <name>),
    // so chain and non-chain items never share a slot.
    const incomingChain = chainOf(item);
    const existingIdx = this.items.findIndex(
      (i) => agentKey(i) === key && (chainOf(i) !== undefined) === (incomingChain !== undefined),
    );

    if (existingIdx !== -1) {
      const existing = this.items[existingIdx]!;
      if (incomingChain) {
        this.replaceChainItem(existingIdx, existing, item, incomingChain);
        return;
      }
      // Accumulate — initialise pendingEvents from the original triggerEvent on first collision.
      if (!existing.pendingEvents) existing.pendingEvents = [existing.triggerEvent];
      // Append every event the incoming item carries (a re-enqueued in-flight item may hold
      // several), skipping exact duplicates so a retried item cannot double an event.
      const incoming = item.pendingEvents?.length ? item.pendingEvents : [item.triggerEvent];
      for (const ev of incoming) {
        const taskId = ev.payload?.['task_id'];
        const evKey = eventLogKey(ev);
        const dup = (taskId !== undefined && existing.pendingEvents.some(
          (e) => e.type === ev.type && e.timestamp === ev.timestamp && e.payload?.['task_id'] === taskId,
        )) || existing.pendingEvents.some((e) => eventLogKey(e) === evKey);
        if (!dup) existing.pendingEvents.push(ev);
      }

      // Carry over which events were already logged so a merged retry is not logged twice.
      if (item.loggedEventKeys?.length) {
        const keys = new Set([...(existing.loggedEventKeys ?? []), ...item.loggedEventKeys]);
        existing.loggedEventKeys = [...keys].slice(-MAX_LOGGED_EVENT_KEYS);
      }

      // Keep the retry state of a re-enqueued in-flight item so the retry cap and session resume survive a merge.
      existing.attempts = Math.max(existing.attempts, item.attempts);
      const interrupted = Math.max(interruptedOf(existing), interruptedOf(item));
      if (interrupted > 0) existing.interruptedCount = interrupted;
      if (!existing.resumeSessionId && item.resumeSessionId) existing.resumeSessionId = item.resumeSessionId;
      const incomingNb = item.notBefore ? Date.parse(item.notBefore) : NaN;
      if (Number.isFinite(incomingNb)) {
        const existingNb = existing.notBefore ? Date.parse(existing.notBefore) : NaN;
        if (!Number.isFinite(existingNb) || incomingNb > existingNb) existing.notBefore = item.notBefore;
      }

      // Cap pendingEvents to prevent unbounded growth.
      if (existing.pendingEvents.length > MAX_PENDING_EVENTS) {
        const dropped = existing.pendingEvents.length - MAX_PENDING_EVENTS;
        // Keep first (original trigger) and last N-1 (most recent).
        existing.pendingEvents = [
          existing.pendingEvents[0]!,
          ...existing.pendingEvents.slice(-(MAX_PENDING_EVENTS - 1)),
        ];
        logger.warn(
          { objectiveId: item.objectiveId, dropped, cap: MAX_PENDING_EVENTS },
          'Dropped oldest pending events — cap reached',
        );
      }

      if (item.priority < existing.priority) {
        // New event has higher priority — promote it to the primary trigger.
        const oldPriority = existing.priority;
        existing.priority = item.priority;
        existing.triggerEvent = item.triggerEvent;
        this.sort();
        logger.debug(
          { objectiveId: item.objectiveId, oldPriority, newPriority: item.priority },
          'Updated queued objective with higher priority',
        );
      } else {
        logger.debug(
          { objectiveId: item.objectiveId, existingPriority: existing.priority, incomingPriority: item.priority },
          'Objective already queued with equal or higher priority — accumulating event',
        );
      }
      return;
    }

    this.items.push(item);
    this.sort();
    logger.debug(
      { itemId: item.id, objectiveId: item.objectiveId, priority: item.priority },
      'Enqueued item',
    );
  }

  /** Replace a queued chain item with a newer hop of the same chain (or keep it if it is newer). */
  private replaceChainItem(idx: number, existing: QueueItem, item: QueueItem, chain: string): void {
    const existingTs = Date.parse(existing.triggerEvent.timestamp);
    const incomingTs = Date.parse(item.triggerEvent.timestamp);
    if (Number.isFinite(existingTs) && Number.isFinite(incomingTs) && existingTs > incomingTs) {
      logger.debug(
        { objectiveId: item.objectiveId, chain },
        'Chain re-enqueue is older than the pending hop — dropping incoming item',
      );
      return;
    }
    const replacement: QueueItem = { ...item };
    delete replacement.pendingEvents;
    this.items[idx] = replacement;
    this.sort();
    const preview = (i: QueueItem) => String(i.triggerEvent.payload?.['content'] ?? '').slice(0, 80);
    logger.info(
      { objectiveId: item.objectiveId, chain, oldContent: preview(existing), newContent: preview(item) },
      'Replaced pending chain reminder',
    );
  }

  /** Remove and return the highest-priority (lowest number) item. */
  dequeue(): QueueItem | undefined {
    return this.items.shift();
  }

  size(): number {
    return this.items.length;
  }

  /** Remove the queued item for a specific objective. Returns true if removed. */
  remove(objectiveId: string): boolean {
    const idx = this.items.findIndex((i) => i.objectiveId === objectiveId);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    return true;
  }

  /** Remove a specific queued item by its own id. Returns true if removed. */
  removeById(id: string): boolean {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    return true;
  }

  /** Number of queued items that are ready to run now (notBefore absent or reached). */
  readyCount(now: number = Date.now()): number {
    return this.items.filter((item) => isReady(item, now)).length;
  }

  /** Return all queued items ordered by priority (does not mutate the queue). */
  list(): QueueItem[] {
    return [...this.items];
  }

  /** Check whether an objective has a queued item that is ready to run now (ignores delayed items). */
  hasReadyObjective(objectiveId: string, now: number = Date.now()): boolean {
    return this.items.some((i) => i.objectiveId === objectiveId && isReady(i, now));
  }

  /**
   * Register an item as in-flight so it survives an unclean shutdown.
   */
  addRunningItem(item: QueueItem): void {
    if (!this.currentItems.some((i) => i.objectiveId === item.objectiveId)) {
      this.currentItems.push(item);
    }
  }

  /**
   * Deregister an in-flight item after processing completes or fails.
   */
  removeRunningItem(objectiveId: string): void {
    this.currentItems = this.currentItems.filter((i) => i.objectiveId !== objectiveId);
  }

  /**
   * Persist current queue state to disk. Calls are serialised on a promise
   * chain; each link snapshots the state when it runs, so the last call wins
   * with the newest state.
   */
  persist(): Promise<void> {
    const run = this.persistChain.then(() => this.persistNow());
    this.persistChain = run;
    return run;
  }

  /** Consecutive persist failures and the latest error message (for `GET /status` and the alert). */
  getPersistHealth(): PersistHealth {
    return { consecutiveFailures: this.persistFailures, lastError: this.lastPersistError };
  }

  /** Hand over (and forget) the items load() dead-lettered. */
  takeDeadLettered(): QueueItem[] {
    const taken = this.deadLettered;
    this.deadLettered = [];
    return taken;
  }

  /** The latest load failure (`null` when queue.json loaded or was absent). */
  getLoadFailure(): QueueLoadFailure | null {
    return this.loadFailure;
  }

  /** Hand over (once) the failure load() recorded, so the Processor can alert the user. */
  takeLoadFailure(): QueueLoadFailure | null {
    if (!this.loadFailureUntaken) return null;
    this.loadFailureUntaken = false;
    return this.loadFailure;
  }

  private async persistNow(): Promise<void> {
    try {
      if (this.persistBlocked) {
        // The unreadable original is still in place: keep it until it is gone (moved or removed by hand).
        if (await access(queueFile()).then(() => true).catch(() => false)) {
          throw new Error(NOT_OVERWRITING_MESSAGE);
        }
        this.persistBlocked = false;
      }
      await mkdir(config.GROUP_DIR, { recursive: true });
      const state: PersistedQueueState = {
        items: this.items,
        lastUpdated: new Date().toISOString(),
        currentItems: this.currentItems,
      };
      const file = queueFile();
      const tmp = uniqueTmpPath(file);
      try {
        await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
        await rename(tmp, file);
      } catch (writeErr) {
        try { await unlink(tmp); } catch {}
        throw writeErr;
      }
      this.persistFailures = 0;
      this.lastPersistError = null;
      logger.debug({ count: this.items.length }, 'Queue persisted to disk');
    } catch (err) {
      this.persistFailures++;
      this.lastPersistError = err instanceof Error ? err.message : String(err);
      logger.error({ err, consecutiveFailures: this.persistFailures }, 'Failed to persist queue');
    }
  }

  /**
   * Load queue state from disk. A missing file starts fresh; an unreadable or invalid one is moved
   * to `queue.json.corrupt-<ts>`, recorded in `getLoadFailure()`, and the queue starts empty. Never throws.
   */
  async load(): Promise<void> {
    const file = queueFile();
    try {
      let raw: string;
      try {
        raw = await readFile(file, 'utf-8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          logger.info('No persisted queue found, starting fresh');
          return;
        }
        throw err;
      }
      const state = parsePersistedQueue(raw);
      this.items = [...state.items];
      // Re-enqueue any items that were being processed when the brain last shut down.
      const inFlight = state.currentItems;
      for (const item of inFlight) {
        const interruptedCount = interruptedOf(item) + 1;
        if (interruptedCount > MAX_INTERRUPTED_RESTARTS) {
          await this.deadLetter(item, interruptedCount);
          continue;
        }
        logger.info(
          { objectiveId: item.objectiveId, interruptedCount },
          'Re-enqueuing in-flight item from last shutdown',
        );
        this.enqueue({ ...item, interruptedCount });
      }
      this.sort();
      // The file still lists these items as in flight: persist now so a crash before the first tick
      // counts this restart (and a dead-lettered item is not found again).
      if (inFlight.length > 0) await this.persist();
      logger.info(
        { count: this.items.length, lastUpdated: state.lastUpdated },
        'Queue loaded from disk',
      );
    } catch (err) {
      this.items = [];
      await this.quarantine(file, err);
    }
  }

  /** Move an unusable queue.json aside so the next persist cannot overwrite it; record the failure. */
  private async quarantine(file: string, cause: unknown): Promise<void> {
    const error = cause instanceof Error ? cause.message : String(cause);
    const at = new Date();
    const dest = `${file}.corrupt-${at.toISOString().replace(/[:.]/g, '-')}`;
    let quarantinedTo: string | null = null;
    try {
      await this.moveAside(file, dest);
      quarantinedTo = dest;
    } catch (renameErr) {
      // The original is still in place: block persist so it is not overwritten.
      this.persistBlocked = true;
      logger.error({ err: renameErr, path: file }, 'Queue quarantine rename failed — queue.json will not be overwritten');
    }
    this.loadFailure = { error, quarantinedTo, at: at.toISOString() };
    this.loadFailureUntaken = true;
    logger.error({ err: cause, path: file, quarantinedTo }, 'Queue load failed — file quarantined');
  }

  /** Rename seam for quarantine (tests inject a failure here). */
  protected async moveAside(from: string, to: string): Promise<void> {
    await rename(from, to);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Record an item that keeps being in flight at shutdown; it is not re-enqueued (replay is manual). */
  private async deadLetter(item: QueueItem, interruptedCount: number): Promise<void> {
    const dead: QueueItem = { ...item, interruptedCount };
    const deadLetteredAt = new Date().toISOString();
    try {
      await mkdir(config.GROUP_DIR, { recursive: true });
      await appendFile(deadLetterFile(), JSON.stringify({ item: dead, deadLetteredAt }) + '\n', 'utf-8');
    } catch (err) {
      // Still dropped: re-enqueuing it would restart the loop. The log line carries the item.
      logger.error({ err, item: dead }, 'Failed to write dead-letter.jsonl');
    }
    logger.error(
      { objectiveId: item.objectiveId, triggerType: item.triggerEvent?.type, interruptedCount },
      'Dead-lettered queue item',
    );
    this.deadLettered.push(dead);
  }

  private sort(): void {
    this.items.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      const aTime = new Date(a.enqueuedAt).getTime() || 0;
      const bTime = new Date(b.enqueuedAt).getTime() || 0;
      return aTime - bTime;
    });
  }
}
