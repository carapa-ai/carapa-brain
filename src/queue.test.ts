import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config';
import { PriorityQueue } from './queue';
import { logger } from './logger';
import type { QueueItem, BrainEvent } from './types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeEvent(type: BrainEvent['type'] = 'task_completed'): BrainEvent {
  return { type, timestamp: new Date().toISOString(), payload: {} };
}

function makeItem(
  objectiveId: string,
  priority: number,
  overrides: Partial<QueueItem> = {},
): QueueItem {
  return {
    id: crypto.randomUUID(),
    objectiveId,
    projectId: 'proj-1',
    priority,
    enqueuedAt: new Date().toISOString(),
    triggerEvent: makeEvent(),
    attempts: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PriorityQueue', () => {
  let q: PriorityQueue;

  beforeEach(() => {
    q = new PriorityQueue();
  });

  // -- Delayed self_reminder slots ------------------------------------------

  describe('delayed self_reminder', () => {
    const reminder = (notBefore?: string) =>
      makeItem('obj-r', 2, {
        triggerEvent: makeEvent('self_reminder'),
        ...(notBefore ? { notBefore } : {}),
      });
    const t1 = new Date(Date.now() + 20 * 60_000).toISOString();
    const t2 = new Date(Date.now() + 40 * 60_000).toISOString();

    it('keeps immediate and delayed reminders in separate items', () => {
      q.enqueue(reminder(t1));
      q.enqueue(reminder());
      expect(q.size()).toBe(2);
    });

    it('keeps different times separate and merges the same time', () => {
      q.enqueue(reminder(t1));
      q.enqueue(reminder(t2));
      expect(q.size()).toBe(2);
      q.enqueue(reminder(t1));
      expect(q.size()).toBe(2);
    });
  });

  // -- Named self_reminder chains -------------------------------------------

  describe('self_reminder chain', () => {
    const hop = (
      chain: string,
      content: string,
      opts: { notBefore?: string; priority?: number; timestamp?: string; objectiveId?: string } = {},
    ) =>
      makeItem(opts.objectiveId ?? 'obj-c', opts.priority ?? 2, {
        triggerEvent: {
          type: 'self_reminder',
          timestamp: opts.timestamp ?? new Date().toISOString(),
          payload: { chain, content },
        },
        ...(opts.notBefore ? { notBefore: opts.notBefore } : {}),
      });
    const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

    it('a newer delayed hop replaces the pending one', () => {
      q.enqueue(hop('drive', 'k/8', { notBefore: at(15), priority: 3 }));
      const second = hop('drive', 'k+1/8', { notBefore: at(30), priority: 1 });
      q.enqueue(second);
      expect(q.size()).toBe(1);
      const i = q.list()[0]!;
      expect(i.triggerEvent.payload['content']).toBe('k+1/8');
      expect(i.notBefore).toBe(second.notBefore);
      expect(i.priority).toBe(1);
      expect(i.id).toBe(second.id);
      expect(i.pendingEvents).toBeUndefined();
    });

    it('replaces an already-ready pending hop and clears notBefore when the incoming has none', () => {
      q.enqueue(hop('drive', 'old', { notBefore: at(-5) }));
      q.enqueue(hop('drive', 'new'));
      expect(q.size()).toBe(1);
      const i = q.list()[0]!;
      expect(i.triggerEvent.payload['content']).toBe('new');
      expect(i.notBefore).toBeUndefined();
    });

    it('different chain names coexist', () => {
      q.enqueue(hop('a', 'x', { notBefore: at(15) }));
      q.enqueue(hop('b', 'y', { notBefore: at(15) }));
      expect(q.size()).toBe(2);
    });

    it('a chain never shares a slot with an ordinary item whose agent_cmd/model spell the same key', () => {
      const ordinary = makeItem('obj-c', 3, {
        triggerEvent: { ...makeEvent(), payload: { agent_cmd: 'chain', agent_model: 'drive' } },
      });
      q.enqueue(ordinary);
      q.enqueue(hop('drive', 'chained'));
      expect(q.size()).toBe(2);
      q.enqueue(makeItem('obj-c', 3, {
        triggerEvent: { ...makeEvent(), payload: { agent_cmd: 'chain', agent_model: 'drive', n: 2 } },
      }));
      expect(q.size()).toBe(2);
      expect(q.list().find((i) => i.id === ordinary.id)?.pendingEvents).toHaveLength(2);
    });

    it('an older incoming item does not overwrite a newer pending hop', () => {
      q.enqueue(hop('drive', 'newer', { timestamp: '2026-11-01T09:16:22.000Z' }));
      q.enqueue(hop('drive', 'retry', { timestamp: '2026-11-01T09:15:14.000Z' }));
      expect(q.size()).toBe(1);
      expect(q.list()[0]!.triggerEvent.payload['content']).toBe('newer');
    });

    it('an equal or unparseable timestamp lets the incoming item replace', () => {
      q.enqueue(hop('drive', 'first', { timestamp: '2026-11-01T09:00:00.000Z' }));
      q.enqueue(hop('drive', 'same-ts', { timestamp: '2026-11-01T09:00:00.000Z' }));
      expect(q.list()[0]!.triggerEvent.payload['content']).toBe('same-ts');
      q.enqueue(hop('drive', 'garbage-ts', { timestamp: 'garbage' }));
      expect(q.size()).toBe(1);
      expect(q.list()[0]!.triggerEvent.payload['content']).toBe('garbage-ts');
    });
  });

  // -- Basic operations ------------------------------------------------------

  it('removeById removes only the item with that id', () => {
    const a = makeItem('obj-x', 3, { triggerEvent: { ...makeEvent(), payload: { agent_cmd: 'a' } } });
    const b = makeItem('obj-x', 3, { triggerEvent: { ...makeEvent(), payload: { agent_cmd: 'b' } } });
    q.enqueue(a);
    q.enqueue(b);
    expect(q.removeById(b.id)).toBe(true);
    expect(q.list().map((i) => i.id)).toEqual([a.id]);
    expect(q.removeById('missing')).toBe(false);
  });

  it('gives triggers that differ only by tier separate slots and merges equal tiers', () => {
    const withTier = (tier?: string) => makeItem('obj-x', 3, {
      triggerEvent: { ...makeEvent(), payload: tier ? { tier } : {} },
    });
    q.enqueue(withTier('fast'));
    q.enqueue(withTier('frontier'));
    q.enqueue(withTier());
    expect(q.size()).toBe(3);
    q.enqueue(withTier('fast'));
    expect(q.size()).toBe(3);
  });

  it('starts empty', () => {
    expect(q.size()).toBe(0);
  });

  it('enqueue increases size', () => {
    q.enqueue(makeItem('obj-a', 3));
    expect(q.size()).toBe(1);
  });

  it('dequeue returns undefined on empty queue', () => {
    expect(q.dequeue()).toBeUndefined();
  });

  it('list head is undefined on empty queue', () => {
    expect(q.list()[0]).toBeUndefined();
  });

  // -- Priority ordering -----------------------------------------------------

  it('dequeues highest priority (lowest number) first', () => {
    q.enqueue(makeItem('obj-a', 5));
    q.enqueue(makeItem('obj-b', 1));
    q.enqueue(makeItem('obj-c', 3));

    expect(q.dequeue()!.objectiveId).toBe('obj-b');
    expect(q.dequeue()!.objectiveId).toBe('obj-c');
    expect(q.dequeue()!.objectiveId).toBe('obj-a');
    expect(q.dequeue()).toBeUndefined();
  });

  it('breaks ties by enqueuedAt (earlier first)', () => {
    const earlier = makeItem('obj-a', 2, { enqueuedAt: '2024-01-01T00:00:00.000Z' });
    const later = makeItem('obj-b', 2, { enqueuedAt: '2024-01-01T01:00:00.000Z' });
    q.enqueue(later);
    q.enqueue(earlier);

    expect(q.dequeue()!.objectiveId).toBe('obj-a');
    expect(q.dequeue()!.objectiveId).toBe('obj-b');
  });

  // -- list head ------------------------------------------------------------------

  it('list does not remove the item', () => {
    q.enqueue(makeItem('obj-a', 1));
    const peeked = q.list()[0];
    expect(peeked!.objectiveId).toBe('obj-a');
    expect(q.size()).toBe(1);
  });

  // -- Deduplication ---------------------------------------------------------

  it('does not add a duplicate objective', () => {
    q.enqueue(makeItem('obj-a', 3));
    q.enqueue(makeItem('obj-a', 5));
    expect(q.size()).toBe(1);
  });

  it('updates priority when new priority is higher (lower number)', () => {
    q.enqueue(makeItem('obj-a', 5));
    const higherPriorityEvent = makeEvent('task_completed');
    q.enqueue(makeItem('obj-a', 2, { triggerEvent: higherPriorityEvent }));

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.priority).toBe(2);
    expect(item.triggerEvent).toBe(higherPriorityEvent);
  });

  it('does NOT update priority when incoming priority is equal or lower', () => {
    q.enqueue(makeItem('obj-a', 2));
    q.enqueue(makeItem('obj-a', 5)); // lower priority — no-op
    expect(q.list()[0]!.priority).toBe(2);

    q.enqueue(makeItem('obj-a', 2)); // equal — no-op
    expect(q.list()[0]!.priority).toBe(2);
  });

  it('re-sorts queue after priority upgrade', () => {
    q.enqueue(makeItem('obj-a', 5));
    q.enqueue(makeItem('obj-b', 3));
    // Now upgrade obj-a to priority 1 (highest)
    q.enqueue(makeItem('obj-a', 1));

    expect(q.dequeue()!.objectiveId).toBe('obj-a');
    expect(q.dequeue()!.objectiveId).toBe('obj-b');
  });

  // -- remove ----------------------------------------------------------------

  it('remove returns false when objectiveId not found', () => {
    expect(q.remove('nonexistent')).toBe(false);
  });

  it('remove returns true and removes the item by objectiveId', () => {
    q.enqueue(makeItem('obj-a', 1));
    q.enqueue(makeItem('obj-b', 2));

    expect(q.remove('obj-a')).toBe(true);
    expect(q.size()).toBe(1);
    expect(q.list().map((i) => i.objectiveId)).toEqual(['obj-b']);
  });

  // -- list ---------------------------------------------------------

  it('list returns all items without mutating queue', () => {
    q.enqueue(makeItem('obj-a', 2));
    q.enqueue(makeItem('obj-b', 1));

    const items = q.list();
    expect(items).toHaveLength(2);
    expect(items[0]!.objectiveId).toBe('obj-b'); // highest priority first
    expect(items[1]!.objectiveId).toBe('obj-a');
    // Queue is not mutated
    expect(q.size()).toBe(2);
  });

  // -- Sort stability with malformed enqueuedAt ------------------------------

  it('sorts deterministically when enqueuedAt is missing or malformed', () => {
    const a = makeItem('obj-a', 2, { enqueuedAt: '' });
    const b = makeItem('obj-b', 2, { enqueuedAt: 'not-a-date' });
    const c = makeItem('obj-c', 2, { enqueuedAt: '2024-01-01T00:00:00.000Z' });
    const d = makeItem('obj-d', 2, { enqueuedAt: undefined as unknown as string });

    q.enqueue(a);
    q.enqueue(b);
    q.enqueue(c);
    q.enqueue(d);

    const items = q.list();
    expect(items).toHaveLength(4);
    // Items with invalid/missing dates (treated as 0) come before valid dates
    // The valid date item (obj-c) should be last among same-priority items
    expect(items[items.length - 1]!.objectiveId).toBe('obj-c');
  });

  // -- agentKey with missing/null payload (Bug #2) --------------------------

  it('agentKey handles missing payload without throwing', () => {
    const item = makeItem('obj-a', 3, {
      triggerEvent: { type: 'task_completed', timestamp: new Date().toISOString(), payload: undefined as unknown as Record<string, unknown> },
    });
    // Should not throw — enqueue calls agentKey internally.
    expect(() => q.enqueue(item)).not.toThrow();
    expect(q.size()).toBe(1);
  });

  it('agentKey handles null payload without throwing', () => {
    const item = makeItem('obj-a', 3, {
      triggerEvent: { type: 'task_completed', timestamp: new Date().toISOString(), payload: null as unknown as Record<string, unknown> },
    });
    expect(() => q.enqueue(item)).not.toThrow();
    expect(q.size()).toBe(1);
  });

  it('agentKey handles missing triggerEvent without throwing', () => {
    const item = makeItem('obj-a', 3, {
      triggerEvent: undefined as unknown as BrainEvent,
    });
    expect(() => q.enqueue(item)).not.toThrow();
    expect(q.size()).toBe(1);
  });

  // -- pendingEvents cap (Bug #3) -------------------------------------------

  it('caps pendingEvents at 50 entries after 60 enqueues', () => {
    // First enqueue — creates the queue entry.
    q.enqueue(makeItem('obj-a', 3, {
      triggerEvent: { type: 'cron_triggered', timestamp: new Date().toISOString(), payload: { seq: 0 } },
    }));

    // Enqueue 59 more items for the same objective to trigger accumulation.
    for (let i = 1; i < 60; i++) {
      q.enqueue(makeItem('obj-a', 3, {
        triggerEvent: { type: 'cron_triggered', timestamp: new Date().toISOString(), payload: { seq: i } },
      }));
    }

    expect(q.size()).toBe(1);
    const item = q.list()[0]!;
    expect(item.pendingEvents).toBeDefined();
    expect(item.pendingEvents!.length).toBe(50);

    // First event (original trigger, seq=0) must be preserved.
    expect(item.pendingEvents![0]!.payload['seq']).toBe(0);
    // Last event (most recent, seq=59) must be preserved.
    expect(item.pendingEvents![item.pendingEvents!.length - 1]!.payload['seq']).toBe(59);
  });

  it('pendingEvents does not exceed cap even with many enqueues', () => {
    for (let i = 0; i < 200; i++) {
      q.enqueue(makeItem('obj-a', 3, {
        triggerEvent: { type: 'cron_triggered', timestamp: new Date().toISOString(), payload: { seq: i } },
      }));
    }

    const item = q.list()[0]!;
    expect(item.pendingEvents!.length).toBeLessThanOrEqual(50);
  });

  // -- Merge keeps all incoming events ---------------------------------------

  function taskEv(type: BrainEvent['type'], taskId: string, ts: string): BrainEvent {
    return { type, timestamp: ts, payload: { task_id: taskId } };
  }
  const ids = (item: QueueItem | undefined) =>
    (item?.pendingEvents ?? []).map((e) => `${e.type}:${e.payload['task_id']}`);

  it('merge keeps all incoming pendingEvents', () => {
    const a = taskEv('task_completed', 'A', '2026-01-01T00:00:01Z');
    const b = taskEv('task_completed', 'B', '2026-01-01T00:00:02Z');
    const c = taskEv('task_completed', 'C', '2026-01-01T00:00:03Z');
    const d = taskEv('task_completed', 'D', '2026-01-01T00:00:04Z');
    const e = taskEv('task_question', 'E', '2026-01-01T00:00:05Z');
    q.enqueue(makeItem('obj-m', 3, { triggerEvent: a, pendingEvents: [a, b] }));
    q.enqueue(makeItem('obj-m', 3, { triggerEvent: c, pendingEvents: [c, d, e] }));
    expect(q.size()).toBe(1);
    expect(ids(q.list()[0])).toEqual([
      'task_completed:A',
      'task_completed:B',
      'task_completed:C',
      'task_completed:D',
      'task_question:E',
    ]);
  });

  it('merge skips exact duplicate events', () => {
    const a = taskEv('task_completed', 'A', '2026-01-01T00:00:01Z');
    const b = taskEv('task_completed', 'B', '2026-01-01T00:00:02Z');
    const c = taskEv('task_completed', 'C', '2026-01-01T00:00:03Z');
    q.enqueue(makeItem('obj-d', 3, { triggerEvent: a, pendingEvents: [a, b] }));
    q.enqueue(makeItem('obj-d', 3, { triggerEvent: a, pendingEvents: [{ ...a }, c] }));
    expect(ids(q.list()[0])).toEqual(['task_completed:A', 'task_completed:B', 'task_completed:C']);
  });

  it('merge of an item without pendingEvents appends only its triggerEvent', () => {
    const a = taskEv('task_completed', 'A', '2026-01-01T00:00:01Z');
    const b = taskEv('task_completed', 'B', '2026-01-01T00:00:02Z');
    q.enqueue(makeItem('obj-s', 3, { triggerEvent: a }));
    q.enqueue(makeItem('obj-s', 3, { triggerEvent: b }));
    expect(ids(q.list()[0])).toEqual(['task_completed:A', 'task_completed:B']);
  });

  it('merge still caps pendingEvents at 50', () => {
    const mk = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) =>
        taskEv('task_completed', `T${from + i}`, `2026-01-01T00:00:${String(from + i).padStart(2, '0')}Z`),
      );
    const first = mk(0, 30);
    const second = mk(30, 30);
    q.enqueue(makeItem('obj-c', 3, { triggerEvent: first[0]!, pendingEvents: first }));
    q.enqueue(makeItem('obj-c', 3, { triggerEvent: second[0]!, pendingEvents: second }));
    const events = q.list()[0]!.pendingEvents!;
    expect(events.length).toBe(50);
    expect(events[0]!.payload['task_id']).toBe('T0');
    expect(events[49]!.payload['task_id']).toBe('T59');
  });

  it('re-enqueued in-flight item (restart recovery shape) keeps all 7 distinct events', () => {
    const queued = [
      taskEv('task_completed', 'j0teqc', '2026-01-01T00:01:00Z'),
      taskEv('task_completed', 'dgzexw', '2026-01-01T00:01:01Z'),
    ];
    const inflight = [
      taskEv('task_question', 'xbdsuq', '2026-01-01T00:00:00Z'),
      taskEv('task_completed', 'g4lkco', '2026-01-01T00:00:01Z'),
      taskEv('task_completed', 'trhomy', '2026-01-01T00:00:02Z'),
      taskEv('task_completed', 'xbdsuq', '2026-01-01T00:00:03Z'),
      taskEv('task_completed', 'c0kbr2', '2026-01-01T00:00:04Z'),
    ];
    q.enqueue(makeItem('obj-r', 3, { triggerEvent: queued[0]!, pendingEvents: queued }));
    q.enqueue(makeItem('obj-r', 3, { triggerEvent: inflight[0]!, pendingEvents: inflight }));
    expect(q.size()).toBe(1);
    expect(q.list()[0]!.pendingEvents!.length).toBe(7);
  });

  describe('merge keeps retry state', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const retry = () =>
      makeItem('obj-m', 3, {
        attempts: 2, resumeSessionId: 'sess-1', notBefore: future,
        triggerEvent: { ...makeEvent(), payload: { n: 'retry' } },
      });

    it('fresh item then retried item', () => {
      q.enqueue(makeItem('obj-m', 3));
      q.enqueue(retry());
      expect(q.size()).toBe(1);
      const i = q.list()[0]!;
      expect(i.attempts).toBe(2);
      expect(i.resumeSessionId).toBe('sess-1');
      expect(i.notBefore).toBe(future);
      expect(i.pendingEvents!.length).toBe(2);
    });

    it('retried item then fresh item', () => {
      q.enqueue(retry());
      q.enqueue(makeItem('obj-m', 3));
      expect(q.size()).toBe(1);
      const i = q.list()[0]!;
      expect(i.attempts).toBe(2);
      expect(i.resumeSessionId).toBe('sess-1');
      expect(i.notBefore).toBe(future);
      expect(i.pendingEvents!.length).toBe(2);
    });

    it('ignores a non-finite notBefore', () => {
      q.enqueue(retry());
      q.enqueue(makeItem('obj-m', 3, { notBefore: 'garbage' }));
      expect(q.list()[0]!.notBefore).toBe(future);
      const q2 = new PriorityQueue();
      q2.enqueue(makeItem('obj-m', 3, { notBefore: 'garbage' }));
      q2.enqueue(retry());
      expect(q2.list()[0]!.notBefore).toBe(future);
    });
  });

  describe('eventLogKey dedupe', () => {
    let dir: string;
    let orig: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'queue-test-'));
      orig = config.GROUP_DIR;
      (config as unknown as Record<string, unknown>).GROUP_DIR = dir;
    });
    afterEach(() => {
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    });

    const ev = (content: string): BrainEvent => ({
      type: 'objective_message', timestamp: '2026-01-01T00:00:00.000Z', payload: { content },
    });

    it('re-enqueuing an in-flight item then persist+load keeps one copy', async () => {
      const item = makeItem('obj-d', 1, { triggerEvent: ev('hi') });
      q.enqueue(item);
      const running = q.dequeue()!;
      q.addRunningItem(running);
      q.enqueue(running); // deferral re-enqueue while still in currentItems
      await q.persist();
      const q2 = new PriorityQueue();
      await q2.load();
      const evs = q2.list()[0]!.pendingEvents ?? [q2.list()[0]!.triggerEvent];
      expect(evs.length).toBe(1);
    });

    it('concurrent persists in one millisecond both succeed and the last snapshot wins', async () => {
      const nowSpy = spyOn(Date, 'now').mockReturnValue(1794983704924);
      const errSpy = spyOn(logger, 'error');
      try {
        q.enqueue(makeItem('obj-a', 1));
        const first = q.persist();
        q.enqueue(makeItem('obj-b', 2));
        const second = q.persist();
        await Promise.all([first, second]);

        expect(errSpy).not.toHaveBeenCalled();
        const parsed = JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf-8')) as { items: QueueItem[] };
        expect(parsed.items.map((i) => i.objectiveId).sort()).toEqual(['obj-a', 'obj-b']);
        const q2 = new PriorityQueue();
        await q2.load();
        expect(q2.list().map((i) => i.objectiveId).sort()).toEqual(['obj-a', 'obj-b']);
        expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([]);
      } finally {
        nowSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it('keeps distinct events', () => {
      q.enqueue(makeItem('obj-d', 1, { triggerEvent: ev('a') }));
      q.enqueue(makeItem('obj-d', 1, { triggerEvent: ev('b') }));
      expect(q.list()[0]!.pendingEvents!.length).toBe(2);
    });
  });
  describe('interrupted restarts and dead letter', () => {
    let dir: string;
    let orig: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'queue-dead-'));
      orig = config.GROUP_DIR;
      (config as unknown as Record<string, unknown>).GROUP_DIR = dir;
    });
    afterEach(() => {
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    });

    /** One brain life: load, start the first queued item of the objective, die while it runs. */
    async function bootAndCrash(objectiveId: string): Promise<{ q: PriorityQueue; started: QueueItem | undefined }> {
      const next = new PriorityQueue();
      await next.load();
      const started = next.list().find((i) => i.objectiveId === objectiveId);
      if (started) {
        next.removeById(started.id);
        next.addRunningItem(started);
      }
      await next.persist();
      return { q: next, started };
    }

    it('re-enqueues an in-flight item three times, dead-letters the fourth, and leaves other items alone', async () => {
      const first = new PriorityQueue();
      first.enqueue(makeItem('obj-loop', 1, { triggerEvent: { ...makeEvent('task_failed'), payload: { task_id: 't1' } } }));
      first.enqueue(makeItem('obj-other', 2));
      const running = first.list().find((i) => i.objectiveId === 'obj-loop')!;
      first.removeById(running.id);
      first.addRunningItem(running);
      await first.persist();

      for (const expected of [1, 2, 3]) {
        const { q: life, started } = await bootAndCrash('obj-loop');
        expect(started?.interruptedCount).toBe(expected);
        expect(life.takeDeadLettered()).toEqual([]);
        expect(existsSync(join(dir, 'dead-letter.jsonl'))).toBe(false);
      }

      const errSpy = spyOn(logger, 'error');
      try {
        const q4 = new PriorityQueue();
        await q4.load();
        expect(q4.list().map((i) => i.objectiveId)).toEqual(['obj-other']);
        expect(q4.list()[0]!.interruptedCount).toBeUndefined();
        const dead = q4.takeDeadLettered();
        expect(dead.map((i) => i.objectiveId)).toEqual(['obj-loop']);
        expect(q4.takeDeadLettered()).toEqual([]);

        const lines = readFileSync(join(dir, 'dead-letter.jsonl'), 'utf-8').trim().split('\n');
        expect(lines).toHaveLength(1);
        const rec = JSON.parse(lines[0]!) as { item: QueueItem; deadLetteredAt: string };
        expect(rec.item.id).toBe(running.id);
        expect(rec.item.objectiveId).toBe('obj-loop');
        expect(Number.isFinite(Date.parse(rec.deadLetteredAt))).toBe(true);
        expect(errSpy.mock.calls.some((c) => c[1] === 'Dead-lettered queue item'
          && (c[0] as { objectiveId: string; triggerType: string }).objectiveId === 'obj-loop'
          && (c[0] as { triggerType: string }).triggerType === 'task_failed')).toBe(true);

        // The dead-lettered item was persisted away: a fifth load neither re-runs nor re-records it.
        const q5 = new PriorityQueue();
        await q5.load();
        expect(q5.list().map((i) => i.objectiveId)).toEqual(['obj-other']);
        expect(q5.takeDeadLettered()).toEqual([]);
        expect(readFileSync(join(dir, 'dead-letter.jsonl'), 'utf-8').trim().split('\n')).toHaveLength(1);
      } finally {
        errSpy.mockRestore();
      }
    });

    it('treats a malformed stored interruptedCount as 0', async () => {
      const item = makeItem('obj-bad', 1, { interruptedCount: 'x' as unknown as number });
      writeFileSync(join(dir, 'queue.json'), JSON.stringify({ items: [], currentItems: [item], lastUpdated: 'now' }));
      const q2 = new PriorityQueue();
      await q2.load();
      expect(q2.list()[0]!.interruptedCount).toBe(1);
    });

    it('a merged item keeps the max interruptedCount', () => {
      q.enqueue(makeItem('obj-m', 3, { interruptedCount: 1 }));
      q.enqueue(makeItem('obj-m', 3, { interruptedCount: 3 }));
      expect(q.list()[0]!.interruptedCount).toBe(3);
      const q2 = new PriorityQueue();
      q2.enqueue(makeItem('obj-m', 3, { interruptedCount: 2 }));
      q2.enqueue(makeItem('obj-m', 3));
      expect(q2.list()[0]!.interruptedCount).toBe(2);
    });
  });

  describe('unreadable queue.json is kept aside', () => {
    let dir: string;
    let orig: string;
    let errSpy: ReturnType<typeof spyOn>;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'queue-corrupt-'));
      orig = config.GROUP_DIR;
      (config as unknown as Record<string, unknown>).GROUP_DIR = dir;
      errSpy = spyOn(logger, 'error').mockImplementation((() => {}) as never);
    });
    afterEach(() => {
      errSpy.mockRestore();
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    });

    const corruptFiles = () => readdirSync(dir).filter((f) => f.startsWith('queue.json.corrupt-'));

    it('moves invalid JSON to queue.json.corrupt-*, starts empty, reports once, and a later persist leaves the copy alone', async () => {
      const bytes = '{"items": [{"id": "x"';
      writeFileSync(join(dir, 'queue.json'), bytes);
      const q2 = new PriorityQueue();
      await q2.load();

      expect(q2.size()).toBe(0);
      expect(existsSync(join(dir, 'queue.json'))).toBe(false);
      const files = corruptFiles();
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^queue\.json\.corrupt-[0-9TZ-]+$/);
      expect(readFileSync(join(dir, files[0]!), 'utf-8')).toBe(bytes);
      expect(errSpy.mock.calls.some((c: unknown[]) => c[1] === 'Queue load failed — file quarantined')).toBe(true);

      const failure = q2.takeLoadFailure();
      expect(failure).toMatchObject({ quarantinedTo: join(dir, files[0]!) });
      expect(typeof failure!.error).toBe('string');
      expect(Number.isFinite(Date.parse(failure!.at))).toBe(true);
      expect(q2.takeLoadFailure()).toBeNull();
      expect(q2.getLoadFailure()).toEqual(failure);

      q2.enqueue(makeItem('obj-new', 1));
      await q2.persist();
      expect(q2.getPersistHealth().consecutiveFailures).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf-8')).items).toHaveLength(1);
      expect(corruptFiles()).toEqual(files);
      expect(readFileSync(join(dir, files[0]!), 'utf-8')).toBe(bytes);
    });

    it('quarantines valid JSON with the wrong shape', async () => {
      writeFileSync(join(dir, 'queue.json'), JSON.stringify({ items: 'nope' }));
      const q2 = new PriorityQueue();
      await q2.load();
      expect(corruptFiles()).toHaveLength(1);
      expect(q2.takeLoadFailure()?.quarantinedTo).not.toBeNull();
    });

    it('does not overwrite queue.json when the rename fails, and counts persist failures', async () => {
      const bytes = 'not json';
      writeFileSync(join(dir, 'queue.json'), bytes);
      class NoRenameQueue extends PriorityQueue {
        protected override async moveAside(): Promise<void> {
          throw new Error('EXDEV: simulated');
        }
      }
      const q2 = new NoRenameQueue();
      await q2.load();
      expect(q2.takeLoadFailure()).toMatchObject({ quarantinedTo: null });

      q2.enqueue(makeItem('obj-new', 1));
      await q2.persist();
      await q2.persist();
      expect(readFileSync(join(dir, 'queue.json'), 'utf-8')).toBe(bytes);
      expect(q2.getPersistHealth()).toEqual({
        consecutiveFailures: 2,
        lastError: 'queue.json could not be loaded or quarantined; not overwriting',
      });

      // Once the file is gone (moved or removed by hand) persist works again.
      rmSync(join(dir, 'queue.json'));
      await q2.persist();
      expect(q2.getPersistHealth()).toEqual({ consecutiveFailures: 0, lastError: null });
      expect(JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf-8')).items).toHaveLength(1);
    });

    it('a missing queue.json starts fresh without a load failure', async () => {
      const q2 = new PriorityQueue();
      await q2.load();
      expect(q2.size()).toBe(0);
      expect(q2.takeLoadFailure()).toBeNull();
      expect(q2.getLoadFailure()).toBeNull();
      expect(corruptFiles()).toEqual([]);
    });
  });

  describe('persist failure tracking', () => {
    let dir: string;
    let orig: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'queue-persist-'));
      orig = config.GROUP_DIR;
    });
    afterEach(() => {
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    });

    it('counts consecutive failures with the last error and resets after a success', async () => {
      const blocker = join(dir, 'blocker');
      writeFileSync(blocker, 'a file, so GROUP_DIR below it cannot be created');
      (config as unknown as Record<string, unknown>).GROUP_DIR = join(blocker, 'group');
      const errSpy = spyOn(logger, 'error').mockImplementation((() => {}) as never);
      try {
        expect(q.getPersistHealth()).toEqual({ consecutiveFailures: 0, lastError: null });
        await q.persist();
        await q.persist();
        const h = q.getPersistHealth();
        expect(h.consecutiveFailures).toBe(2);
        expect(typeof h.lastError).toBe('string');
        expect(h.lastError!.length).toBeGreaterThan(0);

        (config as unknown as Record<string, unknown>).GROUP_DIR = join(dir, 'ok');
        await q.persist();
        expect(q.getPersistHealth()).toEqual({ consecutiveFailures: 0, lastError: null });
      } finally {
        errSpy.mockRestore();
      }
    });
  });
});
