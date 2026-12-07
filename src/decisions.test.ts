import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendDecisionLine, liveSince, readDecisions, readLedger, renderDecisionsSection, renderOpenView, sameCommit, summarizeDecisions,
} from './decisions';
import { logger } from './logger';
import { recordCreatedTasks, recordTaskResult } from './outcomes';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'decisions-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
const dec = (id: string, extra = {}) =>
  appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id, ...base, status: 'accepted', ...extra } as never);

describe('action closedAt', () => {
  const act = (ts: string, extra = {}) => appendDecisionLine(dir, { kind: 'action', ts, id: 'A-1', ...extra } as never);

  it('is the ts of the open to closed line, kept on restatement, cleared on reopen, set by a verdict auto-close', async () => {
    await dec('D-1', { status: 'merged' });
    await act('2026-11-01T00:00:00Z', { text: 'x', decisionId: 'D-1' });
    expect((await readLedger(dir)).actions[0]?.closedAt).toBeUndefined();
    await act('2026-11-02T00:00:00Z', { status: 'done' });
    await act('2026-11-03T00:00:00Z', { status: 'done' });
    expect((await readLedger(dir)).actions[0]?.closedAt).toBe('2026-11-02T00:00:00Z');
    await act('2026-11-04T00:00:00Z', { status: 'open' });
    expect((await readLedger(dir)).actions[0]?.closedAt).toBeUndefined();
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-11-05T00:00:00Z', id: 'D-1', verdict: 'kept' });
    expect((await readLedger(dir)).actions[0]).toMatchObject({ status: 'done', closedAt: '2026-11-05T00:00:00Z' });
  });
});

describe('readDecisions', () => {
  it('folds decision/update/verdict lines and skips malformed ones', async () => {
    await dec('d1', { taskIds: ['task-1-a'] });
    await writeFile(join(dir, 'decisions.jsonl'), 'garbage\n{"kind":"update","id":"nope","ts":"x"}\n{"x":1}\n', { flag: 'a' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'd1', status: 'tasked', title: 'T2' });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-03T00:00:00Z', id: 'd1', verdict: 'kept', measured: '+5%' });
    await writeFile(join(dir, 'decisions.jsonl'),
      '{"kind":"update","id":"d1","ts":"2026-10-02T12:00:00Z","status":"done","taskIds":"task-1-a","verdict":"kept","firstMergedAt":"2020-01-01T00:00:00Z"}\n', { flag: 'a' });
    const all = await readDecisions(dir);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: 'd1', title: 'T2', status: 'kept', verdict: 'kept', measured: '+5%', taskIds: ['task-1-a'] });
    expect(all[0]?.firstMergedAt).toBeUndefined();
  });
  it('returns [] when missing', async () => { expect(await readDecisions(dir)).toEqual([]); });
});

describe('summarizeDecisions', () => {
  it('counts decisions by status and verdict', async () => {
    await dec('open');
    await dec('rej', { status: 'rejected', rationale: 'no' });
    await dec('due', { status: 'merged' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'due', mergedAt: '2026-10-02T00:00:00Z' });
    await dec('fresh', { status: 'merged' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'fresh', mergedAt: '2026-10-05T00:00:00Z' });
    await dec('done', { status: 'merged' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'done', mergedAt: '2026-10-02T00:00:00Z' });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-05T00:00:00Z', id: 'done', verdict: 'iterate' });
    const s = await summarizeDecisions(dir);
    expect(s).toEqual({
      total: 5, open: 3, rejected: 1, merged: 3, measured: 1, kept: 0, iterate: 1, reverted: 0,
    });
  });
});

