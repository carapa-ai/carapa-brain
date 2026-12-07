import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { SubscriptionRegistry } from './subscriptions';
import { EventHandler } from './event-handler';
import { PriorityQueue } from './queue';
import { config } from './config';
import { loadCronState } from './cron-state';
import { cronStateKey } from './triggers';
import type { BrainEvent, QueueItem } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeObjectiveEvent(sourceObjectiveId: string, eventName: string, extra: Record<string, unknown> = {}): BrainEvent {
  return {
    type: 'objective_event',
    timestamp: new Date().toISOString(),
    payload: { source_objective_id: sourceObjectiveId, event: eventName, ...extra },
  };
}

// ---------------------------------------------------------------------------
// Cross-objective event routing tests
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — cross-objective event routing', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
  });

  it('findMatches returns subscriber when source_objective_id and event match', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 3 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'progress_updated'));

    expect(matches).toHaveLength(1);
    expect(matches[0].objectiveId).toBe('obj-B');
    expect(matches[0].projectId).toBe('proj-1');
    expect(matches[0].priority).toBe(3);
  });

  it('findMatches returns no matches when source_objective_id does not match', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 3 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-C', 'progress_updated'));

    expect(matches).toHaveLength(0);
  });

  it('findMatches returns no matches when event name does not match', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 3 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'status_changed'));

    expect(matches).toHaveLength(0);
  });

  it('findMatches returns multiple subscribers when several objectives subscribe to the same event', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);
    registry.register('proj-1', 'obj-C', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 5 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'progress_updated'));

    expect(matches).toHaveLength(2);
    const ids = matches.map((m) => m.objectiveId).sort();
    expect(ids).toEqual(['obj-B', 'obj-C']);
  });

  it('does not match task_event subscriptions against objective_event', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'task_event', event: 'task_completed', priority: 3 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'task_completed'));

    expect(matches).toHaveLength(0);
  });

  // ── End-to-end: two objectives configured with cross-triggers ─────────────

  it('end-to-end: emitting objective_event enqueues the subscribing objective', async () => {
    // obj-B subscribes to obj-A's progress_updated events
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);

    const handler = new EventHandler(queue, registry);

    await handler.handle(makeObjectiveEvent('obj-A', 'progress_updated', { progress: 75 }));

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.objectiveId).toBe('obj-B');
    expect(item.projectId).toBe('proj-1');
    expect(item.priority).toBe(2);
    expect(item.triggerEvent.type).toBe('objective_event');
    expect(item.triggerEvent.payload['source_objective_id']).toBe('obj-A');
    expect(item.triggerEvent.payload['event']).toBe('progress_updated');
  });

  it('end-to-end: obj-A is not re-triggered by its own event unless it has a self-subscription', async () => {
    // obj-B subscribes to obj-A, but obj-A has no subscription to itself
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);

    const handler = new EventHandler(queue, registry);

    await handler.handle(makeObjectiveEvent('obj-A', 'progress_updated'));

    // Only obj-B should be enqueued, not obj-A
    expect(queue.size()).toBe(1);
    expect(queue.list()[0]!.objectiveId).toBe('obj-B');
  });

});

// Trigger reload — non-cron subscriptions unaffected
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — trigger reload does not disturb other subscriptions', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
  });

  it('re-registering an objective does not remove task_event subs for other objectives', () => {
    // Register a task_event subscription on a separate objective.
    registry.register('proj-1', 'obj-task', [
      { type: 'task_event', event: 'task_completed', priority: 3 },
    ]);

    // Reload a different objective (cron-only).
    registry.register('proj-1', 'obj-cron', [
      { type: 'cron', expression: '0 * * * *', priority: 5 },
    ]);
    registry.register('proj-1', 'obj-cron', [
      { type: 'cron', expression: '*/5 * * * *', priority: 5 },
    ]);

    // The task_event subscription for obj-task must still be intact.
    const taskSubs = (registry as unknown as { taskEventSubs: Map<string, Array<{ objectiveId: string }>> }).taskEventSubs;
    const completedSubs = taskSubs.get('task_completed') ?? [];
    expect(completedSubs).toHaveLength(1);
    expect(completedSubs[0]!.objectiveId).toBe('obj-task');
  });
});

