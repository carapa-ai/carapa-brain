import { describe, it, expect, beforeEach } from 'bun:test';
import { SubscriptionRegistry } from './subscriptions';
import { EventHandler } from './event-handler';
import { PriorityQueue } from './queue';
import { parseTriggersFile } from './triggers';
import type { BrainEvent } from './types';

const payload = {
  service: 'box',
  version: 'v1',
  buildTime: '2026-10-17T00:00:00Z',
  startedAt: '2026-10-17T01:00:00Z',
  previousVersion: null,
};

function ev(type: 'board_started' | 'box_started' | 'deploy_ready'): BrainEvent {
  return { type, timestamp: new Date().toISOString(), payload };
}

describe('system_event trigger schema', () => {
  it('parses a system_event trigger', () => {
    const r = parseTriggersFile({
      triggers: [{ type: 'system_event', event: 'box_started', priority: 2, context: 'c', agent_model: 'm' }],
    });
    expect(r.triggers).toHaveLength(1);
    expect(r.rejected).toEqual([]);
  });

  it('rejects an unknown event value', () => {
    const r = parseTriggersFile({
      triggers: [{ type: 'system_event', event: 'deploy_ready', priority: 2 }],
    });
    expect(r.triggers).toEqual([]);
    expect(r.rejected).toHaveLength(1);
  });
});

describe('system_event routing', () => {
  let queue: PriorityQueue;
  let registry: SubscriptionRegistry;
  let handler: EventHandler;

  beforeEach(() => {
    queue = new PriorityQueue();
    queue.persist = async () => {};
    registry = new SubscriptionRegistry(queue);
    handler = new EventHandler(queue, registry);
    registry.register('proj-1', 'obj-with', [
      { type: 'system_event', event: 'box_started', priority: 2, context: 'box restarted', agent_model: 'opus' },
    ]);
    registry.register('proj-1', 'obj-without', [{ type: 'startup', priority: 4 }]);
  });

  it('enqueues exactly one item for the matching objective, carrying context, model and payload', async () => {
    await handler.handle(ev('box_started'));
    expect(queue.size()).toBe(1);
    const item = queue.dequeue()!;
    expect(item.objectiveId).toBe('obj-with');
    expect(item.priority).toBe(2);
    expect(item.triggerEvent.type).toBe('box_started');
    expect(item.triggerEvent.payload).toMatchObject({ ...payload, context: 'box restarted', agent_model: 'opus' });
  });

  it('does not enqueue for a non-matching system event type', async () => {
    await handler.handle(ev('board_started'));
    expect(queue.size()).toBe(0);
  });

  it('dedups repeated events per objective', async () => {
    await handler.handle(ev('box_started'));
    await handler.handle(ev('box_started'));
    expect(queue.size()).toBe(1);
  });

  it('deploy_ready is unchanged: restart callback fires, nothing enqueued', async () => {
    let restarts = 0;
    handler.setRestartCallback(() => { restarts++; });
    await handler.handle(ev('deploy_ready'));
    expect(restarts).toBe(1);
    expect(queue.size()).toBe(0);
  });
});
