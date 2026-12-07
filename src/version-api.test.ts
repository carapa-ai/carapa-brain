import { describe, it, expect } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';


const { createApi } = await import('./api');
const { Processor } = await import('./processor');
const { PriorityQueue } = await import('./queue');

function setup() {
  const queue = new PriorityQueue();
  const processor = new Processor(queue, {} as never, '/tmp/carapa-brain-version-api-groups');
  return createApi({} as never, queue, processor);
}

describe('/version', () => {
  it('returns commit, buildTime and startedAt when metadata exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-app-'));
    writeFileSync(join(dir, 'VERSION'), 'abc123\n');
    writeFileSync(join(dir, 'BUILD_TIME'), '2026-10-13T10:00:00Z\n');
    process.env.BRAIN_APP_DIR = dir;
    const app = setup();
    const a = (await (await app.request('/version')).json()) as any;
    const b = (await (await app.request('/version')).json()) as any;
    expect(a.commit).toBe('abc123');
    expect(a.service).toBe('carapa-brain');
    expect(a.buildTime).toBe('2026-10-13T10:00:00Z');
    expect(new Date(a.startedAt).toISOString()).toBe(a.startedAt);
    expect(b.startedAt).toBe(a.startedAt);
  });

  it('returns buildTime null when BUILD_TIME is missing', async () => {
    process.env.BRAIN_APP_DIR = mkdtempSync(join(tmpdir(), 'brain-app-'));
    const res = await setup().request('/version');
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.buildTime).toBeNull();
    expect(body.commit).toBe('unknown');
    expect(body.service).toBe('carapa-brain');
  });
});