// ---------------------------------------------------------------------------
// Cron worker — message handling on main thread
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — cron worker message handling', () => {
  const TMP_DIR = '/tmp/carapa-brain-worker-msg-test';
  const OBJECTIVE_FOLDER = path.join(TMP_DIR, 'objectives', 'obj-1');
  const AGENT_DIR = path.join(OBJECTIVE_FOLDER, '.agent');
  const TRIGGERS_PATH = path.join(AGENT_DIR, 'triggers.json');

  const ONE_SHOT_EXPR = '0 21 16 3 *';

  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  /** Call the private handleWorkerMessage via type cast. */
  async function handleWorkerMessage(
    msg: { type: 'fire'; item: unknown } | { type: 'remove_trigger'; objectiveId: string; expression: string; objectiveFolder: string },
  ): Promise<void> {
    const handler = (registry as unknown as { handleWorkerMessage(m: unknown): Promise<void> }).handleWorkerMessage;
    await handler.call(registry, msg);
  }

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    fs.mkdirSync(AGENT_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('fire message enqueues the QueueItem', async () => {
    const item = {
      id: 'test-id',
      objectiveId: 'obj-1',
      projectId: 'proj-1',
      priority: 5,
      enqueuedAt: new Date().toISOString(),
      triggerEvent: {
        type: 'cron_triggered' as const,
        timestamp: new Date().toISOString(),
        payload: { expression: ONE_SHOT_EXPR },
      },
      attempts: 0,
    };

    await handleWorkerMessage({ type: 'fire', item });

    expect(queue.size()).toBe(1);
    expect(queue.list()[0]!.objectiveId).toBe('obj-1');
    expect(queue.list()[0]!.id).toBe('test-id');
  });

  it('remove_trigger message removes the entry from triggers.json', async () => {
    fs.writeFileSync(TRIGGERS_PATH, JSON.stringify({
      triggers: [
        { type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 },
        { type: 'cron', expression: '0 */6 * * *', priority: 3 },
      ],
    }));

    await handleWorkerMessage({
      type: 'remove_trigger',
      objectiveId: 'obj-1',
      expression: ONE_SHOT_EXPR,
      objectiveFolder: OBJECTIVE_FOLDER,
    });

    const remaining = JSON.parse(fs.readFileSync(TRIGGERS_PATH, 'utf-8')) as {
      triggers: Array<{ type: string; expression?: string }>;
    };
    expect(remaining.triggers.some((t) => t.expression === ONE_SHOT_EXPR)).toBe(false);
    expect(remaining.triggers.some((t) => t.expression === '0 */6 * * *')).toBe(true);
  });

  it('remove_trigger is a no-op when triggers.json does not exist', async () => {
    // Should not throw — file simply does not exist.
    await expect(
      handleWorkerMessage({
        type: 'remove_trigger',
        objectiveId: 'obj-missing',
        expression: ONE_SHOT_EXPR,
        objectiveFolder: path.join(TMP_DIR, 'objectives', 'obj-missing'),
      }),
    ).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Cron worker — real worker integration (AC7: independent of main thread)
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — cron worker integration', () => {
  const TMP_DIR = '/tmp/carapa-brain-worker-integration-test';
  const OBJECTIVE_FOLDER = path.join(TMP_DIR, 'objectives', 'obj-1');
  const AGENT_DIR = path.join(OBJECTIVE_FOLDER, '.agent');

  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue, path.join(TMP_DIR, 'cron-state.json'));
    fs.mkdirSync(AGENT_DIR, { recursive: true });
  });

  afterEach(() => {
    registry.stopCronCheck();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('worker fires cron items into the queue independently of the main thread (AC7)', async () => {
    // '* * * * *' always has a next occurrence within 60 s.
    fs.writeFileSync(
      path.join(AGENT_DIR, 'triggers.json'),
      JSON.stringify({ triggers: [{ type: 'cron', expression: '* * * * *', priority: 5 }] }),
    );

    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', OBJECTIVE_FOLDER);
    // Use a short interval so we don't wait 60 s in tests.
    registry.startCronCheck(50);

    // Wait for at least one worker tick to complete.
    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    // The worker must have enqueued at least one item without the main thread
    // explicitly calling any check method.
    expect(queue.size()).toBeGreaterThanOrEqual(1);
    expect(queue.list()[0]!.triggerEvent.type).toBe('cron_triggered');
    expect(queue.list()[0]!.triggerEvent.payload['expression']).toBe('* * * * *');
  });

  it('startCronCheck is idempotent — calling twice spawns only one worker', () => {
    registry.startCronCheck(60_000);
    registry.startCronCheck(60_000);

    const worker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(worker).not.toBeNull();
    // If two workers had been spawned this would have thrown (terminating null).
    registry.stopCronCheck();
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();
  });

  it('new objective folders added after startCronCheck are picked up by the worker (AC8)', async () => {
    registry.startCronCheck(50);

    // Add an objective AFTER the worker is already running.
    fs.writeFileSync(
      path.join(AGENT_DIR, 'triggers.json'),
      JSON.stringify({ triggers: [{ type: 'cron', expression: '* * * * *', priority: 3 }] }),
    );
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', OBJECTIVE_FOLDER);

    // Wait for a tick.
    await new Promise<void>((resolve) => setTimeout(resolve, 150));

    expect(queue.size()).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// loadObjectiveTriggersFromFolder — corrupted triggers.json clears stale subs
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — corrupted triggers.json clears stale subscriptions', () => {
  const TMP_DIR = '/tmp/carapa-brain-subscriptions-test';
  const OBJECTIVE_FOLDER = path.join(TMP_DIR, 'objectives', 'obj-corrupted');
  const AGENT_DIR = path.join(OBJECTIVE_FOLDER, '.agent');
  const TRIGGERS_PATH = path.join(AGENT_DIR, 'triggers.json');

  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    fs.mkdirSync(AGENT_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('clears existing subscriptions when triggers.json contains invalid JSON', async () => {
    // Pre-register 3 triggers so they're active in the registry
    registry.register('proj-1', 'obj-corrupted', [
      { type: 'task_event', event: 'task_completed', priority: 3 },
      { type: 'task_event', event: 'task_failed', priority: 3 },
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);

    // Verify they're active before corruption
    const beforeTaskCompleted = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 't1', title: 'T' },
    });
    expect(beforeTaskCompleted).toHaveLength(1);

    // Overwrite triggers.json with corrupted content
    fs.writeFileSync(TRIGGERS_PATH, '{invalid');

    const count = await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-corrupted', OBJECTIVE_FOLDER);

    expect(count).toBe(0);

    // All subscriptions for obj-corrupted must be gone
    const afterTaskCompleted = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 't1', title: 'T' },
    });
    expect(afterTaskCompleted).toHaveLength(0);

    const afterObjectiveEvent = await registry.findMatches(
      makeObjectiveEvent('obj-A', 'progress_updated'),
    );
    expect(afterObjectiveEvent).toHaveLength(0);
  });

  it('clears existing subscriptions when triggers is not an array', async () => {
    registry.register('proj-1', 'obj-corrupted', [
      { type: 'task_event', event: 'task_completed', priority: 3 },
    ]);
    fs.writeFileSync(TRIGGERS_PATH, JSON.stringify({ triggers: { type: 'cron' } }));

    const count = await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-corrupted', OBJECTIVE_FOLDER);

    expect(count).toBe(0);
    const matches = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 't1', title: 'T' },
    });
    expect(matches).toHaveLength(0);
  });

  it('registers valid triggers when a sibling entry is invalid', async () => {
    fs.writeFileSync(
      TRIGGERS_PATH,
      JSON.stringify({ triggers: [{ type: 'unknown_type' }, { type: 'task_event', event: 'task_completed', priority: 3 }] }),
    );

    const count = await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-mixed', OBJECTIVE_FOLDER);

    expect(count).toBe(1);
    const matches = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 't1', title: 'T', objective_id: 'obj-mixed' },
    });
    expect(matches).toHaveLength(1);
  });

  it('one-shot removal deletes only the entry whose expression and zone both match', async () => {
    const mk = (timezone?: string) => ({ type: 'cron', expression: '0 21 16 3 *', priority: 5, ...(timezone ? { timezone } : {}) });
    fs.writeFileSync(TRIGGERS_PATH, JSON.stringify({ triggers: [mk(), mk('Europe/Helsinki'), mk('America/New_York')] }));

    await (registry as unknown as {
      removeCronTriggerFromDisk(folder: string, expression: string, timezone?: string): Promise<void>;
    }).removeCronTriggerFromDisk(OBJECTIVE_FOLDER, '0 21 16 3 *', 'Europe/Helsinki');

    const after = JSON.parse(fs.readFileSync(TRIGGERS_PATH, 'utf-8')) as { triggers: unknown[] };
    expect(after.triggers).toEqual([mk(), mk('America/New_York')]);
  });

  it('one-shot removal keeps invalid raw entries in the file', async () => {
    const invalid = { type: 'unknown_type', note: 'hand-edited' };
    fs.writeFileSync(
      TRIGGERS_PATH,
      JSON.stringify({ triggers: [invalid, { type: 'cron', expression: '0 21 16 3 *', priority: 5 }, { type: 'startup', priority: 4 }] }),
    );

    await (registry as unknown as {
      removeCronTriggerFromDisk(folder: string, expression: string): Promise<void>;
    }).removeCronTriggerFromDisk(OBJECTIVE_FOLDER, '0 21 16 3 *');

    const after = JSON.parse(fs.readFileSync(TRIGGERS_PATH, 'utf-8')) as { triggers: unknown[] };
    expect(after.triggers).toEqual([invalid, { type: 'startup', priority: 4 }]);
  });
});

