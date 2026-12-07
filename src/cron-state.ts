import { readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { uniqueTmpPath } from './atomic-tmp';
import { logger } from './logger';

/**
 * Persisted last fired occurrence per cron trigger (`GROUP_DIR/cron-state.json`):
 * `{ "<cronStateKey>": "<ISO occurrence time>" }`. Lets a restarted brain tell
 * which occurrences it already ran and which it missed while stopped.
 */

/** Load the state; a missing file is empty, an unreadable one is logged and treated as empty. One malformed entry never discards the others. */
export function loadCronState(path: string): Map<string, number> {
  const state = new Map<string, number>();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn({ err, path }, 'Cron state unreadable — starting empty');
    return state;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.warn({ err, path }, 'Cron state is not valid JSON — starting empty');
    return state;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger.warn({ path }, 'Cron state is not an object — starting empty');
    return state;
  }
  for (const [key, value] of Object.entries(parsed)) {
    const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(ms)) state.set(key, ms);
  }
  return state;
}

/** Write the state atomically (temp file + rename). */
export async function saveCronState(path: string, state: ReadonlyMap<string, number>): Promise<void> {
  const body: Record<string, string> = {};
  for (const [key, ms] of state) body[key] = new Date(ms).toISOString();
  const tmp = uniqueTmpPath(path);
  try {
    await writeFile(tmp, JSON.stringify(body, null, 2), 'utf-8');
    await rename(tmp, path);
  } catch (err) {
    try { await unlink(tmp); } catch {}
    throw err;
  }
}
