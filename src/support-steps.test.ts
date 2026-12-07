import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildRunContext, summarizeSupportSteps, updateObjectiveCostTotal } from './processor';
import type { ObjectiveState, QueueItem } from './types';

const NOW = Date.parse('2026-10-12T12:00:00Z');
const line = (kind: string, status: string, ts: string, extra: object = {}) =>
  JSON.stringify({ kind, status, timestamp: ts, model: 'qwen3.5:64k', error: status === 'failed' ? 'model not found' : null, ...extra });

describe('summarizeSupportSteps', () => {
  test('aggregates per kind within 7d and skips bad lines', () => {
    const lines = [
      line('curator', 'failed', '2026-10-12T10:00:00Z'),
      line('curator', 'failed', '2026-10-11T10:00:00Z'),
      line('curator', 'failed', '2026-10-10T10:00:00Z', { error: 'x'.repeat(300) }),
      line('curator', 'failed', '2026-10-04T10:00:00Z'),
      line('reflection', 'completed', '2026-10-12T09:00:00Z'),
      line('reflection', 'completed', '2026-10-12T08:00:00Z'),
      line('reflection', 'failed', '2026-10-12T07:00:00Z'),
      '{not json',
      line('curator', 'failed', 'garbage'),
    ].join('\n');
    const r = summarizeSupportSteps(lines, NOW);
    expect(r.curator).toMatchObject({ attempts: 3, failed: 3, failureRate: 1, lastModel: 'qwen3.5:64k', lastError: 'model not found' });
    expect(r.reflection).toMatchObject({ attempts: 3, failed: 1 });
  });

  test('truncates error to 200 chars', () => {
    const r = summarizeSupportSteps(line('curator', 'failed', '2026-10-12T10:00:00Z', { error: 'x'.repeat(300) }), NOW);
    expect(r.curator.lastError?.length).toBe(200);
  });
});

describe('updateObjectiveCostTotal', () => {
  test('works without llm-steps.jsonl', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'support-steps-'));
    await writeFile(join(dir, 'run-stats.jsonl'), '');
    await writeFile(join(dir, 'state.json'), JSON.stringify({ metrics: {} }));
    await updateObjectiveCostTotal(dir);
    const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf-8'));
    expect(state.metrics.supportSteps7d.curator.attempts).toBe(0);
    expect(state.metrics.supportSteps7d.curator.failureRate).toBeNull();
  });
});

