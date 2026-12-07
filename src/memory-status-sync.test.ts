import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config';
import { syncMemoryStatus } from './memory-status-sync';

type Mem = { id: string; type: string; content: string; group: string; objective_id: string | null; updated: string; importance?: number };
const OBJ = 'obj-1';
const mem = (content: string, over: Partial<Mem> = {}): Mem => ({
  id: 'm1', type: 'fact', content, group: 'carapa', objective_id: null, updated: 'v1', ...over,
});

let dir: string;
const origSync = config.MEMORY_STATUS_SYNC;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mss-'));
  await mkdir(join(dir, 'decisions'), { recursive: true });
});
afterEach(async () => {
  config.MEMORY_STATUS_SYNC = origSync;
  await rm(dir, { recursive: true, force: true });
});

async function ledger(lines: object[]): Promise<void> {
  await writeFile(join(dir, 'decisions.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
}
const liveDecision = (id: string, ts = '2026-10-10T00:00:00Z') => ({
  kind: 'decision', ts, id, status: 'applied', title: 't', liveAt: '2026-10-11T00:00:00Z',
});
const processed = async (): Promise<string[]> =>
  (JSON.parse(await readFile(join(dir, 'decisions', '.memory-status-sync.json'), 'utf8')) as { done: string[] }).done;

function fake(opts: { memories?: Mem[]; recallThrows?: boolean; supersede?: 'ok' | 'conflict' } = {}) {
  const recalls: string[] = [];
  const limits: number[] = [];
  const supersedes: Array<{ memoryId: string; expectedVersion: string; content: string; memoryType: string; importance?: number }> = [];
  const client = {
    async recallMemories(a: { query: string; limit: number }) {
      recalls.push(a.query);
      limits.push(a.limit);
      if (opts.recallThrows) throw new Error('down');
      return opts.memories ?? [];
    },
    async supersedeMemory(a: { memoryId: string; expectedVersion: string; content: string; memoryType: string; importance?: number }) {
      supersedes.push(a);
      return opts.supersede ?? 'ok';
    },
  };
  return { client, recalls, limits, supersedes };
}
const run = (c: ReturnType<typeof fake>['client']) => syncMemoryStatus(dir, c, { memoryProject: 'carapa', objectiveId: OBJ });

describe('syncMemoryStatus', () => {
  it('supersedes a stale pending memory of a live decision and records the id', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 merged but not yet live')] });
    const r = await run(f.client);
    expect(r).toEqual({ checked: 1, superseded: 1, conflicts: 0, errors: 0 });
    expect(f.supersedes[0]!.expectedVersion).toBe('v1');
    expect(f.supersedes[0]!.content).toMatch(/\n\[ledger [^\]]+: D-291 live since 2026-10-11T00:00:00Z\]$/);
    expect(await processed()).toEqual(['D-291']);
  });

  it('treats "awaiting owner approval" as pending', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 merged, awaiting owner approval')] });
    const r = await run(f.client);
    expect(r.superseded).toBe(1);
    expect(f.supersedes).toHaveLength(1);
  });

  it('does not match other ids sharing a prefix', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-2910 not yet live'), mem('D-29 not yet live')] });
    await run(f.client);
    expect(f.supersedes).toHaveLength(0);
  });

  it('marks processed without superseding when no pending phrase', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 adds X')] });
    await run(f.client);
    expect(f.supersedes).toHaveLength(0);
    expect(await processed()).toEqual(['D-291']);
  });

  it('ignores memories of another group or objective', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 not yet live', { group: 'other' }), mem('D-291 not yet live', { objective_id: 'obj-2' })] });
    await run(f.client);
    expect(f.supersedes).toHaveLength(0);
  });

  it('counts recall errors and does not mark the id processed', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ recallThrows: true });
    const r = await run(f.client);
    expect(r.errors).toBe(1);
    expect(f.supersedes).toHaveLength(0);
    await expect(readFile(join(dir, 'decisions', '.memory-status-sync.json'), 'utf8')).rejects.toThrow();
  });

  it('retries after a supersede conflict', async () => {
    await ledger([liveDecision('D-291')]);
    const mems = [mem('D-291 not yet live')];
    const r1 = await run(fake({ memories: mems, supersede: 'conflict' }).client);
    expect(r1.conflicts).toBe(1);
    const f2 = fake({ memories: mems });
    const r2 = await run(f2.client);
    expect(f2.recalls).toEqual(['D-291']);
    expect(r2.superseded).toBe(1);
    expect(await processed()).toEqual(['D-291']);
  });

  it('caps recalls per call', async () => {
    await ledger(Array.from({ length: 15 }, (_, i) => liveDecision(`D-${100 + i}`)));
    const f = fake();
    await run(f.client);
    expect(f.recalls).toHaveLength(10);
  });

  it('skips processed ids and memories already carrying the marker', async () => {
    await ledger([liveDecision('D-291'), liveDecision('D-292')]);
    await writeFile(join(dir, 'decisions', '.memory-status-sync.json'), JSON.stringify({ done: ['D-291'] }));
    const f = fake({ memories: [mem('D-292 not yet live\n[ledger D-292 live]')] });
    await run(f.client);
    expect(f.recalls).toEqual(['D-292']);
    expect(f.supersedes).toHaveLength(0);
  });

  it('closes pending memories of done actions', async () => {
    await ledger([{ kind: 'action', ts: '2026-10-12T00:00:00Z', id: 'A-170', text: 'x', status: 'done' }]);
    const f = fake({ memories: [mem('A-170 re-measure ... Due 2026-10-16T12:00Z')] });
    await run(f.client);
    expect(f.supersedes[0]!.content).toContain('A-170 closed (done)');
  });

  it('does nothing when MEMORY_STATUS_SYNC=off', async () => {
    config.MEMORY_STATUS_SYNC = 'off';
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 not yet live')] });
    expect(await run(f.client)).toEqual({ checked: 0, superseded: 0, conflicts: 0, errors: 0 });
    expect(f.recalls).toHaveLength(0);
  });

  it('passes the recalled importance through and omits it when absent', async () => {
    await ledger([liveDecision('D-291')]);
    const f = fake({ memories: [mem('D-291 not yet live', { importance: 0.37 })] });
    await run(f.client);
    expect(f.supersedes[0]!.importance).toBe(0.37);
    await rm(join(dir, 'decisions', '.memory-status-sync.json'));
    const g = fake({ memories: [mem('D-291 not yet live')] });
    await run(g.client);
    expect('importance' in g.supersedes[0]!).toBe(false);
  });

  it('does not mark an id done when recall returned the full limit', async () => {
    await ledger([liveDecision('D-291')]);
    const filler = Array.from({ length: 49 }, (_, i) => mem('unrelated', { id: `f${i}` }));
    const f = fake({ memories: [mem('D-291 not yet live'), ...filler] });
    const r = await run(f.client);
    expect(f.limits[0]).toBe(50);
    expect(r.superseded).toBe(1);
    await expect(readFile(join(dir, 'decisions', '.memory-status-sync.json'), 'utf8')).rejects.toThrow();
    await run(f.client);
    expect(f.recalls).toEqual(['D-291', 'D-291']);
  });

  it('never recalls reverted decisions', async () => {
    await ledger([liveDecision('D-291'), { kind: 'verdict', ts: '2026-10-12T00:00:00Z', id: 'D-291', verdict: 'reverted' }]);
    const f = fake({ memories: [mem('D-291 not yet live')] });
    await run(f.client);
    expect(f.recalls).toHaveLength(0);
    expect(f.supersedes).toHaveLength(0);
  });
});
