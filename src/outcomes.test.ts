import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractCreatedTaskIds, linkAbWinnerToParentDecision, recordCreatedTasks, recordCreatedTasksFromRun, recordTaskResult, summarizeOutcomes, readOutcomes,
  reconcileOutcomes, computeRunOutcomeScores, OUTCOME_SCORE_VERSION, backfillOutcomesFromEvents,
} from './outcomes';
import type { OutcomeEntry } from './outcomes';
import { parseRunV1Events, readRunV1 } from './run-v1';
import { appendDecisionLine, readDecisions, withLedgerLock } from './decisions';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'outcomes-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const NAME = 'mcp__carapa-board__create_task';
const call = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'tool_call', id, status, ...extra });
const started = (id: string, name: string) => call(id, 'started', { name, category: 'mcp', input: {} });
const completed = (id: string, output: unknown) => call(id, 'completed', { output });

describe('extractCreatedTaskIds', () => {
  it('keeps completed create_task results of every harness form, ignoring other tools, errors and junk', () => {
    const t = [
      started('a', NAME),
      completed('a', [{ type: 'text', text: JSON.stringify({ id: 'task-1-aaa' }) }]),
      started('b', 'mcp__carapa-board__list_tasks'),
      completed('b', 'task-2-bbb'),
      started('c', NAME),
      completed('c', 'Created task task-3-ccc'),
      started('d', NAME),
      call('d', 'failed', { error: { message: 'boom task-4-ddd' } }),
      started('e', 'carapa-board/create_task'),
      completed('e', { content: [{ type: 'text', text: JSON.stringify({ task: { id: 'task-5-eee' } }) }] }),
      'not json',
      '{"no":"type"}',
      started('f', NAME),
      call('g', 'completed', { output: 'task-7-ggg' }),
      started('h', NAME),
      completed('h', 'task-1-aaa'),
    ].join('\n');
    expect(extractCreatedTaskIds(parseRunV1Events(t))).toEqual(['task-1-aaa', 'task-3-ccc', 'task-5-eee']);
  });
});

describe('recordTaskResult', () => {
  beforeEach(() => recordCreatedTasks(dir, 'run-1', ['task-1-a']));

  it('credits flattened payload', async () => {
    expect(await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', review_score: 8, merge_commit: 'abc', cost_usd: 1.5 })).toBe(true);
    const r = (await readOutcomes(dir)).at(-1) as any;
    expect(r).toMatchObject({ kind: 'result', result: 'merged', reviewScore: 8, mergeCommit: 'abc', costUsd: 1.5, createdByRunId: 'run-1' });
  });
  it('credits nested payload', async () => {
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', data: { reviewScore: 6 } });
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ result: 'completed', reviewScore: 6, mergeCommit: null });
  });
  it('records failures', async () => {
    await recordTaskResult(dir, 'task_failed', { task_id: 'task-1-a' });
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ result: 'failed' });
  });
  it('records rejection and testing failure counts', async () => {
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: 'abc', rejection_count: 2, testing_failure_count: 1 });
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ rejectionCount: 2, testingFailureCount: 1 });
  });
  it('parses testing_failure_total; missing/NaN/negative -> null', async () => {
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: 'abc', testing_failure_total: 2 });
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ testingFailureTotal: 2 });
    for (const v of [undefined, 'abc', -3]) {
      await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: `m${String(v)}`, testing_failure_total: v });
      expect((await readOutcomes(dir)).at(-1)).toMatchObject({ testingFailureTotal: null });
    }
  });
  it('strict first-pass excludes unknown and reports unknown count; old lines load', async () => {
    const line = (taskId: string, extra: object) => JSON.stringify({ ts: '2026-01-01T00:00:00Z', taskId, kind: 'result', result: 'merged', reviewScore: null, mergeCommit: 'c', costUsd: null, createdByRunId: null, ...extra });
    await Bun.write(`${dir}/outcomes.jsonl`, [
      line('task-1-a', { rejectionCount: 0, testingFailureTotal: 0 }),
      line('task-2-a', { rejectionCount: 0, testingFailureTotal: 2 }),
      line('task-3-a', { rejectionCount: 0 }),
      line('task-4-a', { rejectionCount: 1, testingFailureTotal: 0 }),
    ].join('\n') + '\n');
    expect(await summarizeOutcomes(dir)).toMatchObject({ objective: { strictFirstPassRate: 1 / 3, reworkKnown: 3, reworkUnknown: 1 } });
  });
  it('persists nit_round_count; merged rc 0 with nits is not first-pass, 0/null is', async () => {
    const rec = (id: string, nit: number | undefined) => recordTaskResult(dir, 'task_completed', { task_id: id, merge_commit: `m-${id}`, rejection_count: 0, testing_failure_total: 0, nit_round_count: nit });
    await rec('task-1-a', 1);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ nitRoundCount: 1 });
    expect(await summarizeOutcomes(dir)).toMatchObject({ objective: { firstPassRate: 0, strictFirstPassRate: 0 } });
    await rec('task-2-a', 0);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ nitRoundCount: 0 });
    await rec('task-3-a', undefined);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ nitRoundCount: null });
    expect(await summarizeOutcomes(dir)).toMatchObject({ objective: { firstPassRate: 2 / 3, strictFirstPassRate: 2 / 3 } });
  });
  it('records unknown ids as tagged results', async () => {
    expect(await recordTaskResult(dir, 'task_completed', { task_id: 'nope' })).toBe(true);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ taskId: 'nope', createdByRunId: null, origin: 'tagged' });
  });
});

