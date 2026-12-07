import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventHandler } from './event-handler';
import { PriorityQueue } from './queue';
import { config } from './config';
import type { BrainEvent, SubscriptionMatch, SubscriptionService } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(type: BrainEvent['type'] = 'objective_message'): BrainEvent {
  return {
    type,
    timestamp: new Date().toISOString(),
    payload: { project_id: 'proj-1', task_id: 'task-42' },
  };
}

function stubSubscriptions(matches: SubscriptionMatch[]): SubscriptionService {
  return {
    findMatches: async (_event) => matches,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('EventHandler', () => {
  const GROUP_TMP = '/tmp/carapa-brain-event-handler-test';
  let queue: PriorityQueue;
  let origGroupDir: string;

  beforeEach(async () => {
    queue = new PriorityQueue();
    // Suppress actual disk writes during tests.
    queue.persist = async () => {};
    // Self-reminders resolve the objective folder under GROUP_DIR; a missing folder drops them.
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = GROUP_TMP;
    await rm(GROUP_TMP, { recursive: true, force: true });
    for (const id of ['obj-123', 'obj-nb', 'obj-ch']) {
      await mkdir(join(GROUP_TMP, 'objectives', id), { recursive: true });
    }
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(GROUP_TMP, { recursive: true, force: true });
  });

  it('does nothing when there are no subscription matches', async () => {
    const handler = new EventHandler(queue, stubSubscriptions([]));
    await handler.handle(makeEvent());
    expect(queue.size()).toBe(0);
  });

  it('reports when an objective event has no subscribers', async () => {
    const handler = new EventHandler(queue, stubSubscriptions([]));

    const result = await handler.handle(makeEvent('objective_event'));

    expect(result).toEqual({ status: 'unmatched', targetObjectiveIds: [] });
    expect(queue.size()).toBe(0);
  });

  it('reports the objectives that received an objective event', async () => {
    const matches: SubscriptionMatch[] = [
      { objectiveId: 'obj-1', projectId: 'proj-1', priority: 2 },
      { objectiveId: 'obj-2', projectId: 'proj-1', priority: 3 },
    ];
    const handler = new EventHandler(queue, stubSubscriptions(matches));

    const result = await handler.handle(makeEvent('objective_event'));

    expect(result).toEqual({
      status: 'enqueued',
      targetObjectiveIds: ['obj-1', 'obj-2'],
    });
  });

  it('reports a failed objective event subscription lookup', async () => {
    const handler = new EventHandler(queue, {
      findMatches: async () => {
        throw new Error('registry unavailable');
      },
    });

    const result = await handler.handle(makeEvent('objective_event'));

    expect(result).toEqual({ status: 'failed', targetObjectiveIds: [] });
  });

  it('enqueues a matched objective', async () => {
    const match: SubscriptionMatch = { objectiveId: 'obj-1', projectId: 'proj-1', priority: 3 };
    const handler = new EventHandler(queue, stubSubscriptions([match]));

    await handler.handle(makeEvent());

    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.objectiveId).toBe('obj-1');
    expect(item.projectId).toBe('proj-1');
    expect(item.priority).toBe(3);
    expect(item.attempts).toBe(0);
  });

  it('enqueues multiple matched objectives', async () => {
    const matches: SubscriptionMatch[] = [
      { objectiveId: 'obj-1', projectId: 'proj-1', priority: 2 },
      { objectiveId: 'obj-2', projectId: 'proj-1', priority: 5 },
    ];
    const handler = new EventHandler(queue, stubSubscriptions(matches));

    await handler.handle(makeEvent());

    expect(queue.size()).toBe(2);
    // Highest priority (lowest number) first
    expect(queue.dequeue()!.objectiveId).toBe('obj-1');
    expect(queue.dequeue()!.objectiveId).toBe('obj-2');
  });

  it('attaches the trigger event to each queued item', async () => {
    const event = makeEvent('objective_message');
    const match: SubscriptionMatch = { objectiveId: 'obj-1', projectId: 'proj-1', priority: 1 };
    const handler = new EventHandler(queue, stubSubscriptions([match]));

    await handler.handle(event);

    const item = queue.list()[0]!;
    expect(item.triggerEvent.type).toBe('objective_message');
    expect(item.triggerEvent.timestamp).toBe(event.timestamp);
  });

  it('deduplicates via queue: upgrades priority for repeated events', async () => {
    const handler = new EventHandler(
      queue,
      stubSubscriptions([{ objectiveId: 'obj-1', projectId: 'proj-1', priority: 5 }]),
    );
    await handler.handle(makeEvent());

    // Second event with higher priority
    const handler2 = new EventHandler(
      queue,
      stubSubscriptions([{ objectiveId: 'obj-1', projectId: 'proj-1', priority: 1 }]),
    );
    await handler2.handle(makeEvent('webhook_received'));

    expect(queue.size()).toBe(1);
    expect(queue.list()[0]!.priority).toBe(1);
  });

  it('persists the queue after enqueueing matches', async () => {
    let persistCalled = false;
    queue.persist = async () => { persistCalled = true; };

    const match: SubscriptionMatch = { objectiveId: 'obj-1', projectId: 'proj-1', priority: 3 };
    const handler = new EventHandler(queue, stubSubscriptions([match]));

    await handler.handle(makeEvent());

    expect(persistCalled).toBe(true);
  });

  it('does NOT call persist when there are no matches', async () => {
    let persistCalled = false;
    queue.persist = async () => { persistCalled = true; };

    const handler = new EventHandler(queue, stubSubscriptions([]));
    await handler.handle(makeEvent());

    expect(persistCalled).toBe(false);
  });

  it('does not throw when subscription lookup fails', async () => {
    const failingSubscriptions: SubscriptionService = {
      findMatches: async () => { throw new Error('DB is down'); },
    };
    const handler = new EventHandler(queue, failingSubscriptions);

    // Should resolve (not reject) and leave queue empty
    await expect(handler.handle(makeEvent())).resolves.toBeUndefined();
    expect(queue.size()).toBe(0);
  });

  it('treats objective_id: "" as missing — does not enqueue self_reminder', async () => {
    const handler = new EventHandler(queue, stubSubscriptions([]));
    const event: BrainEvent = {
      type: 'self_reminder',
      timestamp: new Date().toISOString(),
      payload: { objective_id: '', project_id: 'proj-1' },
    };
    await handler.handle(event);
    expect(queue.size()).toBe(0);
  });

  it('routes self_reminder with valid objective_id: "obj-123" normally', async () => {
    const handler = new EventHandler(queue, stubSubscriptions([]));
    const event: BrainEvent = {
      type: 'self_reminder',
      timestamp: new Date().toISOString(),
      payload: { objective_id: 'obj-123', project_id: 'proj-1', priority: 3 },
    };
    await handler.handle(event);
    expect(queue.size()).toBe(1);
    const item = queue.list()[0]!;
    expect(item.objectiveId).toBe('obj-123');
    expect(item.projectId).toBe('proj-1');
    expect(item.priority).toBe(3);
  });

  it('drops a self_reminder whose objective folder is missing and creates nothing', async () => {
    const handler = new EventHandler(queue, stubSubscriptions([]));
    await handler.handle({
      type: 'self_reminder',
      timestamp: new Date().toISOString(),
      payload: { objective_id: 'obj-deleted', project_id: 'proj-1', content: 'x' },
    });
    expect(queue.size()).toBe(0);
    expect(existsSync(join(GROUP_TMP, 'objectives', 'obj-deleted'))).toBe(false);
  });

  describe('self_reminder not_before', () => {
    const remind = (notBefore: unknown): BrainEvent => ({
      type: 'self_reminder',
      timestamp: new Date().toISOString(),
      payload: { objective_id: 'obj-nb', project_id: 'proj-1', content: 'x', ...(notBefore === undefined ? {} : { not_before: notBefore }) },
    });

    it('sets notBefore for a future not_before', async () => {
      const handler = new EventHandler(queue, stubSubscriptions([]));
      const at = new Date(Date.now() + 20 * 60_000).toISOString();
      await handler.handle(remind(at));
      expect(queue.size()).toBe(1);
      expect(queue.list()[0]!.notBefore).toBe(at);
    });

    it('runs immediately for a past not_before', async () => {
      const handler = new EventHandler(queue, stubSubscriptions([]));
      await handler.handle(remind(new Date(Date.now() - 60_000).toISOString()));
      expect(queue.size()).toBe(1);
      expect(queue.list()[0]!.notBefore).toBeUndefined();
    });

    it('does not enqueue unparseable or >7d not_before', async () => {
      const handler = new EventHandler(queue, stubSubscriptions([]));
      await handler.handle(remind('not-a-date'));
      await handler.handle(remind(new Date(Date.now() + 8 * 86_400_000).toISOString()));
      expect(queue.size()).toBe(0);
    });
  });

  describe('self_reminder chain', () => {
    const remind = (chain: unknown): BrainEvent => ({
      type: 'self_reminder',
      timestamp: new Date().toISOString(),
      payload: { objective_id: 'obj-ch', project_id: 'proj-1', content: 'x', chain },
    });

    it('discards a non-string or invalid chain', async () => {
      const handler = new EventHandler(queue, stubSubscriptions([]));
      await handler.handle(remind(42));
      await handler.handle(remind('a b'));
      expect(queue.size()).toBe(0);
    });

    it('enqueues a valid chain unchanged', async () => {
      const handler = new EventHandler(queue, stubSubscriptions([]));
      await handler.handle(remind('drive-continue'));
      expect(queue.size()).toBe(1);
      expect(queue.list()[0]!.triggerEvent.payload['chain']).toBe('drive-continue');
    });
  });

  it('reloads triggers for the affected objective when objective_updated is received', async () => {
    const reloaded: Array<{ projectId: string; objectiveId: string }> = [];
    const subscriptionsWithReload: SubscriptionService & {
      loadObjectiveTriggers: (projectId: string, objectiveId: string) => Promise<number>;
    } = {
      findMatches: async () => [],
      loadObjectiveTriggers: async (projectId, objectiveId) => {
        reloaded.push({ projectId, objectiveId });
        return 2;
      },
    };

    const handler = new EventHandler(queue, subscriptionsWithReload);
    const event: BrainEvent = {
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', objective_id: 'obj-upd', changes: { status: 'active' } },
    };
    await handler.handle(event);

    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toEqual({ projectId: 'proj-1', objectiveId: 'obj-upd' });
  });

  it('skips trigger reload on objective_updated when objective_id is missing', async () => {
    const reloaded: Array<unknown> = [];
    const subscriptionsWithReload: SubscriptionService & {
      loadObjectiveTriggers: (projectId: string, objectiveId: string) => Promise<number>;
    } = {
      findMatches: async () => [],
      loadObjectiveTriggers: async (projectId, objectiveId) => {
        reloaded.push({ projectId, objectiveId });
        return 0;
      },
    };

    const handler = new EventHandler(queue, subscriptionsWithReload);
    const event: BrainEvent = {
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1' }, // no objective_id
    };
    await handler.handle(event);

    expect(reloaded).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// task_completed / task_failed routing by objective_id
// ---------------------------------------------------------------------------

describe('EventHandler task_event routing by objective_id', () => {
  const TMP_DIR = '/tmp/carapa-brain-task-route-test';
  let origGroupDir: string;

  beforeEach(async () => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    await rm(TMP_DIR, { recursive: true, force: true });
    await mkdir(TMP_DIR, { recursive: true });
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(TMP_DIR, { recursive: true, force: true });
  });

  /** Create a task_completed event with optional objective_id. */
  function makeTaskCompletedEvent(overrides: Partial<BrainEvent['payload']> = {}): BrainEvent {
    return {
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 'task-42', objective_id: undefined, ...overrides },
    };
  }

  /** Create a task_failed event with optional objective_id. */
  function makeTaskFailedEvent(overrides: Partial<BrainEvent['payload']> = {}): BrainEvent {
    return {
      type: 'task_failed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', task_id: 'task-42', objective_id: undefined, ...overrides },
    };
  }

  function makeTaskQuestionEvent(overrides: Partial<BrainEvent['payload']> = {}): BrainEvent {
    return {
      type: 'task_question',
      timestamp: new Date().toISOString(),
      payload: {
        project_id: 'proj-1',
        task_id: 'task-42',
        objective_id: undefined,
        status: 'question',
        source: 'agent_update',
        ...overrides,
      },
    };
  }

  /** Set up an active objective folder with getObjectiveFolder stub. */
  async function setupActiveObjective(
    objectiveId: string,
    projectId: string = 'proj-1',
  ): Promise<{ folder: string; subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } }> {
    const folder = join(TMP_DIR, projectId, 'objectives', objectiveId);
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'state.json'),
      JSON.stringify({ objectiveId, projectId, status: 'active' }),
      'utf-8',
    );
    const subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === objectiveId ? folder : undefined),
    };
    return { folder, subs };
  }

  it('routes task_completed to the owning objective when objective_id is present', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-own' }));

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.objectiveId).toBe('obj-own');
    expect(item.projectId).toBe('proj-1');
  });

  describe('deploy notices', () => {
    const merged = { status: 'completed', merge_commit: 'abc123' };

    async function run(events: BrainEvent[]) {
      const { folder, subs } = await setupActiveObjective('obj-own');
      const q = new PriorityQueue();
      q.persist = async () => {};
      const handler = new EventHandler(q, subs);
      for (const e of events) {
        await handler.handle(e);
        if (e !== events[events.length - 1]) q.dequeue();
      }
      const lines = (await readFile(join(folder, 'outcomes.jsonl'), 'utf-8'))
        .split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return { q, lines };
    }
    const ev = (p: Partial<BrainEvent['payload']>, ts: string) => ({
      ...makeTaskCompletedEvent({ objective_id: 'obj-own', ...p }), timestamp: ts,
    });

    it('first completed event is enqueued', async () => {
      const { q, lines } = await run([ev(merged, '2026-10-12T10:00:00Z')]);
      expect(q.size()).toBe(1);
      expect(lines.filter((l) => l.kind === 'deployed')).toHaveLength(0);
    });

    it('deploy notice after merged result is not enqueued and logs deployed', async () => {
      const { q, lines } = await run([
        ev(merged, '2026-10-12T10:00:00Z'),
        ev({ status: 'deploy', merge_commit: 'abc123' }, '2026-10-12T11:00:00Z'),
      ]);
      expect(q.size()).toBe(0);
      const deployed = lines.filter((l) => l.kind === 'deployed');
      expect(deployed).toHaveLength(1);
      expect(deployed[0]).toMatchObject({ taskId: 'task-42', commit: 'abc123' });
    });

    it('deploy notice with a different commit is enqueued', async () => {
      const { q, lines } = await run([
        ev(merged, '2026-10-12T10:00:00Z'),
        ev({ status: 'deploy', merge_commit: 'zzz999' }, '2026-10-12T11:00:00Z'),
      ]);
      expect(q.size()).toBe(1);
      expect(lines.filter((l) => l.kind === 'deployed')).toHaveLength(0);
    });

    it('deploy event with no prior merge is enqueued', async () => {
      const { subs } = await setupActiveObjective('obj-own');
      const q = new PriorityQueue();
      q.persist = async () => {};
      await new EventHandler(q, subs).handle(ev({ status: 'deploy', merge_commit: 'abc123' }, '2026-10-12T11:00:00Z'));
      expect(q.size()).toBe(1);
    });
  });

  it('routes task_failed to the owning objective when objective_id is present', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskFailedEvent({ objective_id: 'obj-own' }));

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.objectiveId).toBe('obj-own');
  });

  it('routes task_question to the owning objective when objective_id is present', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskQuestionEvent({ objective_id: 'obj-own' }));

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.objectiveId).toBe('obj-own');
    expect(item.triggerEvent.type).toBe('task_question');
    expect(item.triggerEvent.payload.source).toBe('agent_update');
  });

  it('routes agent_answer only to payload.objective_id, drops untagged, ignores same-ask redelivery', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);
    const answer = (overrides: Partial<BrainEvent['payload']> = {}): BrainEvent => ({
      type: 'agent_answer',
      timestamp: '2026-11-04T10:00:00.000Z',
      payload: {
        project_id: 'proj-1',
        ask_id: 'ask-1',
        target_project_id: 'proj-2',
        conversation_id: 'conv-1',
        status: 'answered',
        answer: 'done',
        ...overrides,
      },
    });

    await handler.handle(answer());
    expect(q.size()).toBe(0);

    await handler.handle(answer({ objective_id: 'obj-own' }));
    await handler.handle(answer({ objective_id: 'obj-own' }));

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.objectiveId).toBe('obj-own');
    expect(item.triggerEvent.type).toBe('agent_answer');
    expect(item.triggerEvent.payload.ask_id).toBe('ask-1');
  });

  it('drops task_completed with no objective_id (untagged)', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskCompletedEvent());

    expect(q.size()).toBe(0);
  });

  it('drops task_failed with no objective_id (untagged)', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskFailedEvent());

    expect(q.size()).toBe(0);
  });

  it('drops task_question with no objective_id (untagged)', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskQuestionEvent());

    expect(q.size()).toBe(0);
  });

  it('drops task_completed when the owning objective is not active', async () => {
    const folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-paused');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'state.json'),
      JSON.stringify({ objectiveId: 'obj-paused', projectId: 'proj-1', status: 'paused' }),
      'utf-8',
    );
    const subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === 'obj-paused' ? folder : undefined),
    };
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-paused' }));

    expect(q.size()).toBe(0);
  });

  it('drops task_failed when the owning objective is not active', async () => {
    const folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-achieved');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'state.json'),
      JSON.stringify({ objectiveId: 'obj-achieved', projectId: 'proj-1', status: 'achieved' }),
      'utf-8',
    );
    const subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === 'obj-achieved' ? folder : undefined),
    };
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskFailedEvent({ objective_id: 'obj-achieved' }));

    expect(q.size()).toBe(0);
  });

  it('reports the task event delivery for task_question / task_failed (enqueued, duplicate, no_objective, objective_inactive)', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    const question = makeTaskQuestionEvent({ objective_id: 'obj-own' });
    expect(await handler.handle(question)).toEqual({ status: 'enqueued', objective_id: 'obj-own' });
    // A re-delivery is deduped but the event is still held by the queued item.
    expect(await handler.handle(question)).toEqual({ status: 'enqueued', objective_id: 'obj-own' });
    expect(q.size()).toBe(1);

    expect(await handler.handle(makeTaskFailedEvent())).toEqual({
      status: 'dropped',
      objective_id: '',
      reason: 'no_objective',
    });

    const folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-paused-delivery');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'state.json'),
      JSON.stringify({ objectiveId: 'obj-paused-delivery', projectId: 'proj-1', status: 'paused' }),
      'utf-8',
    );
    const pausedSubs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === 'obj-paused-delivery' ? folder : undefined),
    };
    expect(
      await new EventHandler(q, pausedSubs).handle(makeTaskQuestionEvent({ objective_id: 'obj-paused-delivery' })),
    ).toEqual({ status: 'dropped', objective_id: 'obj-paused-delivery', reason: 'objective_inactive' });

    // A redelivery of a dropped event is still reported as dropped, not as enqueued.
    const pausedHandler = new EventHandler(q, pausedSubs);
    const pausedQuestion = makeTaskQuestionEvent({ objective_id: 'obj-paused-delivery', task_id: 'task-redeliver' });
    const expected = { status: 'dropped' as const, objective_id: 'obj-paused-delivery', reason: 'objective_inactive' as const };
    expect(await pausedHandler.handle(pausedQuestion)).toEqual(expected);
    expect(await pausedHandler.handle(pausedQuestion)).toEqual(expected);
    expect(q.size()).toBe(1);

    // A concurrent redelivery (board retry while the first is still routing) awaits the real outcome.
    for (const make of [makeTaskQuestionEvent, makeTaskFailedEvent]) {
      const ev = make({ objective_id: 'obj-paused-delivery', task_id: `task-concurrent-${make.name}` });
      const concurrent = await Promise.all([pausedHandler.handle(ev), pausedHandler.handle(ev)]);
      expect(concurrent).toEqual([expected, expected]);
    }
    expect(q.size()).toBe(1);

    const activeEv = makeTaskQuestionEvent({ objective_id: 'obj-own', task_id: 'task-concurrent-active' });
    expect(await Promise.all([handler.handle(activeEv), handler.handle(activeEv)])).toEqual([
      { status: 'enqueued', objective_id: 'obj-own' },
      { status: 'enqueued', objective_id: 'obj-own' },
    ]);
  });

  it('returns no delivery for task_completed', async () => {
    const { subs } = await setupActiveObjective('obj-own');
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    expect(await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-own' }))).toBeUndefined();
    expect(await handler.handle(makeTaskCompletedEvent())).toBeUndefined();
  });

  it('drops task events for an objective whose folder is missing and creates no directory', async () => {
    const q = new PriorityQueue();
    q.persist = async () => {};
    const folder = join(TMP_DIR, 'objectives', 'obj-gone');
    // Registry still holds the folder of the deleted objective; the flat path is also absent.
    const subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === 'obj-gone' ? folder : undefined),
    };
    const handler = new EventHandler(q, subs);

    expect(await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-gone' }))).toBeUndefined();
    expect(await handler.handle(makeTaskFailedEvent({ objective_id: 'obj-gone' }))).toEqual({
      status: 'dropped',
      objective_id: 'obj-gone',
      reason: 'objective_missing',
    });
    expect(await handler.handle(makeTaskQuestionEvent({ objective_id: 'obj-gone' }))).toEqual({
      status: 'dropped',
      objective_id: 'obj-gone',
      reason: 'objective_missing',
    });

    expect(q.size()).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(TMP_DIR, 'proj-1'))).toBe(false);
  });

  it('proceeds when state.json is missing (objective may be initializing)', async () => {
    const folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-no-state');
    await mkdir(folder, { recursive: true });
    // No state.json
    const subs: SubscriptionService & { getObjectiveFolder: (id: string) => string | undefined } = {
      findMatches: async () => [],
      getObjectiveFolder: (id: string) => (id === 'obj-no-state' ? folder : undefined),
    };
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, subs);

    await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-no-state' }));

    expect(q.size()).toBe(1);
    expect(q.list()[0]!.objectiveId).toBe('obj-no-state');
  });

  it('falls back to project-scoped path when getObjectiveFolder is not implemented', async () => {
    const folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-fallback');
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'state.json'),
      JSON.stringify({ objectiveId: 'obj-fallback', projectId: 'proj-1', status: 'active' }),
      'utf-8',
    );
    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, { findMatches: async () => [] });

    await handler.handle(makeTaskCompletedEvent({ objective_id: 'obj-fallback' }));

    expect(q.size()).toBe(1);
    expect(q.list()[0]!.objectiveId).toBe('obj-fallback');
  });

  it('does not route non-task events through the task routing path', async () => {
    // objective_message should still go through the subscription engine.
    const q = new PriorityQueue();
    q.persist = async () => {};
    const subs: SubscriptionService = {
      findMatches: async () => [{ objectiveId: 'obj-msg', projectId: 'proj-1', priority: 2 }],
    };
    const handler = new EventHandler(q, subs);

    await handler.handle({
      type: 'objective_message',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'proj-1', objective_id: 'obj-msg', content: 'hello' },
    });

    expect(q.size()).toBe(1);
    expect(q.list()[0]!.objectiveId).toBe('obj-msg');
  });
});

