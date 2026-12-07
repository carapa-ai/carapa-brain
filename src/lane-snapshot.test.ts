import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config';
import { appendDecisionLine } from './decisions';
import { laneProjects, renderLaneSnapshot } from './lane-snapshot';

const cfg = config as unknown as Record<string, unknown>;
const originalFetch = globalThis.fetch;
let dir: string;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'brain-lanes-'));
  cfg.BOARD_URL = 'http://board';
  cfg.CARAPA_BOARD_API_TOKEN = 't';
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await rm(dir, { recursive: true, force: true });
});

function stub(byLane: Record<string, { status?: number; tasks?: unknown[] }>) {
  globalThis.fetch = (async (url: string | URL | Request) => {
    const lane = String(url).match(/projects\/([^/]+)\/tasks/)![1]!;
    const r = byLane[lane] ?? { status: 404 };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, json: async () => r.tasks ?? [] };
  }) as unknown as typeof fetch;
}

describe('renderLaneSnapshot', () => {
  it('renders counts+ids per lane, only tagged tasks, flags, and unknown on HTTP error', async () => {
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'd1', project: 'sib', status: 'tasked' });
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'd2', project: 'locked', status: 'accepted' });
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'd3', project: 'old', status: 'rejected' });
    stub({
      parent: { tasks: [] },
      sib: {
        tasks: [
          { id: 'a', status: 'in_progress', objective_id: 'o', running: true, started_at: ago(30), created_at: ago(60) },
          { id: 'b', status: 'in_progress', objective_id: 'o', created_at: ago(40) },
          { id: 'c', status: 'in_progress', objective_id: 'o', created_at: ago(2) },
          { id: 'd', status: 'backlog', objective_id: 'o' },
          { id: 'e', status: 'review', objective_id: 'o' },
          { id: 'x', status: 'in_progress', objective_id: 'other' },
          { id: 'y', status: 'backlog' },
        ],
      },
      locked: { status: 403 },
    });
    const out = await renderLaneSnapshot(dir, 'o', 'parent');
    expect(out.startsWith('## Lanes (live board)')).toBe(true);
    expect(out).toContain('- parent: no tagged cards');
    expect(out).toContain('in_progress 3 [a, b, c]');
    expect(out).toContain('review 1 [e]');
    expect(out).toContain('STALL [b]');
    expect(out).toContain('PARKED [d]');
    expect(out).not.toContain('x,');
    expect(out).toContain('- locked: unknown (HTTP 403)');
    expect(out).not.toContain('old');
  });

  it('no flags on healthy cards', async () => {
    stub({ p: { tasks: [{ id: 'a', status: 'in_progress', objective_id: 'o', started_at: ago(30), created_at: ago(60) }] } });
    const out = await renderLaneSnapshot(dir, 'o', 'p');
    expect(out).not.toContain('STALL');
    expect(out).not.toContain('PARKED');
  });

  it('archived cards are not counted or flagged PARKED', async () => {
    stub({
      p: {
        tasks: [
          { id: 'x', status: 'backlog', objective_id: 'o', archived: true },
          { id: 'y', status: 'backlog', objective_id: 'o', archived: false },
        ],
      },
    });
    const out = await renderLaneSnapshot(dir, 'o', 'p');
    expect(out).toContain('PARKED [y]');
    expect(out).not.toMatch(/\bx\b/);
  });

  it('forked A/B parent is FORKED, not a stall', async () => {
    const card = { id: 'f', status: 'in_progress', objective_id: 'o', created_at: ago(20) };
    stub({ p: { tasks: [{ ...card, ab_fork_commit: 'abc123' }] } });
    const out = await renderLaneSnapshot(dir, 'o', 'p');
    expect(out).toContain('FORKED [f]');
    expect(out).not.toContain('STALL');
    stub({ p: { tasks: [{ ...card, abForkCommit: 'abc123' }] } });
    expect(await renderLaneSnapshot(dir, 'o', 'p')).toContain('FORKED [f]');
  });

  it('waiting card is not a stall; same card without waiting is', async () => {
    const card = { id: 'w', status: 'in_progress', objective_id: 'o', created_at: ago(20) };
    stub({ p: { tasks: [{ ...card, waiting: true }] } });
    expect(await renderLaneSnapshot(dir, 'o', 'p')).not.toContain('STALL');
    stub({ p: { tasks: [{ ...card, waiting: false }] } });
    expect(await renderLaneSnapshot(dir, 'o', 'p')).toContain('STALL [w]');
    stub({ p: { status: 403 } });
    expect(await renderLaneSnapshot(dir, 'o', 'p')).toContain('unknown (HTTP 403)');
  });

  it('flags tagged in-flight cards missing from the ledger as NO-LEDGER', async () => {
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'd1', project: 'p', status: 'tasked', taskIds: ['A'] });
    stub({
      p: {
        tasks: [
          { id: 'A', status: 'in_progress', objective_id: 'o', running: true, started_at: ago(30), created_at: ago(60) },
          { id: 'B', status: 'in_progress', objective_id: 'o', running: true, started_at: ago(30), created_at: ago(60) },
          { id: 'C', status: 'done', objective_id: 'o' },
        ],
      },
    });
    const out = await renderLaneSnapshot(dir, 'o', 'p');
    expect(out).toContain('NO-LEDGER [B]');
    expect(out).not.toContain('NO-LEDGER [A');
    expect(out).not.toMatch(/NO-LEDGER.*\bC\b/);
  });

  it('adds no NO-LEDGER flag when the ledger file is missing', async () => {
    stub({ p: { tasks: [{ id: 'B', status: 'in_progress', objective_id: 'o', running: true, started_at: ago(30) }] } });
    expect(await renderLaneSnapshot(dir, 'o', 'p')).not.toContain('NO-LEDGER');
  });
});

