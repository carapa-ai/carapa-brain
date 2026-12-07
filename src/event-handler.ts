import { recordDeployNotice, recordTaskResult } from './outcomes.js';
import type {
  BrainEvent,
  ObjectiveEventDelivery,
  TaskEventDelivery,
  WebhookDelivery,
  QueueItem,
  SubscriptionService,
} from './types';
import { objectiveFolderExists, resolveObjectiveDir } from './objective-dir.js';
import { readStateFile, resolveOwningProjectId } from './owning-project.js';
import { isValidChainName, type PriorityQueue } from './queue';
import { logger } from './logger';
import { BoardClient } from './board-client.js';
import { readdir, readFile, writeFile, rename, mkdir, appendFile } from 'node:fs/promises';
import { readDecisions } from './decisions.js';
import { join } from 'node:path';
import { config } from './config';
import { uniqueTmpPath } from './atomic-tmp';
import type { RuntimeTier } from './triggers';

const TASK_EVENT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const TASK_EVENT_DEDUPE_MAX = 1000;
const TASK_EVENT_TYPES = new Set<string>(['task_completed', 'task_failed', 'task_question', 'agent_answer']);

type HandleResult = ObjectiveEventDelivery | TaskEventDelivery | WebhookDelivery | undefined;

/**
 * EventHandler receives incoming brain events, resolves which objectives
 * subscribe to each event via the SubscriptionService, and enqueues them.
 *
 * EventHandler depends on the SubscriptionService interface so it remains
 * testable with a stub and is decoupled from the trigger engine.
 */
export class EventHandler {
  private restartCallback: (() => void) | null = null;

  /** Task-event dedupe keys → expiry (epoch ms) and the routing outcome (pending or settled), shared with duplicates. In-memory only; a restart clears it. */
  private readonly seenTaskEvents = new Map<string, { expiresAt: number; result: Promise<HandleResult> }>();
  private readonly now: () => number;
  private readonly dedupeMax: number;
  private boardClient: BoardClient | null = null;
  /** Latest status change the board announced per objective (objective_updated), in memory only. */
  private readonly boardStatusChanges = new Map<string, { status: string; receivedAt: number }>();

  constructor(
    private readonly queue: PriorityQueue,
    private readonly subscriptions: SubscriptionService,
    options: { now?: () => number; dedupeMax?: number } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.dedupeMax = options.dedupeMax ?? TASK_EVENT_DEDUPE_MAX;
  }

  /**
   * Dedupe key of a task event, or null when it can never be deduped. Keyed on task_id,
   * or ask_id for agent_answer; events lacking that id or a timestamp have no key.
   */
  private taskEventKey(event: BrainEvent): string | null {
    const eventId = event.payload['task_id'] ?? event.payload['ask_id'];
    if (typeof eventId !== 'string' || !eventId || !event.timestamp) return null;
    const mergeCommit = event.payload['merge_commit'];
    return `${event.type}|${eventId}|${event.timestamp}|${typeof mergeCommit === 'string' ? mergeCommit : ''}`;
  }

  /** The still-valid dedupe record of a task event, if it was already seen. */
  private seenTaskEvent(key: string): { result: Promise<HandleResult> } | undefined {
    const seen = this.seenTaskEvents.get(key);
    return seen !== undefined && seen.expiresAt > this.now() ? seen : undefined;
  }

  /** Record a first-seen task event with its (possibly still pending) routing outcome. */
  private recordTaskEvent(key: string, result: Promise<HandleResult>): void {
    const now = this.now();
    this.seenTaskEvents.delete(key);
    for (const [k, v] of this.seenTaskEvents) {
      if (v.expiresAt <= now) this.seenTaskEvents.delete(k);
    }
    while (this.seenTaskEvents.size >= this.dedupeMax) {
      const oldest = this.seenTaskEvents.keys().next().value;
      if (oldest === undefined) break;
      this.seenTaskEvents.delete(oldest);
    }
    const entry = { expiresAt: now + TASK_EVENT_DEDUPE_TTL_MS, result };
    this.seenTaskEvents.set(key, entry);
    // A failed routing must not shadow the board's retry.
    result.catch(() => {
      if (this.seenTaskEvents.get(key) === entry) this.seenTaskEvents.delete(key);
    });
  }