// ---------------------------------------------------------------------------
// shared_knowledge project broadcast (Mode 2) — filesystem path tests
// ---------------------------------------------------------------------------

describe('EventHandler shared_knowledge project broadcast', () => {
  const TMP_DIR = '/tmp/carapa-brain-event-handler-sk-test';
  const PROJECT_ID = 'proj-sk-test';
  let origGroupDir: string;

  beforeEach(async () => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    await rm(TMP_DIR, { recursive: true, force: true });
    await mkdir(TMP_DIR, { recursive: true });
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(TMP_DIR, { recursive: true, force: true });
  });

  it('enqueues all active objectives in {GROUP_DIR}/objectives/ on project broadcast', async () => {
    const objectivesDir = join(TMP_DIR, 'objectives');
    const activeObjId = 'obj-active-1';
    const inactiveObjId = 'obj-inactive-1';

    // Create active objective
    await mkdir(join(objectivesDir, activeObjId), { recursive: true });
    await writeFile(join(objectivesDir, activeObjId, 'state.json'), JSON.stringify({ status: 'active' }), 'utf-8');

    // Create inactive objective (should be skipped)
    await mkdir(join(objectivesDir, inactiveObjId), { recursive: true });
    await writeFile(join(objectivesDir, inactiveObjId, 'state.json'), JSON.stringify({ status: 'completed' }), 'utf-8');

    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, { findMatches: async () => [] });

    const event: BrainEvent = {
      type: 'shared_knowledge',
      timestamp: new Date().toISOString(),
      payload: { project_id: PROJECT_ID, content: 'broadcast message' },
    };
    await handler.handle(event);

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.objectiveId).toBe(activeObjId);
    expect(item.projectId).toBe(PROJECT_ID);
  });

  it('enqueues multiple active objectives in project broadcast', async () => {
    const objectivesDir = join(TMP_DIR, 'objectives');
    const objIds = ['obj-a', 'obj-b', 'obj-c'];

    for (const objId of objIds) {
      await mkdir(join(objectivesDir, objId), { recursive: true });
      await writeFile(join(objectivesDir, objId, 'state.json'), JSON.stringify({ status: 'active' }), 'utf-8');
    }

    const q = new PriorityQueue();
    q.persist = async () => {};
    const handler = new EventHandler(q, { findMatches: async () => [] });

    const event: BrainEvent = {
      type: 'shared_knowledge',
      timestamp: new Date().toISOString(),
      payload: { project_id: PROJECT_ID, content: 'broadcast to all' },
    };
    await handler.handle(event);

    expect(q.size()).toBe(3);
    const enqueuedIds = new Set<string>();
    while (q.size() > 0) {
      enqueuedIds.add(q.dequeue()!.objectiveId);
    }
    expect(enqueuedIds).toEqual(new Set(objIds));
  });
});