describe('dependency-held cards', () => {
  const card = { id: 'h', status: 'in_progress', objective_id: 'o', created_at: ago(20) };
  const run = async (tasks: unknown[]) => {
    stub({ p: { tasks } });
    return renderLaneSnapshot(dir, 'o', 'p');
  };
  it('unfinished dep in list renders HELD, not STALL', async () => {
    const out = await run([{ ...card, depends_on_ids: ['d1'] }, { id: 'd1', status: 'in_progress', objective_id: 'o', started_at: ago(5), running: true }]);
    expect(out).toContain('HELD [h<-d1]');
    expect(out).not.toContain('STALL');
  });
  it('completed dep with zero runs still STALL', async () => {
    const out = await run([{ ...card, depends_on_ids: ['d1'] }, { id: 'd1', status: 'completed', objective_id: 'o' }]);
    expect(out).toContain('STALL [h]');
    expect(out).not.toContain('HELD');
  });
  for (const status of ['deploy', 'done']) {
    it(`dep in done-type stage '${status}' -> STALL, not HELD`, async () => {
      const out = await run([{ ...card, depends_on_ids: ['d1'] }, { id: 'd1', status, objective_id: 'o' }]);
      expect(out).toContain('STALL [h]');
      expect(out).not.toContain('HELD');
    });
  }
  it('unfinished untagged dep in the lane renders HELD, and the untagged card is not listed', async () => {
    const out = await run([{ ...card, depends_on_ids: ['u1'] }, { id: 'u1', status: 'in_progress', objective_id: null, started_at: ago(5), running: true }]);
    expect(out).toContain('HELD [h<-u1]');
    expect(out).not.toContain('STALL');
    expect(out).toContain('in_progress 1 [h]');
  });
  it('completed untagged dep -> STALL', async () => {
    const out = await run([{ ...card, depends_on_ids: ['u1'] }, { id: 'u1', status: 'completed', objective_id: 'other' }]);
    expect(out).toContain('STALL [h]');
    expect(out).not.toContain('HELD');
  });
  it('dep missing from list counts as satisfied: STALL', async () => {
    const out = await run([{ ...card, depends_on_ids: ['gone'] }]);
    expect(out).toContain('STALL [h]');
    expect(out).not.toContain('HELD');
  });
  it('mixed deps (one absent, one unfinished present) -> HELD on the present one', async () => {
    const out = await run([{ ...card, depends_on_ids: ['gone', 'd1'] }, { id: 'd1', status: 'in_progress', objective_id: 'o', started_at: ago(5), running: true }]);
    expect(out).toContain('HELD [h<-d1]');
    expect(out).not.toContain('STALL');
  });
  it('no deps unchanged', async () => {
    const out = await run([{ ...card, depends_on_ids: [] }]);
    expect(out).toContain('STALL [h]');
    expect(out).not.toContain('HELD');
  });
});

describe('laneProjects', () => {
  it('splits composite ledger projects into distinct lanes', async () => {
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'a', project: 'carapa', status: 'accepted' });
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'b', project: 'carapa-board+carapa-brain', status: 'tasked' });
    await appendDecisionLine(dir, { kind: 'decision', ts: ago(5), id: 'c', project: 'carapa-box', status: 'accepted' });
    const lanes = await laneProjects(dir, '');
    expect([...lanes].sort()).toEqual(['carapa', 'carapa-board', 'carapa-box', 'carapa-brain']);
  });
});
