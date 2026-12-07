import { readFile } from 'fs/promises';
import { join } from 'path';

/** Commit/version string from `<BRAIN_APP_DIR>/VERSION` (default `/app`); `'unknown'` when absent. */
export async function readAppVersion(): Promise<string> {
  const appDir = process.env.BRAIN_APP_DIR || '/app';
  const version = await readFile(join(appDir, 'VERSION'), 'utf-8').catch(() => 'unknown');
  return version.trim();
}
