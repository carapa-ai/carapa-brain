import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { readdirSync, rmSync } from 'node:fs';
import { config } from './config.js';
import { logger } from './logger.js';
import type { Subprocess } from 'bun';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DashboardProcess {
  projectId: string;
  port: number;
  process: Subprocess;
  lastRequestAt: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const dashboards = new Map<string, DashboardProcess>();
const startingDashboards = new Map<string, Promise<number>>();
const usedPorts = new Set<number>();
let idleCheckTimer: ReturnType<typeof setInterval> | null = null;

// ---------------------------------------------------------------------------
// Port allocation
// ---------------------------------------------------------------------------

function allocatePort(): number {
  const start = config.DASHBOARD_PORT_START;
  for (let i = 0; i < 100; i++) {
    const port = start + i;
    if (!usedPorts.has(port)) {
      usedPorts.add(port);
      return port;
    }
  }
  throw new Error('No available dashboard ports in configured range');
}

function freePort(port: number): void {
  usedPorts.delete(port);
}

// ---------------------------------------------------------------------------
// Startup readiness poll
// ---------------------------------------------------------------------------

/** Holds the most recent stderr from a spawned dashboard so we can attach it
 * to spawn-failure errors instead of leaving the cause invisible at debug-level
 * logs. Capped to avoid unbounded memory. */
interface StderrBuffer {
  value: string;
}

const STDERR_BUFFER_CAP = 8 * 1024;

function appendStderr(buf: StderrBuffer, chunk: string): void {
  buf.value += chunk;
  if (buf.value.length > STDERR_BUFFER_CAP) {
    buf.value = buf.value.slice(-STDERR_BUFFER_CAP);
  }
}

function describeStderr(buf: StderrBuffer): string {
  const text = buf.value.trim();
  if (!text) return ' (no stderr captured)';
  return `\n--- last ${text.length}B of stderr ---\n${text}`;
}

async function waitForReady(
  proc: Subprocess,
  port: number,
  stderr: StderrBuffer,
  maxMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Dashboard process exited prematurely with code ${proc.exitCode}` +
          describeStderr(stderr),
      );
    }
    try {
      const res = await fetch(`http://localhost:${port}/`, {
        signal: AbortSignal.timeout(500),
      });
      // Treat any HTTP response (even 4xx/5xx) as "the server is listening";
      // app-level errors are the app's concern, not a spawn-readiness failure.
      // We only care that the port is bound and answering.
      if (res.status > 0) return;
    } catch {
      // Connect refused / not yet listening — poll again
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `Dashboard server on port ${port} did not become ready within ${maxMs}ms` +
      describeStderr(stderr),
  );
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

const BRAIN_NODE_MODULES = join(import.meta.dir, '..', 'node_modules');

/**
 * Remove `<objectiveDir>/node_modules` if it contains ONLY Bun's runtime
 * transpile cache (`.cache`) and no real packages. Such a stub is treated as
 * a resolution boundary by Bun's bare-import walk. Scoped to "only `.cache`
 * present" so a real install is never wiped.
 */
