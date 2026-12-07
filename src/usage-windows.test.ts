import { describe, it, expect } from 'bun:test';
import { mkdtemp, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';


const { extractWeeklyWindow } = await import('./usage-context');
const { lastWindowSummary, recordUsageWindow } = await import('./usage-windows');

const acct = (windows: unknown) => ({ provider: 'anthropic', windows });
const usage = (resetsAt: string, usedPercent: number) => ({
  accounts: [acct([
    { label: '5-hour', usedPercent: 10 },
    { label: 'Weekly', usedPercent, resetsAt },
  ])],
});
const WEEK_MS = 7 * 86_400_000;
const dir = () => mkdtemp(join(tmpdir(), 'usage-windows-'));
const readJsonl = async (d: string) => (await readFile(join(d, 'usage-windows.jsonl'), 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));

describe('extractWeeklyWindow', () => {
  it('returns null for malformed input and never throws', () => {
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    for (const r of [
      null,
      { error: 'Provider usage unavailable' },
      { accounts: [{ provider: 'openai', windows: [] }] },
      { accounts: [acct([{ label: '5-hour', usedPercent: 1 }])] },
      { accounts: [acct([{ label: 'Weekly', usedPercent: NaN, resetsAt: resets }])] },
      { accounts: [acct([{ label: 'Weekly', usedPercent: 1, resetsAt: 'nope' }])] },
      { accounts: [acct([{ label: 'Weekly', usedPercent: 1 }])] },
    ]) {
      expect(extractWeeklyWindow(r)).toBeNull();
    }
  });

  it('extracts the weekly resetsAt and percent', () => {
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    expect(extractWeeklyWindow(usage(resets, 42.4))).toEqual({ resetsAt: resets, usedPercent: 42.4 });
  });
});

describe('recordUsageWindow', () => {
  it('creates no log line for consecutive observations with the same resetsAt', async () => {
    const d = await dir();
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await expect(readFile(join(d, 'usage-windows.jsonl'), 'utf-8')).rejects.toThrow();
  });

  it('updates the stored percent without appending while the window is unchanged', async () => {
    const d = await dir();
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 55 });
    const state = JSON.parse(await readFile(join(d, 'usage-windows.state.json'), 'utf-8')) as { lastPct: number };
    expect(state.lastPct).toBe(55);
    await expect(readFile(join(d, 'usage-windows.jsonl'), 'utf-8')).rejects.toThrow();
  });

  it('appends exactly one line with the previous window last percent on rollover', async () => {
    const d = await dir();
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 88 });
    const next = new Date(Date.parse(resets) + WEEK_MS).toISOString();
    await recordUsageWindow(d, { resetsAt: next, usedPercent: 5 });
    const lines = await readJsonl(d);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ windowEndedAt: resets, finalPct: 88 });
    const state = JSON.parse(await readFile(join(d, 'usage-windows.state.json'), 'utf-8')) as { resetsAt: string };
    expect(state.resetsAt).toBe(next);
  });

  it('initialises without appending on a missing or corrupt state file', async () => {
    const missing = await dir();
    await recordUsageWindow(missing, { resetsAt: new Date().toISOString(), usedPercent: 10 });
    await expect(readFile(join(missing, 'usage-windows.jsonl'), 'utf-8')).rejects.toThrow();

    const corrupt = await dir();
    await writeFile(join(corrupt, 'usage-windows.state.json'), 'not json{{{', 'utf-8');
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    await recordUsageWindow(corrupt, { resetsAt: resets, usedPercent: 10 });
    await expect(readFile(join(corrupt, 'usage-windows.jsonl'), 'utf-8')).rejects.toThrow();
    const state = JSON.parse(await readFile(join(corrupt, 'usage-windows.state.json'), 'utf-8')) as { resetsAt: string };
    expect(state.resetsAt).toBe(resets);
  });

  it('appends one history line per change and dedupes identical observations within 10 minutes', async () => {
    const d = await dir();
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    const readHistory = async () => (await readFile(join(d, 'usage-history.jsonl'), 'utf-8')).trim().split('\n').map((l) => JSON.parse(l));
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    expect(await readHistory()).toHaveLength(1);
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 41 });
    const lines = await readHistory();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ resetsAt: resets, weeklyPct: 40 });
    expect(lines[1]).toMatchObject({ resetsAt: resets, weeklyPct: 41 });
    expect(Number.isNaN(Date.parse(lines[1].ts))).toBe(false);
  });

  it('dedupes an identical observation whose resetsAt jitters by milliseconds', async () => {
    const d = await dir();
    const resets = new Date(Date.now() + WEEK_MS / 2).toISOString();
    await recordUsageWindow(d, { resetsAt: resets, usedPercent: 40 });
    await recordUsageWindow(d, { resetsAt: new Date(Date.parse(resets) + 26).toISOString(), usedPercent: 40 });
    const lines = (await readFile(join(d, 'usage-history.jsonl'), 'utf-8')).trim().split('\n');
    expect(lines).toHaveLength(1);
  });

  it('ignores a null observation', async () => {
    const d = await dir();
    await recordUsageWindow(d, null);
    await expect(readFile(join(d, 'usage-windows.state.json'), 'utf-8')).rejects.toThrow();
  });
});

describe('lastWindowSummary', () => {
  it('reports no completed window for a missing or corrupt file', async () => {
    expect(await lastWindowSummary(await dir())).toBe('no completed window recorded');
    const d = await dir();
    await writeFile(join(d, 'usage-windows.jsonl'), '{"nope": true}\n', 'utf-8');
    expect(await lastWindowSummary(d)).toBe('no completed window recorded');
  });

  it('summarises the last recorded window', async () => {
    const d = await dir();
    const ended = new Date('2026-10-14T00:00:00Z').toISOString();
    await writeFile(
      join(d, 'usage-windows.jsonl'),
      `${JSON.stringify({ windowEndedAt: ended, finalPct: 92, lastSeenAt: ended })}\n`,
      'utf-8',
    );
    expect(await lastWindowSummary(d)).toBe(`last window ended ${ended} at 92%`);
  });
});