describe('summarizeOutcomes', () => {
  it('handles missing file', async () => {
    expect(await summarizeOutcomes(dir)).toMatchObject({ created: 0, merged: 0, failed: 0, mergedRate: 0, avgReviewScore: null, costPerMerged: null, runsScored: 0, avgRunOutcomeScore: null, firstPassRate: null, avgRejections: null, rejectionKnown: 0 });
  });
  it('computes math and skips malformed lines', async () => {
    await recordCreatedTasks(dir, 'r', ['t1', 't2', 't3', 't4']);
    await recordTaskResult(dir, 'task_completed', { task_id: 't1', review_score: 8, merge_commit: 'x', cost_usd: 1 });
    await recordTaskResult(dir, 'task_completed', { task_id: 't2', review_score: 6, merge_commit: 'y', cost_usd: 3 });
    await recordTaskResult(dir, 'task_failed', { task_id: 't3' });
    const p = join(dir, 'outcomes.jsonl');
    await writeFile(p, (await readFile(p, 'utf-8')) + '{bad\n');
    expect(await summarizeOutcomes(dir)).toMatchObject({ created: 4, merged: 2, failed: 1, mergedRate: 0.5, avgReviewScore: 7, costPerMerged: 2, runsScored: 1, avgRunOutcomeScore: 14 / 3, firstPassRate: null, avgRejections: null, rejectionKnown: 0 });
  });
});

describe('recordCreatedTasksFromRun', () => {
  it('records IDs from partial output of a run that never completed', async () => {
    const runDir = join(dir, 'run');
    await mkdir(runDir);
    await writeFile(join(runDir, 'output.v1.jsonl'), [started('a', NAME), completed('a', 'task-9-zzz'), started('b', NAME)].join('\n'));
    expect(await recordCreatedTasksFromRun(dir, 'run-t', runDir)).toEqual(['task-9-zzz']);
    expect(await recordTaskResult(dir, 'task_failed', { task_id: 'task-9-zzz' })).toBe(true);
  });
  it('reads events without a manifest or terminal event', async () => {
    const runDir = join(dir, 'run');
    await mkdir(runDir);
    await writeFile(join(runDir, 'output.v1.jsonl'), started('a', NAME) + '\n{"type":"run","sta');
    const run = await readRunV1(runDir);
    expect(run?.manifest).toBeNull();
    expect(run?.events).toHaveLength(1);
  });
  it('does not recreate a missing objective root when the run created a card', async () => {
    const runDir = join(dir, 'run');
    await mkdir(runDir);
    await writeFile(join(runDir, 'output.v1.jsonl'), [started('a', NAME), completed('a', 'task-9-zzz')].join('\n'));
    const gone = join(dir, 'objectives', 'obj-gone');

    await recordCreatedTasksFromRun(gone, 'run-t', runDir);

    expect(existsSync(gone)).toBe(false);
  });
  it('is a no-op without output.v1.jsonl', async () => {
    expect(await recordCreatedTasksFromRun(dir, 'r', join(dir, 'missing'))).toEqual([]);
    expect(await readOutcomes(dir)).toEqual([]);
  });
});

