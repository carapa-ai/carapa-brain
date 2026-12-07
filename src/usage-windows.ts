import { join } from 'path';
import { open, readFile, rename, writeFile } from 'fs/promises';
import { logger } from './logger';
import { uniqueTmpPath } from './atomic-tmp';
import { RESET_SHIFT_MS, type WeeklyWindowObservation } from './usage-context';

const STATE_FILE = 'usage-windows.state.json';
const LOG_FILE = 'usage-windows.jsonl';
const HISTORY_FILE = 'usage-history.jsonl';
/** Identical consecutive history observations closer together than this are skipped. */
const HISTORY_DEDUPE_MS = 10 * 60_000;
/** History is trimmed to the newest this-many lines. */
const HISTORY_MAX_LINES = 5000;
/** Bytes read from the end of the history file to find its last line (a line is ~90 bytes). */
const HISTORY_TAIL_BYTES = 4096;

interface WindowState {
  resetsAt: string;
  lastPct: number;
  lastSeenAt: string;
}

const isState = (v: unknown): v is WindowState => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return typeof r['resetsAt'] === 'string'
    && !Number.isNaN(Date.parse(r['resetsAt']))
    && typeof r['lastPct'] === 'number'
    && Number.isFinite(r['lastPct'])
    && typeof r['lastSeenAt'] === 'string';
};

/** Read the last observation, or null when the state file is missing or unparsable. */
async function readState(statePath: string): Promise<WindowState | null> {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf-8')) as unknown;
    return isState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Write a file atomically via a temp file + rename in the same directory. */
async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = uniqueTmpPath(path);
  await writeFile(tmp, content, 'utf-8');
  await rename(tmp, path);
}

/** Append one JSONL line atomically (read-modify-rewrite via temp file + rename). */
async function atomicAppendLine(path: string, line: string): Promise<void> {
  let existing = '';
  try {
    existing = await readFile(path, 'utf-8');
  } catch {
    // Missing file: start a new log.
  }
  await atomicWrite(path, `${existing}${line}`);
}

/** Last non-empty line of a file, reading only its tail; null when missing or empty. */
async function readLastLine(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, HISTORY_TAIL_BYTES);
    if (length === 0) return null;
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, size - length);
    const lines = buf.toString('utf-8').split('\n').filter((l) => l.trim());
    return lines[lines.length - 1] ?? null;
  } finally {
    await handle.close();
  }
}

/** True when the last history line repeats this observation and is under 10 minutes old. */
function isFreshDuplicate(lastLine: string | null, current: WeeklyWindowObservation, nowMs: number): boolean {
  if (!lastLine) return false;
  try {
    const last = JSON.parse(lastLine) as Record<string, unknown>;
    const tsMs = typeof last['ts'] === 'string' ? Date.parse(last['ts']) : Number.NaN;
    // The board's resetsAt jitters by milliseconds, so compare with the rollover tolerance (NaN is "not equal").
    const sameReset = typeof last['resetsAt'] === 'string'
      && Math.abs(Date.parse(last['resetsAt']) - Date.parse(current.resetsAt)) <= RESET_SHIFT_MS;
    return sameReset
      && last['weeklyPct'] === current.usedPercent
      && nowMs - tsMs < HISTORY_DEDUPE_MS;
  } catch {
    return false;
  }
}

/**
 * Append `{ts, resetsAt, weeklyPct}` to `<objectiveDir>/usage-history.jsonl`, skipping an
 * unchanged observation younger than 10 minutes and keeping the newest 5000 lines.
 */
async function appendUsageHistory(objectiveDir: string, current: WeeklyWindowObservation): Promise<void> {
  const path = join(objectiveDir, HISTORY_FILE);
  const now = new Date();
  if (isFreshDuplicate(await readLastLine(path), current, now.getTime())) return;
  let existing = '';
  try {
    existing = await readFile(path, 'utf-8');
  } catch {
    // Missing file: start a new history.
  }
  const lines = existing.split('\n').filter((l) => l.trim());
  lines.push(JSON.stringify({ ts: now.toISOString(), resetsAt: current.resetsAt, weeklyPct: current.usedPercent }));
  await atomicWrite(path, `${lines.slice(-HISTORY_MAX_LINES).join('\n')}\n`);
}

/**
 * Record the current weekly usage observation for an objective.
 *
 * Keeps `<objectiveDir>/usage-windows.state.json` as the last observation. When
 * the weekly reset moved (resetsAt differs by more than 10 minutes), the previous
 * window's last percent is appended to `<objectiveDir>/usage-windows.jsonl`. Every
 * observation is also appended to the bounded `usage-history.jsonl` (intra-week history).
 * Advisory: I/O errors are logged at warn level and never thrown.
 */
export async function recordUsageWindow(
  objectiveDir: string,
  current: WeeklyWindowObservation | null,
): Promise<void> {
  if (!current) return;
  try {
    await updateWindowState(objectiveDir, current);
  } catch (err) {
    logger.warn({ err, objectiveDir }, 'recordUsageWindow failed (advisory)');
  }
  try {
    await appendUsageHistory(objectiveDir, current);
  } catch (err) {
    logger.warn({ err, objectiveDir }, 'appendUsageHistory failed (advisory)');
  }
}

async function updateWindowState(objectiveDir: string, current: WeeklyWindowObservation): Promise<void> {
  const statePath = join(objectiveDir, STATE_FILE);
  const prev = await readState(statePath);
  const nowIso = new Date().toISOString();
  const state: WindowState = { resetsAt: current.resetsAt, lastPct: current.usedPercent, lastSeenAt: nowIso };
  if (!prev) {
    await atomicWrite(statePath, `${JSON.stringify(state)}\n`);
    return;
  }
  if (Math.abs(Date.parse(current.resetsAt) - Date.parse(prev.resetsAt)) > RESET_SHIFT_MS) {
    const record = { windowEndedAt: prev.resetsAt, finalPct: prev.lastPct, lastSeenAt: prev.lastSeenAt };
    await atomicAppendLine(join(objectiveDir, LOG_FILE), `${JSON.stringify(record)}\n`);
    await atomicWrite(statePath, `${JSON.stringify(state)}\n`);
    return;
  }
  if (prev.lastPct === current.usedPercent) return;
  await atomicWrite(statePath, `${JSON.stringify({ ...state, resetsAt: prev.resetsAt })}\n`);
}

/**
 * One-line summary of the most recently completed weekly window, for the run prompt.
 * Returns 'no completed window recorded' when nothing parseable was recorded.
 */
export async function lastWindowSummary(objectiveDir: string): Promise<string> {
  const none = 'no completed window recorded';
  try {
    const content = await readFile(join(objectiveDir, LOG_FILE), 'utf-8');
    const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return none;
    const last = JSON.parse(lines[lines.length - 1]!) as unknown;
    if (!last || typeof last !== 'object' || Array.isArray(last)) return none;
    const rec = last as Record<string, unknown>;
    if (typeof rec['windowEndedAt'] !== 'string' || typeof rec['finalPct'] !== 'number' || !Number.isFinite(rec['finalPct'])) {
      return none;
    }
    return `last window ended ${rec['windowEndedAt']} at ${rec['finalPct']}%`;
  } catch {
    return none;
  }
}
