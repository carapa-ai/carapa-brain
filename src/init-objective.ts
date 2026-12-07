import { readdir, mkdir, writeFile, copyFile, readlink, symlink, lstat, rename, unlink, access } from 'fs/promises';
import path from 'path';
import { resolveObjectiveDir } from './objective-dir';
import { config } from './config';
import { logger } from './logger';

/** Resolved at call time so tests can override via env var. */
export function getInitAgentSrc(): string {
  return process.env.INIT_AGENT_SRC ?? path.join('/app', 'init_agent');
}

const FIXMCP_BIN = '/usr/local/ai-cli-bin/fixmcp.sh';

export interface InitObjectivePayload {
  project_id?: string;
  objective_id: string;
  objective?: {
    title: string;
    id: string;
    status: string;
    progress: number;
    description?: string;
    deadline?: string | null;
    metadata?: Record<string, unknown> | null;
    agent_cmd?: string | null;
    agent_model?: string | null;
  };
}

async function writeObjectiveContext(
  base: string,
  obj: NonNullable<InitObjectivePayload['objective']>,
  projectId: string | undefined,
): Promise<void> {
  const rulesDir = path.join(base, '.agent', 'rules');
  await mkdir(rulesDir, { recursive: true });

  const lines: string[] = [
    '---',
    'trigger: always_on',
    'description: Objective identity, status, progress, description, deadline, and metadata.',
    '---',
    '',
    `# Objective: ${obj.title}`,
    '',
    `- **Project ID**: \`${projectId || '(parent)'}\``,
    `- **Objective ID**: \`${obj.id}\``,
    `- **Status**: ${obj.status}`,
    `- **Progress**: ${obj.progress}%`,
  ];
  if (obj.description) lines.push('', '## Description', '', obj.description);
  if (obj.deadline) lines.push('', `Deadline: ${obj.deadline}`);
  if (obj.metadata && typeof obj.metadata === 'object') {
    lines.push('', '## Metadata');
    for (const [key, value] of Object.entries(obj.metadata)) {
      if (value !== undefined && value !== null) lines.push(`- **${key}**: ${value}`);
    }
  }

  lines.push('');

  const contextPath = path.join(rulesDir, 'objective-context.md');
  const contextTmp = contextPath + '.tmp.' + process.pid + '.' + Date.now();
  try {
    await writeFile(contextTmp, lines.join('\n'), 'utf-8');
    await rename(contextTmp, contextPath);
  } catch (err) {
    try { await unlink(contextTmp); } catch {}
    throw err;
  }
}

/** Returns true if a path exists (follows symlinks for files, uses lstat for existence). */
async function destExists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Template content that is linked live from the agent home by the container refresh instead of
 * being copied. Relative to the template root; the directories themselves are still created empty.
 */
const LINKED_TEMPLATE_DIRS = new Set([path.join('.agent', 'rules'), path.join('.agent', 'skills')]);

/**
 * Recursively copy src directory into dest, preserving symlinks.
 * Skips entries that already exist at the destination (idempotent).
 * Directories listed in `emptyDirs` (relative to the root of the copy) are created but not filled.
 */
async function copyRecursive(src: string, dest: string, emptyDirs: ReadonlySet<string> = new Set(), rel = ''): Promise<void> {
  await mkdir(dest, { recursive: true });
  if (emptyDirs.has(rel)) return;

  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (await destExists(destPath)) {
      // For directories, recurse to fill in any missing children.
      // For files/symlinks, skip — don't overwrite existing content.
      if (entry.isDirectory()) {
        await copyRecursive(srcPath, destPath, emptyDirs, path.join(rel, entry.name));
      }
      continue;
    }

    if (entry.isSymbolicLink()) {
      const target = await readlink(srcPath);
      await symlink(target, destPath);
    } else if (entry.isDirectory()) {
      await copyRecursive(srcPath, destPath, emptyDirs, path.join(rel, entry.name));
    } else {
      await copyFile(srcPath, destPath);
    }
  }
}

export async function initObjectiveFolder(payload: InitObjectivePayload, groupDir?: string): Promise<void> {
  const { project_id, objective_id, objective } = payload;
  const base = await resolveObjectiveDir(groupDir ?? config.GROUP_DIR, objective_id, project_id);

  // Copy init_agent/ into the objective folder, except template rules and skills: those are
  // symlinked by the container refresh (board runs it after init). Only empty dirs are created.
  const initSrc = getInitAgentSrc();
  if (await destExists(initSrc)) {
    await copyRecursive(initSrc, base, LINKED_TEMPLATE_DIRS);
  }
  for (const sub of LINKED_TEMPLATE_DIRS) {
    await mkdir(path.join(base, sub), { recursive: true });
  }

  // Ensure reports and assets directories exist (not part of init_agent template)
  for (const sub of [path.join(base, 'reports'), path.join(base, 'assets')]) {
    await mkdir(sub, { recursive: true });
  }

  // Seed events.jsonl
  const eventsPath = path.join(base, 'events.jsonl');
  if (!(await destExists(eventsPath))) {
    const eventsTmp = eventsPath + '.tmp.' + process.pid + '.' + Date.now();
    try {
      await writeFile(eventsTmp, '', 'utf-8');
      await rename(eventsTmp, eventsPath);
    } catch (err) {
      try { await unlink(eventsTmp); } catch {}
      throw err;
    }
  }

  // Seed state.json
  const statePath = path.join(base, 'state.json');
  if (!(await destExists(statePath))) {
    const now = new Date().toISOString();
    const state: Record<string, unknown> = { status: 'draft', progress: 0, metrics: {}, projectId: project_id ?? '', createdAt: now, updatedAt: now };
    if (objective?.agent_cmd) state.agentCmd = objective.agent_cmd;
    if (objective?.agent_model) state.agentModel = objective.agent_model;
    const stateTmp = statePath + '.tmp.' + process.pid + '.' + Date.now();
    try {
      await writeFile(stateTmp, JSON.stringify(state, null, 2), 'utf-8');
      await rename(stateTmp, statePath);
    } catch (err) {
      try { await unlink(stateTmp); } catch {}
      throw err;
    }
  }

  // Write objective context (per-objective dynamic content)
  if (objective) {
    await writeObjectiveContext(base, objective, project_id);
  }

  // Run fixmcp.sh in the objective folder (intentionally synchronous — must complete before returning)
  if (await access(FIXMCP_BIN).then(() => true).catch(() => false)) {
    try {
      const proc = Bun.spawn(['bash', FIXMCP_BIN], { cwd: base, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      await proc.exited;
      logger.info({ base }, 'fixmcp.sh executed');
    } catch (err) {
      logger.warn({ err, base }, 'fixmcp.sh failed');
    }
  }

  logger.info({ project_id, objective_id, base }, 'Objective folder initialised');
}