describe('reconcileOutcomes', () => {
  const now = new Date('2026-01-01T12:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const seed = async (rows: Array<[string, number]>) => {
    const lines = rows.map(([taskId, min]) => JSON.stringify({ ts: ago(min), runId: 'r1', taskId, kind: 'created' }));
    await writeFile(join(dir, 'outcomes.jsonl'), lines.join('\n') + '\n');
  };
  const results = async () => (await readOutcomes(dir)).filter((e) => e.kind === 'result');

  it('records merged with review score from quality_score', async () => {
    await seed([['task-1-a', 60]]);
    const n = await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'abc123', quality_score: 9 }), now);
    expect(n).toBe(1);
    expect(await results()).toMatchObject([{ taskId: 'task-1-a', result: 'merged', mergeCommit: 'abc123', reviewScore: 9, costUsd: null, source: 'reconcile', createdByRunId: 'r1' }]);
  });

  it('defaults a missing testing_failure_total to 0 only for merged tasks', async () => {
    await seed([['task-1-a', 60], ['task-2-b', 59], ['task-3-c', 58], ['task-4-d', 57]]);
    const tasks: Record<string, Record<string, unknown>> = {
      'task-1-a': { status: 'done', merge_commit: 'm1' },
      'task-2-b': { status: 'done', merge_commit: 'm2', testing_failure_total: 2 },
      'task-3-c': { status: 'failed', merge_commit: null },
      'task-4-d': { status: 'done', merge_commit: null },
    };
    await reconcileOutcomes(dir, async (id) => tasks[id] as never, now);
    const byId = Object.fromEntries((await results()).map((r) => [r.taskId, r as unknown as { testingFailureTotal: number | null }]));
    expect(byId['task-1-a']!.testingFailureTotal).toBe(0);
    expect(byId['task-2-b']!.testingFailureTotal).toBe(2);
    expect(byId['task-3-c']!.testingFailureTotal).toBeNull();
    expect(byId['task-4-d']!.testingFailureTotal).toBeNull();
  });

  it('records failed and completed, skips running', async () => {
    await seed([['task-1-a', 60], ['task-2-b', 59], ['task-3-c', 58]]);
    const map: Record<string, string> = { 'task-1-a': 'failed', 'task-2-b': 'in_progress', 'task-3-c': 'completed' };
    const n = await reconcileOutcomes(dir, async (id) => ({ status: map[id]!, merge_commit: null, quality_score: null }), now);
    expect(n).toBe(2);
    const r = await results();
    expect(r.map((x) => (x as { result: string }).result).sort()).toEqual(['completed', 'failed']);
  });

  it('does not fetch tasks younger than minAgeMs', async () => {
    await seed([['task-1-a', 5]]);
    const fetched: string[] = [];
    const n = await reconcileOutcomes(dir, async (id) => { fetched.push(id); return null; }, now);
    expect(n).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('respects maxTasks, oldest first', async () => {
    await seed([['task-1-a', 30], ['task-2-b', 90], ['task-3-c', 60]]);
    const fetched: string[] = [];
    await reconcileOutcomes(dir, async (id) => { fetched.push(id); return { status: 'done', merge_commit: 'm', quality_score: null }; }, now, { maxTasks: 2, minAgeMs: 600_000 });
    expect(fetched).toEqual(['task-2-b', 'task-3-c']);
  });

  it('continues past a throwing fetcher or null', async () => {
    await seed([['task-1-a', 90], ['task-2-b', 80], ['task-3-c', 70]]);
    const n = await reconcileOutcomes(dir, async (id) => {
      if (id === 'task-1-a') throw new Error('boom');
      if (id === 'task-2-b') return null;
      return { status: 'done', merge_commit: 'm', quality_score: 8 };
    }, now);
    expect(n).toBe(1);
    expect((await results())[0]!.taskId).toBe('task-3-c');
  });

  it('is idempotent and dedupes a later matching event', async () => {
    await seed([['task-1-a', 60]]);
    const f = async () => ({ status: 'done', merge_commit: 'abc', quality_score: 9 });
    expect(await reconcileOutcomes(dir, f, now)).toBe(1);
    expect(await reconcileOutcomes(dir, f, now)).toBe(0);
    expect(await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: 'abc' })).toBe(false);
    expect(await results()).toHaveLength(1);
  });

  const resultLine = (taskId: string, result: string, mergeCommit: string | null = null) =>
    JSON.stringify({ ts: ago(50), taskId, kind: 'result', result, reviewScore: null, mergeCommit, costUsd: null, createdByRunId: 'r1' });
  const seedWithResult = async (result: string, mergeCommit: string | null = null) => {
    await seed([['task-1-a', 60]]);
    const f = join(dir, 'outcomes.jsonl');
    await writeFile(f, (await readFile(f, 'utf-8')) + resultLine('task-1-a', result, mergeCommit) + '\n');
  };

  it('records a merge after a stage-handoff completed result and folds the decision', async () => {
    await seedWithResult('completed');
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(120), id: 'D-1', title: 't', status: 'tasked', taskIds: ['task-1-a'] });
    const n = await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'abc123', quality_score: 9 }), now);
    expect(n).toBe(1);
    const r = await results();
    expect(r.map((x) => (x as { result: string }).result)).toEqual(['completed', 'merged']);
    expect((await readDecisions(dir)).find((x) => x.id === 'D-1')!.status).toBe('merged');
  });

  it('records a merge after an earlier failed result', async () => {
    await seedWithResult('failed');
    const n = await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'abc', quality_score: null }), now);
    expect(n).toBe(1);
    expect((await results()).map((x) => (x as { result: string }).result)).toEqual(['failed', 'merged']);
  });

  it('does not fetch tasks that already have a merged result', async () => {
    await seedWithResult('merged', 'abc');
    const fetched: string[] = [];
    const n = await reconcileOutcomes(dir, async (id) => { fetched.push(id); return null; }, now);
    expect(n).toBe(0);
    expect(fetched).toEqual([]);
  });

  it('does not duplicate a non-merged result across repeated reconcile passes', async () => {
    await seedWithResult('completed');
    const f = async () => ({ status: 'done', merge_commit: null, quality_score: null });
    expect(await reconcileOutcomes(dir, f, now)).toBe(0);
    expect(await reconcileOutcomes(dir, f, now)).toBe(0);
    expect(await results()).toHaveLength(1);
  });

  it('links merged result to decisions', async () => {
    await seed([['task-1-a', 60]]);
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(120), id: 'D-1', title: 't', status: 'tasked', taskIds: ['task-1-a'] });
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'abc', quality_score: 9 }), now);
    const d = (await readDecisions(dir)).find((x) => x.id === 'D-1')!;
    expect(d.status).toBe('merged');
    expect(d.mergedAt).toBeTruthy();
    expect(d.mergeCommit).toBe('abc');
  });
});

