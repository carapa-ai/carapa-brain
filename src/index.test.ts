import { describe, it, expect } from 'bun:test';
import { resolveStartupEnqueues, filterStartupMatches, buildStartupPayload } from './index';
import { SubscriptionRegistry } from './subscriptions';
import { PriorityQueue } from './queue';
import type { QueueItem } from './types';

type ReadFileFn = (path: string, encoding: BufferEncoding) => Promise<string>;

const FIVE_OBJECTIVES = Array.from({ length: 5 }, (_, i) => ({
  objectiveId: `obj-${i}`,
  projectId: 'proj-1',
  priority: 3,
}));

describe('resolveStartupEnqueues — parallel state reads', () => {
  it('reads all 5 state.json files concurrently', async () => {
    let maxConcurrent = 0;
    let currentConcurrent = 0;

    const mockReadFile: ReadFileFn = async () => {
      currentConcurrent++;
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
      // Small delay so concurrent calls overlap in flight
      await new Promise((r) => setTimeout(r, 20));
      currentConcurrent--;
      return JSON.stringify({ lastAssessed: null });
    };

    await resolveStartupEnqueues(FIVE_OBJECTIVES, '/workspace/group', 10, mockReadFile);

    expect(maxConcurrent).toBe(5);
  });

  it('enqueues all objectives when state.json is missing (fail-open)', async () => {
    const mockReadFile: ReadFileFn = async () => {
      throw new Error('ENOENT: no such file or directory');
    };

    const results = await resolveStartupEnqueues(FIVE_OBJECTIVES, '/workspace/group', 10, mockReadFile);

    expect(results).toHaveLength(5);
    expect(results.every((r) => !r.skip)).toBe(true);
  });

  it('skips objectives within the cooldown window and enqueues those outside it', async () => {
    const recentTime = new Date(Date.now() - 5 * 60_000).toISOString();  // 5 min ago
    const oldTime = new Date(Date.now() - 20 * 60_000).toISOString();    // 20 min ago

    const objectives = [
      { objectiveId: 'obj-recent', projectId: 'proj-1', priority: 3 },
      { objectiveId: 'obj-old', projectId: 'proj-1', priority: 3 },
    ];

    const states: Record<string, string> = {
      'obj-recent': JSON.stringify({ lastAssessed: recentTime }),
      'obj-old': JSON.stringify({ lastAssessed: oldTime }),
    };

    const mockReadFile: ReadFileFn = async (path) => {
      const match = objectives.find((o) => path.includes(o.objectiveId));
      return states[match!.objectiveId]!;
    };

    const results = await resolveStartupEnqueues(objectives, '/workspace/group', 10, mockReadFile);

    expect(results).toHaveLength(2);
    const recent = results.find((r) => r.match.objectiveId === 'obj-recent')!;
    const old = results.find((r) => r.match.objectiveId === 'obj-old')!;

    expect(recent.skip).toBe(true);
    expect(recent.minutesAgo).toBeCloseTo(5, 0);
    expect(old.skip).toBe(false);
  });

  it('read error for one objective does not prevent others from being processed', async () => {
    const objectives = [
      { objectiveId: 'obj-ok', projectId: 'proj-1', priority: 3 },
      { objectiveId: 'obj-fail', projectId: 'proj-1', priority: 3 },
      { objectiveId: 'obj-also-ok', projectId: 'proj-1', priority: 3 },
    ];

    const mockReadFile: ReadFileFn = async (path) => {
      if (path.includes('obj-fail')) throw new Error('disk error');
      return JSON.stringify({ lastAssessed: null });
    };

    const results = await resolveStartupEnqueues(objectives, '/workspace/group', 10, mockReadFile);

    expect(results).toHaveLength(3);
    expect(results.every((r) => !r.skip)).toBe(true);
  });

  it('returns empty array when no objectives are provided', async () => {
    const mockReadFile: ReadFileFn = async () => JSON.stringify({});

    const results = await resolveStartupEnqueues([], '/workspace/group', 10, mockReadFile);

    expect(results).toHaveLength(0);
  });

  it('constructs correct state.json paths for objectives with and without projectId', async () => {
    const objectives = [
      { objectiveId: 'obj-with-project', projectId: 'proj-1', priority: 3 },
      { objectiveId: 'obj-no-project', projectId: '', priority: 3 },
    ];

    const capturedPaths: string[] = [];
    const mockReadFile: ReadFileFn = async (path) => {
      capturedPaths.push(path);
      return JSON.stringify({ lastAssessed: null });
    };

    await resolveStartupEnqueues(objectives, '/base/group', 10, mockReadFile);

    // Resolution is async, so read order is not guaranteed.
    expect([...capturedPaths].sort()).toEqual([
      '/base/group/objectives/obj-no-project/state.json',
      '/base/group/objectives/obj-with-project/state.json',
    ]);
  });
});

