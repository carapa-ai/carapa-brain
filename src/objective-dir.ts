import { access, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Resolve an objective's folder. Order:
 *  1. folder known to the subscription registry
 *  2. {groupDir}/objectives/{id} if it exists
 *  3. {groupDir}/{projectId}/objectives/{id} only if it already exists
 *     (deployments whose GROUP_DIR is a parent folder)
 *  4. {groupDir}/objectives/{id}
 * Never creates a project-segmented path.
 */
const exists = (p: string): Promise<boolean> => access(p).then(() => true).catch(() => false);

export async function resolveObjectiveDir(
  groupDir: string,
  objectiveId: string,
  projectId?: string,
  registryFolder?: string,
): Promise<string> {
  if (registryFolder) return registryFolder;
  const flat = join(groupDir, 'objectives', objectiveId);
  if (await exists(flat)) return flat;
  if (projectId) {
    const scoped = join(groupDir, projectId, 'objectives', objectiveId);
    if (await exists(scoped)) return scoped;
  }
  return flat;
}

/**
 * Whether `folder` exists as a directory. A missing path (or a file in its place) is `false`;
 * any other IO error (EACCES, EIO, ...) is rethrown so it is not mistaken for a deleted objective.
 */
export async function objectiveFolderExists(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/**
 * Throws an ENOENT error when the objective root `folder` is gone. Writers call it instead of
 * `mkdir -p` on the root, so a deleted objective is never recreated as an empty ghost folder.
 */
export async function assertObjectiveRoot(folder: string): Promise<void> {
  if (await objectiveFolderExists(folder)) return;
  throw Object.assign(new Error(`Objective folder missing: ${folder}`), { code: 'ENOENT' });
}

export interface ObjectiveFolderEntry {
  /** Project folder name the objective lives under; '' for group-level `{groupDir}/objectives/*`. */
  projectDir: string;
  objectiveId: string;
  folder: string;
}

/** Names of the sub-directories of `dir`; empty when it is missing or unreadable. */
async function subDirectories(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Every objective folder under `groupDir`: `{groupDir}/{projectId}/objectives/*` first,
 * then the group-level `{groupDir}/objectives/*`.
 */
export async function scanObjectiveFolders(groupDir: string): Promise<ObjectiveFolderEntry[]> {
  const entries: ObjectiveFolderEntry[] = [];
  for (const projectDir of await subDirectories(groupDir)) {
    if (projectDir === 'objectives') continue; // group-level, handled below
    const objectivesDir = join(groupDir, projectDir, 'objectives');
    for (const objectiveId of await subDirectories(objectivesDir)) {
      entries.push({ projectDir, objectiveId, folder: join(objectivesDir, objectiveId) });
    }
  }
  const topLevelDir = join(groupDir, 'objectives');
  for (const objectiveId of await subDirectories(topLevelDir)) {
    entries.push({ projectDir: '', objectiveId, folder: join(topLevelDir, objectiveId) });
  }
  return entries;
}