describe('computeRunOutcomeScores', () => {
  const c = (runId: string, taskId: string): OutcomeEntry => ({ ts: 't', runId, taskId, kind: 'created' });
  const r = (taskId: string, result: 'merged' | 'completed' | 'failed', reviewScore: number | null = null): OutcomeEntry => ({
    ts: 't', taskId, kind: 'result', result, reviewScore, mergeCommit: null, costUsd: null, createdByRunId: null,
  });

  it('averages merged score and failed', () => {
    const m = computeRunOutcomeScores([c('r1', 'a'), c('r1', 'b'), r('a', 'merged', 9), r('b', 'failed')]);
    expect(m.get('r1')).toEqual({ score: 4.5, resolved: 2 });
  });
  it('defaults merged without score to 7, completed to 5', () => {
    const m = computeRunOutcomeScores([c('r1', 'a'), c('r2', 'b'), r('a', 'merged'), r('b', 'completed')]);
    expect(m.get('r1')?.score).toBe(7);
    expect(m.get('r2')?.score).toBe(5);
  });
  it('penalises rejections and testing failures when rejectionCount is known', () => {
    const mk = (rc: number | null, tf: number | null, rs: number | null = 9): OutcomeEntry => ({
      ts: 't', taskId: 'a', kind: 'result', result: 'merged', reviewScore: rs, mergeCommit: null, costUsd: null,
      createdByRunId: null, rejectionCount: rc, testingFailureTotal: tf,
    });
    const score = (e: OutcomeEntry) => computeRunOutcomeScores([c('r1', 'a'), e]).get('r1')?.score;
    expect(OUTCOME_SCORE_VERSION).toBe(2);
    expect(score(mk(0, 0))).toBe(10);
    expect(score(mk(1, 0))).toBe(7);
    expect(score(mk(2, 0))).toBe(4);
    expect(score(mk(5, 0))).toBe(4);
    expect(score(mk(0, 2))).toBe(9);
    expect(score(mk(2, 1))).toBe(3);
    expect(score(mk(null, 3, 8))).toBe(8);
    expect(score(mk(null, null, null))).toBe(7);
  });
  it('later result supersedes and unresolved runs are absent', () => {
    const m = computeRunOutcomeScores([c('r1', 'a'), c('r2', 'b'), r('a', 'failed'), r('a', 'merged', 8)]);
    expect(m.get('r1')?.score).toBe(8);
    expect(m.has('r2')).toBe(false);
  });
});

describe('summarizeOutcomes run scores', () => {
  it('includes runsScored and avgRunOutcomeScore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'outc-'));
    try {
      expect(await summarizeOutcomes(dir)).toMatchObject({ runsScored: 0, avgRunOutcomeScore: null });
      await recordCreatedTasks(dir, 'run1', ['task-1-a']);
      await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a' });
      expect(await summarizeOutcomes(dir)).toMatchObject({ runsScored: 1, avgRunOutcomeScore: 5 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('rejection counts', () => {
  it('reconcile records rejection_count 0', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    await writeFile(join(dir, 'outcomes.jsonl'), JSON.stringify({ ts: '2026-01-01T10:00:00Z', runId: 'r1', taskId: 't1', kind: 'created' }) + '\n');
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'abc', quality_score: 9, rejection_count: 0 }), now);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ result: 'merged', rejectionCount: 0, source: 'reconcile' });
  });
  it('reconcile persists nit_round_count and the task is not first-pass', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    await writeFile(join(dir, 'outcomes.jsonl'), JSON.stringify({ ts: '2026-01-01T10:00:00Z', runId: 'r1', taskId: 't1', kind: 'created' }) + '\n');
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'm', quality_score: 9, rejection_count: 0, nit_round_count: 2 }), now);
    expect((await readOutcomes(dir)).at(-1)).toMatchObject({ result: 'merged', nitRoundCount: 2, source: 'reconcile' });
    expect(await summarizeOutcomes(dir)).toMatchObject({ objective: { firstPassRate: 0 } });
  });
  it('reconcile defaults a missing rejection_count by result', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const seedOne = () => writeFile(join(dir, 'outcomes.jsonl'), JSON.stringify({ ts: '2026-01-01T10:00:00Z', runId: 'r1', taskId: 't1', kind: 'created' }) + '\n');
    const last = async () => (await readOutcomes(dir)).at(-1);
    await seedOne();
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'm1', quality_score: 9 }), now);
    expect(await last()).toMatchObject({ result: 'merged', rejectionCount: 0 });
    expect(await summarizeOutcomes(dir)).toMatchObject({ rejectionKnown: 1, firstPassRate: 1 });
    await rm(join(dir, 'outcomes.jsonl'));
    await seedOne();
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: 'm1', quality_score: 9, rejection_count: 2 }), now);
    expect(await last()).toMatchObject({ result: 'merged', rejectionCount: 2 });
    await rm(join(dir, 'outcomes.jsonl'));
    await seedOne();
    await reconcileOutcomes(dir, async () => ({ status: 'failed', merge_commit: null, quality_score: null }), now);
    expect(await last()).toMatchObject({ result: 'failed', rejectionCount: null });
    await rm(join(dir, 'outcomes.jsonl'));
    await seedOne();
    await reconcileOutcomes(dir, async () => ({ status: 'done', merge_commit: null, quality_score: null }), now);
    expect(await last()).toMatchObject({ result: 'completed', rejectionCount: null });
  });
  it('summarizes first-pass rate over known counts only', async () => {
    const ids = ['t1', 't2', 't3', 't4'];
    await recordCreatedTasks(dir, 'r', ids);
    const counts = [0, 1, 0, undefined];
    for (const [i, id] of ids.entries()) {
      await recordTaskResult(dir, 'task_completed', { task_id: id, merge_commit: `m${i}`, ...(counts[i] !== undefined ? { rejection_count: counts[i] } : {}) });
    }
    expect(await summarizeOutcomes(dir)).toMatchObject({ firstPassRate: 2 / 3, avgRejections: 1 / 3, rejectionKnown: 3, runsScored: 1 });
  });
  it('is null when no counts are known', async () => {
    await recordCreatedTasks(dir, 'r', ['t1']);
    await recordTaskResult(dir, 'task_completed', { task_id: 't1', merge_commit: 'm' });
    expect(await summarizeOutcomes(dir)).toMatchObject({ firstPassRate: null, avgRejections: null, rejectionKnown: 0 });
  });
});