  /** Set the callback invoked when a deploy_ready event is received. */
  setRestartCallback(cb: () => void): void {
    this.restartCallback = cb;
  }

  /**
   * Reload the trigger subscriptions for a single objective from its
   * `triggers.json` file.  Called after each agent run so that edits the agent
   * makes to `triggers.json` (e.g. changing a cron schedule) take effect
   * immediately without a container restart.
   *
   * Delegates to `SubscriptionRegistry.loadObjectiveTriggers` when the
   * underlying subscriptions object supports it; returns 0 otherwise (e.g. in
   * tests using a minimal stub).
   */
  async reloadObjectiveTriggers(projectId: string, objectiveId: string): Promise<number> {
    const reg = this.subscriptions as {
      loadObjectiveTriggers?: (projectId: string, objectiveId: string) => Promise<number>;
    };
    if (typeof reg.loadObjectiveTriggers === 'function') {
      return reg.loadObjectiveTriggers(projectId, objectiveId);
    }
    return 0;
  }

  /** Project the subscription registry has on record for an objective, if any. */
  getRegistryProjectId(objectiveId: string): string | undefined {
    const reg = this.subscriptions as { getObjectiveProjectId?: (id: string) => string | undefined };
    return typeof reg.getObjectiveProjectId === 'function' ? reg.getObjectiveProjectId(objectiveId) : undefined;
  }

  /**
   * Latest status the board announced for an objective at or after `sinceMs` (epoch ms), if any.
   * The processor uses it so a status change made while a run is in progress wins over the status
   * the run writes back into state.json.
   */
  getBoardStatusChangeSince(objectiveId: string, sinceMs: number): { status: string; receivedAt: number } | undefined {
    const change = this.boardStatusChanges.get(objectiveId);
    return change && change.receivedAt >= sinceMs ? change : undefined;
  }

  async handle(event: BrainEvent): Promise<HandleResult> {
    // Board delivery is at-least-once: a re-delivered (or concurrently re-sent) task event is not
    // routed again and reports the original routing outcome, whether still pending or settled.
    const key = TASK_EVENT_TYPES.has(event.type) && typeof event.payload['objective_id'] === 'string' && event.payload['objective_id']
      ? this.taskEventKey(event)
      : null;
    if (key === null) return this.route(event);
    const seen = this.seenTaskEvent(key);
    if (seen) {
      logger.info({ taskId: event.payload['task_id'], type: event.type }, 'Duplicate task event ignored');
      return seen.result;
    }
    const result = this.route(event);
    this.recordTaskEvent(key, result);
    return result;
  }