function clearStubNodeModulesIfShadowing(objectiveDir: string): void {
  const stub = join(objectiveDir, 'node_modules');
  try {
    const entries = readdirSync(stub);
    if (entries.length === 1 && entries[0] === '.cache') {
      rmSync(stub, { recursive: true, force: true });
      logger.info(
        { stub },
        'Cleared stub node_modules/.cache that was shadowing dashboard module resolution',
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    logger.warn({ err: String(err), stub }, 'Failed to clear stub node_modules');
  }
}

export async function startDashboard(objectiveId: string, projectId: string): Promise<number> {
  const objectiveDir = join(config.GROUP_DIR, 'objectives', objectiveId);
  const appPath = join(objectiveDir, 'dashboard', 'app.ts');

  // Clear any prior-spawn runtime stub (`node_modules/.cache/`) that would
  // act as a phantom project boundary for Bun's bare-import walk. Cheap and
  // idempotent — safe to run every spawn.
  clearStubNodeModulesIfShadowing(objectiveDir);

  const port = allocatePort();

  // Objective folders live outside the brain install, so bare imports in
  // dashboard/app.ts (`hono`, etc.) can't be resolved by walking up. Point
  // NODE_PATH at the brain's node_modules so Bun falls back to it.
  const brainNodePath = [BRAIN_NODE_MODULES, process.env.NODE_PATH]
    .filter(Boolean)
    .join(':');

  const proc = Bun.spawn(['bun', 'run', '--watch', appPath], {
    env: {
      ...process.env,
      PORT: String(port),
      OBJECTIVE_DIR: objectiveDir,
      NODE_PATH: brainNodePath,
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });

  // Buffer stderr so spawn failures can include the real error in the thrown
  // message (otherwise we'd silently drop e.g. "Cannot find module 'hono'" at
  // debug level under the default info log level). Drain into both the buffer
  // and the debug log for live tailing.
  const stderr: StderrBuffer = { value: '' };
  proc.stderr
    ?.pipeTo(
      new WritableStream({
        write(chunk) {
          const text = new TextDecoder().decode(chunk);
          appendStderr(stderr, text);
          const trimmed = text.trimEnd();
          if (trimmed) logger.debug({ objectiveId, port }, `[dashboard] ${trimmed}`);
        },
      }),
    )
    .catch(() => {});

  try {
    await waitForReady(proc, port, stderr);
  } catch (err) {
    logger.error(
      { objectiveId, port, appPath, err: err instanceof Error ? err.message : String(err) },
      'Dashboard spawn failed',
    );
    try { proc.kill(); } catch {}
    freePort(port);
    throw err;
  }

  // Never leave an earlier process for this objective running untracked:
  // overwriting the map entry would orphan it and leak its port.
  stopDashboard(objectiveId);

  dashboards.set(objectiveId, {
    projectId,
    port,
    process: proc,
    lastRequestAt: Date.now(),
  });

  logger.info({ objectiveId, port }, 'Dashboard server started');
  return port;
}

export function stopDashboard(objectiveId: string): void {
  const entry = dashboards.get(objectiveId);
  if (!entry) return;
  try {
    entry.process.kill();
  } catch {
    // Already dead — ignore
  }
  freePort(entry.port);
  dashboards.delete(objectiveId);
  logger.info({ objectiveId, port: entry.port }, 'Dashboard server stopped');
}

export function getDashboardPort(objectiveId: string): number | null {
  return dashboards.get(objectiveId)?.port ?? null;
}

export async function ensureDashboard(objectiveId: string, projectId: string): Promise<number> {
  const existing = dashboards.get(objectiveId);
  if (existing) {
    existing.lastRequestAt = Date.now();
    return existing.port;
  }

  // If another caller is already starting this dashboard, join that promise
  // instead of spawning a second process.
  const inFlight = startingDashboards.get(objectiveId);
  if (inFlight) return inFlight;

  const promise = startDashboard(objectiveId, projectId).finally(() => {
    startingDashboards.delete(objectiveId);
  });
  startingDashboards.set(objectiveId, promise);
  return promise;
}

export async function restartDashboard(objectiveId: string): Promise<void> {
  // Wait for any start already in progress (loop: another restart may register
  // while we wait). No await between the last check and the registration below.
  let inFlight = startingDashboards.get(objectiveId);
  while (inFlight) {
    await inFlight.catch(() => {});
    inFlight = startingDashboards.get(objectiveId);
  }
  const existing = dashboards.get(objectiveId);
  if (!existing) return; // Not running — nothing to restart
  const { projectId } = existing;
  stopDashboard(objectiveId);
  // Register in startingDashboards so a parallel ensureDashboard joins this
  // start instead of spawning a second process.
  const promise = startDashboard(objectiveId, projectId).finally(() => {
    if (startingDashboards.get(objectiveId) === promise) startingDashboards.delete(objectiveId);
  });
  startingDashboards.set(objectiveId, promise);
  await promise;
}

export function stopAll(): void {
  for (const objectiveId of [...dashboards.keys()]) {
    stopDashboard(objectiveId);
  }
}

// ---------------------------------------------------------------------------
// Idle timeout
// ---------------------------------------------------------------------------

export function startIdleCheck(): void {
  if (idleCheckTimer !== null) return;
  idleCheckTimer = setInterval(() => {
    const now = Date.now();
    for (const [objectiveId, entry] of dashboards) {
      if (now - entry.lastRequestAt > config.DASHBOARD_IDLE_TIMEOUT_MS) {
        logger.info({ objectiveId, port: entry.port }, 'Stopping idle dashboard server');
        stopDashboard(objectiveId);
      }
    }
  }, 60_000);
}

export function stopIdleCheck(): void {
  if (idleCheckTimer !== null) {
    clearInterval(idleCheckTimer);
    idleCheckTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Helpers used by the API endpoint
// ---------------------------------------------------------------------------

/** Read state.json from an objective folder and return the projectId field. */
export async function getObjectiveProjectId(objectiveId: string): Promise<string | null> {
  const stateFile = join(config.GROUP_DIR, 'objectives', objectiveId, 'state.json');
  try {
    const raw = await readFile(stateFile, 'utf-8');
    const state = JSON.parse(raw) as Record<string, unknown>;
    return typeof state['projectId'] === 'string' ? state['projectId'] : null;
  } catch {
    return null;
  }
}