describe('recordTaskResult for tasks without a created line', () => {
  const decisionLines = async () => (await readFile(join(dir, 'decisions.jsonl'), 'utf-8')).trim().split('\n');
  const seedDecision = () => appendDecisionLine(dir, {
    kind: 'decision', ts: new Date().toISOString(), id: 'D-1', title: 't', status: 'tasked', taskIds: ['chat-task'],
  });
  const merge = { task_id: 'chat-task', merge_commit: 'abc', review_score: 8 };

  it('folds the decision as merged and records a tagged outcomes line', async () => {
    await seedDecision();
    expect(await recordTaskResult(dir, 'task_completed', merge)).toBe(true);
    const d = (await readDecisions(dir)).find((x) => x.id === 'D-1')!;
    expect(d.status).toBe('merged');
    expect(d.firstMergedAt).toBeTruthy();
    expect(await readOutcomes(dir)).toHaveLength(1);
  });

  it('does not append a second decision line for a repeated merge event', async () => {
    await seedDecision();
    await recordTaskResult(dir, 'task_completed', merge);
    const before = (await decisionLines()).length;
    await recordTaskResult(dir, 'task_completed', merge);
    expect((await decisionLines()).length).toBe(before);
  });

  it('records lastFailureAt on task_failed', async () => {
    await seedDecision();
    await recordTaskResult(dir, 'task_failed', { task_id: 'chat-task' });
    expect((await readDecisions(dir)).find((x) => x.id === 'D-1')!.lastFailureAt).toBeTruthy();
    expect(await readOutcomes(dir)).toHaveLength(1);
  });

  it('writes exactly one tagged result line and none on re-delivery', async () => {
    expect(await recordTaskResult(dir, 'task_completed', merge)).toBe(true);
    expect(await recordTaskResult(dir, 'task_completed', merge)).toBe(false);
    const lines = await readOutcomes(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'result', createdByRunId: null, origin: 'tagged', result: 'merged' });
  });

  it('summarizes created-only fields separately from the objective block', async () => {
    await recordCreatedTasks(dir, 'r', ['t1', 't2']);
    await recordTaskResult(dir, 'task_completed', { task_id: 't1', merge_commit: 'a', rejection_count: 0 });
    await recordTaskResult(dir, 'task_completed', { task_id: 't2', merge_commit: 'b', rejection_count: 1 });
    await recordTaskResult(dir, 'task_completed', { task_id: 'chat', merge_commit: 'c', rejection_count: 0 });
    const s = await summarizeOutcomes(dir);
    expect(s).toMatchObject({ created: 2, merged: 2, mergedRate: 1, firstPassRate: 0.5 });
    expect(s.objective).toMatchObject({ merged: 3, rejectionKnown: 3 });
    expect(s.objective!.firstPassRate).toBeCloseTo(2 / 3);
    expect(computeRunOutcomeScores(await readOutcomes(dir)).get('r')?.resolved).toBe(2);
    expect([...computeRunOutcomeScores(await readOutcomes(dir)).keys()]).toEqual(['r']);
  });

  it('counts a tagged task_failed in objective.failed', async () => {
    await recordTaskResult(dir, 'task_failed', { task_id: 'chat-x' });
    const s = await summarizeOutcomes(dir);
    expect(s.objective!.failed).toBe(1);
    expect(s.failed).toBe(0);
  });
});

