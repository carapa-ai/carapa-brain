import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { resolveObjectiveDir } from './objective-dir.js';
import { join } from 'node:path';
import { boardRelayDefaulted, config } from './config';
import { attachLogFile, logger } from './logger';
import { recoverInterruptedBrainRun } from './interrupted-runs';
import { PriorityQueue } from './queue';
import { isProcessorIdle } from './idle';
import { SubscriptionRegistry } from './subscriptions';
import { EventHandler } from './event-handler';
import { Processor } from './processor';
import { SessionTracker } from './session-tracker';
import { warnIfBoardTokenMissing } from './support-runtime';
import { shutdownTelemetry } from './telemetry';
import { createApi } from './api';
import { startIdleCheck, stopIdleCheck, stopAll as stopAllDashboards } from './dashboard-manager';
import type { ObjectiveState } from './types';

type ReadFileFn = (path: string, encoding: BufferEncoding) => Promise<string>;

type StartupMatch = ReturnType<SubscriptionRegistry['getStartupObjectives']>[number];

/** Build the startup event payload; omitted trigger fields stay absent. */
export function buildStartupPayload(match: StartupMatch): Record<string, unknown> {
  return {
    ...(match.context ? { context: match.context } : {}),
    ...(match.agent_cmd ? { agent_cmd: match.agent_cmd } : {}),
    ...(match.agent_model ? { agent_model: match.agent_model } : {}),
    ...(match.tier ? { tier: match.tier } : {}),
    ...(match.skip_eval ? { skip_eval: true } : {}),
  };
}
/**
 * Drops startup matches whose objective already has a ready queue item.
 * Delayed items (future notBefore, e.g. a delayed self_reminder) do not count.
 */
export function filterStartupMatches<T extends { objectiveId: string }>(
  matches: T[],
  queue: Pick<PriorityQueue, 'hasReadyObjective'>,
  now: number = Date.now(),
): T[] {
  return matches.filter((match) => !queue.hasReadyObjective(match.objectiveId, now));
}

type StartupResult = { match: StartupMatch; skip: boolean; minutesAgo: number | null };

/**
 * Reads state.json for each startup objective in parallel and determines which
 * should be skipped due to the startup cooldown. Fails open: if a state file
 * cannot be read the objective is still enqueued.
 */
export async function resolveStartupEnqueues(
  startupMatches: StartupMatch[],
  groupDir: string,
  cooldownMinutes: number,
  readFileFn: ReadFileFn = (p, e) => readFile(p, e),
): Promise<StartupResult[]> {
  return Promise.all(
    startupMatches.map(async (match): Promise<StartupResult> => {
      const objectiveFolder = await resolveObjectiveDir(groupDir, match.objectiveId, match.projectId);
      try {
        const raw = await readFileFn(join(objectiveFolder, 'state.json'), 'utf-8');
        const state = JSON.parse(raw) as ObjectiveState;
        if (state.lastAssessed) {
          const lastTime = new Date(state.lastAssessed).getTime();
          if (!isFinite(lastTime)) {
            return { match, skip: false, minutesAgo: null };
          }
          const minutesAgo = (Date.now() - lastTime) / 60_000;
          if (minutesAgo < cooldownMinutes) {
            return { match, skip: true, minutesAgo };
          }
        }
      } catch {
        // state.json missing or unreadable — fail-open: enqueue anyway
      }
      return { match, skip: false, minutesAgo: null };
    }),
  );
}

/**
 * Sweep stale run directories from IPC runs and brain-runs on startup.
 *
 * A run directory is considered stale if:
 * - It contains an `exit_code` file (completed run), OR
 * - It has no `exit_code` and its PID is no longer alive (crashed/killed)
 *
 * Active runs (no exit_code + live PID) are preserved.
 */
async function sweepStaleRuns(): Promise<void> {
  const dirs = [
    config.IPC_RUNS_DIR,                  // /workspace/ipc/runs
    join(config.BRAIN_RUN_DIR, 'runs'),   // /workspace/ipc/brain-runs/runs
  ];

  let cleaned = 0;
  let recovered = 0;
  const brainRunsDir = dirs[1];

  for (const runsDir of dirs) {
    let entries: string[];
    try {
      const dirents = await readdir(runsDir, { withFileTypes: true });
      entries = dirents.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      // Directory doesn't exist — skip
      continue;
    }

    for (const entry of entries) {
      const runDir = join(runsDir, entry);

      // Check if exit_code exists → completed run, safe to delete
      let hasExitCode = false;
      try {
        await stat(join(runDir, 'exit_code'));
        hasExitCode = true;
      } catch {
        // exit_code not present
      }

      // No exit_code — check if PID is still alive
      let isAlive = false;
      if (!hasExitCode) {
        try {
          const pidStr = await readFile(join(runDir, 'pid'), 'utf-8');
          const pid = parseInt(pidStr.trim(), 10);
          if (!isNaN(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
              isAlive = true;
            } catch {
              // ESRCH — no such process
            }
          }
        } catch {
          // pid file missing — treat as stale
        }
      }

      if (hasExitCode || !isAlive) {
        if (runsDir === brainRunsDir && (await recoverInterruptedBrainRun(runDir, entry, config.GROUP_DIR))) recovered++;
        await rm(runDir, { recursive: true, force: true });
        cleaned++;
        logger.debug(
          { runDir },
          hasExitCode ? 'Swept completed run directory (exit_code present)' : 'Swept stale run directory (dead PID)',
        );
      }
    }
  }

  if (recovered > 0) {
    logger.info({ count: recovered }, 'Startup sweep: recovered interrupted brain runs');
  }

  if (cleaned > 0) {
    logger.info({ count: cleaned }, 'Startup sweep: cleaned stale run directories');
  } else {
    logger.debug('Startup sweep: no stale run directories found');
  }
}