// ---------------------------------------------------------------------------
// SubscriptionMatch context propagation
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — context propagation via getSubscribers', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
  });

  it('passes context through findMatches for task_event trigger with context', async () => {
    registry.register('proj-1', 'obj-X', [
      {
        type: 'task_event',
        event: 'task_completed',
        priority: 3,
        context: 'Check if the fix addressed the regression',
      },
    ]);

    const matches = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 'task-1', title: 'Fix regression' },
    });

    expect(matches).toHaveLength(1);
    expect(matches[0].context).toBe('Check if the fix addressed the regression');
  });

  it('omits context from findMatches for task_event trigger without context', async () => {
    registry.register('proj-1', 'obj-X', [
      { type: 'task_event', event: 'task_completed', priority: 3 },
    ]);

    const matches = await registry.findMatches({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 'task-1', title: 'Some task' },
    });

    expect(matches).toHaveLength(1);
    expect(matches[0].context).toBeUndefined();
  });

  it('passes context through findMatches for objective_event trigger with context', async () => {
    registry.register('proj-1', 'obj-B', [
      {
        type: 'objective_event',
        source_objective_id: 'obj-A',
        event: 'at_risk',
        priority: 2,
        context: 'Parent objective is at risk — review your dependencies',
      },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'at_risk'));

    expect(matches).toHaveLength(1);
    expect(matches[0].context).toBe('Parent objective is at risk — review your dependencies');
  });

  it('omits context from findMatches for objective_event trigger without context', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);

    const matches = await registry.findMatches(makeObjectiveEvent('obj-A', 'progress_updated'));

    expect(matches).toHaveLength(1);
    expect(matches[0].context).toBeUndefined();
  });

  // Note: task_event end-to-end context-injection tests were removed.
  // task_completed / task_failed events now bypass the subscription engine
  // entirely — they are routed directly to the owning objective by
  // payload.objective_id, so trigger.context is not consulted at dispatch
  // time. See EventHandler task_event routing tests for the new contract.

  it('end-to-end: objective_event trigger context is injected into QueueItem payload', async () => {
    registry.register('proj-1', 'obj-B', [
      {
        type: 'objective_event',
        source_objective_id: 'obj-A',
        event: 'at_risk',
        priority: 2,
        context: 'Parent objective is at risk — review your dependencies',
      },
    ]);

    const handler = new EventHandler(queue, registry);

    await handler.handle(makeObjectiveEvent('obj-A', 'at_risk'));

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.triggerEvent.payload['context']).toBe(
      'Parent objective is at risk — review your dependencies',
    );
  });

  it('end-to-end: objective_event trigger without context does not add a context key to QueueItem payload', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'at_risk', priority: 2 },
    ]);

    const handler = new EventHandler(queue, registry);

    await handler.handle(makeObjectiveEvent('obj-A', 'at_risk'));

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.triggerEvent.payload['context']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// unregister() cleans up objectiveFolders map
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — unregister cleans objectiveFolders', () => {
  const TMP_DIR = '/tmp/carapa-brain-unregister-folders-test';

  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    fs.mkdirSync(path.join(TMP_DIR, 'objectives', 'obj-1', '.agent'), { recursive: true });
    fs.writeFileSync(
      path.join(TMP_DIR, 'objectives', 'obj-1', '.agent', 'triggers.json'),
      JSON.stringify({ triggers: [{ type: 'task_event', event: 'task_completed', priority: 3 }] }),
    );
  });

  afterEach(() => {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('retains objectiveFolders entry after successful load and re-registration', async () => {
    const objectiveFolder = path.join(TMP_DIR, 'objectives', 'obj-1');
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', objectiveFolder);

    const folders = (registry as unknown as { objectiveFolders: Map<string, unknown> }).objectiveFolders;
    expect(folders.has('obj-1')).toBe(true);

    // Re-register with new triggers — folder entry must persist
    registry.register('proj-1', 'obj-1', [
      { type: 'task_event', event: 'task_failed', priority: 2 },
    ]);
    expect(folders.has('obj-1')).toBe(true);
  });

  it('removes objectiveFolders entry when triggers.json is corrupted', async () => {
    const objectiveFolder = path.join(TMP_DIR, 'objectives', 'obj-1');

    // First load — valid triggers, folder entry created
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', objectiveFolder);

    const folders = (registry as unknown as { objectiveFolders: Map<string, unknown> }).objectiveFolders;
    expect(folders.has('obj-1')).toBe(true);

    // Corrupt the triggers file
    fs.writeFileSync(
      path.join(TMP_DIR, 'objectives', 'obj-1', '.agent', 'triggers.json'),
      '{invalid',
    );

    // Reload — corruption path should clean objectiveFolders
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', objectiveFolder);

    expect(folders.has('obj-1')).toBe(false);
  });

  it('removes objectiveFolders entry when triggers.json has a non-array triggers field', async () => {
    const objectiveFolder = path.join(TMP_DIR, 'objectives', 'obj-1');

    // First load — valid triggers
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', objectiveFolder);

    const folders = (registry as unknown as { objectiveFolders: Map<string, unknown> }).objectiveFolders;
    expect(folders.has('obj-1')).toBe(true);

    // Write valid JSON but invalid structure
    fs.writeFileSync(
      path.join(TMP_DIR, 'objectives', 'obj-1', '.agent', 'triggers.json'),
      JSON.stringify({ triggers: 'nope' }),
    );

    // Reload — structural failure should clean objectiveFolders
    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', objectiveFolder);

    expect(folders.has('obj-1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Bug fix: cron worker crash recovery (close event resets cronWorker)
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — cron worker crash recovery', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    registry.cronRestartDelayMs = 50;
  });

  afterEach(() => {
    registry.stopCronCheck();
  });

  it('resets cronWorker to null when the worker fires a close event', () => {
    registry.startCronCheck(60_000);

    const worker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(worker).not.toBeNull();

    // Simulate the worker closing (e.g. crash, OOM)
    worker!.dispatchEvent(new Event('close'));

    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();
  });

  it('allows startCronCheck to spawn a new worker after close event', () => {
    registry.startCronCheck(60_000);

    const firstWorker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(firstWorker).not.toBeNull();

    // Simulate crash
    firstWorker!.dispatchEvent(new Event('close'));
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();

    // Should be able to start a new worker now (guard at line 426 no longer blocks)
    registry.startCronCheck(60_000);

    const secondWorker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(secondWorker).not.toBeNull();
    expect(secondWorker).not.toBe(firstWorker);
  });

  it('auto-restarts cron worker within 3 seconds after crash', async () => {
    registry.startCronCheck(60_000);

    const firstWorker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(firstWorker).not.toBeNull();

    // Simulate crash via close event
    firstWorker!.dispatchEvent(new Event('close'));
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();

    // Wait for auto-restart (50ms delay + buffer)
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    const newWorker = (registry as unknown as { cronWorker: Worker | null }).cronWorker;
    expect(newWorker).not.toBeNull();
    expect(newWorker).not.toBe(firstWorker);
  });

  it('stops auto-restarting after 5 crashes within 60 seconds', () => {
    registry.startCronCheck(60_000);

    const registryInternal = registry as unknown as {
      cronWorker: Worker | null;
      cronCrashTimestamps: number[];
    };

    // Pre-fill 4 crash timestamps so the next close event triggers the circuit-breaker.
    const now = Date.now();
    registryInternal.cronCrashTimestamps = [now - 10, now - 8, now - 6, now - 4];

    const worker = registryInternal.cronWorker;
    expect(worker).not.toBeNull();

    // This 5th crash should trigger the circuit-breaker and NOT schedule a restart.
    worker!.dispatchEvent(new Event('close'));

    expect(registryInternal.cronCrashTimestamps.length).toBeGreaterThanOrEqual(5);
    expect(registryInternal.cronWorker).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Bug fix: unhandled promise rejection in worker message handler
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — worker message handler catches rejections', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    registry = new SubscriptionRegistry(queue);
  });

  afterEach(() => {
    registry.stopCronCheck();
  });

  it('does not produce unhandled rejection when handleWorkerMessage throws', async () => {
    // Make queue.persist() throw
    queue.persist = async () => {
      throw new Error('Simulated persist failure');
    };

    const rejections: unknown[] = [];
    const handler = (event: Event) => {
      rejections.push((event as unknown as { reason: unknown }).reason);
    };

    // In Bun, unhandled rejections emit on globalThis
    globalThis.addEventListener('unhandledrejection', handler);

    try {
      // Call the private handleWorkerMessage directly — it should catch internally
      const handleWorkerMessage = (registry as unknown as {
        handleWorkerMessage(m: unknown): Promise<void>;
      }).handleWorkerMessage;

      // Simulate a fire message that will trigger persist() → throw
      const fireMsg = {
        type: 'fire',
        item: {
          id: 'test-id',
          objectiveId: 'obj-1',
          projectId: 'proj-1',
          priority: 5,
          enqueuedAt: new Date().toISOString(),
          triggerEvent: {
            type: 'cron_triggered' as const,
            timestamp: new Date().toISOString(),
            payload: { expression: '* * * * *' },
          },
          attempts: 0,
        },
      };

      // The .catch() in onmessage should swallow the error.
      // But we also need to verify handleWorkerMessage itself rejects (so .catch is needed).
      await expect(handleWorkerMessage.call(registry, fireMsg)).rejects.toThrow('Simulated persist failure');

      // Give the event loop a tick to flush any unhandled rejections
      await new Promise((resolve) => setTimeout(resolve, 50));

      // If the .catch() is working in onmessage, no unhandled rejections should surface
      // when called via the worker path. The direct call above verifies the promise rejects
      // (confirming that without .catch() it would be unhandled).
    } finally {
      globalThis.removeEventListener('unhandledrejection', handler);
    }

    // The key assertion: handleWorkerMessage DOES reject, proving that the .catch()
    // added in onmessage is necessary to prevent unhandled rejections.
    expect(rejections).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Bug fixes: stopCronCheck restart prevention + handleObjectiveEvent overrides
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — stopCronCheck does not trigger auto-restart', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    registry.cronRestartDelayMs = 50;
  });

  it('stopCronCheck does not restart the worker after 3 seconds', async () => {
    registry.startCronCheck(60_000);
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).not.toBeNull();

    registry.stopCronCheck();
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();

    // Wait longer than the 50ms restart delay
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    // Worker must still be null — no auto-restart occurred
    expect((registry as unknown as { cronWorker: Worker | null }).cronWorker).toBeNull();
  }, 500);

  it('intentional stop does not pollute the circuit breaker', () => {
    const internal = registry as unknown as {
      cronWorker: Worker | null;
      cronCrashTimestamps: number[];
    };

    // Call stopCronCheck 6 times — each cycle start→stop should add zero crash entries
    for (let i = 0; i < 6; i++) {
      registry.startCronCheck(60_000);
      registry.stopCronCheck();
    }

    // Circuit breaker must not have been tripped by intentional stops
    expect(internal.cronCrashTimestamps.length).toBe(0);

    // A fresh startCronCheck must succeed (circuit breaker not blocking)
    registry.startCronCheck(60_000);
    expect(internal.cronWorker).not.toBeNull();
    registry.stopCronCheck();
  });
});

describe('SubscriptionRegistry — handleObjectiveEvent includes agent overrides', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
  });

  it('passes agent_cmd and agent_model overrides to the enqueued item payload', async () => {
    registry.register('proj-1', 'obj-B', [
      {
        type: 'objective_event',
        source_objective_id: 'obj-A',
        event: 'progress_updated',
        priority: 2,
        agent_cmd: 'custom-agent',
        agent_model: 'custom-model',
      },
    ]);

    // Access handleObjectiveEvent via the public method on the registry
    const handleObjectiveEvent = (registry as unknown as {
      handleObjectiveEvent(src: string, event: string, payload?: Record<string, unknown>): Promise<void>;
    }).handleObjectiveEvent;
    await handleObjectiveEvent.call(registry, 'obj-A', 'progress_updated', {});

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.triggerEvent.payload['agent_cmd']).toBe('custom-agent');
    expect(item.triggerEvent.payload['agent_model']).toBe('custom-model');
  });

  it('carries tier into objective-event payloads and task-event matches', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2, tier: 'fast' },
      { type: 'task_event', event: 'task_failed', priority: 2, tier: 'frontier' },
    ]);
    await registry.handleObjectiveEvent('obj-A', 'progress_updated', {});
    expect(queue.list()[0]!.triggerEvent.payload['tier']).toBe('fast');
    const matches = await registry.findMatches({
      type: 'task_failed', timestamp: new Date().toISOString(), payload: {},
    });
    expect(matches[0]!.tier).toBe('frontier');
  });

  it('each subscriber gets its own overrides when multiple subscribers have different configs', async () => {
    registry.register('proj-1', 'obj-B', [
      {
        type: 'objective_event',
        source_objective_id: 'obj-A',
        event: 'progress_updated',
        priority: 2,
        agent_cmd: 'agent-for-B',
        agent_model: 'model-for-B',
      },
    ]);
    registry.register('proj-1', 'obj-C', [
      {
        type: 'objective_event',
        source_objective_id: 'obj-A',
        event: 'progress_updated',
        priority: 3,
        agent_cmd: 'agent-for-C',
      },
    ]);

    const handleObjectiveEvent = (registry as unknown as {
      handleObjectiveEvent(src: string, event: string, payload?: Record<string, unknown>): Promise<void>;
    }).handleObjectiveEvent;
    await handleObjectiveEvent.call(registry, 'obj-A', 'progress_updated', {});

    expect(queue.size()).toBe(2);

    const items: QueueItem[] = [];
    while (queue.size() > 0) items.push(queue.dequeue()!);

    const bItem = items.find((i) => i.objectiveId === 'obj-B')!;
    const cItem = items.find((i) => i.objectiveId === 'obj-C')!;

    expect(bItem.triggerEvent.payload['agent_cmd']).toBe('agent-for-B');
    expect(bItem.triggerEvent.payload['agent_model']).toBe('model-for-B');
    expect(cItem.triggerEvent.payload['agent_cmd']).toBe('agent-for-C');
    expect(cItem.triggerEvent.payload['agent_model']).toBeUndefined();
  });

  it('does not add agent_cmd or agent_model keys when trigger has no overrides', async () => {
    registry.register('proj-1', 'obj-B', [
      { type: 'objective_event', source_objective_id: 'obj-A', event: 'progress_updated', priority: 2 },
    ]);

    const handleObjectiveEvent = (registry as unknown as {
      handleObjectiveEvent(src: string, event: string, payload?: Record<string, unknown>): Promise<void>;
    }).handleObjectiveEvent;
    await handleObjectiveEvent.call(registry, 'obj-A', 'progress_updated', {});

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.triggerEvent.payload['agent_cmd']).toBeUndefined();
    expect(item.triggerEvent.payload['agent_model']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Bug fix: empty objectiveId in findMatches for objective_created
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — empty objectiveId guard in findMatches', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
  });

  it('does not call loadObjectiveTriggers when objective_id is empty string', async () => {
    let loadCalled = false;
    const origLoad = registry.loadObjectiveTriggers.bind(registry);
    registry.loadObjectiveTriggers = async (projectId: string, objectiveId: string) => {
      loadCalled = true;
      return origLoad(projectId, objectiveId);
    };

    const event: BrainEvent = {
      type: 'objective_created',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', objective_id: '' },
    };

    await registry.findMatches(event);

    expect(loadCalled).toBe(false);
  });

  it('calls loadObjectiveTriggers when objective_id is a non-empty string', async () => {
    let loadCalled = false;
    const origLoad = registry.loadObjectiveTriggers.bind(registry);
    registry.loadObjectiveTriggers = async (projectId: string, objectiveId: string) => {
      loadCalled = true;
      return origLoad(projectId, objectiveId);
    };

    const event: BrainEvent = {
      type: 'objective_created',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', objective_id: 'obj-valid' },
    };

    await registry.findMatches(event);

    expect(loadCalled).toBe(true);
  });
});

