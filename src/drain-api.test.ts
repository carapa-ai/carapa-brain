import { describe, it, expect } from 'bun:test';

const TOKEN = 'test-token';

const { createApi } = await import('./api');
const { Processor } = await import('./processor');
const { PriorityQueue } = await import('./queue');

function setup() {
  const queue = new PriorityQueue();
  const processor = new Processor(queue, {} as never, '/tmp/carapa-brain-drain-api-groups');
  const app = createApi({} as never, queue, processor);
  return { app, processor, queue };
}

const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

describe('/drain', () => {
  it('requires auth', async () => {
    const { app } = setup();
    const res = await app.request('/drain', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });

  it('rejects out-of-range ttlMs', async () => {
    const { app } = setup();
    const res = await app.request('/drain', { method: 'POST', headers: auth, body: JSON.stringify({ ttlMs: 5 }) });
    expect(res.status).toBe(400);
  });

  it('starts, reports and clears a drain lease', async () => {
    const { app } = setup();
    const res = await app.request('/drain', { method: 'POST', headers: auth, body: '{}' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.draining).toBe(true);
    expect(typeof body.drainUntil).toBe('string');
    expect(body.activeObjectiveIds).toEqual([]);
    expect(body.queueSize).toBe(0);

    const status = (await (await app.request('/status', { headers: auth })).json()) as any;
    expect(status.processor.draining).toBe(true);
    expect(typeof status.processor.drainStartedAt).toBe('string');

    const del = await app.request('/drain', { method: 'DELETE', headers: auth });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ draining: false });
    const after = (await (await app.request('/status', { headers: auth })).json()) as any;
    expect(after.processor.draining).toBe(false);
    expect(after.processor.drainStartedAt).toBeNull();
  });
});

describe('/status queue persist health', () => {
  it('shows consecutive persist failures with the last error, and resets after a success', async () => {
    const { config } = await import('./config');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'status-persist-'));
    const orig = config.GROUP_DIR;
    const queue = new PriorityQueue();
    const processor = new Processor(queue, {} as never, '/tmp/carapa-brain-drain-api-groups');
    const app = createApi({} as never, queue, processor);
    const read = async () =>
      ((await (await app.request('/status', { headers: auth })).json()) as { queue: { persistFailures: number; lastPersistError: string | null } }).queue;
    try {
      expect(await read()).toMatchObject({ persistFailures: 0, lastPersistError: null });

      writeFileSync(join(dir, 'blocker'), 'file');
      (config as unknown as Record<string, unknown>).GROUP_DIR = join(dir, 'blocker', 'group');
      await queue.persist();
      await queue.persist();
      const failing = await read();
      expect(failing.persistFailures).toBe(2);
      expect(typeof failing.lastPersistError).toBe('string');

      (config as unknown as Record<string, unknown>).GROUP_DIR = join(dir, 'ok');
      await queue.persist();
      expect(await read()).toMatchObject({ persistFailures: 0, lastPersistError: null });
    } finally {
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/status queue load failure', () => {
  it('shows loadFailure after a corrupt queue.json was quarantined, null when healthy', async () => {
    const { config } = await import('./config');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'status-loadfail-'));
    const orig = config.GROUP_DIR;
    (config as unknown as Record<string, unknown>).GROUP_DIR = dir;
    try {
      const read = async (queue: InstanceType<typeof PriorityQueue>) => {
        const app = createApi({} as never, queue, new Processor(queue, {} as never, '/tmp/carapa-brain-drain-api-groups'));
        return ((await (await app.request('/status', { headers: auth })).json()) as { queue: { loadFailure: { error: string; quarantinedTo: string | null; at: string } | null } }).queue.loadFailure;
      };
      const healthy = new PriorityQueue();
      await healthy.load();
      expect(await read(healthy)).toBeNull();

      writeFileSync(join(dir, 'queue.json'), '{broken');
      const broken = new PriorityQueue();
      await broken.load();
      const failure = await read(broken);
      expect(failure?.quarantinedTo).toContain('queue.json.corrupt-');
      expect(typeof failure?.error).toBe('string');
      expect(typeof failure?.at).toBe('string');
    } finally {
      (config as unknown as Record<string, unknown>).GROUP_DIR = orig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/status queue items', () => {
  it('shows notBefore, ready and trigger type per item, and readyCount, without payload contents', async () => {
    const { app, queue } = setup();
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    const base = {
      projectId: 'proj-1',
      priority: 2,
      enqueuedAt: new Date().toISOString(),
      attempts: 0,
    };
    queue.enqueue({
      ...base,
      id: 'q-delayed',
      objectiveId: 'obj-delayed',
      notBefore: future,
      triggerEvent: { type: 'self_reminder', timestamp: base.enqueuedAt, payload: { content: 'SECRET-CONTENT', task_id: 't-1' } },
    });
    queue.enqueue({
      ...base,
      id: 'q-now',
      objectiveId: 'obj-now',
      interruptedCount: 2,
      triggerEvent: { type: 'startup', timestamp: base.enqueuedAt, payload: {} },
    });

    const res = await app.request('/status', { headers: auth });
    const text = await res.text();
    expect(text).not.toContain('SECRET-CONTENT');
    expect(text).not.toContain('t-1');
    const body = JSON.parse(text) as { queue: { size: number; readyCount: number; items: Array<Record<string, unknown>> } };
    expect(body.queue.size).toBe(2);
    expect(body.queue.readyCount).toBe(1);
    const byId = Object.fromEntries(body.queue.items.map((i) => [i['id'], i]));
    expect(byId['q-delayed']).toMatchObject({
      notBefore: future,
      ready: false,
      triggerType: 'self_reminder',
      pendingEventCount: 1,
      interruptedCount: 0,
    });
    expect(byId['q-now']).toMatchObject({
      notBefore: null,
      ready: true,
      triggerType: 'startup',
      pendingEventCount: 1,
      interruptedCount: 2,
    });
    expect(body.queue.items.filter((i) => i['ready']).length).toBe(body.queue.readyCount);
  });
});
