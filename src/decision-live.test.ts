import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDecisionCli } from './decision-cli';
import { appendDecisionLine, liveSince, readDecisions } from './decisions';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dlive-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const DAY = 86_400_000;
const MERGED = '2026-10-01T00:00:00Z';
const M = Date.parse(MERGED);
const LIVE = '2026-10-05T00:00:00Z';
const cli = (args: string[], now = new Date(M + 10 * DAY)) => runDecisionCli(args, dir, now);
const get = async (id: string) => (await readDecisions(dir)).find((d) => d.id === id)!;
const merged = (id: string, project = 'p', mergedAt = MERGED) =>
  appendDecisionLine(dir, { kind: 'decision', ts: mergedAt, id, project, title: id, status: 'merged', mergedAt });

describe('liveAt', () => {
  it('liveSince follows liveAt', async () => {
    await merged('D-1');
    await cli(['live', 'D-1', '--at', LIVE]);
    const d = await get('D-1');
    expect(d.liveAt).toBe(LIVE);
    expect(liveSince(d)).toBe(LIVE);
  });

  it('liveSince falls back to mergedAt without liveAt for non-service decisions', async () => {
    await merged('D-1');
    expect(liveSince(await get('D-1'))).toBe(MERGED);
  });

  it('service decisions have no merge fallback', async () => {
    await mkdir(join(dir, '.agent'), { recursive: true });
    await writeFile(join(dir, '.agent', 'decisions.json'), JSON.stringify({ liveRequiredProjects: ['carapa-board'] }));
    await merged('D-1', 'carapa-board');
    expect(liveSince(await get('D-1'))).toBeUndefined();
  });

  it('legacy measure* keys fold without anomalies', async () => {
    await appendDecisionLine(dir, {
      kind: 'decision', ts: MERGED, id: 'D-1', project: 'p', title: 'x', status: 'merged', mergedAt: MERGED,
      measureAfterDays: 3, measureScheduledFor: LIVE,
    } as never);
    const d = await get('D-1');
    expect(d.status).toBe('merged');
    expect(d).not.toHaveProperty('measureScheduledFor');
    expect(d).not.toHaveProperty('measureAfterDays');
  });

  it('old lines without liveAt stay valid', async () => {
    await merged('D-1');
    expect((await get('D-1')).liveAt).toBeUndefined();
  });

  it('bulk marks only matching merged decisions', async () => {
    await merged('D-1');
    await merged('D-2', 'other');
    await merged('D-3', 'p', '2026-10-09T00:00:00Z');
    await appendDecisionLine(dir, { kind: 'decision', ts: MERGED, id: 'D-4', project: 'p', title: 'x', status: 'accepted' });
    const r = await cli(['live', '--project', 'p', '--merged-before', '2026-10-05T00:00:00Z', '--at', LIVE]);
    expect(r.code).toBe(0);
    expect((await get('D-1')).liveAt).toBe(LIVE);
    expect((await get('D-2')).liveAt).toBeUndefined();
    expect((await get('D-3')).liveAt).toBeUndefined();
    expect((await get('D-4')).liveAt).toBeUndefined();
  });

  it('rejects unknown ids and mixed forms', async () => {
    expect((await cli(['live', 'D-9'])).code).toBe(2);
    expect((await cli(['live'])).code).toBe(2);
    expect((await cli(['live', 'D-1', '--project', 'p', '--merged-before', LIVE])).code).toBe(2);
  });
});