  private async route(event: BrainEvent): Promise<HandleResult> {
    logger.info({ type: event.type, timestamp: event.timestamp }, 'Event received');

    // deploy_ready is a system event — signal the processor to restart after it goes idle.
    if (event.type === 'deploy_ready') {
      logger.info('deploy_ready received — scheduling graceful restart after current objective');
      this.restartCallback?.();
      return;
    }

    // Self-reminders target a specific objective directly — no subscription lookup needed.
    // project_id is optional — when missing, the processor uses /workspace/group/ directly.
    if (
      event.type === 'self_reminder' &&
      typeof event.payload['objective_id'] === 'string' &&
      event.payload['objective_id'].length > 0
    ) {
      const objectiveId = event.payload['objective_id'] as string;
      const projectId = typeof event.payload['project_id'] === 'string' && event.payload['project_id'].length > 0
        ? event.payload['project_id'] as string
        : '';
      // Check objective status — don't process self-reminders for non-active objectives.
      const objectiveFolder = join(config.GROUP_DIR, 'objectives', objectiveId);
      // Folder gone (objective deleted or moved): nothing to run, and a run would recreate it.
      if (!(await objectiveFolderExists(objectiveFolder))) {
        logger.info({ objectiveId }, 'Self-reminder for objective whose folder is missing — discarding');
        return;
      }
      // state.json missing or unreadable — proceed (objective may be initializing)
      const status = (await readStateFile(objectiveFolder))?.['status'];
      if (status && status !== 'active') {
        logger.info(
          { objectiveId, status },
          'Self-reminder for non-active objective — discarding',
        );
        return;
      }
      // Optional delayed start: not_before (ISO) in the future, at most 7 days ahead.
      let notBefore: string | undefined;
      const rawNotBefore = event.payload['not_before'];
      if (rawNotBefore !== undefined && rawNotBefore !== null) {
        const ts = typeof rawNotBefore === 'string' ? Date.parse(rawNotBefore) : Number.NaN;
        if (!Number.isFinite(ts)) {
          logger.warn({ objectiveId, not_before: rawNotBefore }, 'Self-reminder has unparseable not_before — discarding');
          return;
        }
        if (ts - Date.now() > 7 * 24 * 60 * 60 * 1000) {
          logger.warn({ objectiveId, not_before: rawNotBefore }, 'Self-reminder not_before is more than 7 days ahead — discarding');
          return;
        }
        if (ts > Date.now()) notBefore = new Date(ts).toISOString();
      }
      // Optional chain name: missing/null/empty = unnamed; anything else must be a valid name.
      const rawChain = event.payload['chain'];
      if (rawChain !== undefined && rawChain !== null && rawChain !== '' && !isValidChainName(rawChain)) {
        logger.warn({ objectiveId, chain: rawChain }, 'Self-reminder has invalid chain — discarding');
        return;
      }
      const priority = typeof event.payload['priority'] === 'number' ? event.payload['priority'] : 2;
      const item: QueueItem = {
        id: crypto.randomUUID(),
        objectiveId,
        projectId,
        priority,
        enqueuedAt: new Date().toISOString(),
        triggerEvent: event,
        attempts: 0,
        ...(notBefore ? { notBefore } : {}),
      };
      this.queue.enqueue(item);
      await this.queue.persist();
      logger.info(
        { objectiveId: item.objectiveId, content: event.payload['content'], notBefore },
        'Self-reminder enqueued',
      );
      return;
    }

    // shared_knowledge — coordinator sends knowledge/context to objectives.
    // Routing: objective_id → that one objective; project_id only → all active objectives
    // in that project; neither → process at group level (empty objectiveId).
    if (event.type === 'shared_knowledge') {
      const content = typeof event.payload['content'] === 'string' ? event.payload['content'] : '';
      const objectiveId = typeof event.payload['objective_id'] === 'string' && event.payload['objective_id'].length > 0
        ? event.payload['objective_id'] as string
        : '';
      const projectId = typeof event.payload['project_id'] === 'string' && event.payload['project_id'].length > 0
        ? event.payload['project_id'] as string
        : '';
      const priority = typeof event.payload['priority'] === 'number' ? event.payload['priority'] : 3;

      if (!content) {
        logger.warn({ payload: event.payload }, 'shared_knowledge missing content — discarding');
        return;
      }

      if (objectiveId) {
        // Mode 1: targeted at a specific objective
        const item: QueueItem = {
          id: crypto.randomUUID(),
          objectiveId,
          projectId,
          priority,
          enqueuedAt: new Date().toISOString(),
          triggerEvent: event,
          attempts: 0,
        };
        this.queue.enqueue(item);
        await this.queue.persist();
        logger.info({ objectiveId, contentPreview: content.slice(0, 80) }, 'shared_knowledge enqueued for objective');
        return;
      }

      if (projectId) {
        // Mode 2: broadcast to all active objectives in a project
        const objectivesDir = join(config.GROUP_DIR, 'objectives');
        const activeObjectiveIds: string[] = [];
        try {
          const entries = await readdir(objectivesDir, { withFileTypes: true });
          const dirs = entries.filter(e => e.isDirectory()).map(e => e.name);
          for (const objId of dirs) {
            // Unreadable state files are skipped.
            if ((await readStateFile(join(objectivesDir, objId)))?.['status'] === 'active') {
              activeObjectiveIds.push(objId);
            }
          }
        } catch (err) {
          logger.warn({ err, projectId }, 'shared_knowledge: failed to scan objectives dir — skipping project broadcast');
          return;
        }

        if (activeObjectiveIds.length === 0) {
          logger.info({ projectId }, 'shared_knowledge: no active objectives found in project — discarding');
          return;
        }

        for (const objId of activeObjectiveIds) {
          const item: QueueItem = {
            id: crypto.randomUUID(),
            objectiveId: objId,
            projectId,
            priority,
            enqueuedAt: new Date().toISOString(),
            triggerEvent: event,
            attempts: 0,
          };
          this.queue.enqueue(item);
        }
        await this.queue.persist();
        logger.info({ projectId, count: activeObjectiveIds.length, contentPreview: content.slice(0, 80) }, 'shared_knowledge broadcast to active objectives');
        return;
      }

      // Mode 3: group-level (no objective, no project) — enqueue with empty objectiveId
      // The processor handles empty objectiveId by running in /workspace/group/
      const item: QueueItem = {
        id: crypto.randomUUID(),
        objectiveId: '',
        projectId,
        priority,
        enqueuedAt: new Date().toISOString(),
        triggerEvent: event,
        attempts: 0,
      };
      this.queue.enqueue(item);
      await this.queue.persist();
      logger.info({ projectId, contentPreview: content.slice(0, 80) }, 'shared_knowledge enqueued at group level');
      return;
    }

    // objective_updated — reload triggers for the affected objective so that
    // any changes to triggers.json (e.g. while paused) take effect immediately
    // when the objective is reactivated.
    if (event.type === 'objective_updated') {
      const projectId = typeof event.payload['project_id'] === 'string' ? event.payload['project_id'] : '';
      const objectiveId = typeof event.payload['objective_id'] === 'string' ? event.payload['objective_id'] : '';
      if (objectiveId) {
        // Sync board status into state.json before reloading triggers so that
        // loadObjectiveTriggers sees the updated status and can register or
        // unregister triggers accordingly.
        const changes = (event.payload['changes'] ?? (event.payload['data'] as Record<string, unknown> | undefined)?.['changes']) as Record<string, unknown> | undefined;
        const newStatus = typeof changes?.['status'] === 'string' ? changes['status'] : undefined;
        // Record synchronously, before any await, so a run finishing right now already sees it.
        if (newStatus) this.boardStatusChanges.set(objectiveId, { status: newStatus, receivedAt: Date.now() });
        if (newStatus || projectId) {
          let statePath = '';
          try {
            const reg = this.subscriptions as { getObjectiveFolder?: (id: string) => string | undefined };
            const folder = await resolveObjectiveDir(
              config.GROUP_DIR,
              objectiveId,
              projectId,
              typeof reg.getObjectiveFolder === 'function' ? reg.getObjectiveFolder(objectiveId) : undefined,
            );
            statePath = join(folder, 'state.json');
            const raw = await readFile(statePath, 'utf-8');
            const state = JSON.parse(raw) as Record<string, unknown>;
            if ((newStatus && state['status'] !== newStatus) || (!state['projectId'] && projectId)) {
              const oldStatus = state['status'];
              if (newStatus) state['status'] = newStatus;
              if (!state['projectId'] && projectId) state['projectId'] = projectId;
              state['updatedAt'] = new Date().toISOString();
              const tmp = uniqueTmpPath(statePath);
              await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
              await rename(tmp, statePath);
              logger.info({ objectiveId, oldStatus, newStatus }, 'Synced board status to state.json');
            }
          } catch (err) {
            logger.warn({ err, objectiveId, newStatus, statePath }, 'Failed to sync board status to state.json');
          }
        }
        try {
          const count = await this.reloadObjectiveTriggers(projectId, objectiveId);
          logger.info({ projectId, objectiveId, count }, 'Triggers reloaded for updated objective');
        } catch (err) {
          logger.warn({ err, projectId, objectiveId }, 'Trigger reload failed for objective_updated — continuing to findMatches');
        }
      }
    }

    // Route task_completed / task_failed / task_question / agent_answer exclusively to the owning
    // objective (identified by payload.objective_id). Untagged events are dropped.
    // This replaces the previous broadcast + LLM-relevance-gate approach.
    if (TASK_EVENT_TYPES.has(event.type)) {
      const objectiveId =
        typeof event.payload['objective_id'] === 'string' && event.payload['objective_id'].length > 0
          ? event.payload['objective_id'] as string
          : undefined;
      // Only task_failed / task_question report the routing outcome to the board.
      const reportsDelivery = event.type === 'task_failed' || event.type === 'task_question';
      const delivery = (
        status: TaskEventDelivery['status'],
        reason?: TaskEventDelivery['reason'],
      ): TaskEventDelivery | undefined => (reportsDelivery
        ? { status, objective_id: objectiveId ?? '', ...(reason ? { reason } : {}) }
        : undefined);

      if (!objectiveId) {
        logger.info(
          { type: event.type, taskId: event.payload?.['task_id'], askId: event.payload?.['ask_id'] },
          'Task event dropped — no objective_id (untagged)',
        );
        return delivery('dropped', 'no_objective');
      }

      const reg = this.subscriptions as {
        getObjectiveFolder?: (id: string) => string | undefined;
        getTaskEventTrigger?: (
          objectiveId: string,
          eventType: string,
        ) => { priority: number; context?: string; agent_cmd?: string; agent_model?: string; tier?: RuntimeTier; skip_eval?: boolean; auto_verify_clean?: boolean } | undefined;
      };
      const folder = await resolveObjectiveDir(
        config.GROUP_DIR,
        objectiveId,
        typeof event.payload['project_id'] === 'string' ? event.payload['project_id'] as string : '',
        typeof reg.getObjectiveFolder === 'function' ? reg.getObjectiveFolder(objectiveId) : undefined,
      );

      // Folder gone (objective deleted or moved, the board keeps objective_id on its tasks):
      // drop before anything below can write into it and recreate the folder.
      if (!(await objectiveFolderExists(folder))) {
        logger.info(
          { type: event.type, objectiveId, taskId: event.payload?.['task_id'] },
          'Task event dropped — objective folder missing',
        );
        return delivery('dropped', 'objective_missing');
      }

      if (event.type === 'task_completed') {
        try {
          if (await recordDeployNotice(folder, event.payload)) {
            logger.info(
              { objectiveId, taskId: event.payload['task_id'] },
              'Deploy notice for already-merged commit recorded; no run enqueued',
            );
            return;
          }
        } catch (err) {
          logger.warn({ err, objectiveId }, 'Failed to record deploy notice');
        }
      }

      if (event.type === 'task_completed' || event.type === 'task_failed') {
        try {
          await recordTaskResult(folder, event.type, event.payload, async (id) => {
            const client = (this.boardClient ??= new BoardClient());
            const task = await client.getTask({ task_id: id });
            return task?.ab_parent_task_id ?? null;
          });
        } catch (err) {
          logger.warn({ err, objectiveId }, 'Failed to record task outcome');
        }
      }

      const taskProjectId = typeof event.payload['project_id'] === 'string' ? event.payload['project_id'] as string : '';
      const state = await readStateFile(folder);
      // state.json missing — objective may be initializing, proceed
      if (state && typeof state['status'] === 'string' && state['status'] && state['status'] !== 'active') {
        logger.info(
          { type: event.type, objectiveId, status: state['status'], taskId: event.payload?.['task_id'] },
          'Task event dropped — owning objective not active',
        );
        return delivery('dropped', 'objective_inactive');
      }

      const projectId = (await resolveOwningProjectId(folder, this.getRegistryProjectId(objectiveId), state)) || taskProjectId;
      const triggerConfig = typeof reg.getTaskEventTrigger === 'function'
        ? reg.getTaskEventTrigger(objectiveId, event.type)
        : undefined;
      if (triggerConfig?.auto_verify_clean && event.type === 'task_completed') {
        try {
          if (await appendCleanMergeVerify(folder, event.payload)) {
            logger.info(
              { objectiveId, taskId: event.payload['task_id'] },
              'Clean merge auto-verified; no run enqueued',
            );
            return;
          }
        } catch (err) {
          logger.warn({ err, objectiveId }, 'Clean merge auto-verify failed; enqueueing run');
        }
      }
      const item: QueueItem = {
        id: crypto.randomUUID(),
        objectiveId,
        projectId,
        taskProjectId,
        priority: triggerConfig?.priority ?? 3,
        enqueuedAt: new Date().toISOString(),
        triggerEvent: {
          ...event,
          payload: {
            ...event.payload,
            ...(triggerConfig?.context ? { context: triggerConfig.context } : {}),
            ...(triggerConfig?.agent_cmd ? { agent_cmd: triggerConfig.agent_cmd } : {}),
            ...(triggerConfig?.agent_model ? { agent_model: triggerConfig.agent_model } : {}),
            ...(triggerConfig?.tier ? { tier: triggerConfig.tier } : {}),
            ...(triggerConfig?.skip_eval ? { skip_eval: true } : {}),
          },
        },
        attempts: 0,
      };
      this.queue.enqueue(item);
      await this.queue.persist();

      logger.info(
        { type: event.type, objectiveId, taskId: event.payload?.['task_id'] },
        'Task event routed to owning objective',
      );
      return delivery('enqueued');
    }

    let matches;
    try {
      matches = await this.subscriptions.findMatches(event);
    } catch (err) {
      logger.error({ err, type: event.type }, 'Subscription lookup failed');
      if (event.type === 'objective_event') {
        return { status: 'failed', targetObjectiveIds: [] };
      }
      if (event.type === 'webhook_received') {
        // Never log the payload (external data); the sender must see a retryable failure.
        logger.warn(
          { type: event.type, project_id: event.payload['project_id'], source: event.payload['source'] },
          'Webhook subscription lookup failed',
        );
        return { status: 'failed' };
      }
      return;
    }

    if (matches.length === 0) {
      if (event.type === 'webhook_received') {
        logger.warn(
          { type: event.type, project_id: event.payload['project_id'], source: event.payload['source'] },
          'No active objective subscribes to webhook',
        );
        return { status: 'unmatched' };
      }
      logger.debug({ type: event.type }, 'No subscription matches for event');
      if (event.type === 'objective_event') {
        return { status: 'unmatched', targetObjectiveIds: [] };
      }
      return;
    }

    for (const match of matches) {
      const item: QueueItem = {
        id: crypto.randomUUID(),
        objectiveId: match.objectiveId,
        projectId: match.projectId,
        priority: match.priority,
        enqueuedAt: new Date().toISOString(),
        triggerEvent: {
          ...event,
          payload: {
            ...event.payload,
            ...(match.context ? { context: match.context } : {}),
            ...(match.agent_cmd ? { agent_cmd: match.agent_cmd } : {}),
            ...(match.agent_model ? { agent_model: match.agent_model } : {}),
            ...(match.tier ? { tier: match.tier } : {}),
          },
        },
        attempts: 0,
      };
      this.queue.enqueue(item);
    }

    // Persist after all enqueues so we don't write N times for one event.
    await this.queue.persist();

    logger.info(
      { type: event.type, matchCount: matches.length },
      'Event processed — objectives enqueued',
    );
    if (event.type === 'board_started' || event.type === 'box_started') {
      const version = event.payload['version'] ?? (event.payload['data'] as Record<string, unknown> | undefined)?.['version'] ?? null;
      logger.info(
        { type: event.type, objectiveIds: [...new Set(matches.map((m) => m.objectiveId))], version },
        'system event routed',
      );
    }
    if (event.type === 'objective_event') {
      return {
        status: 'enqueued',
        targetObjectiveIds: [
          ...new Set(matches.map((match) => match.objectiveId)),
        ],
      };
    }
    if (event.type === 'webhook_received') {
      return { status: 'enqueued' };
    }
  }
}