describe('buildRunContext support-step warning', () => {
  const item = {
    objectiveId: 'obj-1',
    projectId: 'p',
    triggerEvent: { type: 'cron_triggered', payload: {} },
  } as unknown as QueueItem;
  const stateWith = (step: object) => ({
    objectiveId: 'obj-1', projectId: 'p', status: 'active', progress: 0,
    metrics: { supportSteps7d: { curator: step } },
  }) as unknown as ObjectiveState;
  const base = {
    attempts: 3, failed: 3, failureRate: 1, lastError: 'model not found', lastModel: 'qwen3.5:64k',
    consecutiveFailures: 0, consecutiveSuccesses: 0, lastStatus: 'ok', lastSuccessAt: null, attempts24h: 0, failed24h: 0,
  };
  const promptFor = (lines: string[]) => {
    const summary = summarizeSupportSteps(lines.join('\n'), NOW);
    return { summary, prompt: buildRunContext(item, stateWith(summary.curator)) };
  };

  test('warns when failing', () => {
    expect(buildRunContext(item, stateWith({ ...base, consecutiveFailures: 3, failed24h: 3, attempts24h: 3 }))).toContain(
      'WARNING: curator support step is failing: 3 consecutive failures, 3/3 in 24h (latest failure: model qwen3.5:64k: model not found; last success: none in 7d).',
    );
  });
  test('silent when healthy', () => {
    expect(buildRunContext(item, stateWith({ ...base, consecutiveFailures: 2, attempts24h: 3, failed24h: 2 }))).not.toContain('WARNING');
    expect(buildRunContext(item, stateWith({ ...base, attempts24h: 4, failed24h: 1 }))).not.toContain('WARNING');
  });
  test('(a) recovered after stale failures: no warning', () => {
    const lines = [
      ...Array.from({ length: 15 }, (_, i) => line('curator', 'failed', `2026-10-10T${String(i).padStart(2, '0')}:00:00Z`)),
      ...Array.from({ length: 10 }, (_, i) => line('curator', 'completed', `2026-10-12T0${i}:00:00Z`, { model: 'default' })),
    ];
    const { summary, prompt } = promptFor(lines);
    expect(summary.curator.consecutiveFailures).toBe(0);
    expect(summary.curator.lastStatus).toBe('ok');
    expect(prompt).not.toContain('WARNING');
  });
  test('(b) failure streak warns with latest model', () => {
    const lines = [
      line('curator', 'completed', '2026-10-12T05:00:00Z'),
      line('curator', 'completed', '2026-10-12T06:00:00Z'),
      line('curator', 'completed', '2026-10-12T07:00:00Z'),
      line('curator', 'failed', '2026-10-12T08:00:00Z'),
      line('curator', 'failed', '2026-10-12T09:00:00Z'),
      line('curator', 'failed', '2026-10-12T10:00:00Z', { model: 'bad-model' }),
    ];
    const { summary, prompt } = promptFor(lines);
    expect(summary.curator.consecutiveFailures).toBe(3);
    expect(summary.curator.lastStatus).toBe('failed');
    expect(summary.curator.lastSuccessAt).toBe('2026-10-12T07:00:00.000Z');
    expect(prompt).toContain('3 consecutive failures');
    expect(prompt).toContain('model bad-model');
  });
  test('(c) flaky alternating warns via 24h rate', () => {
    const lines = ['01', '02', '03', '04', '05', '06'].map((h, i) =>
      line('curator', i % 2 === 0 ? 'failed' : 'completed', `2026-10-12T${h}:00:00Z`));
    const { summary, prompt } = promptFor(lines);
    expect(summary.curator).toMatchObject({ consecutiveFailures: 0, lastStatus: 'ok', attempts24h: 6, failed24h: 3 });
    expect(prompt).toContain('WARNING: curator support step');
  });
  test('(d) streak is computed by timestamp, not file order', () => {
    const lines = [
      line('curator', 'failed', '2026-10-10T10:00:00Z'),
      line('curator', 'completed', '2026-10-10T11:00:00Z'),
      line('curator', 'failed', '2026-10-10T07:00:00Z'),
      line('curator', 'failed', '2026-10-10T08:00:00Z'),
      line('curator', 'failed', '2026-10-10T09:00:00Z'),
    ];
    const { summary, prompt } = promptFor(lines);
    expect(summary.curator.consecutiveFailures).toBe(0);
    expect(summary.curator.lastStatus).toBe('ok');
    expect(prompt).not.toContain('WARNING');
  });
  test('(e) old state without new fields does not warn', () => {
    const old = { attempts: 3, failed: 3, failureRate: 1, lastError: 'model not found', lastModel: 'qwen3.5:64k' };
    expect(buildRunContext(item, stateWith(old))).not.toContain('WARNING');
  });
  const outageThenRecovery = (kind: string, successes: number) => [
    ...Array.from({ length: 20 }, (_, i) => line(kind, 'failed', `2026-10-12T0${i % 10}:${String(i).padStart(2, '0')}:00Z`)),
    ...Array.from({ length: successes }, (_, i) => line(kind, 'completed', `2026-10-12T1${i}:00:00Z`, { model: 'default' })),
  ];
  test('(f) outage then 3 trailing successes: recovered, no warning', () => {
    const { summary, prompt } = promptFor(outageThenRecovery('curator', 3));
    expect(summary.curator).toMatchObject({ consecutiveFailures: 0, consecutiveSuccesses: 3, attempts24h: 23, failed24h: 20 });
    expect(prompt).not.toContain('WARNING');
  });
  test('(g) outage then only 2 trailing successes: still warns', () => {
    const { summary, prompt } = promptFor(outageThenRecovery('curator', 2));
    expect(summary.curator.consecutiveSuccesses).toBe(2);
    expect(prompt).toContain('WARNING: curator support step');
  });
  test('(h) trailing successes are counted per kind', () => {
    const lines = [...outageThenRecovery('curator', 2), ...outageThenRecovery('reflection', 3)];
    const summary = summarizeSupportSteps(lines.join('\n'), NOW);
    expect(summary.curator.consecutiveSuccesses).toBe(2);
    expect(summary.reflection.consecutiveSuccesses).toBe(3);
  });
  test('(i) old state without consecutiveSuccesses and rate >= 50% still warns', () => {
    const { consecutiveSuccesses: _omitted, ...old } = base;
    expect(buildRunContext(item, stateWith({ ...old, attempts24h: 10, failed24h: 6 }))).toContain('WARNING: curator support step');
  });
});