// ---------------------------------------------------------------------------
// objective_updated status sync (board flat shape and legacy data-wrapped shape)
// ---------------------------------------------------------------------------

describe('EventHandler objective_updated status sync', () => {
  const TMP_DIR = '/tmp/carapa-brain-status-sync-test';
  let origGroupDir: string;
  let queue: PriorityQueue;
  const reloads: string[] = [];

  const subs = {
    findMatches: async () => [],
    loadObjectiveTriggers: async (_p: string, id: string) => { reloads.push(id); return 1; },
  } as SubscriptionService & { loadObjectiveTriggers: (p: string, id: string) => Promise<number> };

  async function readStatus(id: string): Promise<string> {
    return JSON.parse(await readFile(join(TMP_DIR, 'objectives', id, 'state.json'), 'utf-8')).status;
  }

  beforeEach(async () => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    await rm(TMP_DIR, { recursive: true, force: true });
    await mkdir(join(TMP_DIR, 'objectives', 'obj-1'), { recursive: true });
    await writeFile(join(TMP_DIR, 'objectives', 'obj-1', 'state.json'), JSON.stringify({ objectiveId: 'obj-1', status: 'paused' }));
    queue = new PriorityQueue();
    queue.persist = async () => {};
    reloads.length = 0;
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(TMP_DIR, { recursive: true, force: true });
  });

  it('syncs status from a board-shaped payload (flat changes) without creating a project dir', async () => {
    const handler = new EventHandler(queue, subs);
    await handler.handle({
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa', objective_id: 'obj-1', changes: { status: 'active' } },
    });
    expect(await readStatus('obj-1')).toBe('active');
    expect(reloads).toEqual(['obj-1']);
    expect(existsSync(join(TMP_DIR, 'carapa'))).toBe(false);
  });

  it('syncs status from a legacy payload (data.changes)', async () => {
    const handler = new EventHandler(queue, subs);
    await handler.handle({
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { objective_id: 'obj-1', data: { changes: { status: 'failed' } } },
    });
    expect(await readStatus('obj-1')).toBe('failed');
  });

  it('syncs paused status back from active', async () => {
    const handler = new EventHandler(queue, subs);
    const mk = (status: string): BrainEvent => ({
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa', objective_id: 'obj-1', changes: { status } },
    });
    await handler.handle(mk('active'));
    await handler.handle(mk('paused'));
    expect(await readStatus('obj-1')).toBe('paused');
  });
  it('exposes the latest board status change received since a given time', async () => {
    const handler = new EventHandler(queue, subs);
    const before = Date.now();
    expect(handler.getBoardStatusChangeSince('obj-1', before)).toBeUndefined();
    await handler.handle({
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa', objective_id: 'obj-1', changes: { status: 'paused' } },
    });
    expect(handler.getBoardStatusChangeSince('obj-1', before)?.status).toBe('paused');
    expect(handler.getBoardStatusChangeSince('obj-1', Date.now() + 1000)).toBeUndefined();
    expect(handler.getBoardStatusChangeSince('obj-other', before)).toBeUndefined();
  });

  it('persists projectId into state.json when missing', async () => {
    const handler = new EventHandler(queue, subs);
    await handler.handle({
      type: 'objective_updated',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa', objective_id: 'obj-1', changes: { status: 'active' } },
    });
    const state = JSON.parse(await readFile(join(TMP_DIR, 'objectives', 'obj-1', 'state.json'), 'utf-8'));
    expect(state.projectId).toBe('carapa');
    expect(state.status).toBe('active');
  });

  it('task events use the objective project from state.json and keep the task project', async () => {
    await writeFile(join(TMP_DIR, 'objectives', 'obj-1', 'state.json'), JSON.stringify({ objectiveId: 'obj-1', status: 'active', projectId: 'carapa' }));
    const handler = new EventHandler(queue, subs);
    await handler.handle({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa-board', task_id: 't1', objective_id: 'obj-1' },
    });
    const item = queue.dequeue()!;
    expect(item.projectId).toBe('carapa');
    expect(item.taskProjectId).toBe('carapa-board');
  });

  it('task events fall back to the registry project when state.json has none', async () => {
    await writeFile(join(TMP_DIR, 'objectives', 'obj-1', 'state.json'), JSON.stringify({ objectiveId: 'obj-1', status: 'active' }));
    const regSubs = {
      ...subs,
      getObjectiveProjectId: () => 'carapa',
    } as unknown as SubscriptionService;
    const handler = new EventHandler(queue, regSubs);
    await handler.handle({
      type: 'task_completed',
      timestamp: new Date().toISOString(),
      payload: { project_id: 'carapa-board', task_id: 't1', objective_id: 'obj-1' },
    });
    expect(queue.dequeue()!.projectId).toBe('carapa');
  });
});