describe('filterStartupMatches — delayed items', () => {
  const match = { objectiveId: 'obj-1', projectId: 'proj-1', priority: 4 };
  const future = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
  const item = (type: 'self_reminder' | 'task_completed', notBefore?: string): QueueItem => ({
    id: crypto.randomUUID(),
    objectiveId: 'obj-1',
    projectId: 'proj-1',
    priority: 3,
    enqueuedAt: new Date().toISOString(),
    triggerEvent: { type, timestamp: new Date().toISOString(), payload: {} },
    attempts: 0,
    ...(notBefore ? { notBefore } : {}),
  });

  it('does not skip an objective that only has a delayed self_reminder item', () => {
    const q = new PriorityQueue();
    q.enqueue(item('self_reminder', future()));
    expect(filterStartupMatches([match], q)).toEqual([match]);
  });

  it('skips an objective that has a ready item', () => {
    const q = new PriorityQueue();
    q.enqueue(item('task_completed'));
    expect(filterStartupMatches([match], q)).toEqual([]);
  });

  it('keeps the delayed item and its notBefore when the startup item is enqueued', () => {
    const q = new PriorityQueue();
    const notBefore = future();
    q.enqueue(item('self_reminder', notBefore));
    q.enqueue({ ...item('task_completed'), triggerEvent: { type: 'startup', timestamp: new Date().toISOString(), payload: {} } });
    const items = q.list();
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.triggerEvent.type === 'self_reminder')?.notBefore).toBe(notBefore);
    expect(items.find((i) => i.triggerEvent.type === 'startup')?.notBefore).toBeUndefined();
  });
});

describe('startup payload', () => {
  it('carries configured context/agent_cmd/agent_model/skip_eval from the startup trigger', () => {
    const reg = new SubscriptionRegistry(new PriorityQueue());
    reg.register('p', 'o', [
      { type: 'startup', priority: 4, context: 'ctx', agent_cmd: 'x', agent_model: 'm', skip_eval: true },
    ] as never);
    const [m] = reg.getStartupObjectives();
    expect(buildStartupPayload(m!)).toEqual({ context: 'ctx', agent_cmd: 'x', agent_model: 'm', skip_eval: true });
  });

  it('carries the tier from the startup trigger', () => {
    const reg = new SubscriptionRegistry(new PriorityQueue());
    reg.register('p', 'o', [{ type: 'startup', priority: 4, tier: 'fast' }] as never);
    const [m] = reg.getStartupObjectives();
    expect(buildStartupPayload(m!)).toEqual({ tier: 'fast' });
  });

  it('omits keys when the trigger does not configure them', () => {
    const reg = new SubscriptionRegistry(new PriorityQueue());
    reg.register('p', 'o', [{ type: 'startup', priority: 4 }] as never);
    const [m] = reg.getStartupObjectives();
    expect(Object.keys(buildStartupPayload(m!))).toEqual([]);
  });
});