describe('backfillOutcomesFromEvents', () => {
  const ev = (type: string, timestamp: string, payload: Record<string, unknown>) => JSON.stringify({ type, timestamp, payload });
  const writeEvents = (lines: string[]) => writeFile(join(dir, 'events.jsonl'), lines.join('\n') + '\n');

  it('writes missing lines once, uses event ts, leaves decisions untouched', async () => {
    await writeEvents([
      ev('task_completed', '2026-01-01T00:00:00.000Z', { task_id: 'task-1-a', project_id: 'p1', merge_commit: 'abc', rejection_count: 0 }),
      ev('task_completed', '2026-01-02T00:00:00.000Z', { task_id: 'task-2-b', project_id: 'p2' }),
      ev('task_failed', '2026-01-03T00:00:00.000Z', { task_id: 'task-3-c', project_id: 'p1' }),
      ev('task_completed', '2026-01-04T00:00:00.000Z', { task_id: 'task-4-d', merge_commit: 'old' }),
      ev('task_completed', '2026-01-05T00:00:00.000Z', { task_id: 'task-4-d', merge_commit: 'new' }),
      ev('task_completed', '2026-01-06T00:00:00.000Z', { task_id: 'task-5-e', merge_commit: 'zzz' }),
    ]);
    await recordCreatedTasks(dir, 'run-1', ['task-4-d']);
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-5-e', merge_commit: 'zzz' });
    const before = await readOutcomes(dir);

    expect(await backfillOutcomesFromEvents(dir)).toBe(3);
    expect(await backfillOutcomesFromEvents(dir)).toBe(0);

    const all = await readOutcomes(dir);
    expect(all.slice(0, before.length)).toEqual(before);
    const results = all.filter((e) => e.kind === 'result' && e.source === 'backfill');
    expect(results.map((r) => r.taskId).sort()).toEqual(['task-1-a', 'task-3-c', 'task-4-d']);
    const a = results.find((r) => r.taskId === 'task-1-a') as any;
    expect(a).toMatchObject({ ts: '2026-01-01T00:00:00.000Z', result: 'merged', origin: 'tagged', project: 'p1' });
    const d = results.find((r) => r.taskId === 'task-4-d') as any;
    expect(d.mergeCommit).toBe('new');
    expect(d.origin).toBeUndefined();
    expect(await readDecisions(dir)).toEqual([]);
  });

  it('persists nit_round_count from events; null when absent', async () => {
    await writeEvents([
      ev('task_completed', '2026-01-01T00:00:00.000Z', { task_id: 'task-1-a', merge_commit: 'a', nit_round_count: 1 }),
      ev('task_completed', '2026-01-02T00:00:00.000Z', { task_id: 'task-2-b', merge_commit: 'b' }),
    ]);
    expect(await backfillOutcomesFromEvents(dir)).toBe(2);
    const all = await readOutcomes(dir);
    expect(all.find((r) => r.taskId === 'task-1-a')).toMatchObject({ nitRoundCount: 1, source: 'backfill' });
    expect(all.find((r) => r.taskId === 'task-2-b')).toMatchObject({ nitRoundCount: null, source: 'backfill' });
  });

  it('is a no-op without events.jsonl', async () => {
    expect(await backfillOutcomesFromEvents(dir)).toBe(0);
  });
});

describe('cost and byProject KPIs', () => {
  it('costPerMerged ignores null costs; byProject groups', async () => {
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', project_id: 'p1', merge_commit: 'a', cost_usd: 1, rejection_count: 0 });
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-2-b', project_id: 'p1', merge_commit: 'b', cost_usd: 3, rejection_count: 1 });
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-3-c', project_id: 'p2', merge_commit: 'c', rejection_count: 0 });
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-4-d', merge_commit: 'd', rejection_count: 0 });
    const o = (await summarizeOutcomes(dir)).objective!;
    expect(o.merged).toBe(4);
    expect(o.costKnown).toBe(2);
    expect(o.costPerMerged).toBe(2);
    expect(Object.keys(o.byProject!).sort()).toEqual(['p1', 'p2', 'unknown']);
    expect(o.byProject!['p1']).toMatchObject({ merged: 2, firstPassRate: 0.5, costPerMerged: 2 });
    expect(o.byProject!['p2']!.firstPassRate).toBe(1);
    expect(o.byProject!['p2']!.costPerMerged).toBeNull();
  });
});

