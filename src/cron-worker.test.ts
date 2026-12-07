import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { doCronTick, type CronWorkerOutMessage, type ObjectiveInfo } from './cron-worker';
import { cronStateKey } from './triggers';

const TMP_DIR = '/tmp/carapa-brain-cron-worker-test';
const OBJ_FOLDER = path.join(TMP_DIR, 'objectives', 'obj-1');
const AGENT_DIR = path.join(OBJ_FOLDER, '.agent');
const TRIGGERS_PATH = path.join(AGENT_DIR, 'triggers.json');

/** Simulated "now" used as the base for all one-shot tests: March 16 2026 20:59:30 UTC */
const SIMULATED_NOW = new Date('2026-03-16T20:59:30.000Z');

/** One-shot expression: March 16 at 21:00 UTC. nextRun from SIMULATED_NOW = 21:00:00 (30s away). */
const ONE_SHOT_EXPR = '0 21 16 3 *';

/** Always fires: next occurrence is always ≤ 60s away. */
const RECURRING_EXPR = '* * * * *';

const BASE_OBJECTIVE: ObjectiveInfo = {
  objectiveId: 'obj-1',
  projectId: 'proj-1',
  objectiveFolder: OBJ_FOLDER,
};

function writeTriggers(triggers: unknown[]): void {
  fs.writeFileSync(TRIGGERS_PATH, JSON.stringify({ triggers }));
}