/**
 * Deterministic VERIFY for a clean merge: merge commit set, review >= 8, no
 * rejections, no testing failures, and a decision linking the task. Appends a
 * line to decisions/log.md and returns true; returns false for anything else.
 */
async function appendCleanMergeVerify(
  objectiveDir: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const taskId = payload['task_id'];
  const commit = payload['merge_commit'];
  const review = payload['review_score'];
  const rejections = payload['rejection_count'];
  const testing = payload['testing_failure_total'];
  if (typeof taskId !== 'string' || !taskId) return false;
  if (typeof commit !== 'string' || !commit) return false;
  if (typeof review !== 'number' || !(review >= 8)) return false;
  if (rejections !== 0) return false;
  if (testing !== undefined && testing !== null && testing !== 0) return false;

  const linked = (await readDecisions(objectiveDir)).filter((d) => d.taskIds?.includes(taskId));
  if (linked.length === 0) return false;

  const cost = payload['cost_usd'];
  const line = `- ${new Date().toISOString()} VERIFY (auto) ${taskId} ${linked.map((d) => d.id).join(',')}: `
    + `merged ${commit.slice(0, 7)}, review ${review}, 0 rejections, `
    + `testing ${testing === 0 ? 0 : 'n/a'}, cost ${typeof cost === 'number' ? `$${cost.toFixed(2)}` : 'n/a'}\n`;
  const dir = join(objectiveDir, 'decisions');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'log.md'), line, 'utf-8');
  return true;
}