describe('multi-task decision merge linking', () => {
  const mk = async (project?: string) => {
    await recordCreatedTasks(dir, 'run-1', ['a', 'b']);
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-01-01T00:00:00.000Z', id: 'D-1', title: 't', status: 'tasked', taskIds: ['a', 'b'], ...(project ? { project } : {}) });
  };
  const get = async () => (await readDecisions(dir)).find((d) => d.id === 'D-1')!;

  it('waits for every task, then merges with the last commit', async () => {
    await mk();
    await recordTaskResult(dir, 'task_completed', { task_id: 'a', merge_commit: 'c1' });
    let d = await get();
    expect(d.status).toBe('tasked');
    expect(d.rationale).toBe('partial merge: a merged c1; waiting for b');
    await recordTaskResult(dir, 'task_completed', { task_id: 'b', merge_commit: 'c2' });
    d = await get();
    expect(d.status).toBe('merged');
    expect(d.mergeCommit).toBe('c2');
  });

  it('records a merge on a decision closed as superseded or rejected, but not a completed card without a merge', async () => {
    for (const status of ['superseded', 'rejected'] as const) {
      await appendDecisionLine(dir, { kind: 'decision', ts: '2026-01-01T00:00:00.000Z', id: `D-${status}`, title: 't', status, taskIds: [`t-${status}`] });
      await recordTaskResult(dir, 'task_completed', { task_id: `t-${status}` });
      expect((await readDecisions(dir)).find((d) => d.id === `D-${status}`)).toMatchObject({ status });
      await recordTaskResult(dir, 'task_completed', { task_id: `t-${status}`, merge_commit: 'c9', review_score: 9 });
      const d = (await readDecisions(dir)).find((x) => x.id === `D-${status}`)!;
      expect(d).toMatchObject({ status: 'merged', mergeCommit: 'c9', reviewScore: 9 });
      expect(d.rationale).toBe(`t-${status} merged c9 after the decision was ${status}`);
    }
  });

  it('treats a completed card without a merge as resolved, in either order', async () => {
    await mk();
    await recordTaskResult(dir, 'task_completed', { task_id: 'a' });
    expect((await get()).status).toBe('tasked');
    await recordTaskResult(dir, 'task_completed', { task_id: 'b', merge_commit: 'c2' });
    expect(await get()).toMatchObject({ status: 'merged', mergeCommit: 'c2' });
  });

  it('merges when the merge came first and the void card completes later', async () => {
    await mk();
    await recordTaskResult(dir, 'task_completed', { task_id: 'b', merge_commit: 'c2' });
    expect((await get()).status).toBe('tasked');
    await recordTaskResult(dir, 'task_completed', { task_id: 'a' });
    expect(await get()).toMatchObject({ status: 'merged', mergeCommit: 'c2' });
  });

  it('a commit change on an already merged decision resets firstMergedAt and clears liveAt', async () => {
    await mk();
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-01-02T00:00:00.000Z', id: 'D-1', status: 'merged', mergedAt: '2026-01-02T00:00:00.000Z', mergeCommit: 'c1' });
    const before = Date.now();
    await recordTaskResult(dir, 'task_completed', { task_id: 'b', merge_commit: 'c2' });
    const d = await get();
    expect(d.status).toBe('merged');
    expect(d.mergeCommit).toBe('c2');
    expect(Date.parse(d.firstMergedAt!)).toBeGreaterThanOrEqual(before);
    expect(d.liveAt).toBeUndefined();
  });

  it('records failures without changing status', async () => {
    await mk();
    await recordTaskResult(dir, 'task_failed', { task_id: 'a' });
    const d = await get();
    expect(d.status).toBe('tasked');
    expect(d.lastFailureAt).toBeTruthy();
  });
});

