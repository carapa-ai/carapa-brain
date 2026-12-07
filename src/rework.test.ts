import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReviewHistory } from './board-client';
import { readOutcomes, recordReworkReasons, summarizeOutcomes } from './outcomes';
import type { ReworkRound } from './outcomes';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'rework-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const result = (taskId: string, rejectionCount: number | null, r = 'merged') =>
  JSON.stringify({ ts: 't', taskId, kind: 'result', result: r, reviewScore: 8, mergeCommit: 'c', costUsd: null, createdByRunId: null, rejectionCount });
const seed = (lines: string[]) => writeFile(join(dir, 'outcomes.jsonl'), lines.join('\n') + '\n');

describe('parseReviewHistory', () => {
  it('parses valid JSON string', () => {
    const raw = JSON.stringify([{ timestamp: 'x', commit: 'abc', summary: 's', issues: [{ text: 'a' }, { text: 'Non-blocking b' }] }]);
    expect(parseReviewHistory(raw)).toEqual([{ timestamp: 'x', commit: 'abc', summary: 's', issues: ['a', 'Non-blocking b'] }]);
  });
  it('gives [] for invalid or missing', () => {
    expect(parseReviewHistory('{nope')).toEqual([]);
    expect(parseReviewHistory(undefined)).toEqual([]);
    expect(parseReviewHistory('{"a":1}')).toEqual([]);
  });
});

describe('recordReworkReasons', () => {
  const rounds: ReworkRound[] = [{ summary: 'x'.repeat(300), issues: Array.from({ length: 8 }, (_, i) => (i === 0 ? 'Non-blocking ' : '') + 'y'.repeat(200)) }];

  it('appends truncated rework lines once (idempotent)', async () => {
    await seed([result('t1', 2), result('t2', 0), result('t3', 1, 'completed')]);
    const calls: string[] = [];
    const fetch = async (id: string) => { calls.push(id); return rounds; };
    expect(await recordReworkReasons(dir, fetch)).toBe(1);
    expect(await recordReworkReasons(dir, fetch)).toBe(0);
    expect(calls).toEqual(['t1']);
    const w = (await readOutcomes(dir)).filter((e) => e.kind === 'rework');
    expect(w).toHaveLength(1);
    const r = (w[0] as any).rounds[0];
    expect(r.summary).toHaveLength(240);
    expect(r.issues).toHaveLength(6);
    expect(r.issues[0]).toHaveLength(120);
    expect(r.nonBlocking).toBe(1);
    const raw = await readFile(join(dir, 'outcomes.jsonl'), 'utf-8');
    expect(raw.startsWith(result('t1', 2))).toBe(true);
  });

  it('caps at 10 per pass', async () => {
    await seed(Array.from({ length: 15 }, (_, i) => result(`t${i}`, 1)));
    expect(await recordReworkReasons(dir, async () => rounds)).toBe(10);
    expect(await recordReworkReasons(dir, async () => rounds)).toBe(5);
  });

  it('skips tasks the board cannot return', async () => {
    await seed([result('t1', 1)]);
    expect(await recordReworkReasons(dir, async () => null)).toBe(0);
  });

  it('summarizes counts', async () => {
    await seed([result('t1', 1), result('t2', 2), result('t3', 1)]);
    const by: Record<string, ReworkRound[]> = {
      t1: [{ summary: 's', issues: ['blocker'] }],
      t2: [{ summary: 's', issues: ['a', 'Non-blocking b'] }, { summary: 's', issues: ['c'] }],
      t3: [],
    };
    await recordReworkReasons(dir, async (id) => by[id]);
    const s = await summarizeOutcomes(dir);
    expect(s.objective?.rework).toEqual({ reasonsKnown: 2, issues: 4, nonBlockingIssues: 1, singleBlockingRejections: 1 });
  });
});