describe('task result linking', () => {
  it('merged result updates the linked decision', async () => {
    await dec('d1', { taskIds: ['task-1-a'], status: 'tasked' });
    await recordCreatedTasks(dir, 'run1', ['task-1-a']);
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: 'abc', review_score: 8 });
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({ status: 'merged', mergeCommit: 'abc', reviewScore: 8 });
    expect(d?.firstMergedAt).toBeTruthy();
  });
  it('failed result keeps status', async () => {
    await dec('d1', { taskIds: ['task-1-a'], status: 'tasked' });
    await recordCreatedTasks(dir, 'run1', ['task-1-a']);
    await recordTaskResult(dir, 'task_failed', { task_id: 'task-1-a' });
    const [d] = await readDecisions(dir);
    expect(d?.status).toBe('tasked');
    expect(d?.lastFailureAt).toBeTruthy();
  });
  it('unknown task touches nothing', async () => {
    await dec('d1', { taskIds: ['task-1-a'], status: 'tasked' });
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-9-z', merge_commit: 'abc' });
    const [d] = await readDecisions(dir);
    expect(d?.status).toBe('tasked');
    expect(d?.mergedAt).toBeUndefined();
  });
});

describe('renderDecisionsSection', () => {
  it('is empty without ledger', async () => { expect(await renderDecisionsSection(dir)).toBe(''); });
  it('lists open and recent rejections', async () => {
    const now = new Date('2026-10-12T00:00:00Z');
    await dec('o1', { title: 'Open one', metric: { name: 'cr', target: 5 } });
    await dec('r1', { title: 'Rej', status: 'rejected', rationale: 'too risky', ts: '2026-10-10T00:00:00Z' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-10T00:00:00Z', id: 'r1', status: 'rejected' });
    await dec('r2', { title: 'Old', status: 'rejected', rationale: 'old', ts: '2026-08-01T00:00:00Z' });
    await dec('m1', { status: 'merged' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'm1', mergedAt: '2026-10-02T00:00:00Z' });
    const out = await renderDecisionsSection(dir, now);
    expect(out).toContain('## Decisions');
    expect(out).toContain('o1 — Open one — accepted — cr target 5');
    expect(out).toContain('r1 — Rej — too risky');
    expect(out).not.toContain('r2 —');
    expect(out).not.toContain('Due for measurement');
  });
});

describe('applied status', () => {
  it('sets liveAt to the line ts; unknown status is an anomaly and ignored', async () => {
    await dec('D-1');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'D-1', status: 'applied' });
    await writeFile(join(dir, 'decisions.jsonl'), '{"kind":"update","id":"D-1","ts":"2026-10-03T00:00:00Z","status":"bogus"}\n', { flag: 'a' });
    const [d] = await readDecisions(dir);
    expect(d?.status).toBe('applied');
    expect(d?.liveAt).toBe('2026-10-02T00:00:00Z');
    const ledger = await readLedger(dir);
    expect(ledger.anomalies.some((a) => a.reason === 'unknown status "bogus"; status ignored')).toBe(true);
  });
});