// ---------------------------------------------------------------------------
// Task event idempotency (at-least-once delivery)
// ---------------------------------------------------------------------------

describe('EventHandler task event dedupe', () => {
  const TMP_DIR = '/tmp/carapa-brain-task-dedupe-test';
  const HOUR = 60 * 60 * 1000;
  let origGroupDir: string;
  let folder: string;
  let queue: PriorityQueue;
  let clock: number;
  let subs: SubscriptionService;

  beforeEach(async () => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    await rm(TMP_DIR, { recursive: true, force: true });
    folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-1');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'state.json'), JSON.stringify({ objectiveId: 'obj-1', projectId: 'proj-1', status: 'active' }), 'utf-8');
    await writeFile(
      join(folder, 'outcomes.jsonl'),
      `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', runId: 'run-1', taskId: 'task-42', kind: 'created' })}\n`,
      'utf-8',
    );
    subs = { findMatches: async () => [], getObjectiveFolder: () => folder } as SubscriptionService;
    queue = new PriorityQueue();
    queue.persist = async () => {};
    clock = Date.parse('2026-10-12T00:00:00.000Z');
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(TMP_DIR, { recursive: true, force: true });
  });

  function ev(extra: Partial<BrainEvent> & { payload?: Record<string, unknown> } = {}): BrainEvent {
    const { payload, ...rest } = extra;
    return {
      type: 'task_completed',
      timestamp: '2026-10-12T00:00:00.000Z',
      ...rest,
      payload: { project_id: 'proj-1', task_id: 'task-42', objective_id: 'obj-1', ...payload },
    };
  }

  const resultLines = async () =>
    (await readFile(join(folder, 'outcomes.jsonl'), 'utf-8')).split('\n').filter((l) => l.includes('"result"'));

  it('ignores a re-delivered event after dequeue and records the outcome once', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock });
    await handler.handle(ev());
    expect(queue.dequeue()).toBeDefined();
    await handler.handle(ev());
    expect(queue.size()).toBe(0);
    expect(await resultLines()).toHaveLength(1);
  });

  it('enqueues again for the same task_id with a different timestamp', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock });
    await handler.handle(ev());
    queue.dequeue();
    await handler.handle(ev({ timestamp: '2026-10-12T00:00:01.000Z' }));
    expect(queue.size()).toBe(1);
  });

  it('enqueues again when merge_commit differs', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock });
    await handler.handle(ev());
    queue.dequeue();
    await handler.handle(ev({ payload: { merge_commit: 'abc123' } }));
    expect(queue.size()).toBe(1);
  });

  it('enqueues again once the entry has expired', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock });
    await handler.handle(ev());
    queue.dequeue();
    clock += 24 * HOUR + 1;
    await handler.handle(ev());
    expect(queue.size()).toBe(1);
  });

  it('evicts the oldest entry when the cap is reached', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock, dedupeMax: 2 });
    const a = ev({ timestamp: '2026-10-12T00:00:01.000Z' });
    const b = ev({ timestamp: '2026-10-12T00:00:02.000Z' });
    const c = ev({ timestamp: '2026-10-12T00:00:03.000Z' });
    await handler.handle(a);
    await handler.handle(b);
    await handler.handle(c); // evicts a
    while (queue.dequeue()) { /* drain */ }
    await handler.handle(b); // still deduped
    expect(queue.size()).toBe(0);
    await handler.handle(a); // evicted → enqueues
    expect(queue.size()).toBe(1);
  });

  it('never dedupes an event without a timestamp', async () => {
    const handler = new EventHandler(queue, subs, { now: () => clock });
    const e = ev({ timestamp: undefined as unknown as string });
    await handler.handle(e);
    queue.dequeue();
    await handler.handle(e);
    expect(queue.size()).toBe(1);
  });
});

