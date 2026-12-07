import { describe, it, expect } from 'bun:test';
import { PriorityQueue } from './queue';
import { isProcessorIdle } from './idle';
import type { QueueItem } from './types';

function makeItem(objectiveId: string, notBefore?: string): QueueItem {
  return {
    id: crypto.randomUUID(),
    objectiveId,
    projectId: 'proj-1',
    priority: 1,
    enqueuedAt: new Date().toISOString(),
    triggerEvent: { type: 'task_completed', timestamp: new Date().toISOString(), payload: {} },
    attempts: 0,
    ...(notBefore ? { notBefore } : {}),
  };
}

const future = () => new Date(Date.now() + 2 * 86_400_000).toISOString();
const past = () => new Date(Date.now() - 60_000).toISOString();

describe('PriorityQueue.readyCount', () => {
  it('does not count future notBefore items', () => {
    const q = new PriorityQueue();
    q.enqueue(makeItem('a', future()));
    expect(q.readyCount()).toBe(0);
    expect(q.list().length).toBe(1);
  });

  it('counts past notBefore items', () => {
    const q = new PriorityQueue();
    q.enqueue(makeItem('a', past()));
    expect(q.readyCount()).toBe(1);
  });

  it('counts items without notBefore', () => {
    const q = new PriorityQueue();
    q.enqueue(makeItem('a'));
    expect(q.readyCount()).toBe(1);
  });
});

describe('isProcessorIdle', () => {
  it('is idle with only delayed items', () => {
    const q = new PriorityQueue();
    q.enqueue(makeItem('a', future()));
    expect(isProcessorIdle({ activeObjectiveIds: [] }, q)).toBe(true);
  });

  it('is not idle with a ready item', () => {
    const q = new PriorityQueue();
    q.enqueue(makeItem('a', future()));
    q.enqueue(makeItem('b'));
    expect(isProcessorIdle({ activeObjectiveIds: [] }, q)).toBe(false);
  });

  it('is not idle with an active objective', () => {
    const q = new PriorityQueue();
    expect(isProcessorIdle({ activeObjectiveIds: ['a'] }, q)).toBe(false);
  });
});