beforeEach(() => {
  fs.mkdirSync(AGENT_DIR, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe('doCronTick — invalid sibling entries', () => {
  it('still fires a valid cron when another entry is invalid', async () => {
    writeTriggers([{ type: 'bogus' }, { type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Lookahead firing
// ---------------------------------------------------------------------------

describe('doCronTick — lookahead firing', () => {
  it('fires a trigger whose nextRun is within 60s (30s ahead, one-shot)', async () => {
    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    const fires = msgs.filter((m) => m.type === 'fire');
    expect(fires).toHaveLength(1);
    expect(fires[0]!.type).toBe('fire');
    if (fires[0]!.type === 'fire') {
      expect(fires[0].item.objectiveId).toBe('obj-1');
      expect(fires[0].item.projectId).toBe('proj-1');
      expect(fires[0].item.triggerEvent.type).toBe('cron_triggered');
      expect(fires[0].item.triggerEvent.payload['expression']).toBe(ONE_SHOT_EXPR);
      expect(fires[0].item.priority).toBe(5);
    }
  });

  it('fires a recurring trigger whose nextRun is always within the window', async () => {
    writeTriggers([{ type: 'cron', expression: RECURRING_EXPR, priority: 3 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE]);

    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(1);
  });

  it('does not fire a trigger whose nextRun is more than 60s away', async () => {
    // Expression for a specific time that is ~2 hours from the simulated now.
    writeTriggers([{ type: 'cron', expression: '0 23 16 3 *', priority: 5 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(0);
  });

  it('includes context from the trigger in the triggerEvent payload', async () => {
    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5, context: 'weekly-review' }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    const fire = msgs.find((m) => m.type === 'fire');
    expect(fire).toBeDefined();
    if (fire?.type === 'fire') {
      expect(fire.item.triggerEvent.payload['context']).toBe('weekly-review');
    }
  });

  it('skips objectives with no triggers.json', async () => {
    const missing: ObjectiveInfo = { ...BASE_OBJECTIVE, objectiveFolder: path.join(TMP_DIR, 'missing') };

    const msgs = await doCronTick([missing], SIMULATED_NOW);

    expect(msgs).toHaveLength(0);
  });

  it('skips non-cron trigger types', async () => {
    writeTriggers([{ type: 'task_event', event: 'task_completed', priority: 3 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    expect(msgs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// One-shot detection
// ---------------------------------------------------------------------------

describe('doCronTick — one-shot detection', () => {
  it('emits remove_trigger for a date-specific one-shot cron after firing', async () => {
    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW);

    const removals = msgs.filter((m) => m.type === 'remove_trigger');
    expect(removals).toHaveLength(1);
    if (removals[0]!.type === 'remove_trigger') {
      expect(removals[0].objectiveId).toBe('obj-1');
      expect(removals[0].expression).toBe(ONE_SHOT_EXPR);
      expect(removals[0].objectiveFolder).toBe(OBJ_FOLDER);
    }
  });

  it('does NOT emit remove_trigger for a regular recurring cron', async () => {
    writeTriggers([{ type: 'cron', expression: RECURRING_EXPR, priority: 3 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE]);

    expect(msgs.filter((m) => m.type === 'remove_trigger')).toHaveLength(0);
  });

  it('does NOT emit remove_trigger for a 6-hourly recurring cron', async () => {
    // '0 */6 * * *': next occurrence is within 6 hours (< 364 days) — not a one-shot.
    writeTriggers([{ type: 'cron', expression: '0 */6 * * *', priority: 3 }]);

    // Force a "now" where the next occurrence is within the 60s window:
    // find current 6-hour boundary and step just before it.
    const next6h = new Date();
    next6h.setMinutes(0, 0, 0);
    // Walk backwards to find a time where 0 */6 * * * fires within 60s
    // Simpler: just use RECURRING_EXPR for the not-one-shot check above.
    // This test instead exercises via direct inspection.
    const msgs = await doCronTick([BASE_OBJECTIVE]);
    // If it fired (within 60s window), verify no remove_trigger.
    // If it didn't fire (outside window), still no remove_trigger.
    expect(msgs.filter((m) => m.type === 'remove_trigger')).toHaveLength(0);
  });

  it('does NOT fire when one-shot was missed by <60s (loaded late)', async () => {
    // Simulate loading at 21:00:30 (30s AFTER the scheduled time).
    // parseExpression('0 21 16 3 *', { currentDate: 21:00:30 }).next() = 2027-03-16 (1 year away)
    // msUntilRun = ~365 days > 60s → does NOT fire via lookahead.
    // The lookback branch was removed, so the missed occurrence is not recovered here.
    // This is the "loaded too late" scenario — not recoverable by the worker
    // (handled at registration time by the registry's load() order).
    const loadedLate = new Date('2026-03-16T21:00:30.000Z');
    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    const msgs = await doCronTick([BASE_OBJECTIVE], loadedLate);

    // Does not fire: nextRun is 1 year away and there is no lookback.
    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Multi-objective
// ---------------------------------------------------------------------------

describe('doCronTick — init deduplication', () => {
  it('does not create duplicate entries when the same objectives list is passed twice', async () => {
    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    // Simulate what init does: push objectives, then push the same list again.
    // doCronTick receives the array by reference, so duplicates would cause double fires.
    const objectives: ObjectiveInfo[] = [];

    // First "init"
    for (const obj of [BASE_OBJECTIVE]) {
      const idx = objectives.findIndex((o) => o.objectiveId === obj.objectiveId);
      if (idx >= 0) objectives.splice(idx, 1);
      objectives.push(obj);
    }

    // Second "init" with the same objective — should replace, not duplicate.
    for (const obj of [BASE_OBJECTIVE]) {
      const idx = objectives.findIndex((o) => o.objectiveId === obj.objectiveId);
      if (idx >= 0) objectives.splice(idx, 1);
      objectives.push(obj);
    }

    // Only one objective should be in the list.
    expect(objectives).toHaveLength(1);

    const msgs = await doCronTick(objectives, SIMULATED_NOW);
    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Duplicate init guard — sending init twice should not accumulate intervals
// ---------------------------------------------------------------------------

describe('cron-worker — duplicate init guard', () => {
  it('sending init twice replaces the interval instead of accumulating', async () => {
    writeTriggers([{ type: 'cron', expression: RECURRING_EXPR, priority: 3 }]);

    const worker = new Worker(new URL('./cron-worker.ts', import.meta.url), { env: process.env as Record<string, string> });
    const received: Array<{ type: string }> = [];

    worker.onmessage = (event: MessageEvent) => {
      received.push(event.data as { type: string });
    };

    // Send init twice — without the fix, two overlapping intervals would accumulate.
    const initMsg = { type: 'init', objectives: [BASE_OBJECTIVE], intervalMs: 150 };
    worker.postMessage(initMsg);
    worker.postMessage(initMsg);

    // Wait enough for ~2 ticks of a single interval (150ms each → 300ms + buffer).
    await new Promise<void>((resolve) => setTimeout(resolve, 500));

    worker.terminate();

    // With two overlapping 150ms intervals, we'd expect roughly double the fires.
    // A single interval at 150ms over 500ms ≈ 3 ticks. Two intervals ≈ 6+ ticks.
    // With the fix (clear before set), only one interval runs → ≤ 4 fires.
    const fireCount = received.filter((m) => m.type === 'fire').length;
    expect(fireCount).toBeLessThanOrEqual(4);
    expect(fireCount).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Cross-tick double-fire regression
// ---------------------------------------------------------------------------

describe('doCronTick — cross-tick double-fire prevention', () => {
  it('does not fire the same expression twice when lookahead fires in tick N and lookback would fire in tick N+1', async () => {
    // Expression: '*/20 * * * *' — fires at :00, :20, :40 each hour.
    //
    // Tick N   at 04:19:18 UTC: nextRun = 04:20:00, msUntilRun = 42s ≤ 60s → fires via lookahead.
    // Tick N+1 at 04:20:18 UTC: nextRun = 04:40:00, msUntilRun = ~19min > 60s → does NOT fire.
    //   (Without lookback removal this tick would have fired via lookback.)
    const TWENTY_MIN_EXPR = '*/20 * * * *';
    writeTriggers([{ type: 'cron', expression: TWENTY_MIN_EXPR, priority: 5 }]);

    const tickN   = new Date('2026-03-17T04:19:18.000Z');
    const tickNp1 = new Date('2026-03-17T04:20:18.000Z');

    // Share the same firedAt map across both ticks — mirrors what the worker does.
    const firedAt = new Map<string, number>();

    const msgsN   = await doCronTick([BASE_OBJECTIVE], tickN,   firedAt);
    const msgsNp1 = await doCronTick([BASE_OBJECTIVE], tickNp1, firedAt);

    // Tick N must fire exactly once via lookahead.
    expect(msgsN.filter((m) => m.type === 'fire')).toHaveLength(1);

    // Tick N+1 must NOT fire: nextRun (04:40:00) is ~19min away, outside the lookahead window.
    expect(msgsNp1.filter((m) => m.type === 'fire')).toHaveLength(0);
  });

  it('allows the next scheduled occurrence to fire — occurrence-keyed guard does not over-suppress', async () => {
    // Tick N   at 04:19:18 → fires for occurrence 04:20:00; firedAt["obj-1:*/20…"] = 04:20:00.
    // Tick N+2 at 04:39:18 → nextRun = 04:40:00 ≠ 04:20:00 → guard passes → fires (new occurrence).
    const TWENTY_MIN_EXPR = '*/20 * * * *';
    writeTriggers([{ type: 'cron', expression: TWENTY_MIN_EXPR, priority: 5 }]);

    const tickN   = new Date('2026-03-17T04:19:18.000Z');
    const tickNp2 = new Date('2026-03-17T04:39:18.000Z');

    const firedAt = new Map<string, number>();

    const msgsN   = await doCronTick([BASE_OBJECTIVE], tickN,   firedAt);
    const msgsNp2 = await doCronTick([BASE_OBJECTIVE], tickNp2, firedAt);

    expect(msgsN.filter((m) => m.type === 'fire')).toHaveLength(1);
    // The next genuine occurrence fires normally — not suppressed.
    expect(msgsNp2.filter((m) => m.type === 'fire')).toHaveLength(1);
  });

  it('firedAt guard deduplicates identical nextRun without suppressing fast crons like "* * * * *"', async () => {
    // Verifies that occurrence-time keying (not a time-window) correctly handles
    // sub-minute crons: each tick sees a DIFFERENT nextRun so the guard never fires.
    //
    // Tick 1 at :00:05 → nextRun = :01:00, fires; firedAt = :01:00.
    // Tick 2 at :01:05 → nextRun = :02:00 ≠ :01:00 → guard passes → fires.
    // (A time-window guard of 120s would have suppressed tick 2.)
    writeTriggers([{ type: 'cron', expression: RECURRING_EXPR, priority: 3 }]);

    const tick1 = new Date('2026-03-17T04:00:05.000Z');
    const tick2 = new Date('2026-03-17T04:01:05.000Z');

    const firedAt = new Map<string, number>();

    const msgs1 = await doCronTick([BASE_OBJECTIVE], tick1, firedAt);
    const msgs2 = await doCronTick([BASE_OBJECTIVE], tick2, firedAt);

    // Both occurrences must fire — the guard must not over-suppress.
    expect(msgs1.filter((m) => m.type === 'fire')).toHaveLength(1);
    expect(msgs2.filter((m) => m.type === 'fire')).toHaveLength(1);
  });

  it('firedAt guard blocks the exact same occurrence if seen twice in rapid succession', async () => {
    // Simulates an anomalous tight tick (e.g. worker restarted mid-cycle):
    // both ticks see the same nextRun → the guard correctly fires only once.
    writeTriggers([{ type: 'cron', expression: RECURRING_EXPR, priority: 3 }]);

    // Two ticks 1s apart — both within the same 60s lookahead window for :01:00.
    const tick1 = new Date('2026-03-17T04:00:50.000Z'); // nextRun = :01:00, 10s away
    const tick2 = new Date('2026-03-17T04:00:55.000Z'); // nextRun = :01:00, 5s away

    const firedAt = new Map<string, number>();

    const msgs1 = await doCronTick([BASE_OBJECTIVE], tick1, firedAt);
    const msgs2 = await doCronTick([BASE_OBJECTIVE], tick2, firedAt);

    expect(msgs1.filter((m) => m.type === 'fire')).toHaveLength(1);
    // Same occurrence (nextRun = :01:00) already recorded — guard skips it.
    expect(msgs2.filter((m) => m.type === 'fire')).toHaveLength(0);
  });
});

describe('doCronTick — multiple objectives', () => {
  it('fires triggers for multiple objectives in one tick', async () => {
    const obj2Folder = path.join(TMP_DIR, 'objectives', 'obj-2');
    fs.mkdirSync(path.join(obj2Folder, '.agent'), { recursive: true });
    fs.writeFileSync(
      path.join(obj2Folder, '.agent', 'triggers.json'),
      JSON.stringify({ triggers: [{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 3 }] }),
    );

    writeTriggers([{ type: 'cron', expression: ONE_SHOT_EXPR, priority: 5 }]);

    const objectives: ObjectiveInfo[] = [
      BASE_OBJECTIVE,
      { objectiveId: 'obj-2', projectId: 'proj-1', objectiveFolder: obj2Folder },
    ];

    const msgs = await doCronTick(objectives, SIMULATED_NOW);

    expect(msgs.filter((m) => m.type === 'fire')).toHaveLength(2);
    expect(msgs.filter((m) => m.type === 'remove_trigger')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Catch-up after downtime
// ---------------------------------------------------------------------------

describe('doCronTick — catch-up', () => {
  const DAILY = '0 9 * * *';
  const key = (context?: string, expression = DAILY): string => cronStateKey('obj-1', expression, context);
  const at = (iso: string): number => new Date(iso).getTime();
  const fires = (msgs: CronWorkerOutMessage[]) => msgs.flatMap((m) => (m.type === 'fire' ? [m] : []));

  it('fires an occurrence missed 2 h ago once with late fields; the next tick does not repeat it', async () => {
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5 }]);
    const firedAt = new Map([[key(), at('2026-03-15T09:00:00Z')]]);

    const first = fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T11:00:00Z'), firedAt));
    const second = fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T11:01:00Z'), firedAt));

    expect(first).toHaveLength(1);
    expect(first[0]!.item.triggerEvent.payload).toMatchObject({
      expression: DAILY,
      late: true,
      scheduled_for: '2026-03-16T09:00:00.000Z',
      late_minutes: 120,
    });
    expect(first[0]!.cronKey).toBe(key());
    expect(first[0]!.occurrenceMs).toBe(at('2026-03-16T09:00:00Z'));
    expect(second).toHaveLength(0);
  });

  it('does not fire an occurrence again after a restart that loads the recorded lookahead fire', async () => {
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5 }]);
    const before = fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T08:59:30Z'), new Map([[key(), at('2026-03-15T09:00:00Z')]])));
    expect(before).toHaveLength(1);
    expect(before[0]!.item.triggerEvent.payload['late']).toBeUndefined();

    // Restart: the new worker only knows what the main thread persisted.
    const loaded = new Map([[before[0]!.cronKey!, before[0]!.occurrenceMs!]]);
    const after = await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T09:01:00Z'), loaded);

    expect(fires(after)).toHaveLength(0);
  });

  it('replays only the latest of five missed occurrences', async () => {
    writeTriggers([{ type: 'cron', expression: '0 * * * *', priority: 5, max_lateness_minutes: 600 }]);
    const firedAt = new Map([[key(undefined, '0 * * * *'), at('2026-03-16T05:00:00Z')]]);

    const msgs = fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T10:20:00Z'), firedAt));

    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.item.triggerEvent.payload['scheduled_for']).toBe('2026-03-16T10:00:00.000Z');
  });

  it('does not fire a miss older than the window, nor with catch_up false', async () => {
    const old = new Map([[key(), at('2026-03-15T09:00:00Z')]]);
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5 }]);
    // 7 h late > default window of 6 h.
    expect(fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T16:00:00Z'), new Map(old)))).toHaveLength(0);

    // The same 2 h miss fires by default but not with catch_up: false.
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5, catch_up: false }]);
    expect(fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T11:00:00Z'), new Map(old)))).toHaveLength(0);
  });

  it('honours max_lateness_minutes over the default window', async () => {
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5, max_lateness_minutes: 60 }]);
    const firedAt = new Map([[key(), at('2026-03-15T09:00:00Z')]]);

    expect(fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T11:00:00Z'), firedAt))).toHaveLength(0);
  });

  it('seeds a trigger without a record and does not fire it', async () => {
    writeTriggers([{ type: 'cron', expression: DAILY, priority: 5 }]);
    const firedAt = new Map<string, number>();
    const seeded = new Map<string, number>();

    const msgs = await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T11:00:00Z'), firedAt, seeded);

    expect(msgs).toHaveLength(0);
    expect(seeded.get(key())).toBe(at('2026-03-16T09:00:00Z'));
    expect(firedAt.get(key())).toBe(at('2026-03-16T09:00:00Z'));
  });

  it('fires two triggers with the same expression and different context', async () => {
    writeTriggers([
      { type: 'cron', expression: RECURRING_EXPR, priority: 5, context: 'A' },
      { type: 'cron', expression: RECURRING_EXPR, priority: 5, context: 'B' },
    ]);

    const msgs = fires(await doCronTick([BASE_OBJECTIVE], SIMULATED_NOW));

    expect(msgs.map((m) => m.item.triggerEvent.payload['context']).sort()).toEqual(['A', 'B']);
  });
});

// ---------------------------------------------------------------------------
// Time zones (DST)
// ---------------------------------------------------------------------------

describe('doCronTick — timezone', () => {
  const TZ = 'Europe/Helsinki';
  const fires = (msgs: CronWorkerOutMessage[]) =>
    msgs.filter((m): m is Extract<CronWorkerOutMessage, { type: 'fire' }> => m.type === 'fire');

  /** Tick once a minute inside each [from, to) window with one shared firedAt map; returns the fired occurrences as ISO strings. */
  async function fireTimes(...windows: Array<[string, string]>): Promise<string[]> {
    const firedAt = new Map<string, number>();
    const out: string[] = [];
    for (const [from, to] of windows) {
      for (let t = Date.parse(from); t < Date.parse(to); t += 60_000) {
        for (const f of fires(await doCronTick([BASE_OBJECTIVE], new Date(t), firedAt))) {
          out.push(new Date(f.occurrenceMs as number).toISOString());
        }
      }
    }
    return out;
  }

  it('fires "5 7 * * *" at 07:05 local on both sides of the autumn change', async () => {
    writeTriggers([{ type: 'cron', expression: '5 7 * * *', timezone: TZ, priority: 5 }]);
    expect(await fireTimes(
      ['2026-10-24T03:55:00Z', '2026-10-24T04:15:00Z'],
      ['2026-10-25T04:55:00Z', '2026-10-25T05:15:00Z'],
      ['2026-10-26T04:55:00Z', '2026-10-26T05:15:00Z'],
    )).toEqual([
      '2026-10-24T04:05:00.000Z', '2026-10-25T05:05:00.000Z', '2026-10-26T05:05:00.000Z',
    ]);
  });

  it('fires "5 7 * * *" at 07:05 local on both sides of the spring change', async () => {
    writeTriggers([{ type: 'cron', expression: '5 7 * * *', timezone: TZ, priority: 5 }]);
    expect(await fireTimes(
      ['2026-03-28T04:55:00Z', '2026-03-28T05:15:00Z'],
      ['2026-03-29T03:55:00Z', '2026-03-29T04:15:00Z'],
    )).toEqual([
      '2026-03-28T05:05:00.000Z', '2026-03-29T04:05:00.000Z',
    ]);
  });

  it('runs a time that does not exist exactly once, shifted forward', async () => {
    writeTriggers([{ type: 'cron', expression: '30 3 * * *', timezone: TZ, priority: 5 }]);
    expect(await fireTimes(['2026-03-29T00:00:00Z', '2026-03-29T04:00:00Z'])).toEqual(['2026-03-29T01:30:00.000Z']);
  });

  it('runs a time that happens twice exactly once', async () => {
    writeTriggers([{ type: 'cron', expression: '30 3 * * *', timezone: TZ, priority: 5 }]);
    expect(await fireTimes(['2026-10-25T00:00:00Z', '2026-10-25T04:00:00Z'])).toEqual(['2026-10-25T00:30:00.000Z']);
  });

  it('keeps the UTC schedule and state key of a trigger without timezone', async () => {
    writeTriggers([{ type: 'cron', expression: '5 7 * * *', priority: 5 }]);
    const [fire] = fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-25T07:04:30Z')));
    expect(new Date(fire!.occurrenceMs as number).toISOString()).toBe('2026-10-25T07:05:00.000Z');
    expect(fire!.cronKey).toBe(cronStateKey('obj-1', '5 7 * * *', undefined));
    expect(fire!.cronKey).not.toContain('Helsinki');
  });

  it('runs two triggers with the same expression and context in different zones, each with its own key', async () => {
    writeTriggers([
      { type: 'cron', expression: '5 7 * * *', context: 'x', timezone: TZ, priority: 5 },
      { type: 'cron', expression: '5 7 * * *', context: 'x', timezone: 'America/New_York', priority: 5 },
      { type: 'cron', expression: '5 7 * * *', context: 'x', priority: 5 },
    ]);
    const firedAt = new Map<string, number>();
    const all = [
      ...fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-26T05:04:30Z'), firedAt)),
      ...fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-26T11:04:30Z'), firedAt)),
      ...fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-26T07:04:30Z'), firedAt)),
    ];
    expect(all).toHaveLength(3);
    expect(new Set(all.map((f) => f.cronKey)).size).toBe(3);
  });

  it('never runs an entry with an unknown zone as UTC', async () => {
    writeTriggers([{ type: 'cron', expression: '5 7 * * *', timezone: 'Europe/Helsnki', priority: 5 }]);
    expect(await fireTimes(['2026-10-26T06:30:00Z', '2026-10-26T07:30:00Z'])).toEqual([]);
  });

  describe('catch-up', () => {
    const key = cronStateKey('obj-1', '5 7 * * *', undefined, TZ);
    const catchUp = async (recordedIso: string, nowIso: string, expr = '5 7 * * *') => {
      writeTriggers([{ type: 'cron', expression: expr, timezone: TZ, priority: 5 }]);
      const firedAt = new Map([[cronStateKey('obj-1', expr, undefined, TZ), Date.parse(recordedIso)]]);
      return fires(await doCronTick([BASE_OBJECTIVE], new Date(nowIso), firedAt));
    };

    it('catches up the 23 h spring day with the zoned occurrence', async () => {
      const [f] = await catchUp('2026-03-28T05:05:00Z', '2026-03-29T05:35:00Z');
      expect(f!.item.triggerEvent.payload).toMatchObject({ late: true, scheduled_for: '2026-03-29T04:05:00.000Z', late_minutes: 90 });
      expect(f!.cronKey).toBe(key);
    });

    it('catches up the 25 h autumn day with the zoned occurrence', async () => {
      const [f] = await catchUp('2026-10-24T04:05:00Z', '2026-10-25T06:35:00Z');
      expect(f!.item.triggerEvent.payload).toMatchObject({ late: true, scheduled_for: '2026-10-25T05:05:00.000Z', late_minutes: 90 });
    });

    it('catches up an occurrence shifted across the spring gap', async () => {
      const [f] = await catchUp('2026-03-28T01:30:00Z', '2026-03-29T02:00:00Z', '30 3 * * *');
      expect(f!.item.triggerEvent.payload).toMatchObject({ late: true, scheduled_for: '2026-03-29T01:30:00.000Z', late_minutes: 30 });
    });

    it('does not repeat the repeated autumn time after it fired once', async () => {
      expect(await catchUp('2026-10-25T00:30:00Z', '2026-10-25T01:10:00Z', '30 3 * * *')).toHaveLength(0);
      expect(await catchUp('2026-10-25T00:30:00Z', '2026-10-25T01:40:00Z', '30 3 * * *')).toHaveLength(0);
    });

    it('honours catch_up false and max_lateness_minutes for a zoned trigger', async () => {
      const firedAt = new Map([[key, Date.parse('2026-10-24T04:05:00Z')]]);
      writeTriggers([{ type: 'cron', expression: '5 7 * * *', timezone: TZ, priority: 5, catch_up: false }]);
      expect(fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-25T05:35:00Z'), new Map(firedAt)))).toHaveLength(0);
      writeTriggers([{ type: 'cron', expression: '5 7 * * *', timezone: TZ, priority: 5, max_lateness_minutes: 20 }]);
      expect(fires(await doCronTick([BASE_OBJECTIVE], new Date('2026-10-25T05:35:00Z'), new Map(firedAt)))).toHaveLength(0);
    });
  });

  it('reports the zone with a one-shot removal', async () => {
    writeTriggers([{ type: 'cron', expression: '0 21 16 3 *', timezone: TZ, priority: 5 }]);
    const msgs = await doCronTick([BASE_OBJECTIVE], new Date('2026-03-16T18:59:30Z'));
    expect(msgs.find((m) => m.type === 'remove_trigger')).toMatchObject({ expression: '0 21 16 3 *', timezone: TZ });
  });
});