describe('EventHandler auto_verify_clean', () => {
  const TMP_DIR = '/tmp/carapa-brain-auto-verify-test';
  let origGroupDir: string;
  let folder: string;

  beforeEach(async () => {
    origGroupDir = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = TMP_DIR;
    await rm(TMP_DIR, { recursive: true, force: true });
    folder = join(TMP_DIR, 'proj-1', 'objectives', 'obj-1');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'state.json'), JSON.stringify({ objectiveId: 'obj-1', projectId: 'proj-1', status: 'active' }), 'utf-8');
  });

  afterEach(async () => {
    (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
    await rm(TMP_DIR, { recursive: true, force: true });
  });

  const clean = {
    project_id: 'proj-1', task_id: 'task-1', objective_id: 'obj-1', status: 'completed',
    merge_commit: 'abcdef1234567', review_score: 9, rejection_count: 0, cost_usd: 0.4,
  };

  async function run(payload: Record<string, unknown>, opts: { flag?: boolean; ledger?: boolean; type?: 'task_completed' | 'task_failed' } = {}) {
    const { flag = true, ledger = true, type = 'task_completed' } = opts;
    if (ledger) {
      await writeFile(
        join(folder, 'decisions.jsonl'),
        JSON.stringify({ kind: 'decision', ts: new Date().toISOString(), id: 'D-1', taskIds: ['task-1'] }) + '\n',
        'utf-8',
      );
    }
    const subs = {
      findMatches: async () => [],
      getObjectiveFolder: () => folder,
      getTaskEventTrigger: () => ({ priority: 3, ...(flag ? { auto_verify_clean: true } : {}) }),
    } as unknown as SubscriptionService;
    const q = new PriorityQueue();
    q.persist = async () => {};
    await new EventHandler(q, subs).handle({ type, timestamp: new Date().toISOString(), payload });
    const logPath = join(folder, 'decisions', 'log.md');
    const log = existsSync(logPath) ? await readFile(logPath, 'utf-8') : '';
    return { q, log };
  }

  it('logs a VERIFY line and queues nothing for a clean merge', async () => {
    const { q, log } = await run(clean);
    expect(q.size()).toBe(0);
    const lines = log.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- \S+ VERIFY \(auto\) task-1 D-1: merged abcdef1, review 9, 0 rejections, testing n\/a, cost \$0\.40$/);
  });

  it('accepts testing_failure_total 0', async () => {
    const { q, log } = await run({ ...clean, testing_failure_total: 0 });
    expect(q.size()).toBe(0);
    expect(log).toContain('testing 0,');
  });

  it('enqueues when the flag is off', async () => {
    const { q, log } = await run(clean, { flag: false });
    expect(q.size()).toBe(1);
    expect(log).toBe('');
  });

  it('copies the trigger tier into the payload of a directly routed task event', async () => {
    const subs = {
      findMatches: async () => [],
      getObjectiveFolder: () => folder,
      getTaskEventTrigger: () => ({ priority: 3, tier: 'balanced' as const }),
    } as unknown as SubscriptionService;
    const q = new PriorityQueue();
    q.persist = async () => {};
    await new EventHandler(q, subs).handle({
      type: 'task_completed', timestamp: new Date().toISOString(), payload: { ...clean, merge_commit: undefined },
    });
    expect(q.list()[0]!.triggerEvent.payload['tier']).toBe('balanced');
  });

  const dirty: Array<[string, Record<string, unknown>]> = [
    ['a rejection', { ...clean, rejection_count: 1 }],
    ['review 7', { ...clean, review_score: 7 }],
    ['testing total 2', { ...clean, testing_failure_total: 2 }],
    ['no merge commit', { ...clean, merge_commit: undefined }],
    ['no rejection_count', { ...clean, rejection_count: undefined }],
  ];
  for (const [name, payload] of dirty) {
    it(`enqueues on ${name}`, async () => {
      const { q, log } = await run(payload);
      expect(q.size()).toBe(1);
      expect(log).toBe('');
    });
  }

  it('enqueues for an unlinked task', async () => {
    const { q, log } = await run({ ...clean, task_id: 'task-other' });
    expect(q.size()).toBe(1);
    expect(log).toBe('');
  });

  it('enqueues when decisions.jsonl is missing', async () => {
    const { q, log } = await run(clean, { ledger: false });
    expect(q.size()).toBe(1);
    expect(log).toBe('');
  });

  it('enqueues task_failed even with the flag on', async () => {
    const { q, log } = await run(clean, { type: 'task_failed' });
    expect(q.size()).toBe(1);
    expect(log).toBe('');
  });
});
