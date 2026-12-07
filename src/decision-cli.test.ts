import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDecisionCli } from './decision-cli';
import { WATCH_TEXT_MAX, readDecisions, readLedger, renderOpenView, writeOpenView, appendDecisionLine } from './decisions';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'brain-decision-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const T0 = new Date('2026-10-12T00:00:00Z');
const cli = (args: string[], now = T0) => runDecisionCli(args, dir, now);
const ledger = () => readFile(join(dir, 'decisions.jsonl'), 'utf-8').catch(() => '');
/** Opt projects into explicit-liveAt decisions via the objective's .agent/decisions.json. */
const requireLive = async (...liveRequiredProjects: string[]) => {
  await mkdir(join(dir, '.agent'), { recursive: true });
  await writeFile(join(dir, '.agent', 'decisions.json'), JSON.stringify({ liveRequiredProjects }));
};

describe('brain-decision CLI', () => {
  it('add/update/verdict lines fold correctly', async () => {
    expect((await cli(['add', 'D-1', '--project', 'p', '--title', 'T', '--hypothesis', 'H',
      '--metric-name', 'lat', '--baseline', '10', '--target', '5', '--task', 't1', '--status', 'accepted'])).code).toBe(0);
    expect((await cli(['update', 'D-1', '--status', 'merged', '--task', 't1', '--task', 't2',
      '--merged-at', '2026-10-10T00:00:00Z', '--merge-commit', 'abc1234', '--review-score', '8'])).code).toBe(0);
    expect((await cli(['verdict', 'D-1', 'kept', '--measured', '-40%', '--note', 'ok'])).code).toBe(0);
    const [d] = await readDecisions(dir);
    expect(d).toMatchObject({
      id: 'D-1', status: 'kept', verdict: 'kept', measured: '-40%', verdictNote: 'ok',
      taskIds: ['t1', 't2'], mergeCommit: 'abc1234', reviewScore: 8, metric: { name: 'lat', baseline: 10, target: 5 },
    });
  });

  it('update --task appends, dedupes, and --replace-tasks overwrites', async () => {
    await cli(['add', 'D-1', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm', '--task', 't1']);
    expect((await cli(['update', 'D-1', '--task', 't2'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.taskIds).toEqual(['t1', 't2']);
    expect((await cli(['update', 'D-1', '--task', 't1'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.taskIds).toEqual(['t1', 't2']);
    expect((await cli(['update', 'D-1', '--task', 't3', '--replace-tasks'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.taskIds).toEqual(['t3']);
    const bad = await cli(['update', 'D-1', '--replace-tasks']);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain('--replace-tasks requires --task');
    const unk = await cli(['update', 'D-404', '--task', 't1']);
    expect(unk.code).not.toBe(0);
    expect(unk.stderr).toContain('Unknown decision');
  });

  it('auto-increments action ids and done removes from the open view', async () => {
    expect((await cli(['action', 'add', 'first', '--waiting-on', 'user', '--ask', 'do the thing'])).stdout.trim()).toBe('A-1');
    expect((await cli(['action', 'add', 'second', '--due', '2026-10-20T00:00:00Z'])).stdout.trim()).toBe('A-2');
    let view = await renderOpenView(dir, T0);
    expect(view).toContain('A-1 — You: do the thing — first');
    expect(view).toContain('A-2 — second');
    await cli(['action', 'done', 'A-1']);
    await cli(['action', 'drop', 'A-2']);
    view = await renderOpenView(dir, T0);
    expect(view).not.toContain('A-1');
    expect(view).not.toContain('A-2');
    expect((await readLedger(dir)).actions.map((a) => a.status)).toEqual(['done', 'dropped']);
    // action add/done/drop refresh decisions/open.md (the dashboard reads the file, not the ledger)
    const openFile = await readFile(join(dir, 'decisions', 'open.md'), 'utf-8');
    expect(openFile).not.toContain('A-1');
    expect(openFile).not.toContain('A-2');
    expect((await cli(['action', 'add', 'third'])).stdout.trim()).toBe('A-3');
  });

  it('invalid status exits non-zero and leaves the file byte-identical', async () => {
    await cli(['action', 'add', 'x']);
    const before = await ledger();
    const bad = [
      ['add', 'D-2', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm', '--status', 'bogus'],
      ['update', 'D-2', '--status', 'nope'],
      ['verdict', 'D-2', 'maybe'],
      ['update', 'D-2', '--wat', '1'],
      ['action', 'done', 'A-99'],
      ['add', 'D-2', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm', '--write'],
      ['add', 'D-2', 'extra', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm'],
      ['update', 'D-2', '--status', 'accepted', '--write'],
      ['verdict', 'D-2', 'kept', 'extra'],
      ['verdict', 'D-2', 'kept', '--write'],
      ['action', 'add', 'y', '--write'],
      ['action', 'add', 'y', 'z'],
      ['action', 'done', 'A-1', 'A-2'],
      ['action', 'done', 'A-1', '--write'],
      ['open', 'extra'],
    ];
    for (const args of bad) {
      const r = await cli(args);
      expect(r.code).not.toBe(0);
      expect(r.stderr).not.toBe('');
    }
    expect(await ledger()).toBe(before);
  });

  it('open --write creates decisions/open.md', async () => {
    await cli(['action', 'add', 'x']);
    const r = await cli(['open', '--write']);
    expect(r.code).toBe(0);
    expect(await readFile(join(dir, 'decisions', 'open.md'), 'utf-8')).toBe(r.stdout);
  });
});

describe('waiting-on-user actions need one --ask line', () => {
  const userSection = (view: string) => view.split('## Waiting on user')[1]?.split('## ')[0] ?? '';

  it('exits 2 without --ask, and with an ask that is empty or over 200 chars', async () => {
    const missing = await cli(['action', 'add', 'ctx', '--waiting-on', 'user']);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Missing required --ask for --waiting-on user');
    const tooLong = await cli(['action', 'add', 'ctx', '--waiting-on', 'user', '--ask', 'x'.repeat(201)]);
    expect(tooLong.code).toBe(2);
    expect(tooLong.stderr).toContain('--ask');
    const blank = await cli(['action', 'add', 'ctx', '--waiting-on', 'user', '--ask', '   ']);
    expect(blank.code).toBe(2);
    expect(await ledger()).toBe('');
  });

  it('stores the ask and leads the "Waiting on user" line with "You: <ask>"', async () => {
    const r = await cli(['action', 'add', 'ctx', '--waiting-on', 'user', '--ask', 'Add the missing env key']);
    expect(r.code).toBe(0);
    expect((await readLedger(dir)).actions[0]).toMatchObject({ id: 'A-1', ask: 'Add the missing env key', waitingOn: 'user' });
    const view = await renderOpenView(dir, T0);
    expect(userSection(view)).toContain('- A-1 — You: Add the missing env key — ctx');
    // the dashboard reads the file, not the ledger
    expect(await readFile(join(dir, 'decisions', 'open.md'), 'utf-8')).toContain('You: Add the missing env key');
  });

  it('keeps rendering actions without an ask exactly as before', async () => {
    await appendDecisionLine(dir, { kind: 'action', ts: '2026-10-05T00:00:00Z', id: 'A-7', text: 'legacy wait', status: 'open', waitingOn: 'user' });
    const view = await renderOpenView(dir, T0);
    expect(userSection(view)).toContain('- A-7 — legacy wait');
    expect(userSection(view)).not.toContain('You:');
  });

  it('stores an optional --ask on a non-user action without changing the line', async () => {
    const r = await cli(['action', 'add', 'ctx', '--ask', 'context for the agent']);
    expect(r.code).toBe(0);
    expect((await readLedger(dir)).actions[0]).toMatchObject({ ask: 'context for the agent' });
    expect(await renderOpenView(dir, T0)).toContain('- A-1 — ctx');
  });
});

describe('renderOpenView', () => {
  it('is deterministic and covers all sections', async () => {
    await requireLive('carapa-board');
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-1', ...base, status: 'tasked', taskIds: ['t9'] });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-2', ...base, project: 'carapa-board', status: 'merged', mergedAt: '2026-10-05T00:00:00Z' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-10T00:00:00Z', id: 'D-3', ...base, status: 'rejected', rationale: 'meh' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-08-10T00:00:00Z', id: 'D-4', ...base, status: 'rejected', rationale: 'old' });
    const a = await renderOpenView(dir, T0);
    expect(await renderOpenView(dir, T0)).toBe(a);
    expect(a).toContain('D-1 — T — tasked — tasks t9');
    expect(a).toMatch(/## Awaiting deploy[^#]*- D-2/);
    expect(a).toContain('D-3 — T — meh');
    expect(a).not.toContain('D-4');
  });

  it('renders In flight, Awaiting deploy, Live behaviour not verified, Waiting on user and Open actions in order, without Re-measure due', async () => {
    await cli(['action', 'add', 'wait', '--waiting-on', 'user', '--ask', 'answer the question']);
    await cli(['action', 'add', 'plain']);
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-1', ...base, status: 'tasked' });
    const view = await renderOpenView(dir, T0);
    const at = (h: string) => view.indexOf(`## ${h}`);
    expect(at('In flight')).toBeGreaterThan(-1);
    expect(at('In flight')).toBeLessThan(at('Awaiting deploy'));
    expect(at('Awaiting deploy')).toBeLessThan(at('Live, behaviour not verified'));
    expect(at('Live, behaviour not verified')).toBeLessThan(at('Waiting on user'));
    expect(view).not.toContain('Re-measure due');
    expect(at('Waiting on user')).toBeLessThan(at('Open actions'));
  });

  it('moves accepted decisions without a task older than 24h out of In flight into Stale accepted', async () => {
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-10T00:00:00Z', id: 'D-1', ...base, status: 'accepted' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-11T12:00:00Z', id: 'D-2', ...base, status: 'accepted' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-10T00:00:00Z', id: 'D-3', ...base, status: 'accepted', taskIds: ['t3'] });
    const view = await renderOpenView(dir, T0);
    const flight = view.slice(view.indexOf('## In flight'), view.indexOf('## Stale accepted'));
    const stale = view.slice(view.indexOf('## Stale accepted'), view.indexOf('## Shipped (24h)'));
    expect(flight).toContain('D-2 — T — accepted');
    expect(flight).toContain('D-3 — T — accepted — tasks t3');
    expect(flight).not.toContain('D-1');
    expect(stale).toContain('D-1 — T — accepted');
    expect(await renderOpenView(dir, new Date('2026-10-10T12:00:00Z'))).not.toContain('## Stale accepted');
  });

  it('does not cap Open actions but caps other sections', async () => {
    for (let i = 0; i < 20; i++) await cli(['action', 'add', `item ${i}`]);
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    for (let i = 1; i <= 25; i++) {
      await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-10T00:00:00Z', id: `D-${i}`, ...base, status: 'rejected', rationale: 'r' });
    }
    const view = await renderOpenView(dir, T0);
    expect(view.split('\n').filter((l) => l.startsWith('- A-'))).toHaveLength(20);
    const [open = '', rej = ''] = [view.split('## Open actions')[1], view.split('## Recently rejected')[1]];
    expect(open.split('## ')[0]).not.toContain('more');
    expect(rej).toContain('- +5 more');
  });

  it('annotates actions with age, mine and ref status; settled mine actions sort first', async () => {
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-1', ...base, status: 'merged', mergedAt: '2026-10-05T00:00:00Z', liveAt: '2026-10-06T00:00:00Z' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-2', ...base, status: 'tasked' });
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-3', ...base, status: 'merged', mergedAt: '2026-10-07T00:00:00Z', taskIds: ['t9'] });
    await appendDecisionLine(dir, { kind: 'action', ts: '2026-10-05T00:00:00Z', id: 'A-1', text: 'early after D-2', status: 'open', waitingOn: 'agent', due: '2026-10-01' });
    await appendDecisionLine(dir, { kind: 'action', ts: '2026-10-09T00:00:00Z', id: 'A-2', text: 'follow up D-1', status: 'open', waitingOn: 'brain' });
    await appendDecisionLine(dir, { kind: 'action', ts: '2026-10-09T00:00:00Z', id: 'A-3', text: 'task work', status: 'open', waitingOn: 'agent', taskIds: ['t9'], due: '2026-10-08' });
    await appendDecisionLine(dir, { kind: 'action', ts: '2026-10-05T00:00:00Z', id: 'A-1b', text: 'mentions D-2', status: 'open', waitingOn: 'agent', due: '2026-10-02' });
    const view = await renderOpenView(dir, T0);
    expect(view).toContain('follow up D-1 — mine — [open 3d · refs D-1 live 2026-10-06]');
    expect(view).toContain('D-3 merged 2026-10-07');
    expect(view).not.toContain('waiting on brain');
    const order = view.split('\n').filter((l) => l.startsWith('- A-')).map((l) => l.split(' ')[1]);
    expect(order.indexOf('A-3')).toBeLessThan(order.indexOf('A-1'));
    expect(order.indexOf('A-2')).toBeLessThan(order.indexOf('A-1'));
  });

  it('flags open actions whose named decision changed after the action, with exact id boundaries', async () => {
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    const dec = (id: string, ts: string, extra: Record<string, unknown>) =>
      appendDecisionLine(dir, { kind: 'decision', ts, id, ...base, ...extra });
    await dec('KB-SEARCH-1', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await dec('D-1', '2026-10-01T00:00:00Z', { status: 'tasked' });
    await dec('D-12', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await dec('X-1', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await dec('X-10', '2026-10-01T00:00:00Z', { status: 'tasked' });
    const act = (id: string, ts: string, text: string, waitingOn = 'agent') =>
      appendDecisionLine(dir, { kind: 'action', ts, id, text, status: 'open', waitingOn });
    await act('A-1', '2026-10-02T00:00:00Z', 'plain, no refs');
    await act('A-2', '2026-10-02T00:00:00Z', 'needs deploy of KB-SEARCH-1');
    await act('A-3', '2026-10-02T00:00:00Z', 'check D-1 and X-1');
    await act('A-4', '2026-10-02T00:00:00Z', 'mentions D-12 and X-10');
    await act('A-5', '2026-10-02T00:00:00Z', 'user waits on KB-SEARCH-1', 'user');
    // KB-SEARCH-1 goes live 2h after A-2; D-1 only becomes tasked (no meaningful change);
    // X-1 merges 30s after A-3 (within grace).
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T02:00:00Z', id: 'KB-SEARCH-1', status: 'merged', liveAt: '2026-10-02T02:00:00Z' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-04T00:00:00Z', id: 'D-12', status: 'rejected' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-03T00:00:00Z', id: 'D-1', status: 'tasked', taskIds: ['t1'] });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-02T00:00:30Z', id: 'X-1', status: 'merged', mergedAt: '2026-10-02T00:00:30Z' });
    // Restating merged after the action is not a transition; rejected-then-tasked still counts as rejected.
    await dec('R.1', '2026-10-01T00:00:00Z', { status: 'merged', project: 'carapa-board', mergedAt: '2026-10-01T00:00:00Z' });
    await dec('D-30', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await act('A-6', '2026-10-02T00:00:00Z', 'restated R.1 then D-30 reopened');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'R.1', status: 'merged' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'D-30', status: 'rejected' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id: 'D-30', status: 'tasked' });
    // Deploy resets must not erase the change: live (non-ISO time → ISO date) then a mergeCommit-only update;
    // a new commit on an already merged decision is no status change; a repeated verdict still counts.
    await dec('L-1', '2026-10-01T00:00:00Z', { status: 'merged', project: 'carapa-board', mergedAt: '2026-10-01T00:00:00Z', mergeCommit: 'aaaaaaa1' });
    await dec('V-1', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-01T01:00:00Z', id: 'V-1', verdict: 'kept' });
    await act('A-7', '2026-10-02T00:00:00Z', 'wait for L-1, V-1');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-03T01:00:00Z', id: 'L-1', liveAt: 'October 3, 2026 00:00:00 GMT' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-03T02:00:00Z', id: 'L-1', status: 'merged', mergeCommit: 'bbbbbbb2' });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-04T00:00:00Z', id: 'V-1', verdict: 'kept' });
    await dec('N-1', '2026-10-01T00:00:00Z', { status: 'merged', project: 'carapa-board', mergedAt: '2026-10-01T00:00:00Z', mergeCommit: 'ccccccc3' });
    await act('A-9', '2026-10-02T00:00:00Z', 'nothing changed for X-10');
    await act('A-8', '2026-10-02T00:00:00Z', 'N-1 only recommitted');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-05T00:00:00Z', id: 'N-1', status: 'merged', mergeCommit: 'ddddddd4' });
    // Ready-first order uses D-n refs only: flagged B (settled D-40 + unsettled named U-1) stays ahead of flagged A (named S-1 only).
    await dec('S-1', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await dec('D-40', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await dec('U-1', '2026-10-01T00:00:00Z', { status: 'accepted' });
    await act('A-10', '2026-10-02T00:00:00Z', 'named S-1 only');
    await act('A-11', '2026-10-02T00:00:01Z', 'D-40 and U-1');
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id: 'S-1', status: 'applied', liveAt: '2026-10-06T00:00:00Z' });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id: 'D-40', status: 'applied', liveAt: '2026-10-06T00:00:00Z' });
    const view = await renderOpenView(dir, T0);
    const line = (id: string) => view.split('\n').find((l) => l.startsWith(`- ${id} `)) ?? '';
    const flagged = (view.split('## Open actions')[1]?.split('## ')[0] ?? '').split('\n').filter((l) => l.includes('stale?')).map((l) => l.split(' ')[1]);
    expect(flagged.indexOf('A-11')).toBeGreaterThan(-1);
    expect(flagged.indexOf('A-11')).toBeLessThan(flagged.indexOf('A-10'));
    expect(line('A-7')).toContain('stale? L-1 live 2026-10-03');
    expect(line('A-7')).toContain('stale? V-1 kept 2026-10-04');
    expect(line('A-8')).not.toContain('stale?');
    expect(line('A-6')).toContain('stale? D-30 rejected 2026-10-05');
    expect(line('A-6')).not.toContain('R.1 merged 2026-10-05');
    expect(line('A-6')).not.toContain('stale? R.1');
    // A flagged action resolves the named id into refs; user-waiting and unflagged actions keep D-n-only refs.
    expect(line('A-2')).toContain('refs KB-SEARCH-1 live 2026-10-02 · stale? KB-SEARCH-1 live 2026-10-02');
    expect(line('A-5')).not.toContain('stale?');
    expect(line('A-5')).not.toContain('refs');
    expect(line('A-9')).not.toContain('refs');
    expect(line('A-2')).toContain('stale? KB-SEARCH-1 live 2026-10-02');
    expect(line('A-3')).not.toContain('stale?');
    expect(line('A-3')).toContain('refs D-1 tasked');
    // D-12 rejected after A-4 → flagged; D-1 (changed, but only tasked) is not matched inside D-12
    expect(line('A-4')).not.toContain('refs D-1 ');
    expect(line('A-4')).toContain('stale? D-12 rejected 2026-10-04');
    const open = view.split('## Open actions')[1]?.split('## ')[0] ?? '';
    const order = open.split('\n').filter((l) => l.startsWith('- A-')).map((l) => l.split(' ')[1]);
    expect(order.indexOf('A-2')).toBeLessThan(order.indexOf('A-1'));
  });

  it('accepts and renders a re-measure action naming a merged decision; legacy remeasure keys fold cleanly', async () => {
    const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
    await appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id: 'D-1', ...base, project: 'carapa-brain', status: 'merged', mergedAt: '2026-10-05T00:00:00Z', metric: { name: 'm' } });
    const r = await cli(['action', 'add', 'Re-measure D-1', '--decision', 'D-1']);
    expect(r.code).toBe(0);
    await writeFile(join(dir, 'decisions.jsonl'),
      '{"kind":"action","id":"A-9","ts":"2026-10-06T00:00:00Z","text":"legacy flagged","status":"open","remeasure":true,"decisionId":"D-1"}\n'
      + '{"kind":"update","id":"D-1","ts":"2026-10-06T00:00:00Z","measureAfterDays":2,"measureScheduledFor":"2026-10-07T00:00:00Z"}\n',
      { flag: 'a' });
    const view = await renderOpenView(dir, T0);
    expect(view.split('## Open actions')[1]).toContain('Re-measure D-1');
    expect(view).toContain('legacy flagged');
    expect((await readLedger(dir)).anomalies).toEqual([]);
  });

  it('writeOpenView leaves no tmp file and throws when decisions is a file', async () => {
    await writeOpenView(dir, T0);
    await expect(stat(join(dir, 'decisions', 'open.md'))).resolves.toBeTruthy();
    const dir2 = await mkdtemp(join(tmpdir(), 'brain-decision-'));
    try {
      await Bun.write(join(dir2, 'decisions'), 'x');
      await expect(writeOpenView(dir2, T0)).rejects.toThrow();
    } finally { await rm(dir2, { recursive: true, force: true }); }
  });
});

describe('brain-decision ledger lock and id allocation', () => {
  const base = ['--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm'];
  const lockPath = () => join(dir, 'decisions.jsonl.lock');
  const lockExists = () => stat(lockPath()).then(() => true, () => false);

  it('rejects add for an existing id and leaves the file untouched', async () => {
    expect((await cli(['add', 'D-1', ...base])).code).toBe(0);
    const before = await ledger();
    const r = await cli(['add', 'D-1', ...base, '--title', 'Other']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('already exists');
    expect(await ledger()).toBe(before);
    expect(await lockExists()).toBe(false);
  });

  it('--auto-id uses max suffix of the same prefix', async () => {
    await cli(['add', 'D-3', ...base]);
    await cli(['add', 'C-9', ...base]);
    const r = await cli(['add', '--auto-id', 'D', ...base, '--title', 'Auto']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('Added decision D-4');
    const d = (await readDecisions(dir)).find((x) => x.id === 'D-4');
    expect(d?.title).toBe('Auto');
  });

  it('--auto-id with trailing dash strips it and continues numbering', async () => {
    await cli(['add', 'D-7', ...base]);
    const r = await cli(['add', '--auto-id', 'D-', ...base, '--title', 'Dash']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('Added decision D-8');
    const r2 = await cli(['add', '--auto-id', 'D', ...base, '--title', 'NoDash']);
    expect(r2.stdout.trim()).toBe('Added decision D-9');
    const ids = (await readDecisions(dir)).map((x) => x.id);
    expect(ids.some((i) => /--\d+$/.test(i))).toBe(false);
  });

  it('--auto-id with empty or dash-only prefix is a usage error', async () => {
    for (const prefix of ['', '-', '---']) {
      const r = await cli(['add', '--auto-id', prefix, ...base, '--title', 'X']);
      expect(r.code).toBe(2);
    }
    expect(await ledger()).toBe('');
  });

  it('concurrent --auto-id adds get distinct ids', async () => {
    const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => cli(['add', '--auto-id', 'D', ...base, '--title', `T${i}`])));
    expect(rs.every((r) => r.code === 0)).toBe(true);
    expect(rs.map((r) => r.stdout.trim()).sort()).toEqual([1, 2, 3, 4, 5].map((n) => `Added decision D-${n}`));
    expect((await ledger()).trim().split('\n')).toHaveLength(5);
    expect(await lockExists()).toBe(false);
  });

  it('concurrent action add gets distinct ids', async () => {
    const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => cli(['action', 'add', `a${i}`])));
    expect(rs.map((r) => r.stdout.trim()).sort()).toEqual(['A-1', 'A-2', 'A-3', 'A-4', 'A-5']);
    expect((await ledger()).trim().split('\n')).toHaveLength(5);
  });

  it('a stale lock does not block', async () => {
    await writeFile(lockPath(), '{}');
    const old = new Date(Date.now() - 20_000);
    await utimes(lockPath(), old, old);
    expect((await cli(['add', 'D-1', ...base])).code).toBe(0);
    expect(await lockExists()).toBe(false);
  });

  it('requires exactly one of <id> or --auto-id', async () => {
    const both = await cli(['add', 'D-1', '--auto-id', 'D', ...base]);
    const neither = await cli(['add', ...base]);
    expect(both.code).toBe(2);
    expect(neither.code).toBe(2);
    expect(await ledger()).toBe('');
  });
});

describe('ledger anomalies', () => {
  const dec = (id: string, title: string, extra: object = {}) =>
    JSON.stringify({ kind: 'decision', ts: '2026-10-01T00:00:00Z', id, project: 'p', title, hypothesis: 'h', metric: { name: 'm' }, status: 'accepted', ...extra });
  const write = (lines: string[]) => writeFile(join(dir, 'decisions.jsonl'), lines.join('\n') + '\n');

  it('reports none for a normal ledger and keeps update folding', async () => {
    await write([dec('D-1', 'A'), JSON.stringify({ kind: 'update', ts: '2026-10-02T00:00:00Z', id: 'D-1', status: 'tasked' })]);
    const l = await readLedger(dir);
    expect(l.anomalies).toEqual([]);
    expect(l.decisions[0]).toMatchObject({ id: 'D-1', title: 'A', status: 'tasked' });
    const r = await cli(['lint']);
    expect(r.code).toBe(0);
  });

  it('flags a decision id reused with a different title', async () => {
    await write([dec('D-1', 'A'), dec('D-1', 'B')]);
    const l = await readLedger(dir);
    expect(l.anomalies).toHaveLength(1);
    expect(l.anomalies[0]).toMatchObject({ id: 'D-1', line: 2 });
    expect(await renderOpenView(dir, T0)).toContain('Ledger integrity');
    const r = await cli(['lint']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('D-1 — line 2');
  });

  it('flags a line without kind that carries an id', async () => {
    await write([dec('D-1', 'A'), JSON.stringify({ ts: 'x', id: 'D-2', title: 'C' }), JSON.stringify({ kind: 'bogus', id: 'D-3' })]);
    const l = await readLedger(dir);
    expect(l.anomalies.map((a) => [a.id, a.line])).toEqual([['D-2', 2], ['D-3', 3]]);
    const view = await renderOpenView(dir, T0);
    expect(view).toContain('- 2 anomalies (oldest line 2); run brain-decision lint');
    expect(view).not.toContain('D-2 — line 2');
    const lint = await cli(['lint']);
    expect(lint.code).toBe(1);
    expect(lint.stdout).toContain('D-2 — line 2');
    expect(lint.stdout).toContain('D-3 — line 3');
  });

  it('omits the section when there are no anomalies', async () => {
    await write([dec('D-1', 'A')]);
    expect(await renderOpenView(dir, T0)).not.toContain('Ledger integrity');
  });
});

describe('Shipped (24h) section', () => {
  const NOW = new Date('2026-10-17T12:00:00Z');
  const merged = (id: string, at: string, extra: object = {}) =>
    appendDecisionLine(dir, { kind: 'decision', ts: at, id, project: 'proj', title: `Title ${id}`, status: 'merged', mergedAt: at, ...extra } as never);
  const shippedBlock = (v: string) => v.split('## Shipped (24h)')[1]?.split('\n## ')[0] ?? '';

  it('lists a decision merged 2h ago with title, project, time and live flag; omits one merged 30h ago', async () => {
    await merged('D-1', '2026-10-17T10:00:00Z', { liveAt: '2026-10-17T10:30:00Z', title: 'x'.repeat(100) });
    await merged('D-2', '2026-10-16T06:00:00Z');
    const block = shippedBlock(await renderOpenView(dir, NOW));
    expect(block).toContain(`- D-1 — ${'x'.repeat(70)} — proj — merged 10:00Z — live`);
    expect(block).not.toContain('x'.repeat(71));
    expect(block).not.toContain('D-2');
  });

  it('shows - none when nothing shipped, and sits right after In flight', async () => {
    const view = await renderOpenView(dir, NOW);
    expect(shippedBlock(view)).toContain('- none');
    expect(view.indexOf('## In flight')).toBeLessThan(view.indexOf('## Shipped (24h)'));
    expect(view.indexOf('## Shipped (24h)')).toBeLessThan(view.indexOf('## Awaiting deploy'));
  });

  it('caps at 12 newest first and collapses the rest into +1 more', async () => {
    for (let i = 1; i <= 13; i++) await merged(`D-${i}`, `2026-10-17T${String(i - 1).padStart(2, '0')}:00:00Z`);
    const block = shippedBlock(await renderOpenView(dir, NOW));
    expect(block).toContain('- +1 more');
    expect(block.indexOf('D-13')).toBeLessThan(block.indexOf('D-12'));
    expect(block).not.toContain('D-1 —');
  });
});

describe('Verdict follow-up section', () => {
  it('shows iterate/reverted until a linked action exists; never kept', async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const d = await mkdtemp(join(tmpdir(), 'vfu-'));
    const dec = (id: string) => appendDecisionLine(d, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id, status: 'merged', title: `T${id}` } as never);
    for (const id of ['D-1', 'D-2', 'D-3']) await dec(id);
    for (const [id, v] of [['D-1', 'iterate'], ['D-2', 'reverted'], ['D-3', 'kept']] as const)
      await appendDecisionLine(d, { kind: 'verdict', ts: '2026-10-05T00:00:00Z', id, verdict: v });
    let view = await renderOpenView(d, T0);
    expect(view).toContain('Verdict follow-up');
    expect(view).toContain('D-1 — TD-1 — iterate');
    expect(view).toContain('D-2 — TD-2 — reverted');
    expect(view).not.toMatch(/Verdict follow-up[\s\S]*D-3/);
    await appendDecisionLine(d, { kind: 'action', ts: '2026-10-06T00:00:00Z', id: 'A-1', text: 'fix', decisionId: 'D-1' } as never);
    await appendDecisionLine(d, { kind: 'decision', ts: '2026-10-06T00:00:00Z', id: 'D-9', status: 'accepted', rationale: 'follows up D-2' } as never);
    view = await renderOpenView(d, T0);
    expect(view).not.toContain('D-1 — TD-1 — iterate');
    expect(view).not.toContain('D-2 — TD-2 — reverted');
  });

  describe('verdict guards', () => {
    const base = async (id: string, status: string, mergedAt?: string) => {
      await cli(['add', id, '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'lat',
        '--baseline', '10', '--target', '5', '--task', 't1', '--status', 'accepted']);
      if (mergedAt) await cli(['update', id, '--status', status, '--merged-at', mergedAt]);
    };

    it('refuses a tasked decision and leaves the ledger unchanged', async () => {
      await base('D-1', 'accepted');
      const before = await ledger();
      const r = await cli(['verdict', 'D-1', 'kept']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not merged/applied (status=accepted)');
      expect(await ledger()).toBe(before);
    });

    it('accepts a verdict right after liveAt', async () => {
      await base('D-1', 'merged', '2026-10-11T00:00:00Z');
      expect((await cli(['live', 'D-1', '--at', '2026-10-12T00:00:00Z'])).code).toBe(0);
      const r = await cli(['verdict', 'D-1', 'iterate'], new Date('2026-10-12T00:00:01Z'));
      expect(r.code).toBe(0);
      expect((await readDecisions(dir))[0]).toMatchObject({ verdict: 'iterate' });
    });

    it('refuses verdict for a live-required decision merged long ago without liveAt', async () => {
      await requireLive('carapa-board');
      await cli(['add', 'D-9', '--project', 'carapa-board', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'lat',
        '--baseline', '10', '--target', '5', '--task', 't1', '--status', 'accepted']);
      await cli(['update', 'D-9', '--status', 'merged', '--merged-at', '2026-10-01T00:00:00Z']);
      const before = await ledger();
      const r = await cli(['verdict', 'D-9', 'kept']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not live yet; run brain-decision live D-9 once deployed');
      expect(await ledger()).toBe(before);
    });

    it('accepts live merged and applied decisions', async () => {
      await base('D-1', 'merged', '2026-10-10T00:00:00Z');
      await cli(['add', 'D-2', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'lat',
        '--baseline', '10', '--target', '5', '--task', 't1', '--status', 'accepted']);
      await cli(['update', 'D-2', '--status', 'applied'], new Date('2026-10-10T00:00:00Z'));
      expect((await cli(['verdict', 'D-1', 'kept'])).code).toBe(0);
      expect((await cli(['verdict', 'D-2', 'iterate'])).code).toBe(0);
    });

    it('refuses a second verdict, naming the existing one', async () => {
      await base('D-1', 'merged', '2026-10-10T00:00:00Z');
      expect((await cli(['verdict', 'D-1', 'reverted'])).code).toBe(0);
      const r = await cli(['verdict', 'D-1', 'kept']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('already has verdict reverted');
    });

    it('--force requires a note and bypasses the liveness check', async () => {
      await base('D-1', 'merged', '2026-10-11T00:00:00Z');
      const before = await ledger();
      const r = await cli(['verdict', 'D-1', 'reverted', '--force']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('--force requires a non-empty --note');
      expect(await ledger()).toBe(before);
      expect((await cli(['verdict', 'D-1', 'reverted', '--force', '--note', 'early revert'])).code).toBe(0);
      const [d] = await readDecisions(dir);
      expect(d).toMatchObject({ verdict: 'reverted', verdictNote: 'early revert' });
    });
  });
});

describe('verified subcommand and unverified open section', () => {
  const base = { project: 'p', title: 'T', hypothesis: 'h', evidence: 'e' };
  const dec = (id: string, extra: Record<string, unknown> = {}) =>
    appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id, ...base, status: 'merged', mergedAt: '2026-10-05T00:00:00Z', ...extra } as never);
  const upd = (id: string, extra: Record<string, unknown>) =>
    appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id, ...extra } as never);
  const hoursAgo = (h: number) => new Date(T0.getTime() - h * 3600_000).toISOString();
  const section = (view: string) => view.split('## Live, behaviour not verified (48h)')[1]?.split('## ')[0] ?? '';

  it('records behaviour verification', async () => {
    await dec('D-1', { liveAt: hoursAgo(5) });
    const r = await cli(['verified', 'D-1', '--note', 'saw it work']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Recorded behaviour verified for D-1');
    const [d] = await readDecisions(dir);
    expect(d?.behaviourVerifiedAt).toBe(T0.toISOString());
    expect(d?.behaviourVerifiedNote).toBe('saw it work');
  });

  it('--level tests stores the level, shows it, filters list, and open.md counts it without listing ids', async () => {
    await dec('D-1', { liveAt: hoursAgo(5) });
    await dec('D-2', { liveAt: hoursAgo(5) });
    expect((await cli(['verified', 'D-1', '--note', 'unit only', '--level', 'tests'])).code).toBe(0);
    expect((await cli(['verified', 'D-2', '--note', 'saw it'])).code).toBe(0);
    const decisions = await readDecisions(dir);
    expect(decisions.find((d) => d.id === 'D-1')?.behaviourVerifiedLevel).toBe('tests');
    expect(decisions.find((d) => d.id === 'D-2')?.behaviourVerifiedLevel).toBe('live');
    expect((await cli(['show', 'D-1'])).stdout).toContain('(tests)');
    expect((await cli(['show', 'D-2'])).stdout).not.toContain('(tests)');
    const tests = (await cli(['list', '--verified-level', 'tests'])).stdout;
    expect(tests).toContain('D-1');
    expect(tests).not.toContain('D-2');
    const live = (await cli(['list', '--verified-level', 'live'])).stdout;
    expect(live).toContain('D-2');
    expect(live).not.toContain('D-1');
    expect((await cli(['list', '--verified-level', 'bogus'])).code).toBe(2);
    const sec = section(await renderOpenView(dir, T0));
    expect(sec).toContain('- verified at tests level only: 1 (brain-decision list --verified-level tests)');
    expect(sec).not.toContain('D-1');
  });

  it('rejects an unknown --level and shows no count line when none are tests-level', async () => {
    await dec('D-1', { liveAt: hoursAgo(5) });
    expect((await cli(['verified', 'D-1', '--note', 'x', '--level', 'bogus'])).code).toBe(2);
    expect((await readDecisions(dir))[0]?.behaviourVerifiedAt).toBeUndefined();
    expect(section(await renderOpenView(dir, T0))).not.toContain('tests level only');
  });

  it('refuses unknown, not live, wrong status, missing note and already verified; --force overrides not-live', async () => {
    await dec('D-1');
    await dec('D-2', { status: 'tasked', liveAt: hoursAgo(5) });
    await dec('D-3', { liveAt: hoursAgo(5) });
    expect((await cli(['verified', 'D-9', '--note', 'x'])).code).toBe(2);
    const notLive = await cli(['verified', 'D-1', '--note', 'x']);
    expect(notLive.code).toBe(2);
    expect(notLive.stderr).toContain('not live yet; run brain-decision live D-1 once deployed');
    expect((await cli(['verified', 'D-2', '--note', 'x'])).code).toBe(2);
    expect((await cli(['verified', 'D-3'])).code).toBe(2);
    expect((await cli(['verified', 'D-3', '--note', '  '])).code).toBe(2);
    expect((await cli(['verified', 'D-3', '--note', 'x'])).code).toBe(0);
    expect((await cli(['verified', 'D-3', '--note', 'y'])).code).toBe(2);
    expect((await cli(['verified', 'D-1', '--note', 'x', '--force'])).code).toBe(0);
    expect((await readDecisions(dir)).find((d) => d.id === 'D-1')?.behaviourVerifiedNote).toBe('x');
  });

  it('lists only live, unverified, unverdicted decisions from the last 48h', async () => {
    await dec('D-1', { liveAt: hoursAgo(10) });
    await dec('D-2', { liveAt: hoursAgo(10) });
    await upd('D-2', { behaviourVerifiedAt: hoursAgo(1), behaviourVerifiedNote: 'ok' });
    await dec('D-3', { liveAt: hoursAgo(60) });
    await dec('D-4', { liveAt: hoursAgo(10) });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-06T00:00:00Z', id: 'D-4', verdict: 'kept' });
    await dec('D-5', { project: 'carapa-brain', firstMergedAt: hoursAgo(5), mergedAt: hoursAgo(5) });
    const sec = section(await renderOpenView(dir, T0));
    expect(sec).toContain('- D-1');
    for (const id of ['D-2', 'D-3', 'D-4', 'D-5']) expect(sec).not.toContain(id);
  });

  it('caps the line at 15 ids with a (+N more) suffix', async () => {
    for (let i = 1; i <= 20; i++) await dec(`D-${i}`, { liveAt: hoursAgo(10) });
    const lines = section(await renderOpenView(dir, T0)).split('\n').filter((l) => l.startsWith('- '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEndWith('(+5 more)');
  });
});

describe('update --merge-commit validation', () => {
  const add = () => cli(['add', 'D-1', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm', '--task', 't1']);
  it('rejects a non-hex value', async () => {
    await add();
    const r = await cli(['update', 'D-1', '--merge-commit', 'xyz']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('Invalid merge-commit');
  });
  it('accepts a 7-char hex SHA', async () => {
    await add();
    expect((await cli(['update', 'D-1', '--merge-commit', 'fc33746'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.mergeCommit).toBe('fc33746');
  });
});

describe('brain-decision reject', () => {
  it('rejects a new id without metric flags and shows it in open.md with reopen', async () => {
    const r = await cli(['reject', 'R-1', '--reason', 'too costly', '--reopen', 'if cost halves', '--project', 'p', '--title', 'Idea']);
    expect(r.code).toBe(0);
    const view = await writeOpenView(dir, T0);
    expect(view).toContain('- R-1 — Idea — too costly — reopen: if cost halves');
    expect(await readFile(join(dir, 'decisions', 'open.md'), 'utf-8')).toContain('reopen: if cost halves');
  });

  it('flips an existing id to rejected', async () => {
    await cli(['add', 'D-1', '--project', 'p', '--title', 'T', '--hypothesis', 'H', '--metric-name', 'm']);
    expect((await cli(['reject', 'D-1', '--reason', 'no', '--reopen', 'later'])).code).toBe(0);
    expect((await readDecisions(dir))[0]).toMatchObject({ status: 'rejected', rationale: 'no', reopen: 'later' });
  });

  it('exits 2 when --reason or --reopen is missing, or a new id lacks --title', async () => {
    expect((await cli(['reject', 'R-2', '--reopen', 'c', '--project', 'p', '--title', 'T'])).code).toBe(2);
    expect((await cli(['reject', 'R-2', '--reason', 'r', '--project', 'p', '--title', 'T'])).code).toBe(2);
    expect((await cli(['reject', 'R-2', '--reason', 'r', '--reopen', 'c', '--project', 'p'])).code).toBe(2);
    expect(await ledger()).toBe('');
  });

  it('add still requires --metric-name', async () => {
    const r = await cli(['add', 'D-9', '--project', 'p', '--title', 'T', '--hypothesis', 'H']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--metric-name');
  });
});

describe('Reopen watches', () => {
  const REJ = '2026-10-10T00:00:00Z';
  const rejMs = Date.parse(REJ);
  const addWatch = (id: string, file: string, text: string) =>
    appendDecisionLine(dir, {
      kind: 'decision', ts: REJ, id, project: 'p', title: id, hypothesis: '', evidence: '',
      metric: { name: 'n/a' }, status: 'rejected', rationale: 'r', reopen: 'log line', watch: { file, text },
    });
  const jl = (time: number, msg: string) => JSON.stringify({ time, msg });

  it('counts JSON lines after statusAt and plain lines, and flags FIRED', async () => {
    const f = join(dir, 'app.log');
    await writeFile(f, [
      jl(rejMs - 1000, 'Error restarting sandbox'), jl(rejMs, 'Error restarting sandbox'),
      jl(rejMs + 1000, 'Error restarting sandbox'), jl(rejMs + 2000, 'other'),
      'plain Error restarting sandbox line', '',
    ].join('\n'));
    await addWatch('W-1', f, 'Error restarting sandbox');
    const view = await renderOpenView(dir, T0);
    expect(view.indexOf('## Reopen watches')).toBeLessThan(view.indexOf('## Recently rejected'));
    expect(view).toContain('- W-1 — "Error restarting sandbox" in app.log — 2 hits since 2026-10-10 — FIRED: re-evaluate');
  });

  it('filters pino ISO-string time fields by statusAt', async () => {
    const f = join(dir, 'iso.log');
    const iso = (ms: number, msg: string) => JSON.stringify({ time: new Date(ms).toISOString(), msg });
    await writeFile(f, [iso(rejMs - 1000, 'boom'), iso(rejMs, 'boom'), iso(rejMs + 1000, 'boom')].join('\n') + '\n');
    await addWatch('W-1', f, 'boom');
    expect(await renderOpenView(dir, T0)).toContain('- W-1 — "boom" in iso.log — 1 hits since 2026-10-10');
  });

  it('renders 0 hits without FIRED', async () => {
    const f = join(dir, 'a.log');
    await writeFile(f, jl(rejMs - 5, 'x') + '\n');
    await addWatch('W-1', f, 'x');
    expect(await renderOpenView(dir, T0)).toContain('- W-1 — "x" in a.log — 0 hits since 2026-10-10\n');
  });

  it('renders unknown for a missing file', async () => {
    await addWatch('W-1', join(dir, 'gone.log'), 'x');
    const view = await renderOpenView(dir, T0);
    expect(view).toMatch(/- W-1 — "x" in gone\.log — unknown \(ENOENT\)/);
    expect(view).not.toContain('0 hits');
  });

  it('counts only the tail when the cap is small', async () => {
    const f = join(dir, 't.log');
    await writeFile(f, ['hit one', 'hit two', 'hit three'].join('\n') + '\n');
    await addWatch('W-1', f, 'hit');
    // 'hit three\n' is 10 bytes; cap 12 starts mid-"hit two" which is dropped as partial.
    expect(await renderOpenView(dir, T0, { watchTailBytes: 12 })).toContain('1 hits since');
    expect(await renderOpenView(dir, T0)).toContain('3 hits since');
  });

  it('reads a shared file once for two watches', async () => {
    const f = join(dir, 's.log');
    await writeFile(f, 'alpha\nbeta\n');
    await addWatch('W-1', f, 'alpha');
    await addWatch('W-2', f, 'beta');
    let reads = 0;
    const view = await renderOpenView(dir, T0, {
      readWatchLines: async (file) => { reads++; return (await readFile(file, 'utf-8')).split('\n'); },
    });
    expect(reads).toBe(1);
    expect(view).toContain('- W-1 — "alpha" in s.log — 1 hits');
    expect(view).toContain('- W-2 — "beta" in s.log — 1 hits');
  });

  it('ignores invalid watch fields in the ledger', async () => {
    await appendDecisionLine(dir, {
      kind: 'decision', ts: REJ, id: 'W-9', project: 'p', title: 't', hypothesis: '', evidence: '',
      metric: { name: 'n/a' }, status: 'rejected', watch: { file: 'rel.log', text: 'x' },
    });
    expect((await readDecisions(dir))[0]?.watch).toBeUndefined();
  });

  it('reject with only one watch flag exits 2; both flags persist the watch', async () => {
    const f = join(dir, 'r.log');
    await writeFile(f, 'x\n');
    const base = ['reject', 'R-1', '--reason', 'r', '--reopen', 'c', '--project', 'p', '--title', 'T'];
    expect((await cli([...base, '--watch-file', f])).code).toBe(2);
    expect((await cli([...base, '--watch-text', 'x'])).code).toBe(2);
    expect((await cli([...base, '--watch-file', 'rel.log', '--watch-text', 'x'])).code).toBe(2);
    expect((await cli([...base, '--watch-file', join(dir, 'nope.log'), '--watch-text', 'x'])).code).toBe(2);
    expect(await ledger()).toBe('');
    expect((await cli([...base, '--watch-file', f, '--watch-text', 'x'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.watch).toEqual({ file: f, text: 'x' });
  });
});

describe('Watched actions', () => {
  const ms0 = T0.getTime();
  const NOW = new Date(ms0 + 3600_000);
  const jl = (time: number, msg: string) => JSON.stringify({ time, msg });
  const logFile = async (name: string, lines: string[]) => {
    const f = join(dir, name);
    await writeFile(f, `${lines.join('\n')}\n`);
    return f;
  };
  const addAction = (text: string, ...pairs: [string, string][]) =>
    cli(['action', 'add', text, ...pairs.flatMap(([f, t]) => ['--watch-file', f, '--watch-text', t])]);
  const watched = async (now = NOW, opts = {}) =>
    (await renderOpenView(dir, now, opts)).split('\n').filter((l) => /^- A-\d+ — "/.test(l));

  it('stores one or two pairs in order', async () => {
    const f1 = await logFile('a.log', ['x']);
    const f2 = await logFile('b.log', ['y']);
    expect((await addAction('one', [f1, 'x'])).code).toBe(0);
    expect((await addAction('two', [f1, 'x'], [f2, 'y'])).code).toBe(0);
    const { actions } = await readLedger(dir);
    expect(actions[0]?.watches).toEqual([{ file: f1, text: 'x' }]);
    expect(actions[1]?.watches).toEqual([{ file: f1, text: 'x' }, { file: f2, text: 'y' }]);
  });

  it('rejects invalid watch flags with exit 2 and writes nothing', async () => {
    const f = await logFile('a.log', ['x']);
    const flag = ['--watch-file', f];
    const txt = ['--watch-text', 'x'];
    const pairs = (n: number) => Array.from({ length: n }, () => [...flag, ...txt]).flat();
    const bad: string[][] = [
      flag, txt, [...flag, ...flag, ...txt], pairs(5),
      ['--watch-file', 'rel.log', ...txt], ['--watch-file', join(dir, 'nope.log'), ...txt], ['--watch-file', dir, ...txt],
      [...flag, '--watch-text', ''], [...flag, '--watch-text', 'x'.repeat(WATCH_TEXT_MAX + 1)],
      [...flag, '--watch-text', 'say "hi"'], [...flag, '--watch-text', 'a\\b'],
    ];
    for (const extra of bad) expect((await cli(['action', 'add', 'T', ...extra])).code).toBe(2);
    expect(await ledger()).toBe('');
    expect((await cli(['action', 'add', 'T', ...pairs(4)])).code).toBe(0);
  });

  it('counts only JSON lines after the action ts, sums pairs and flags FIRED', async () => {
    const f1 = await logFile('brain.log', [jl(ms0 - 2000, 'old'), jl(ms0 - 1000, 'rel'), jl(ms0, 'rel'), jl(ms0 + 1000, 'rel'), jl(ms0 + 2000, 'other')]);
    const f2 = await logFile('b2.log', [jl(ms0 - 5, 'old'), jl(ms0 + 5, 'stop'), 'plain stop line']);
    await addAction('check', [f1, 'rel'], [f2, 'stop']);
    expect(await watched()).toEqual([
      '- A-1 — "rel" in brain.log: 1, "stop" in b2.log: 2 — 3 hits since 2026-10-12 — FIRED: check now',
    ]);
  });

  it('renders 0 hits without FIRED', async () => {
    const f = await logFile('a.log', [jl(ms0 + 5, 'other')]);
    await addAction('check', [f, 'rel']);
    const [line] = await watched();
    expect(line).toContain('— 0 hits since 2026-10-12');
    expect(line).not.toContain('FIRED');
  });

  it('shows unknown for a file deleted after add; the other pair still fires', async () => {
    const f1 = await logFile('gone.log', ['x']);
    const f2 = await logFile('ok.log', [jl(ms0 + 5, 'hit')]);
    await addAction('check', [f1, 'x'], [f2, 'hit']);
    await rm(f1);
    const [line] = await watched();
    expect(line).toContain('"x" in gone.log: unknown (ENOENT)');
    expect(line).toContain('— 1 hits since 2026-10-12 — FIRED: check now');
    await rm(f2);
    const [none] = await watched();
    expect(none).toMatch(/— unknown$/);
    expect(none).not.toContain('0 hits');
  });

  it('omits done/dropped actions and the whole section when nothing is watched', async () => {
    const f = await logFile('a.log', ['x']);
    await addAction('a', [f, 'x']);
    await addAction('b', [f, 'x']);
    await cli(['action', 'done', 'A-1']);
    await cli(['action', 'drop', 'A-2']);
    expect(await watched()).toEqual([]);
    const plain = await renderOpenView(dir, NOW);
    expect(plain).not.toContain('## Watched actions');
    expect(plain).not.toContain('"x" in a.log');
  });

  it('is placed after the live-verification section and before Waiting on user', async () => {
    const f = await logFile('a.log', ['x']);
    await addAction('a', [f, 'x']);
    const view = await renderOpenView(dir, NOW);
    const at = (h: string) => view.indexOf(`## ${h}`);
    expect(at('Live, behaviour not verified (48h)')).toBeGreaterThan(-1);
    expect(at('Watched actions')).toBeGreaterThan(at('Live, behaviour not verified (48h)'));
    expect(at('Watched actions')).toBeLessThan(at('Waiting on user'));
  });

  it('marks a log tail that starts after the action ts', async () => {
    const late = await logFile('late.log', [jl(ms0 + 60_000, 'hit'), jl(ms0 + 90_000, 'hit')]);
    const full = await logFile('full.log', [jl(ms0 - 60_000, 'old'), jl(ms0 + 90_000, 'hit')]);
    await addAction('a', [late, 'hit'], [full, 'hit']);
    const [line] = await watched();
    expect(line).toContain('"hit" in late.log: 2 (log from 2026-10-12)');
    expect(line).toContain('"hit" in full.log: 1 —');
  });

  it('reads a file shared by two actions once', async () => {
    const f = await logFile('s.log', ['alpha', 'beta']);
    await addAction('a', [f, 'alpha']);
    await addAction('b', [f, 'beta']);
    let reads = 0;
    const lines = await watched(NOW, { readWatchLines: async (file: string) => { reads++; return (await readFile(file, 'utf-8')).split('\n'); } });
    expect(reads).toBe(1);
    expect(lines).toHaveLength(2);
  });

  it('readLedger ignores malformed watches fields', async () => {
    const f = await logFile('a.log', ['x']);
    const line = (id: string, watches: unknown) =>
      JSON.stringify({ kind: 'action', ts: '2026-10-12T00:00:00Z', id, text: id, status: 'open', watches });
    const w = { file: f, text: 'x' };
    await writeFile(join(dir, 'decisions.jsonl'), [
      line('A-1', [{ file: 'rel.log', text: 'x' }]), line('A-2', Array(5).fill(w)), line('A-3', w), line('A-4', [w]),
    ].join('\n') + '\n');
    const { actions } = await readLedger(dir);
    expect(actions.map((a) => a.watches)).toEqual([undefined, undefined, undefined, [w]]);
  });
});

describe('due subcommand', () => {
  const base = { project: 'carapa-brain', title: 'T', hypothesis: 'h', evidence: 'e', metric: { name: 'm1' } };
  const hoursAgo = (h: number) => new Date(T0.getTime() - h * 3600_000).toISOString();
  const dec = (id: string, extra: Record<string, unknown> = {}) =>
    appendDecisionLine(dir, { kind: 'decision', ts: '2026-10-01T00:00:00Z', id, ...base, status: 'merged', mergedAt: '2026-10-05T00:00:00Z', ...extra } as never);

  it('lists only live, unverified, unverdicted decisions before the cutoff, oldest first', async () => {
    await requireLive('carapa-board');
    await dec('D-1', { liveAt: hoursAgo(100) });
    await dec('D-2', { liveAt: hoursAgo(200) });
    await dec('D-3', { liveAt: hoursAgo(48) }); // boundary: not strictly before cutoff
    await dec('D-4', { liveAt: hoursAgo(100) });
    await appendDecisionLine(dir, { kind: 'update', ts: '2026-10-06T00:00:00Z', id: 'D-4', behaviourVerifiedAt: hoursAgo(1), behaviourVerifiedNote: 'ok' } as never);
    await dec('D-5', { liveAt: hoursAgo(100) });
    await appendDecisionLine(dir, { kind: 'verdict', ts: '2026-10-06T00:00:00Z', id: 'D-5', verdict: 'kept' });
    await dec('D-6', { project: 'carapa-board', firstMergedAt: hoursAgo(100) }); // live-required: merged is not live
    const r = await cli(['due']);
    expect(r.code).toBe(0);
    const lines = r.stdout.trimEnd().split('\n');
    expect(lines.map((l) => l.split('  ')[0])).toEqual(['D-2', 'D-1', '2 due (shown 2)']);
    expect(lines[0]).toBe('D-2  carapa-brain  live 2026-10-03T16:00Z  T  | metric: m1');
  });

  it('filters by project part, exclude-title and limit; count is the filtered total', async () => {
    await dec('D-1', { project: 'carapa-board+carapa-brain', title: 'Voice TTS tweak', liveAt: hoursAgo(100) });
    await dec('D-2', { project: 'carapa-board', title: 'Other', liveAt: hoursAgo(90) });
    await dec('D-3', { project: 'carapa-box', title: 'Third', liveAt: hoursAgo(80) });
    const byProject = (await cli(['due', '--project', 'carapa-brain'])).stdout;
    expect(byProject).toContain('D-1');
    expect(byProject).not.toContain('D-2');
    const excl = (await cli(['due', '--exclude-title', 'tts|voice'])).stdout;
    expect(excl).not.toContain('D-1');
    expect(excl).toContain('2 due (shown 2)');
    expect((await cli(['due', '--limit', '1'])).stdout).toEndWith('D-1  carapa-board+carapa-brain  live 2026-10-07T20:00Z  Voice TTS tweak  | metric: m1\n3 due (shown 1)\n');
  });

  describe('parked fold', () => {
    const act = (id: string, extra: Record<string, unknown>) =>
      appendDecisionLine(dir, { kind: 'action', ts: '2026-10-05T00:00:00Z', id, status: 'open', text: 'no refs', ...extra } as never);
    const seed = async () => {
      await dec('D-31', { liveAt: hoursAgo(300) }); // not parked: only D-315 is named
      await dec('D-315', { liveAt: hoursAgo(290) });
      await dec('D-661', { liveAt: hoursAgo(280) });
      await dec('TERRA-REVIEW-1', { liveAt: hoursAgo(270) });
      await dec('D-700', { liveAt: hoursAgo(260) }); // parked via decisionId
      await dec('D-710', { liveAt: hoursAgo(250), taskIds: ['t-710'] }); // parked via its task
      await dec('D-720', { liveAt: hoursAgo(240) }); // named by a past-due action
      await dec('D-730', { liveAt: hoursAgo(230) }); // named by a done action
      await dec('D-740', { liveAt: hoursAgo(220) }); // action due does not parse
      await dec('D-750', { liveAt: hoursAgo(210), project: 'other' }); // parked but filtered out
      await act('A-1', { text: 'Natural-event checks: D-661 and D-315 on next start, TERRA-REVIEW-1 too, D-99 unknown' });
      await act('A-2', { due: '2026-10-12T08:00:00Z', decisionId: 'D-700', taskIds: ['t-710'] });
      await act('A-3', { text: 'D-661 again', due: '2026-10-20' }); // also names D-661, which A-3 holds: it sorts before the undated A-1
      await act('A-4', { text: 'recheck D-720', due: '2026-10-11' });
      await act('A-5', { text: 'recheck D-730', status: 'done' });
      await act('A-6', { text: 'recheck D-740', due: 'soon' });
      await act('A-7', { text: 'recheck D-750' });
    };

    it('folds decisions held by an open action into parked lines, ordered by due then id', async () => {
      await seed();
      const r = await cli(['due', '--project', 'carapa-brain']);
      expect(r.code).toBe(0);
      const lines = r.stdout.trimEnd().split('\n');
      expect(lines.filter((l) => !l.startsWith('parked')).map((l) => l.split('  ')[0])).toEqual(['D-31', 'D-720', 'D-730', 'D-740', '9 due (shown 4, parked 5 under 3 actions; --all lists them)']);
      expect(lines.filter((l) => l.startsWith('parked'))).toEqual([
        'parked under A-2 (due 2026-10-12T08:00:00Z): D-700, D-710',
        'parked under A-3 (due 2026-10-20): D-661',
        'parked under A-1 (no due): D-315, TERRA-REVIEW-1',
      ]);
    });

    it('--all prints the flat output; --limit caps rows only', async () => {
      await seed();
      const all = (await cli(['due', '--all', '--project', 'carapa-brain'])).stdout.trimEnd().split('\n');
      expect(all.some((l) => l.startsWith('parked'))).toBe(false);
      expect(all.at(-1)).toBe('9 due (shown 9)');
      const limited = (await cli(['due', '--limit', '1', '--project', 'carapa-brain'])).stdout.trimEnd().split('\n');
      expect(limited.map((l) => l.split('  ')[0]).slice(0, 1)).toEqual(['D-31']);
      expect(limited.filter((l) => l.startsWith('parked'))).toHaveLength(3);
      expect(limited.at(-1)).toBe('9 due (shown 1, parked 5 under 3 actions; --all lists them)');
    });

    it('ignores actions that name no due decision and rejects --all on other subcommands', async () => {
      await dec('D-1', { liveAt: hoursAgo(100) });
      await act('A-1', { text: 'check D-999 and D-1x' });
      expect((await cli(['due'])).stdout).toEndWith('1 due (shown 1)\n');
      expect((await cli(['open', '--all'])).code).toBe(2);
    });
  });

  it('exits 2 on a bad regex, bad date, bad limit or unknown flag', async () => {
    expect((await cli(['due', '--exclude-title', '('])).code).toBe(2);
    expect((await cli(['due', '--live-before', 'nope'])).code).toBe(2);
    expect((await cli(['due', '--limit', 'x'])).code).toBe(2);
    expect((await cli(['due', '--bogus', 'x'])).code).toBe(2);
  });

  it('candidates lists only open candidates, filters by project, and supports --json', async () => {
    const add = (id: string, project: string, extra: string[] = []) =>
      cli(['add', id, '--project', project, '--title', `T ${id}`, '--hypothesis', 'H', '--metric-name', 'm', '--baseline', '1', ...extra]);
    expect((await cli(['candidates'])).stdout).toBe('none\n');
    expect((await cli(['candidates', '--json'])).stdout.trim()).toBe('[]');
    await add('D-2', 'carapa-brain');
    await add('D-1', 'carapa-board');
    await add('D-3', 'p', ['--status', 'tasked']);
    await add('D-4', 'p');
    await cli(['reject', 'D-4', '--reason', 'r', '--reopen', 'c']);
    await add('D-5', 'p');
    await cli(['update', 'D-5', '--status', 'merged', '--merged-at', '2026-10-10T00:00:00Z']);
    await add('D-6', 'p');
    await cli(['update', 'D-6', '--status', 'merged', '--merged-at', '2026-10-10T00:00:00Z']);
    await cli(['live', 'D-6']);
    await cli(['verdict', 'D-6', 'kept']);
    const text = (await cli(['candidates'])).stdout.trim().split('\n');
    expect(text).toEqual(['D-1 — T D-1 — carapa-board — m baseline 1', 'D-2 — T D-2 — carapa-brain — m baseline 1']);
    expect((await cli(['candidates', '--project', 'carapa-brain'])).stdout.trim()).toBe(text[1] as string);
    expect((await cli(['candidates', '--project', 'nope'])).stdout).toBe('none\n');
    const json = JSON.parse((await cli(['candidates', '--json'])).stdout) as Array<Record<string, unknown>>;
    expect(json.map((d) => d['id'])).toEqual(['D-1', 'D-2']);
    expect(json[0]).toMatchObject({ title: 'T D-1', project: 'carapa-board', status: 'candidate', metric: { name: 'm', baseline: 1 } });
  });
});

describe('candidates gate refs', () => {
  const act = (id: string, ts: string, extra: Record<string, unknown> = {}) =>
    appendDecisionLine(dir, { kind: 'action', ts, id, ...extra } as never);
  const addDec = (id: string, title: string, extra: string[] = []) =>
    cli(['add', id, '--project', 'p', '--title', title, '--hypothesis', 'H', '--metric-name', 'm', ...extra]);
  const lineOf = async (id: string) => (await cli(['candidates'])).stdout.split('\n').find((l) => l.startsWith(`${id} `)) as string;

  it('shows closed actions and decisions named in the title, plus closed actions linked by decisionId', async () => {
    await addDec('D-1', '[HELD: A-631 re-audit, A-632, A-633, D-2, D-3, D-4, D-5, D-9, A-631 again, D-1 itself] X');
    await addDec('D-2', 'two');
    await cli(['reject', 'D-2', '--reason', 'r', '--reopen', 'c']);
    await addDec('D-3', 'three');
    await addDec('D-4', 'four');
    await cli(['update', 'D-4', '--status', 'merged', '--merged-at', '2026-10-10T00:00:00Z']);
    await cli(['live', 'D-4', '--at', '2026-10-11T00:00:00Z']);
    await addDec('D-5', 'five', ['--status', 'accepted']);
    await act('A-631', '2026-11-01T00:00:00Z', { text: 'audit' });
    await act('A-631', '2026-11-13T09:00:00Z', { status: 'done' });
    await act('A-632', '2026-11-01T00:00:00Z', { text: 'dropped one' });
    await act('A-632', '2026-11-11T09:00:00Z', { status: 'dropped' });
    await act('A-633', '2026-11-01T00:00:00Z', { text: 'still open' });
    await act('A-640', '2026-11-01T00:00:00Z', { text: 'linked closed', decisionId: 'D-1' });
    await act('A-640', '2026-11-12T00:00:00Z', { status: 'done' });
    await act('A-641', '2026-11-01T00:00:00Z', { text: 'linked open', decisionId: 'D-1' });
    const line = await lineOf('D-1');
    expect(line).toEndWith(' — gate refs closed: A-631 done 2026-11-13, A-632 dropped 2026-11-11, D-2 rejected 2026-10-12, D-4 live 2026-10-11, D-9 not in ledger, A-640 done 2026-11-12');
    // Lines without a closed ref stay as before.
    expect(await lineOf('D-3')).toBe('D-3 — three — p — m');
    const json = JSON.parse((await cli(['candidates', '--json'])).stdout) as Array<{ id: string; closedRefs: unknown[] }>;
    expect(json.find((d) => d.id === 'D-3')?.closedRefs).toEqual([]);
    expect(json.find((d) => d.id === 'D-1')?.closedRefs).toContainEqual({ id: 'A-631', state: 'done', at: '2026-11-13' });
  });

  it('drops a reopened action, shows an action without ts without a date, and update --title re-keys the gate', async () => {
    await addDec('D-1', 'gate A-1 and A-2');
    await act('A-1', '2026-11-01T00:00:00Z', { text: 'one' });
    await act('A-1', '2026-11-02T00:00:00Z', { status: 'done' });
    await act('A-1', '2026-11-03T00:00:00Z', { status: 'open' });
    await act('A-2', '2026-11-01T00:00:00Z', { text: 'two' });
    await writeFile(join(dir, 'decisions.jsonl'), '{"kind":"action","id":"A-2","status":"done"}\n', { flag: 'a' });
    expect(await lineOf('D-1')).toEndWith(' — gate refs closed: A-2 done');
    expect((await cli(['update', 'D-1', '--title', 'gate A-1 only'])).code).toBe(0);
    expect((await readDecisions(dir))[0]?.title).toBe('gate A-1 only');
    expect(await lineOf('D-1')).toBe('D-1 — gate A-1 only — p — m');
    expect((await cli(['update', 'D-1', '--title', ''])).code).toBe(2);
    expect((await cli(['update', 'D-1', '--title'])).code).toBe(2);
  });
});

describe('show and list subcommands', () => {
  const add = (id: string, project: string, extra: string[] = []) =>
    cli(['add', id, '--project', project, '--title', `T ${id}`, '--hypothesis', 'H', '--metric-name', 'm', '--baseline', '1', ...extra]);

  it('show prints the folded state of a decision, not the raw ledger lines', async () => {
    await add('D-1', 'carapa-brain', ['--task', 't1']);
    await cli(['update', 'D-1', '--status', 'merged', '--merge-commit', 'abc1234', '--merged-at', '2026-10-08T00:00:00Z']);
    // A later line restating the same commit: the fold keeps the earliest mergedAt.
    await cli(['update', 'D-1', '--status', 'merged', '--merge-commit', 'abc1234', '--merged-at', '2026-10-10T00:00:00Z']);
    await cli(['live', 'D-1', '--at', '2026-10-12T00:00:00Z']);
    const r = await cli(['show', 'D-1']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('D-1 — merged — carapa-brain — T D-1');
    expect(r.stdout).toContain('tasks t1');
    expect(r.stdout).toContain('merged 2026-10-08T00:00:00Z abc1234');
    expect(r.stdout).toContain('live 2026-10-12T00:00:00Z');
    expect(r.stdout).toContain('metric m baseline 1');
  });

  it('show reports an unknown id and exits 1, keeping the known ones', async () => {
    await add('D-1', 'carapa-brain');
    const r = await cli(['show', 'D-1', 'D-404']);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('D-1 — candidate — carapa-brain — T D-1');
    expect(r.stdout).toContain('D-404 not found');
  });

  it('show --json returns parseable JSON for the requested ids', async () => {
    await add('D-1', 'carapa-brain');
    const r = await cli(['show', 'D-1', '--json']);
    expect(r.code).toBe(0);
    const json = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({ id: 'D-1', status: 'candidate', project: 'carapa-brain', title: 'T D-1' });
  });

  it('list filters by status and project, sorts by id and counts the matches', async () => {
    await add('D-10', 'carapa-brain');
    await add('D-2', 'carapa-brain');
    await add('D-1', 'carapa-board');
    await cli(['update', 'D-2', '--status', 'merged', '--merged-at', '2026-10-10T00:00:00Z']);
    const out = (await cli(['list', '--status', 'merged', '--project', 'carapa-brain'])).stdout.trim().split('\n');
    expect(out[0]).toContain('D-2 — merged — carapa-brain — T D-2');
    expect(out).toHaveLength(2);
    expect(out[1]).toBe('1 decisions (shown 1)');
    const all = (await cli(['list'])).stdout.trim().split('\n');
    expect(all.slice(0, 3).map((l) => l.split(' ')[0])).toEqual(['D-1', 'D-2', 'D-10']);
    expect(all[3]).toBe('3 decisions (shown 3)');
  });

  it('list --limit caps the rows but the count line keeps the total', async () => {
    await add('D-1', 'carapa-brain');
    await add('D-2', 'carapa-brain');
    const out = (await cli(['list', '--limit', '1'])).stdout.trim().split('\n');
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('D-1 —');
    expect(out[1]).toBe('2 decisions (shown 1)');
  });

  it('list exits 2 on an unknown status and prints nothing for an empty match', async () => {
    await add('D-1', 'carapa-brain');
    const bad = await cli(['list', '--status', 'bogus']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("Invalid status 'bogus'");
    expect(bad.stderr).toContain('Usage: brain-decision');
    expect((await cli(['list', '--project', 'nope'])).stdout).toBe('none\n');
  });

  it('never lists or shows action records', async () => {
    await add('D-1', 'carapa-brain');
    await cli(['action', 'add', 'wait for the user', '--waiting-on', 'user', '--ask', 'reply']);
    const listed = await cli(['list']);
    expect(listed.stdout).not.toContain('A-1');
    expect(listed.stdout).not.toContain('wait for the user');
    const shown = await cli(['show', 'A-1']);
    expect(shown.code).toBe(1);
    expect(shown.stdout).toContain('A-1 not found');
  });
});

describe('help flag', () => {
  it('--help or -h anywhere prints usage and exits 0 without mutating', async () => {
    for (const args of [['--help'], ['action', 'add', '--help'], ['reject', '-h']]) {
      const r = await cli(args);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Usage: brain-decision');
      expect(r.stderr).toBe('');
    }
    expect(await ledger()).toBe('');
  });
});