async function main(): Promise<void> {
  if (config.BRAIN_LOG_FILE) attachLogFile(config.BRAIN_LOG_FILE);
  logger.info({ port: config.PORT, groupDir: config.GROUP_DIR, logFile: config.BRAIN_LOG_FILE }, 'Starting CarapaBrain');
  if (boardRelayDefaulted) logger.info('BOARD_URL defaulted to http://api-relay:8080/board-api (CarapaBox relay sandbox)');
  warnIfBoardTokenMissing();

  // ── Queue ──────────────────────────────────────────────────────────────
  const queue = new PriorityQueue();
  await queue.load();

  // ── Sweep stale run directories ────────────────────────────────────────
  await sweepStaleRuns();

  // ── Subscription registry ──────────────────────────────────────────────
  const registry = new SubscriptionRegistry(queue);
  await registry.load();

  // ── Core components ────────────────────────────────────────────────────
  const eventHandler = new EventHandler(queue, registry);
  const processor = new Processor(queue, eventHandler);
  // Items the queue dead-lettered on load: alert the user and ack their task events (never throws).
  void processor.handleDeadLettered(queue.takeDeadLettered());
  // A queue.json that could not be loaded was moved aside (or left in place): tell the user once (never throws).
  void processor.handleQueueLoadFailure(queue.takeLoadFailure());
  eventHandler.setRestartCallback(() => processor.requestRestart());

  // ── Session tracker ────────────────────────────────────────────────────
  const tracker = new SessionTracker();
  tracker.setIdleCallback(() => {
    return isProcessorIdle(processor.getStatus(), queue);
  });
  processor.setSessionTracker(tracker);

  // ── HTTP server ────────────────────────────────────────────────────────
  const app = createApi(eventHandler, queue, processor);
  const server = Bun.serve({
    port: config.PORT,
    fetch: app.fetch,
  });
  logger.info({ port: config.PORT }, 'HTTP server listening');

  // ── Processing loop ────────────────────────────────────────────────────
  processor.start();

  // ── Session tracker polling ────────────────────────────────────────────
  await tracker.start();

  // ── Cron check loop ────────────────────────────────────────────────────
  registry.startCronCheck();

  // ── Dashboard idle-timeout check ───────────────────────────────────────
  startIdleCheck();

  // ── Startup trigger enqueue ────────────────────────────────────────────
  const allStartupMatches = registry.getStartupObjectives();
  const pendingMatches = filterStartupMatches(allStartupMatches, queue);
  for (const match of allStartupMatches) {
    if (!pendingMatches.includes(match)) {
      logger.debug({ objectiveId: match.objectiveId }, 'Startup objective already queued — skipping');
    }
  }

  // Read all state.json files in parallel to check startup cooldown
  const stateResults = await resolveStartupEnqueues(
    pendingMatches,
    config.GROUP_DIR,
    config.STARTUP_COOLDOWN_MINUTES,
  );

  let enqueuedCount = 0;
  for (const { match, skip, minutesAgo } of stateResults) {
    if (skip) {
      logger.info(
        { objectiveId: match.objectiveId, minutesAgo: minutesAgo!.toFixed(1) },
        'Startup cooldown — skipping enqueue, last assessed N minutes ago',
      );
      continue;
    }
    queue.enqueue({
      id: crypto.randomUUID(),
      objectiveId: match.objectiveId,
      projectId: match.projectId,
      priority: match.priority,
      enqueuedAt: new Date().toISOString(),
      triggerEvent: { type: 'startup', timestamp: new Date().toISOString(), payload: buildStartupPayload(match) },
      attempts: 0,
    });
    enqueuedCount++;
  }
  if (enqueuedCount > 0) {
    await queue.persist();
    logger.info({ count: enqueuedCount }, 'Startup objectives enqueued');
  }

  // ── Graceful shutdown ──────────────────────────────────────────────────
  async function shutdown(signal: string): Promise<void> {
    logger.info({ signal }, 'Shutdown signal received — draining...');
    processor.stop();
    registry.stopCronCheck();
    stopIdleCheck();
    stopAllDashboards();
    await tracker.stop();
    await processor.waitForIdle(25_000);
    await queue.persist();
    // Flush OTLP metrics, bounded so an unreachable collector cannot hold the shutdown.
    await Promise.race([shutdownTelemetry(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    server.stop(true);
    logger.info('Shutdown complete');
    process.exit(0);
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    logger.fatal({ err }, 'Fatal error during startup');
    process.exit(1);
  });
}
