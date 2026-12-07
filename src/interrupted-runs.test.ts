import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverInterruptedBrainRun } from './interrupted-runs';

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const OUTPUT = [
  { type: 'tool_call', id: 'toolu_1', status: 'started', name: 'mcp__carapa-board__create_task', input: { title: 'x' } },
  { type: 'tool_call', id: 'toolu_1', status: 'completed', output: [{ type: 'text', text: '{"id":"task-1-abc"}' }] },
].map((e) => JSON.stringify(e)).join('\n') + '\n';

async function setup(opts: { output?: string | null; workDir?: (groupDir: string) => string | null } = {}) {
  const groupDir = await mkdtemp(join(tmpdir(), 'interrupted-'));
  tmpDirs.push(groupDir);
  const objectiveFolder = join(groupDir, 'objectives', 'obj-a');
  await mkdir(objectiveFolder, { recursive: true });
  const runDir = join(groupDir, 'run-1');
  await mkdir(runDir, { recursive: true });
  const workDir = opts.workDir ? opts.workDir(groupDir) : objectiveFolder;
  await writeFile(join(runDir, 'args.json'), JSON.stringify(workDir === null ? {} : { workDir }));
  if (opts.output !== null) await writeFile(join(runDir, 'output.v1.jsonl'), opts.output ?? OUTPUT);
  return { groupDir, objectiveFolder, runDir };
}

async function lines(path: string): Promise<Record<string, any>[]> {
  try {
    return (await readFile(path, 'utf-8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

describe('recoverInterruptedBrainRun', () => {
  test('records created tasks, a skipped eval and an agent_interrupted event', async () => {
    const { groupDir, objectiveFolder, runDir } = await setup();
    const res = await recoverInterruptedBrainRun(runDir, 'run-1', groupDir);
    expect(res).toEqual({ objectiveFolder, createdTaskIds: ['task-1-abc'] });

    const outcomes = await lines(join(objectiveFolder, 'outcomes.jsonl'));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ kind: 'created', taskId: 'task-1-abc', runId: 'run-1' });

    const evals = await lines(join(objectiveFolder, 'evals.jsonl'));
    expect(evals).toHaveLength(1);
    expect(evals[0]).toMatchObject({
      runId: 'run-1',
      skipped: true,
      rationale: 'Interrupted — brain restarted before the run finished',
    });

    const events = await lines(join(objectiveFolder, 'events.jsonl'));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('agent_interrupted');
    expect(events[0].payload).toMatchObject({
      run_id: 'run-1',
      objective_id: 'obj-a',
      created_task_ids: ['task-1-abc'],
      had_exit_code: false,
    });
  });

  test('sets noOutput from created tasks: false with created tasks, true without', async () => {
    const withTasks = await setup();
    await recoverInterruptedBrainRun(withTasks.runDir, 'run-1', withTasks.groupDir);
    expect((await lines(join(withTasks.objectiveFolder, 'evals.jsonl')))[0]).toMatchObject({ tasksCreated: 1, noOutput: false });

    const noTasks = await setup({ output: null });
    await recoverInterruptedBrainRun(noTasks.runDir, 'run-1', noTasks.groupDir);
    expect((await lines(join(noTasks.objectiveFolder, 'evals.jsonl')))[0]).toMatchObject({ tasksCreated: 0, noOutput: true });
  });

  test('takes triggerType from the agent_invoked line, else unknown', async () => {
    const a = await setup();
    await writeFile(
      join(a.objectiveFolder, 'events.jsonl'),
      JSON.stringify({ type: 'agent_invoked', timestamp: 't', payload: { run_id: 'run-1', trigger_type: 'cron_triggered' } }) + '\n',
    );
    await recoverInterruptedBrainRun(a.runDir, 'run-1', a.groupDir);
    expect((await lines(join(a.objectiveFolder, 'evals.jsonl')))[0].triggerType).toBe('cron_triggered');

    const b = await setup();
    await recoverInterruptedBrainRun(b.runDir, 'run-1', b.groupDir);
    expect((await lines(join(b.objectiveFolder, 'evals.jsonl')))[0].triggerType).toBe('unknown');
  });

  test('is idempotent once the eval row exists', async () => {
    const { groupDir, objectiveFolder, runDir } = await setup();
    await recoverInterruptedBrainRun(runDir, 'run-1', groupDir);
    expect(await recoverInterruptedBrainRun(runDir, 'run-1', groupDir)).toBeNull();
    expect(await lines(join(objectiveFolder, 'outcomes.jsonl'))).toHaveLength(1);
    expect(await lines(join(objectiveFolder, 'evals.jsonl'))).toHaveLength(1);
    expect(await lines(join(objectiveFolder, 'events.jsonl'))).toHaveLength(1);
  });

  test('does not duplicate an existing created line', async () => {
    const { groupDir, objectiveFolder, runDir } = await setup();
    await writeFile(
      join(objectiveFolder, 'outcomes.jsonl'),
      JSON.stringify({ ts: 't', runId: 'run-1', taskId: 'task-1-abc', kind: 'created' }) + '\n',
    );
    await recoverInterruptedBrainRun(runDir, 'run-1', groupDir);
    expect(await lines(join(objectiveFolder, 'outcomes.jsonl'))).toHaveLength(1);
    expect(await lines(join(objectiveFolder, 'evals.jsonl'))).toHaveLength(1);
  });

  test('ignores workDir outside <groupDir>/objectives or missing', async () => {
    for (const workDir of [() => '/etc', (g: string) => join(g, 'other'), () => null]) {
      const { groupDir, objectiveFolder, runDir } = await setup({ workDir });
      await mkdir(join(groupDir, 'other'), { recursive: true });
      expect(await recoverInterruptedBrainRun(runDir, 'run-1', groupDir)).toBeNull();
      expect(await lines(join(objectiveFolder, 'evals.jsonl'))).toHaveLength(0);
      expect(await lines(join(objectiveFolder, 'events.jsonl'))).toHaveLength(0);
      expect(await lines(join(groupDir, 'other', 'evals.jsonl'))).toHaveLength(0);
    }
  });

  test('missing output.v1.jsonl yields eval and event with no created ids', async () => {
    const { groupDir, objectiveFolder, runDir } = await setup({ output: null });
    const res = await recoverInterruptedBrainRun(runDir, 'run-1', groupDir);
    expect(res?.createdTaskIds).toEqual([]);
    expect(await lines(join(objectiveFolder, 'outcomes.jsonl'))).toHaveLength(0);
    expect(await lines(join(objectiveFolder, 'evals.jsonl'))).toHaveLength(1);
    const events = await lines(join(objectiveFolder, 'events.jsonl'));
    expect(events[0].payload.created_task_ids).toEqual([]);
  });
});
