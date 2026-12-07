import { join } from 'path';
import { resolveObjectiveDir, scanObjectiveFolders } from './objective-dir.js';
import { readFile, writeFile, rename, unlink, access } from 'fs/promises';
import { projectIdFromState, readStateFile } from './owning-project.js';
import { config } from './config';
import { logger } from './logger';
import type { BrainEvent, QueueItem, SubscriptionMatch, SubscriptionService } from './types';
import type { ObjectiveEventTrigger, RuntimeTier, StartupTrigger, SystemEventTrigger, TaskEventTrigger, TriggerConfig } from './triggers';
import { CRON_CHECK_INTERVAL_MS, TriggerConfigSchema, parseTriggersFile, matchesTaskEventTrigger } from './triggers';
import type { CronWorkerOutMessage, CronWorkerInMessage, ObjectiveInfo } from './cron-worker';
import type { PriorityQueue } from './queue';
import { uniqueTmpPath } from './atomic-tmp';
import { loadCronState, saveCronState } from './cron-state';

// ---------------------------------------------------------------------------
// Internal registry entry types
// ---------------------------------------------------------------------------

interface Subscription<T extends TriggerConfig> {
  objectiveId: string;
  projectId: string;
  trigger: T;
}

type TaskEventSubscription = Subscription<TaskEventTrigger>;
type ObjectiveEventSubscription = Subscription<ObjectiveEventTrigger>;
type StartupSubscription = Subscription<StartupTrigger>;
type SystemEventSubscription = Subscription<SystemEventTrigger>;

// ---------------------------------------------------------------------------
// SubscriptionRegistry
// ---------------------------------------------------------------------------

/**
 * SubscriptionRegistry is the central hub for objective trigger subscriptions.
 * It implements SubscriptionService so EventHandler can remain interface-based
 * and fully testable with a stub.
 *
 * On startup it scans all objective folders for triggers.json and builds an
 * in-memory registry. When events arrive the registry is consulted to find
 * which objectives should be enqueued for assessment.
 *
 * Three subscription types are supported:
 *   - task_event: subscribe to CarapaBoard events (task_completed, etc.)
 *   - cron: fire on a schedule (checked every 60 s)
 *   - objective_event: fire when another objective emits a named event
 *
 * Manual triggers are recorded in triggers.json but have no subscription
 * entry — they are enqueued explicitly by callers.
 */
export class SubscriptionRegistry implements SubscriptionService {
  /** event type → list of task_event subscribers */
  private taskEventSubs = new Map<string, TaskEventSubscription[]>();
  /** cross-objective event subscribers */
  private objectiveEventSubs: ObjectiveEventSubscription[] = [];
  /** startup subscribers — enqueued once on brain boot */
  private startupSubs: StartupSubscription[] = [];

  /** system_event subscribers (board_started / box_started) */
  private systemEventSubs: SystemEventSubscription[] = [];

  /** Cron checker worker thread (null until startCronCheck() is called). */
  private cronWorker: Worker | null = null;

  /** Last intervalMs passed to startCronCheck — used for auto-restart after crash. */
  private lastCronIntervalMs: number = CRON_CHECK_INTERVAL_MS;

  /** Timestamps of recent cron worker crashes for backoff/circuit-breaker logic. */
  private cronCrashTimestamps: number[] = [];

  /** Set to true before an intentional terminate() call to suppress crash recovery. */
  private cronStopIntended = false;

  /** Delay in ms before restarting a crashed cron worker. Override in tests to speed up. */
  cronRestartDelayMs = 2000;

  /** Tracks known objective folders so the worker can be kept in sync. */
  private objectiveFolders = new Map<string, { projectId: string; objectiveFolder: string }>();

  /** Last fired occurrence per cron trigger (see cron-state.ts); null until startCronCheck() loads it. */
  private cronState: Map<string, number> | null = null;

