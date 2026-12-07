import { appendFile, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { appendEval } from './evals';
import { logger } from './logger';
import { hasNoObservableOutput } from './run-output';
import { extractCreatedTaskIds, readOutcomes, recordCreatedTasks } from './outcomes';
import { readRunV1 } from './run-v1';

const INTERRUPTED_RATIONALE = 'Interrupted — brain restarted before the run finished';

async function readIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf-8');
  } catch {
    return '';
  }
}

function hasRunId(jsonl: string, runId: string): boolean {
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    try {
      if ((JSON.parse(line) as { runId?: unknown }).runId === runId) return true;
    } catch { /* skip malformed */ }
  }
  return false;
}

function findTriggerType(eventsJsonl: string, runId: string): string {
  for (const line of eventsJsonl.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
      if (ev.type === 'agent_invoked' && ev.payload?.run_id === runId) {
        const t = ev.payload.trigger_type;
        if (typeof t === 'string' && t) return t;
      }
    } catch { /* skip malformed */ }
  }
  return 'unknown';
}

/**
 * Leave a trace of a brain run whose directory survived a restart: record the
 * tasks it created, a skipped eval row and an `agent_interrupted` event.
 * Returns null when nothing was recorded. Never throws.
 */
export async function recoverInterruptedBrainRun(
  runDir: string,
  runId: string,
  groupDir: string,
): Promise<{ objectiveFolder: string; createdTaskIds: string[] } | null> {
  try {
    const args = JSON.parse(await readFile(join(runDir, 'args.json'), 'utf-8')) as { workDir?: unknown };
    if (typeof args.workDir !== 'string' || !args.workDir) return null;

    const objectiveFolder = resolve(args.workDir);
    const objectivesRoot = resolve(groupDir, 'objectives');
    if (dirname(objectiveFolder) !== objectivesRoot || objectiveFolder === objectivesRoot) return null;
    if (!(await stat(objectiveFolder)).isDirectory()) return null;

    if (hasRunId(await readIfExists(join(objectiveFolder, 'evals.jsonl')), runId)) return null;

    const ids = extractCreatedTaskIds((await readRunV1(runDir))?.events ?? []);
    const known = new Set((await readOutcomes(objectiveFolder)).filter((e) => e.kind === 'created').map((e) => e.taskId));
    await recordCreatedTasks(objectiveFolder, runId, ids.filter((id) => !known.has(id)));

    const eventsPath = join(objectiveFolder, 'events.jsonl');
    const triggerType = findTriggerType(await readIfExists(eventsPath), runId);
    const now = new Date().toISOString();

    const outputFields = {
      stateChanged: false,
      dashboardUpdated: false,
      messagesOut: 0,
      rulesUpdated: false,
      tasksCreated: ids.length,
    };
    await appendEval(objectiveFolder, {
      runId,
      timestamp: now,
      triggerType,
      ...outputFields,
      tasksCompleted: 0,
      score: 0,
      skipped: true,
      rationale: INTERRUPTED_RATIONALE,
      noOutput: hasNoObservableOutput(outputFields),
    });

    let hadExitCode = false;
    try {
      await stat(join(runDir, 'exit_code'));
      hadExitCode = true;
    } catch { /* not present */ }

    await appendFile(
      eventsPath,
      JSON.stringify({
        type: 'agent_interrupted',
        timestamp: now,
        payload: {
          run_id: runId,
          objective_id: basename(objectiveFolder),
          created_task_ids: ids,
          had_exit_code: hadExitCode,
        },
      }) + '\n',
      'utf-8',
    );

    return { objectiveFolder, createdTaskIds: ids };
  } catch (err) {
    logger.warn({ err, runDir, runId }, 'Failed to recover interrupted brain run');
    return null;
  }
}