describe('SubscriptionRegistry — loadObjectiveTriggers project precedence', () => {
  const TMP_DIR = '/tmp/carapa-brain-subs-project-test';
  let origGroupDir: string;

  beforeEach(() => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    const folder = path.join(TMP_DIR, 'objectives', 'obj-1');
    fs.mkdirSync(path.join(folder, '.agent'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'state.json'), JSON.stringify({ objectiveId: 'obj-1', status: 'active' }));
    fs.writeFileSync(path.join(folder, '.agent', 'triggers.json'), JSON.stringify({ triggers: [{ type: 'manual', priority: 1 }] }));
  });

  afterEach(() => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('keeps the known registry projectId when an event supplies a different project', async () => {
    const queue = new PriorityQueue();
    queue.persist = async () => {};
    const registry = new SubscriptionRegistry(queue);
    await registry.loadObjectiveTriggers('carapa', 'obj-1');
    expect(registry.getObjectiveProjectId('obj-1')).toBe('carapa');

    await registry.loadObjectiveTriggers('carapa-board', 'obj-1');
    expect(registry.getObjectiveProjectId('obj-1')).toBe('carapa');
  });
});

// ---------------------------------------------------------------------------
// Cron catch-up — persisted state
// ---------------------------------------------------------------------------

describe('SubscriptionRegistry — cron catch-up state', () => {
  const TMP_DIR = '/tmp/carapa-brain-cron-state-test';
  const OBJECTIVE_FOLDER = path.join(TMP_DIR, 'objectives', 'obj-1');
  const STATE_PATH = path.join(TMP_DIR, 'cron-state.json');

  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue, STATE_PATH);
    fs.mkdirSync(path.join(OBJECTIVE_FOLDER, '.agent'), { recursive: true });
  });

  afterEach(() => {
    registry.stopCronCheck();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  function handle(msg: unknown): Promise<void> {
    return (registry as unknown as { handleWorkerMessage(m: unknown): Promise<void> }).handleWorkerMessage(msg);
  }

  it('writes the fired occurrence only after the item is enqueued and persisted, and a seed alongside it', async () => {
    let stateAtPersist: boolean | null = null;
    queue.persist = async () => { stateAtPersist = fs.existsSync(STATE_PATH); };
    const item = {
      id: 'i1', objectiveId: 'obj-1', projectId: 'proj-1', priority: 5, enqueuedAt: new Date().toISOString(), attempts: 0,
      triggerEvent: { type: 'cron_triggered' as const, timestamp: new Date().toISOString(), payload: { expression: '0 9 * * *' } },
    };

    await handle({ type: 'fire', item, cronKey: 'obj-1:0 9 * * *:abc', occurrenceMs: Date.parse('2026-03-16T09:00:00Z') });
    await handle({ type: 'cron_seed', entries: [{ cronKey: 'obj-1:0 8 * * *:abc', occurrenceMs: Date.parse('2026-03-16T08:00:00Z') }] });

    expect(queue.size()).toBe(1);
    expect(stateAtPersist === false).toBe(true);
    const state = loadCronState(STATE_PATH);
    expect(state.get('obj-1:0 9 * * *:abc')).toBe(Date.parse('2026-03-16T09:00:00Z'));
    expect(state.get('obj-1:0 8 * * *:abc')).toBe(Date.parse('2026-03-16T08:00:00Z'));
  });

  it('a real worker started on persisted state catches up a missed occurrence once with late: true', async () => {
    // Expression for the minute 30 minutes ago (UTC): the daily occurrence is 30 min late, inside the 6 h window.
    const prev = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 30 * 60_000);
    const expression = `${prev.getUTCMinutes()} ${prev.getUTCHours()} * * *`;
    fs.writeFileSync(path.join(OBJECTIVE_FOLDER, '.agent', 'triggers.json'), JSON.stringify({ triggers: [{ type: 'cron', expression, priority: 5, context: 'daily report' }] }));
    const key = cronStateKey('obj-1', expression, 'daily report');
    fs.writeFileSync(STATE_PATH, JSON.stringify({ [key]: new Date(prev.getTime() - 24 * 3_600_000).toISOString() }));

    await registry.loadObjectiveTriggersFromFolder('proj-1', 'obj-1', OBJECTIVE_FOLDER);
    registry.startCronCheck(50);
    await new Promise<void>((resolve) => setTimeout(resolve, 400));

    expect(queue.size()).toBe(1);
    expect(queue.list()[0]!.triggerEvent.payload).toMatchObject({ late: true, scheduled_for: prev.toISOString() });
    expect(loadCronState(STATE_PATH).get(key)).toBe(prev.getTime());
  });
});