describe('liveRequiredProjects (.agent/decisions.json)', () => {
  const NOW = new Date('2026-10-10T00:00:00Z');
  const setup = async (config: string | undefined) => {
    await mkdir(join(dir, '.agent'), { recursive: true });
    if (config !== undefined) await writeFile(join(dir, '.agent', 'decisions.json'), config);
    // D-1/D-2 live-required (composite part counts), D-3 other project; all merged days ago.
    await dec('D-1', { project: 'svc' });
    await dec('D-2', { project: 'x+svc ' });
    await dec('D-3', { project: 'other' });
    for (const id of ['D-1', 'D-2', 'D-3']) {
      await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:00Z', id, status: 'merged', mergedAt: '2026-10-02T00:00:00Z', mergeCommit: 'abc1234' });
    }
  };
  const byId = async () => Object.fromEntries((await readDecisions(dir)).map((d) => [d.id, d]));

  it('needs an explicit liveAt, skips applied auto-stamp, lists awaiting deploy; no file = all generic', async () => {
    await setup(JSON.stringify({ liveRequiredProjects: ['svc'] }));
    await dec('D-4', { project: 'svc' });
    await dec('D-5', { project: 'other' });
    // D-4 is recorded the way `brain-decision update --status applied --merge-commit` does: no mergedAt.
    for (const id of ['D-4', 'D-5']) {
      await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-03T00:00:00Z', id, status: 'applied', mergeCommit: 'abc1234' });
    }
    // D-6 is merged without mergedAt: it ships at its first merged line.
    await dec('D-6', { project: 'svc' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-03T00:00:00Z', id: 'D-6', status: 'merged', mergeCommit: 'abc1234' });
    const ds = await byId();
    expect(liveSince(ds['D-1']!)).toBeUndefined();
    expect(liveSince(ds['D-2']!)).toBeUndefined();
    expect(liveSince(ds['D-3']!)).toBe('2026-10-02T00:00:00Z'); // merge-time fallback
    expect(ds['D-4']!.liveAt).toBeUndefined();
    expect(ds['D-5']!.liveAt).toBe('2026-10-03T00:00:00Z');
    const awaiting = (await renderOpenView(dir, NOW)).match(/## Awaiting deploy[^\n]*\n\n- (.*)/)?.[1];
    expect(awaiting).toBe('D-1, D-2, D-4, D-6');

    // Restating applied/merged (still no mergedAt) must not restart the wait.
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-09T00:00:00Z', id: 'D-4', status: 'applied' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-09T00:00:00Z', id: 'D-6', status: 'merged' });
    expect((await renderOpenView(dir, NOW)).match(/## Awaiting deploy[^\n]*\n\n- (.*)/)?.[1]).toBe('D-1, D-2, D-4, D-6');

    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-04T00:00:00Z', id: 'D-1', liveAt: '2026-10-04T00:00:00Z' });
    expect(liveSince((await byId())['D-1']!)).toBe('2026-10-04T00:00:00Z');
    expect((await renderOpenView(dir, NOW)).match(/## Awaiting deploy[^\n]*\n\n- (.*)/)?.[1]).toBe('D-2, D-4, D-6');

    await rm(join(dir, '.agent', 'decisions.json'));
    expect(liveSince((await byId())['D-2']!)).toBe('2026-10-02T00:00:00Z');
    expect(await renderOpenView(dir, NOW)).toMatch(/## Awaiting deploy[^\n]*\n\n- none/);
  });

  it.each(['{not json', '{"liveRequiredProject":["svc"]}'])('treats invalid file %s as no live-required projects and warns once', async (config) => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await setup(config);
      expect(liveSince((await byId())['D-1']!)).toBe('2026-10-02T00:00:00Z');
      await byId();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('behaviour verification fields', () => {
  const verified = (ts = '2026-10-03T00:00:00Z') =>
    appendDecisionLine(dir, { kind: 'update', ts, id: 'D-1', behaviourVerifiedAt: ts, behaviourVerifiedNote: 'ok', behaviourVerifiedLevel: 'tests' } as never);

  it('reopening a decision clears behaviourVerifiedAt and note', async () => {
    await dec('D-1', { status: 'merged', mergeCommit: 'a1' });
    await verified();
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-04T00:00:00Z', id: 'D-1', verdict: 'iterate' });
    expect((await readDecisions(dir))[0]?.behaviourVerifiedAt).toBe('2026-10-03T00:00:00Z');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'D-1', status: 'tasked' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id: 'D-1', status: 'merged' });
    const [d] = await readDecisions(dir);
    expect(d?.behaviourVerifiedAt).toBeUndefined();
    expect(d?.behaviourVerifiedNote).toBeUndefined();
    expect(d?.behaviourVerifiedLevel).toBeUndefined();
  });

  it('a new mergeCommit clears it', async () => {
    await dec('D-1', { status: 'merged', mergeCommit: 'a1' });
    await verified();
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'D-1', mergeCommit: 'b2' });
    const [d] = await readDecisions(dir);
    expect(d?.behaviourVerifiedAt).toBeUndefined();
    expect(d?.behaviourVerifiedNote).toBeUndefined();
    expect(d?.behaviourVerifiedLevel).toBeUndefined();
  });

  it('ignores the legacy verifiedAt key', async () => {
    await dec('D-1', { status: 'merged' });
    await writeFile(join(dir, 'decisions.jsonl'), '{"kind":"update","id":"D-1","ts":"2026-10-03T00:00:00Z","verifiedAt":"2026-10-03T00:00:00Z"}\n', { flag: 'a' });
    expect((await readDecisions(dir))[0]?.behaviourVerifiedAt).toBeUndefined();
  });
});

describe('short/full SHA of the same commit', () => {
  const FULL = 'fc337460e34426d335946a8d6671af4fe71930c0';
  const SHORT = 'fc33746';
  const upd = (ts: string, extra: Record<string, unknown>) =>
    appendDecisionLine(dir, { kind: 'update', ts, id: 'D-1', ...extra } as never);
  const lines = async () => (await readFile(join(dir, 'decisions.jsonl'), 'utf-8')).trim().split('\n').length;
  const setup = async (first: string) => {
    await dec('D-1', { status: 'merged', mergeCommit: first, mergedAt: '2026-10-02T00:00:00Z' });
    await upd('2026-10-03T00:00:00Z', { liveAt: '2026-10-03T00:00:00Z', behaviourVerifiedAt: '2026-10-04T00:00:00Z', behaviourVerifiedNote: 'ok' });
  };

  it('sameCommit rules', () => {
    expect(sameCommit(FULL, SHORT)).toBe(true);
    expect(sameCommit(SHORT, FULL.toUpperCase())).toBe(true);
    expect(sameCommit('fc33', FULL)).toBe(false);
    expect(sameCommit('xyz1234', 'xyz1234abc')).toBe(false);
    expect(sameCommit('a1', 'a1')).toBe(true);
  });

  it('full then short prefix: nothing cleared, full SHA kept', async () => {
    await setup(FULL);
    await upd('2026-10-05T00:00:00Z', { mergeCommit: SHORT });
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({
      mergeCommit: FULL, liveAt: '2026-10-03T00:00:00Z', behaviourVerifiedAt: '2026-10-04T00:00:00Z',
      behaviourVerifiedNote: 'ok', firstMergedAt: '2026-10-02T00:00:00Z',
    });
  });

  it('short then full: nothing cleared, mergeCommit becomes full', async () => {
    await setup(SHORT);
    await upd('2026-10-05T00:00:00Z', { mergeCommit: FULL });
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({
      mergeCommit: FULL, liveAt: '2026-10-03T00:00:00Z', behaviourVerifiedAt: '2026-10-04T00:00:00Z',
      behaviourVerifiedNote: 'ok', firstMergedAt: '2026-10-02T00:00:00Z',
    });
  });

  it('two different full SHAs still clear', async () => {
    await setup(FULL);
    await upd('2026-10-05T00:00:00Z', { mergeCommit: 'a'.repeat(40), mergedAt: '2026-10-05T00:00:00Z' });
    const [d] = await readDecisions(dir);
    expect(d?.liveAt).toBeUndefined();
    expect(d?.behaviourVerifiedAt).toBeUndefined();
    expect(d?.firstMergedAt).toBe('2026-10-05T00:00:00Z');
  });

  it('prefix shorter than 7 is treated as different', async () => {
    await setup(FULL);
    await upd('2026-10-05T00:00:00Z', { mergeCommit: 'fc33' });
    expect((await readDecisions(dir))[0]?.liveAt).toBeUndefined();
  });

  it('task result with full SHA of the ledger short SHA appends no line', async () => {
    await dec('D-1', { taskIds: ['task-1-a'], status: 'merged', mergeCommit: SHORT });
    await recordCreatedTasks(dir, 'run1', ['task-1-a']);
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: SHORT });
    const before = await lines();
    await recordTaskResult(dir, 'task_completed', { task_id: 'task-1-a', merge_commit: FULL });
    const after = await readFile(join(dir, 'decisions.jsonl'), 'utf-8');
    expect(after.trim().split('\n').filter((l) => l.includes('"kind":"update"') && l.includes(FULL))).toHaveLength(0);
    expect(await lines()).toBe(before);
  });
});
