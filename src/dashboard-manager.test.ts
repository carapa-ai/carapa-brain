import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { config } = await import('./config.js');
const { startDashboard, stopDashboard, ensureDashboard, restartDashboard, stopAll, getDashboardPort } = await import('./dashboard-manager.js');

const OBJ = 'obj-test-hono';
let groupDir: string;
const origGroupDir = config.GROUP_DIR;

beforeAll(() => {
  groupDir = mkdtempSync(join(tmpdir(), 'dash-mgr-'));
  const dashDir = join(groupDir, 'objectives', OBJ, 'dashboard');
  mkdirSync(dashDir, { recursive: true });
  writeFileSync(
    join(dashDir, 'app.ts'),
    `import { Hono } from 'hono';
const app = new Hono();
app.get('/', (c) => c.text('ok'));
export default { port: Number(process.env.PORT), fetch: app.fetch };
`,
  );
  config.GROUP_DIR = groupDir;
});

afterAll(() => {
  stopDashboard(OBJ);
  config.GROUP_DIR = origGroupDir;
  rmSync(groupDir, { recursive: true, force: true });
});

test('startDashboard resolves brain deps (hono) for objective dirs outside the repo', async () => {
  const port = await startDashboard(OBJ, 'proj');
  expect(port).toBeGreaterThan(0);
}, 15_000);

async function answers(port: number): Promise<boolean> {
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDown(port: number): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (!(await answers(port))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test('restart + parallel ensure returns one port and leaks no process after stopAll', async () => {
  stopAll();
  const first = await ensureDashboard(OBJ, 'proj');
  const [, ensured] = await Promise.all([restartDashboard(OBJ), ensureDashboard(OBJ, 'proj')]);
  const current = getDashboardPort(OBJ);
  expect(current).not.toBeNull();
  expect(ensured).toBe(current as number);
  expect(await answers(current as number)).toBe(true);
  stopAll();
  expect(await waitUntilDown(current as number)).toBe(true);
  expect(await waitUntilDown(first)).toBe(true);
}, 30_000);

test('two parallel ensures return the same port', async () => {
  stopAll();
  const [a, b] = await Promise.all([ensureDashboard(OBJ, 'proj'), ensureDashboard(OBJ, 'proj')]);
  expect(a).toBe(b);
  stopAll();
  expect(await waitUntilDown(a)).toBe(true);
}, 30_000);

test('restarting a dashboard that is not running is a no-op', async () => {
  stopAll();
  await restartDashboard(OBJ);
  expect(getDashboardPort(OBJ)).toBeNull();
});

test('startDashboard kills an existing process for the same objective', async () => {
  stopAll();
  const a = await startDashboard(OBJ, 'proj');
  const b = await startDashboard(OBJ, 'proj');
  expect(b).not.toBe(a);
  expect(await waitUntilDown(a)).toBe(true);
  stopAll();
  expect(await waitUntilDown(b)).toBe(true);
}, 30_000);
