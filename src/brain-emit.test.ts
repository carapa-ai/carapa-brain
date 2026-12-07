import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'bin', 'brain-emit');

describe('bin/brain-emit', () => {
  let server: ReturnType<typeof Bun.serve>;
  let requests: Array<{ type: string; payload: Record<string, unknown>; auth: string | null }> = [];
  let tmp: string;
  let objDir: string;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { type: string; payload: Record<string, unknown> };
        requests.push({ ...body, auth: req.headers.get('authorization') });
        return Response.json({ queue_size: 1 });
      },
    });
    tmp = mkdtempSync(join(tmpdir(), 'brain-emit-'));
    objDir = join(tmp, 'proj', 'objectives', 'obj-x');
    mkdirSync(objDir, { recursive: true });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  async function run(args: string[], token: string | null = 'test-token') {
    requests = [];
    const env: Record<string, string | undefined> = { ...process.env, BRAIN_URL: `http://localhost:${server.port}` };
    if (token === null) delete env.CARAPA_BRAIN_AUTH_TOKEN;
    else env.CARAPA_BRAIN_AUTH_TOKEN = token;
    const proc = Bun.spawn(['bash', SCRIPT, ...args], {
      cwd: objDir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { code, stdout, stderr };
  }

  it('--help exits 0 and sends nothing', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Usage');
    expect(requests).toHaveLength(0);
  });

  it('unknown flag exits 2 and sends nothing', async () => {
    const r = await run(['--bogus', 'x']);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  it('--in 20m sends not_before about 20 minutes ahead', async () => {
    const r = await run(['--in', '20m', 'check later']);
    expect(r.code).toBe(0);
    expect(requests).toHaveLength(1);
    const p = requests[0]!.payload;
    expect(p['content']).toBe('check later');
    const delta = Date.parse(p['not_before'] as string) - Date.now();
    expect(delta).toBeGreaterThan(19 * 60_000);
    expect(delta).toBeLessThan(21 * 60_000);
    expect(r.stdout).toContain(p['not_before'] as string);
  });

  it('accepts flags in any order', async () => {
    const r = await run(['-p', '3', '--in', '1h', 'text']);
    expect(r.code).toBe(0);
    expect(requests[0]!.payload['priority']).toBe(3);
    expect(requests[0]!.payload['not_before']).toBeDefined();
  });

  it('--at sends the absolute time', async () => {
    const at = new Date(Date.now() + 3 * 3600_000).toISOString();
    const r = await run(['--at', at, 'text']);
    expect(r.code).toBe(0);
    expect(Math.abs(Date.parse(requests[0]!.payload['not_before'] as string) - Date.parse(at))).toBeLessThan(1000);
  });

  it('sends the bearer token only when one is set', async () => {
    expect((await run(['with token'])).code).toBe(0);
    expect(requests[0]!.auth).toBe('Bearer test-token');
    const r = await run(['without token'], null);
    expect(r.code).toBe(0);
    expect(requests[0]!.auth).toBeNull();
  });

  it('plain reminder has no not_before', async () => {
    const r = await run(['plain']);
    expect(r.code).toBe(0);
    expect(requests[0]!.payload['not_before']).toBeUndefined();
  });

  it.each([
    [['--in', '0m', 'x']],
    [['--in', '8d', 'x']],
    [['--in', '20', 'x']],
    [['--in', '5m', '--at', '2099-01-01T00:00:00Z', 'x']],
    [['--at', 'garbage', 'x']],
  ])('rejects %j', async (args) => {
    const r = await run(args);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });

  it('--chain sets payload.chain, with and without --in', async () => {
    const r = await run(['--chain', 'drive-continue', '--in', '15m', 'x']);
    expect(r.code).toBe(0);
    expect(requests[0]!.payload['chain']).toBe('drive-continue');
    expect(requests[0]!.payload['not_before']).toBeDefined();
    expect((await run(['--chain', 'drive-continue', 'x'])).code).toBe(0);
    expect(requests[0]!.payload['chain']).toBe('drive-continue');
    expect(requests[0]!.payload['not_before']).toBeUndefined();
  });

  it('--help lists --chain', async () => {
    expect((await run(['--help'])).stdout).toContain('--chain');
  });

  it.each([
    [['--chain', 'bad name', 'x']],
    [['--chain', '', 'x']],
    [['--chain', 'a'.repeat(65), 'x']],
    [['-t', 'task_completed', '--chain', 'x', '{"project_id":"p1"}']],
    [['-t', 'self_reminder', '--chain', 'x', 'text']],
    [['--chain', 'x', '-t', 'self_reminder', 'text']],
  ])('rejects %j without sending', async (args) => {
    const r = await run(args);
    expect(r.code).toBe(2);
    expect(requests).toHaveLength(0);
  });
});
