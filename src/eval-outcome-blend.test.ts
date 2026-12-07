import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'path';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import {
  effectiveRunScore,
  detectWastedRuns,
  detectWastedRunsByTrigger,
} from './evals';
import type { EvalResult } from './evals';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'carapa-blend-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeEval(runId: string, score: number): EvalResult {
  return {
    runId,
    timestamp: new Date().toISOString(),
    triggerType: 'cron_triggered',
    tasksCreated: 0,
    tasksCompleted: 0,
    stateChanged: false,
    dashboardUpdated: false,
    messagesOut: 0,
    rulesUpdated: false,
    score,
  };
}

async function writeEvals(scores: number[]): Promise<void> {
  const lines = scores.map((s, i) => JSON.stringify(makeEval(`run-${i + 1}`, s)));
  await writeFile(join(dir, 'evals.jsonl'), lines.join('\n') + '\n');
}

async function writeOutcomes(): Promise<void> {
  const lines = [
    { kind: 'created', taskId: 'task-1-aaa', runId: 'run-1' },
    { kind: 'result', taskId: 'task-1-aaa', result: 'merged', reviewScore: 8, createdByRunId: 'run-1' },
  ].map(l => JSON.stringify(l));
  await writeFile(join(dir, 'outcomes.jsonl'), lines.join('\n') + '\n');
}

describe('effectiveRunScore', () => {
  it('returns activity unchanged without an outcome and blends with one', () => {
    expect(effectiveRunScore(2.5, undefined)).toBe(2.5);
    expect(effectiveRunScore(2.5, 8)).toBe(5.8);
    expect(effectiveRunScore(10, 10)).toBe(10);
    expect(effectiveRunScore(0, 0)).toBe(0);
  });
});

describe('waste detection is unaffected by outcomes', () => {
  it('returns the same values with and without outcomes', async () => {
    await writeEvals([0, 1, 0]);
    const before = [
      await detectWastedRuns(dir, 3),
      await detectWastedRunsByTrigger(dir, 'cron_triggered', 3),
    ];
    await writeOutcomes();
    const after = [
      await detectWastedRuns(dir, 3),
      await detectWastedRunsByTrigger(dir, 'cron_triggered', 3),
    ];
    expect(after).toEqual(before);
    expect(before).toEqual([true, true]);
  });
});