describe('A/B winner linking to the forked parent decision', () => {
  const seed = (extra: Record<string, unknown> = {}) => appendDecisionLine(dir, {
    kind: 'decision', ts: '2026-01-01T00:00:00.000Z', id: 'D-1', title: 't', status: 'tasked', taskIds: ['parent', 'other'], ...extra,
  });
  const stub = (parent: string | null) => {
    const calls: string[] = [];
    return { calls, fn: async (id: string) => { calls.push(id); return parent; } };
  };

  it('moves the decision listing the forked parent to merged when the child merges', async () => {
    await seed();
    const s = stub('parent');
    await recordTaskResult(dir, 'task_completed', { task_id: 'child', merge_commit: 'abc123' }, s.fn);
    const [d] = await readDecisions(dir);
    expect(d!.taskIds).toEqual(['child', 'other']);
    expect(d!.status).toBe('tasked'); // 'other' is still unresolved
    expect(s.calls).toEqual(['child']);

    await recordTaskResult(dir, 'task_completed', { task_id: 'other', merge_commit: 'def456' }, s.fn);
    const [after] = await readDecisions(dir);
    expect(after!.status).toBe('merged');
    expect(after!.mergeCommit).toBe('def456');
  });

  it('remaps every open decision listing the parent and leaves closed ones untouched', async () => {
    await seed({ taskIds: ['parent', 'x'] });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-01-01T00:00:01.000Z', id: 'D-2', title: 't2', status: 'tasked', taskIds: ['parent'] });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-01-01T00:00:02.000Z', id: 'D-3', title: 't3', status: 'rejected', taskIds: ['parent'] });
    const s = stub('parent');
    await recordTaskResult(dir, 'task_completed', { task_id: 'child', merge_commit: 'abc' }, s.fn);
    const byId = Object.fromEntries((await readDecisions(dir)).map((d) => [d.id, d]));
    expect(byId['D-1']).toMatchObject({ status: 'tasked', taskIds: ['child', 'x'] });
    expect(byId['D-2']).toMatchObject({ status: 'merged', mergeCommit: 'abc', taskIds: ['child'] });
    expect(byId['D-3']).toMatchObject({ status: 'rejected', taskIds: ['parent'] });
    expect(s.calls).toHaveLength(1);
  });

  it('marks a single-task decision merged with the child merge commit', async () => {
    await seed({ taskIds: ['parent'] });
    await recordTaskResult(dir, 'task_completed', { task_id: 'child', merge_commit: 'abc123' }, stub('parent').fn);
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({ status: 'merged', mergeCommit: 'abc123', taskIds: ['child'] });
  });

  it('leaves the decision untouched for a non-merged sibling variant', async () => {
    await seed({ taskIds: ['parent'] });
    const s = stub('parent');
    await recordTaskResult(dir, 'task_completed', { task_id: 'sibling' }, s.fn);
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({ status: 'tasked', taskIds: ['parent'] });
    expect(s.calls).toEqual([]);
  });

  it('writes nothing when the parent is null, the lookup throws, or the decision is closed', async () => {
    await seed({ taskIds: ['parent'] });
    expect(await recordTaskResult(dir, 'task_completed', { task_id: 'c1', merge_commit: 'a1' }, stub(null).fn)).toBe(true);
    expect(await recordTaskResult(dir, 'task_completed', { task_id: 'c2', merge_commit: 'a2' }, async () => { throw new Error('board down'); })).toBe(true);
    expect((await readDecisions(dir))[0]).toMatchObject({ status: 'tasked', taskIds: ['parent'] });

    await appendDecisionLine(dir, { kind: 'update', ts: '2026-01-02T00:00:00.000Z', id: 'D-1', status: 'rejected' });
    await linkAbWinnerToParentDecision(dir, 'c3', 'a3', stub('parent').fn);
    expect((await readDecisions(dir))[0]!.taskIds).toEqual(['parent']);
  });

  it('does not call the board when a decision already lists the child', async () => {
    await seed({ taskIds: ['child'] });
    const s = stub('parent');
    await recordTaskResult(dir, 'task_completed', { task_id: 'child', merge_commit: 'abc123' }, s.fn);
    expect(s.calls).toEqual([]);
    expect((await readDecisions(dir))[0]!.status).toBe('merged');
  });

  it('keeps the latest merge commit when a duplicate is folded after another task merged', async () => {
    await seed({ taskIds: ['parent', 'other'] });
    const ev = { task_id: 'child', merge_commit: 'commitA' };
    await recordTaskResult(dir, 'task_completed', ev, async () => { throw new Error('board down'); });
    await new Promise((r) => setTimeout(r, 5));
    await recordTaskResult(dir, 'task_completed', { task_id: 'other', merge_commit: 'commitB' }, stub(null).fn);
    await recordTaskResult(dir, 'task_completed', ev, stub('parent').fn);
    expect((await readDecisions(dir))[0]).toMatchObject({ status: 'merged', mergeCommit: 'commitB', taskIds: ['child', 'other'] });
  });

  it('folds the decision on redelivery when the first lookup failed but the outcome was already recorded', async () => {
    await seed({ taskIds: ['parent'] });
    const ev = { task_id: 'child', merge_commit: 'abc123' };
    expect(await recordTaskResult(dir, 'task_completed', ev, async () => { throw new Error('board down'); })).toBe(true);
    expect((await readDecisions(dir))[0]!.status).toBe('tasked');

    // Same event redelivered (e.g. after a restart): outcome is a duplicate, return value unchanged.
    expect(await recordTaskResult(dir, 'task_completed', ev, stub('parent').fn)).toBe(false);
    expect((await readDecisions(dir))[0]).toMatchObject({ status: 'merged', mergeCommit: 'abc123', taskIds: ['child'] });
    expect((await readOutcomes(dir)).filter((e) => e.kind === 'result' && e.taskId === 'child')).toHaveLength(1);
  });

  it('keeps a task added by a concurrent locked update while the parent lookup was in flight', async () => {
    await seed({ taskIds: ['parent'] });
    const fetchParent = async () => {
      await withLedgerLock(dir, async () => {
        await appendDecisionLine(dir, { kind: 'update', ts: '2026-01-02T00:00:00.000Z', id: 'D-1', taskIds: ['parent', 'added'] });
      });
      return 'parent';
    };
    await recordTaskResult(dir, 'task_completed', { task_id: 'child', merge_commit: 'abc123' }, fetchParent);
    const [d] = await readDecisions(dir);
    expect(d!.taskIds).toEqual(['child', 'added']);
    expect(d!.status).toBe('tasked'); // 'added' is still unresolved
  });
});
