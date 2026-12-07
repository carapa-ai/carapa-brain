import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Non-empty string projectId from a parsed state.json, else undefined. */
export function projectIdFromState(state: unknown): string | undefined {
  const id = (state as { projectId?: unknown } | null)?.projectId;
  return typeof id === 'string' && id ? id : undefined;
}

/** Read and parse state.json from an objective folder; undefined when missing/unreadable. */
export async function readStateFile(objectiveFolder: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(join(objectiveFolder, 'state.json'), 'utf-8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The project an objective belongs to: state.json `projectId` first, then the
 * subscription registry entry. Undefined if neither is known. Pass an already
 * parsed `state` to avoid re-reading state.json.
 */
export async function resolveOwningProjectId(
  objectiveFolder: string,
  registryProjectId?: string,
  state?: Record<string, unknown>,
): Promise<string | undefined> {
  const parsed = state ?? await readStateFile(objectiveFolder);
  return projectIdFromState(parsed) || registryProjectId || undefined;
}
