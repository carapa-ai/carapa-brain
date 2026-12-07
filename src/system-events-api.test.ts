import { describe, it, expect } from 'bun:test';

const TOKEN = 'test-token';

const { createApi } = await import('./api');
const { Processor } = await import('./processor');
const { PriorityQueue } = await import('./queue');

const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

function setup(result?: unknown) {
  const handled: string[] = [];
  const queue = new PriorityQueue();
  const processor = new Processor(queue, {} as never, '/tmp/carapa-brain-system-events-api-groups');
  const handler = { handle: async (e: { type: string }) => { handled.push(e.type); return result; } };
  const app = createApi(handler as never, queue, processor);
  return { app, handled };
}

const post = (app: ReturnType<typeof setup>['app'], body: unknown) =>
  app.request('/events', { method: 'POST', headers: auth, body: JSON.stringify(body) });

describe('POST /events system events', () => {
  it('accepts board_started and box_started', async () => {
    const { app, handled } = setup();
    const payload = { service: 'board', version: 'abc', buildTime: null, startedAt: new Date().toISOString() };
    expect((await post(app, { type: 'board_started', payload })).status).toBe(202);
    expect((await post(app, { type: 'box_started', payload: { ...payload, service: 'box' } })).status).toBe(202);
    expect(handled).toEqual(['board_started', 'box_started']);
  });

  it('still rejects unknown event types', async () => {
    const { app } = setup();
    expect((await post(app, { type: 'nope_started', payload: {} })).status).toBe(400);
  });
});

describe('POST /events delivery', () => {
  it('adds the handler delivery result to the 202 body', async () => {
    const delivery = { status: 'dropped', objective_id: 'obj-1', reason: 'objective_inactive' };
    const { app } = setup(delivery);
    const res = await post(app, { type: 'task_question', payload: { project_id: 'p', task_id: 't', objective_id: 'obj-1' } });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { delivery?: unknown }).delivery).toEqual(delivery);
  });

  it('omits delivery when the handler returns none', async () => {
    const { app } = setup();
    const res = await post(app, { type: 'task_completed', payload: { project_id: 'p', task_id: 't' } });
    expect('delivery' in ((await res.json()) as object)).toBe(false);
  });
});