  /** Serialises cron-state.json writes so an older snapshot never overwrites a newer one. */
  private cronStateWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly queue: PriorityQueue,
    /** Where the cron state is persisted. */
    private readonly cronStatePath: string = join(config.GROUP_DIR, 'cron-state.json'),
  ) { }

  // ── SubscriptionService interface ─────────────────────────────────────────

  /**
   * Resolve which objectives should be enqueued for the given event.
   *
   * Side effect: when the event is `objective_created`, the new objective's
   * triggers are loaded into the registry before matching, so it is
   * immediately eligible for future subscriptions.
   */
  async findMatches(event: BrainEvent): Promise<SubscriptionMatch[]> {
    if (event.type === 'objective_created') {
      const projectId = event.payload['project_id'];
      const objectiveId = event.payload['objective_id'];
      if (typeof projectId === 'string' && typeof objectiveId === 'string' && objectiveId.length > 0) {
        const count = await this.loadObjectiveTriggers(projectId, objectiveId);
        logger.info({ projectId, objectiveId, count }, 'Triggers loaded for new objective');
      }
    }

    return this.getSubscribers(event);
  }

  // ── Startup scan ──────────────────────────────────────────────────────────

  /**
   * Scan GROUP_DIR for all objective folders and load their triggers.json.
   *
   * Expected path: group/{projectId}/objectives/{objectiveId}/.agent/triggers.json
   */
  async load(): Promise<void> {
    const groupDir = config.GROUP_DIR;

    logger.info({ groupDir }, 'Trigger scan starting');

    if (!await access(groupDir).then(() => true).catch(() => false)) {
      logger.info({ groupDir }, 'Group directory does not exist — skipping trigger scan');
      return;
    }

    let objectiveCount = 0;
    let triggerCount = 0;

    try {
      for (const { projectDir, objectiveId, folder: objectiveFolder } of await scanObjectiveFolders(groupDir)) {
        // Skip non-active objectives — don't register their triggers.
        const objStatus = await this.readStatusFromState(objectiveFolder);
        if (objStatus !== 'active') {
          logger.debug({ objectiveId, status: objStatus }, 'Skipping non-active objective triggers');
          continue;
        }

        // Use directory-based projectId for path construction, but read
        // state.json for the authoritative projectId used in subscriptions.
        const realProjectId = await this.readProjectIdFromState(objectiveFolder, projectDir);
        const count = await this.loadObjectiveTriggersFromFolder(realProjectId, objectiveId, objectiveFolder);

        if (count > 0) {
          objectiveCount++;
          triggerCount += count;
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error scanning groups directory for triggers');
    }

    logger.info({ objectiveCount, triggerCount }, 'Subscription registry loaded');
  }

  /**
   * Load (or reload) triggers for a single objective by projectId.
   * Builds the folder path from GROUP_DIR. Used by findMatches for
   * dynamically created objectives.
   */
  async loadObjectiveTriggers(projectId: string, objectiveId: string): Promise<number> {
    // Check status — don't load triggers for non-active objectives.
    const known = this.objectiveFolders.get(objectiveId);
    const folder = known?.objectiveFolder ?? await resolveObjectiveDir(config.GROUP_DIR, objectiveId, projectId);
    const objStatus = await this.readStatusFromState(folder);
    if (objStatus !== 'active') {
      // Unregister any existing subscriptions for this objective.
      this.unregister(objectiveId);
      logger.debug({ objectiveId, status: objStatus }, 'Objective not active — unregistering triggers');
      return 0;
    }

    return this.loadObjectiveTriggersFromFolder(known?.projectId || projectId || '', objectiveId, folder);
  }

  /**
   * Load (or reload) triggers from a known objective folder path.
   * The projectId is used only for subscription metadata, not path construction.
   */
  async loadObjectiveTriggersFromFolder(
    projectId: string,
    objectiveId: string,
    objectiveFolder: string,
  ): Promise<number> {
    // Track folder for worker sync.
    this.objectiveFolders.set(objectiveId, { projectId, objectiveFolder });

    // Notify the worker so it includes this folder in future ticks.
    if (this.cronWorker !== null) {
      const msg: CronWorkerInMessage = { type: 'add_objective', objectiveId, projectId, objectiveFolder };
      this.cronWorker.postMessage(msg);
    }

    const triggersPath = join(objectiveFolder, '.agent', 'triggers.json');

    if (!await access(triggersPath).then(() => true).catch(() => false)) return 0;

    try {
      const raw = await readFile(triggersPath, 'utf-8');
      const parsed = parseTriggersFile(JSON.parse(raw));

      if (parsed.fileError) {
        logger.warn(
          { triggersPath, objectiveId, error: parsed.fileError },
          'Invalid triggers.json — unregistering stale subscriptions and skipping objective',
        );
        this.unregister(objectiveId);
        this.objectiveFolders.delete(objectiveId);
        return 0;
      }

      for (const r of parsed.rejected) {
        logger.warn({ triggersPath, objectiveId, index: r.index, issue: r.issue }, 'Invalid trigger entry skipped');
      }

      this.register(projectId, objectiveId, parsed.triggers);
      logger.debug(
        { projectId, objectiveId, count: parsed.triggers.length },
        'Loaded triggers.json',
      );
      return parsed.triggers.length;
    } catch (err) {
      logger.warn({ err, triggersPath, objectiveId }, 'Failed to parse triggers.json — unregistering stale subscriptions');
      this.unregister(objectiveId);
      this.objectiveFolders.delete(objectiveId);
      return 0;
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Read status from an objective's state.json.
   * Returns 'active' if state.json is missing or unreadable.
   */
  private async readStatusFromState(objectiveFolder: string): Promise<string> {
    const statePath = join(objectiveFolder, 'state.json');
    try {
      const raw = await readFile(statePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (typeof parsed.status === 'string' && parsed.status) {
        return parsed.status;
      }
    } catch {
      // state.json missing or unreadable — assume active
    }
    return 'active';
  }

  /**
   * Read projectId from an objective's state.json.
   * Falls back to `fallback` if state.json is missing or unreadable.
   */
  private async readProjectIdFromState(objectiveFolder: string, fallback: string): Promise<string> {
    return projectIdFromState(await readStateFile(objectiveFolder)) || fallback;
  }

  // ── Registration ──────────────────────────────────────────────────────────

  /**
   * Register triggers for an objective, replacing any existing registrations.
   */
  register(projectId: string, objectiveId: string, triggers: TriggerConfig[]): void {
    this.unregister(objectiveId);

    for (const trigger of triggers) {
      if (trigger.disabled) continue;
      switch (trigger.type) {
        case 'task_event': {
          const list = this.taskEventSubs.get(trigger.event) ?? [];
          list.push({ objectiveId, projectId, trigger });
          this.taskEventSubs.set(trigger.event, list);
          break;
        }

        case 'cron':
          // Cron triggers are handled entirely by the worker thread.
          // The worker re-reads triggers.json from disk on each tick.
          break;

        case 'objective_event': {
          this.objectiveEventSubs.push({ objectiveId, projectId, trigger });
          break;
        }

        case 'manual':
          // Manual triggers are enqueued explicitly — no subscription entry needed.
          break;

        case 'system_event':
          this.systemEventSubs.push({ objectiveId, projectId, trigger });
          break;

        case 'startup':
          // Startup triggers are enqueued once on boot via getStartupObjectives().
          this.startupSubs.push({ objectiveId, projectId, trigger });
          break;
      }
    }

    logger.debug({ objectiveId, projectId, count: triggers.length }, 'Triggers registered');
  }

  /** Remove all subscriptions for a given objective. */
  private unregister(objectiveId: string): void {
    for (const [eventType, subs] of this.taskEventSubs.entries()) {
      const filtered = subs.filter((s) => s.objectiveId !== objectiveId);
      if (filtered.length === 0) {
        this.taskEventSubs.delete(eventType);
      } else {
        this.taskEventSubs.set(eventType, filtered);
      }
    }
    this.objectiveEventSubs = this.objectiveEventSubs.filter(
      (s) => s.objectiveId !== objectiveId,
    );
    this.startupSubs = this.startupSubs.filter((s) => s.objectiveId !== objectiveId);
    this.systemEventSubs = this.systemEventSubs.filter((s) => s.objectiveId !== objectiveId);
  }

  // ── Lookup ────────────────────────────────────────────────────────────────

  private objectiveEventSubscribers(sourceObjectiveId: unknown, eventName: unknown): ObjectiveEventSubscription[] {
    return this.objectiveEventSubs.filter(
      (s) => s.trigger.source_objective_id === sourceObjectiveId && s.trigger.event === eventName,
    );
  }

  /** Return subscribers matching the given event. */
  private getSubscribers(event: BrainEvent): SubscriptionMatch[] {
    // Cross-objective events are matched against objective_event subscriptions.
    // The payload carries source_objective_id and event (the arbitrary event name).
    if (event.type === 'objective_event') {
      const sourceObjectiveId = event.payload['source_objective_id'];
      const eventName = event.payload['event'];
      return this.objectiveEventSubscribers(sourceObjectiveId, eventName)
        .map((s) => ({
          objectiveId: s.objectiveId,
          projectId: s.projectId,
          priority: s.trigger.priority,
          ...(s.trigger.context ? { context: s.trigger.context } : {}),
          ...(s.trigger.agent_cmd ? { agent_cmd: s.trigger.agent_cmd } : {}),
          ...(s.trigger.agent_model ? { agent_model: s.trigger.agent_model } : {}),
          ...(s.trigger.tier ? { tier: s.trigger.tier } : {}),
          ...(s.trigger.skip_eval ? { skip_eval: true } : {}),
        }));
    }

    if (event.type === 'board_started' || event.type === 'box_started') {
      return this.systemEventSubs
        .filter((s) => s.trigger.event === event.type)
        .map((s) => ({
          objectiveId: s.objectiveId,
          projectId: s.projectId,
          priority: s.trigger.priority,
          ...(s.trigger.context ? { context: s.trigger.context } : {}),
          ...(s.trigger.agent_cmd ? { agent_cmd: s.trigger.agent_cmd } : {}),
          ...(s.trigger.agent_model ? { agent_model: s.trigger.agent_model } : {}),
          ...(s.trigger.tier ? { tier: s.trigger.tier } : {}),
          ...(s.trigger.skip_eval ? { skip_eval: true } : {}),
        }));
    }

    let subs = this.taskEventSubs.get(event.type) ?? [];
    if (event.type === 'webhook_received') {
      // Webhooks are project-scoped: only objectives of the event's project may match.
      const projectId = event.payload['project_id'];
      if (typeof projectId !== 'string' || projectId === '') {
        logger.warn({ type: event.type }, 'webhook_received without a string project_id matches no objective');
        return [];
      }
      subs = subs.filter((s) => s.projectId === projectId);
    }
    return subs
      .filter((s) => matchesTaskEventTrigger(s.trigger, event))
      .map((s) => ({
        objectiveId: s.objectiveId,
        projectId: s.projectId,
        priority: s.trigger.priority,
        ...(s.trigger.context ? { context: s.trigger.context } : {}),
        ...(s.trigger.agent_cmd ? { agent_cmd: s.trigger.agent_cmd } : {}),
        ...(s.trigger.agent_model ? { agent_model: s.trigger.agent_model } : {}),
        ...(s.trigger.tier ? { tier: s.trigger.tier } : {}),
        ...(s.trigger.skip_eval ? { skip_eval: true } : {}),
      }));
  }

  // ── Cross-objective events ────────────────────────────────────────────────

  /**
   * Emit a cross-objective event after an assessment completes.
   * Called by the processor when an assessment produces a named event
   * (e.g. "progress_updated", "at_risk"). Subscribers are enqueued
   * with a synthetic objective_event trigger.
   *
   * @param sourceObjectiveId - the objective that completed its assessment
   * @param eventName - arbitrary event name defined in triggers.json
   * @param payload - additional context to attach to the synthetic event
   */
  async handleObjectiveEvent(
    sourceObjectiveId: string,
    eventName: string,
    payload: Record<string, unknown> = {},
  ): Promise<void> {
    const matches = this.objectiveEventSubscribers(sourceObjectiveId, eventName);

    if (matches.length === 0) {
      logger.debug({ sourceObjectiveId, eventName }, 'No subscribers for objective event');
      return;
    }

    for (const sub of matches) {
      const syntheticEvent: BrainEvent = {
        type: 'objective_event',
        timestamp: new Date().toISOString(),
        payload: {
          source_objective_id: sourceObjectiveId,
          event: eventName,
          ...payload,
          ...(sub.trigger.context ? { context: sub.trigger.context } : {}),
          ...(sub.trigger.agent_cmd ? { agent_cmd: sub.trigger.agent_cmd } : {}),
          ...(sub.trigger.agent_model ? { agent_model: sub.trigger.agent_model } : {}),
          ...(sub.trigger.tier ? { tier: sub.trigger.tier } : {}),
          ...(sub.trigger.skip_eval ? { skip_eval: true } : {}),
        },
      };
      const item: QueueItem = {
        id: crypto.randomUUID(),
        objectiveId: sub.objectiveId,
        projectId: sub.projectId,
        priority: sub.trigger.priority,
        enqueuedAt: new Date().toISOString(),
        triggerEvent: syntheticEvent,
        attempts: 0,
      };
      this.queue.enqueue(item);
    }

    await this.queue.persist();

    logger.info(
      { sourceObjectiveId, eventName, matchCount: matches.length },
      'Cross-objective event emitted',
    );
  }

  // ── Cron worker ───────────────────────────────────────────────────────────

  /**
   * Start the cron checker in a separate Bun Worker thread.
   * The worker ticks every `intervalMs` (default 60 s) independently of the
   * main thread's event loop, so long-running agent assessments never delay
   * scheduled triggers.
   *
   * @param intervalMs - tick interval in ms; override in tests for fast runs
   */
  startCronCheck(intervalMs: number = CRON_CHECK_INTERVAL_MS): void {
    if (this.cronWorker !== null) return;

    // Reset the stop-intended flag before creating the new worker so that if
    // startCronCheck() is called before the previous worker's 'close' event
    // fires, the new worker's close handler won't mistake a real crash for an
    // intentional stop and suppress crash recovery.
    this.cronStopIntended = false;

    this.lastCronIntervalMs = intervalMs;

    // Pass env explicitly: Bun's default snapshots it at process start, so env set later (e.g. by the test preload) never reaches the worker.
    this.cronWorker = new Worker(new URL('./cron-worker.ts', import.meta.url), { env: process.env as Record<string, string> });

    this.cronWorker.onerror = (event): void => {
      logger.error({ err: event }, 'Cron worker error');
    };

    this.cronWorker.addEventListener('close', () => {
      this.cronWorker = null;

      if (this.cronStopIntended) {
        this.cronStopIntended = false;
        return;
      }

      logger.warn('Cron worker exited — scheduling restart');

      // Circuit-breaker: stop retrying after 5 crashes within 60 seconds.
      const now = Date.now();
      this.cronCrashTimestamps.push(now);
      // Only keep crashes within the last 60 seconds.
      this.cronCrashTimestamps = this.cronCrashTimestamps.filter((t) => now - t < 60_000);

      if (this.cronCrashTimestamps.length >= 5) {
        logger.error(
          { crashCount: this.cronCrashTimestamps.length },
          'Cron worker crashed 5 times within 60s — giving up on auto-restart',
        );
        return;
      }

      // Restart after a delay to avoid tight crash loops.
      setTimeout(() => {
        if (this.cronWorker === null) {
          logger.info('Restarting cron worker after crash');
          this.startCronCheck(this.lastCronIntervalMs);
        }
      }, this.cronRestartDelayMs);
    });

    this.cronWorker.onmessage = (event: MessageEvent): void => {
      this.handleWorkerMessage(event.data as CronWorkerOutMessage)
        .catch((err) => logger.error({ err }, 'Failed to handle cron worker message'));
    };

    // Send all already-known objective folders so the first tick covers them.
    const objectives: ObjectiveInfo[] = [];
    for (const [objectiveId, { projectId, objectiveFolder }] of this.objectiveFolders) {
      objectives.push({ objectiveId, projectId, objectiveFolder });
    }
    this.cronState ??= loadCronState(this.cronStatePath);
    const initMsg: CronWorkerInMessage = { type: 'init', objectives, intervalMs, firedAt: Object.fromEntries(this.cronState) };
    this.cronWorker.postMessage(initMsg);

    logger.info({ intervalMs }, 'Cron check worker started');
  }

  /** Stop the cron checker worker thread. */
  stopCronCheck(): void {
    if (this.cronWorker !== null) {
      this.cronStopIntended = true;
      this.cronWorker.terminate();
      this.cronWorker = null;
      logger.info('Cron check worker stopped');
    }
  }

  /** Handle a message received from the cron worker. */
  private async handleWorkerMessage(msg: CronWorkerOutMessage): Promise<void> {
    if (msg.type === 'fire') {
      this.queue.enqueue(msg.item);
      await this.queue.persist();
      logger.info(
        {
          objectiveId: msg.item.objectiveId,
          projectId: msg.item.projectId,
          expression: msg.item.triggerEvent.payload['expression'],
        },
        'Cron trigger fired — objective enqueued',
      );
      // Record only after the fire is enqueued and persisted, so a crash in between re-fires rather than loses it.
      if (msg.cronKey !== undefined && msg.occurrenceMs !== undefined) {
        await this.recordCronState([{ cronKey: msg.cronKey, occurrenceMs: msg.occurrenceMs }]);
      }
      if (msg.item.triggerEvent.payload['late'] === true) {
        logger.info(
          {
            objectiveId: msg.item.objectiveId,
            expression: msg.item.triggerEvent.payload['expression'],
            lateMinutes: msg.item.triggerEvent.payload['late_minutes'],
          },
          'Cron catch-up fired',
        );
      }
    } else if (msg.type === 'cron_seed') {
      await this.recordCronState(msg.entries);
    } else if (msg.type === 'remove_trigger') {
      await this.removeCronTriggerFromDisk(msg.objectiveFolder, msg.expression, msg.timezone);
      logger.info(
        { objectiveId: msg.objectiveId, expression: msg.expression, timezone: msg.timezone },
        'One-shot cron fired — removed from triggers.json',
      );
    }
  }

  /** Update the in-memory cron state and persist it; a write failure is logged and retried with the next update. */
  private async recordCronState(entries: Array<{ cronKey: string; occurrenceMs: number }>): Promise<void> {
    const state = (this.cronState ??= loadCronState(this.cronStatePath));
    for (const { cronKey, occurrenceMs } of entries) {
      if (Number.isFinite(occurrenceMs)) state.set(cronKey, occurrenceMs);
    }
    this.cronStateWrite = this.cronStateWrite
      .then(() => saveCronState(this.cronStatePath, state))
      .catch((err) => logger.warn({ err, path: this.cronStatePath }, 'Failed to persist cron state'));
    await this.cronStateWrite;
  }

  /**
   * Remove a specific cron trigger entry from the on-disk triggers.json.
   * Called after a one-shot cron fires (via worker remove_trigger message).
   * Matches expression and timezone, so a same-expression entry in another zone stays.
   */
  private async removeCronTriggerFromDisk(objectiveFolder: string, expression: string, timezone?: string): Promise<void> {
    const triggersPath = join(objectiveFolder, '.agent', 'triggers.json');
    if (!await access(triggersPath).then(() => true).catch(() => false)) return;

    try {
      const raw = await readFile(triggersPath, 'utf-8');
      const file = JSON.parse(raw) as unknown;
      const entries = (file as { triggers?: unknown } | null)?.triggers;
      if (!Array.isArray(entries)) {
        logger.warn({ expression, triggersPath }, 'Triggers file malformed — skipping one-shot cron removal');
        return;
      }

      // Operate on raw entries so invalid ones are preserved in the file.
      const filtered = entries.filter((entry) => {
        const t = TriggerConfigSchema.safeParse(entry);
        return !(t.success && t.data.type === 'cron' && t.data.expression === expression && t.data.timezone === timezone);
      });

      const tmp = uniqueTmpPath(triggersPath);
      try {
        await writeFile(tmp, JSON.stringify({ triggers: filtered }, null, 2), 'utf-8');
        await rename(tmp, triggersPath);
      } catch (writeErr) {
        try { await unlink(tmp); } catch {}
        throw writeErr;
      }
      logger.debug({ expression, triggersPath }, 'One-shot cron entry removed from triggers.json');
    } catch (err) {
      logger.warn({ err, expression, triggersPath }, 'Failed to remove one-shot cron from triggers.json');
    }
  }

  // ── Folder access ─────────────────────────────────────────────────────────

  /**
   * Return the filesystem folder path for a registered objective, if known.
   */
  getObjectiveFolder(objectiveId: string): string | undefined {
    return this.objectiveFolders.get(objectiveId)?.objectiveFolder;
  }

  /**
   * Return the owning project id of a registered objective, if known.
   */
  getObjectiveProjectId(objectiveId: string): string | undefined {
    return this.objectiveFolders.get(objectiveId)?.projectId || undefined;
  }

  /**
   * Return the trigger config fields (priority, context, agent_cmd, agent_model)
   * for a task_event trigger matching the given objective and event type.
   * Returns undefined if no matching trigger is found.
   */
  getTaskEventTrigger(
    objectiveId: string,
    eventType: string,
  ): { priority: number; context?: string; agent_cmd?: string; agent_model?: string; tier?: RuntimeTier; skip_eval?: boolean; auto_verify_clean?: boolean } | undefined {
    for (const subs of this.taskEventSubs.values()) {
      for (const sub of subs) {
        if (sub.objectiveId === objectiveId && sub.trigger.event === eventType) {
          return {
            priority: sub.trigger.priority,
            ...(sub.trigger.context ? { context: sub.trigger.context } : {}),
            ...(sub.trigger.agent_cmd ? { agent_cmd: sub.trigger.agent_cmd } : {}),
            ...(sub.trigger.agent_model ? { agent_model: sub.trigger.agent_model } : {}),
            ...(sub.trigger.tier ? { tier: sub.trigger.tier } : {}),
            ...(sub.trigger.skip_eval ? { skip_eval: true } : {}),
            ...(sub.trigger.auto_verify_clean ? { auto_verify_clean: true } : {}),
          };
        }
      }
    }
    return undefined;
  }

  // ── Startup ───────────────────────────────────────────────────────────────

  /**
   * Return all objectives that have a startup trigger.
   * Called once on brain boot to enqueue them for an initial assessment.
   */
  getStartupObjectives(): Array<{
    objectiveId: string;
    projectId: string;
    priority: number;
    context?: string;
    agent_cmd?: string;
    agent_model?: string;
    tier?: RuntimeTier;
    skip_eval?: true;
  }> {
    return this.startupSubs.map((s) => ({
      objectiveId: s.objectiveId,
      projectId: s.projectId,
      priority: s.trigger.priority,
      ...(s.trigger.context ? { context: s.trigger.context } : {}),
      ...(s.trigger.agent_cmd ? { agent_cmd: s.trigger.agent_cmd } : {}),
      ...(s.trigger.agent_model ? { agent_model: s.trigger.agent_model } : {}),
      ...(s.trigger.tier ? { tier: s.trigger.tier } : {}),
      ...(s.trigger.skip_eval ? { skip_eval: true as const } : {}),
    }));
  }
}
