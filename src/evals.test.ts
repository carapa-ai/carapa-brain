import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'path';
import { existsSync } from 'fs';
import { mkdir, writeFile, rm, readFile } from 'fs/promises';
import {
  hashFile,
  hashAgentState,
  BRAIN_OWNED_STATE_METRIC_KEYS,
  hashDir,
  computeScore,
  deriveRationale,
  redundancyDeduction,
  appendEval,
  updateLastEval,
  detectWastedRuns,
  detectWastedRunsByTrigger,
  detectScoringCeiling,
  loadRecentEvals,
  detectHypothesis,
  categorizeRun,
  detectChanges,
  deriveTriggerLabel,
  computeRunsByLabel,
  computeObjectiveNoCardStreak,
} from './evals';
import type { EvalResult } from './evals';

const TEST_DIR = '/tmp/carapa-evals-test';

function makeEval(overrides: Partial<EvalResult> = {}): EvalResult {
  return {
    runId: 'run-001',
    timestamp: new Date().toISOString(),
    triggerType: 'cron_triggered',
    tasksCreated: 0,
    tasksCompleted: 0,
    stateChanged: false,
    dashboardUpdated: false,
    messagesOut: 0,
    rulesUpdated: false,
    score: 0,
    ...overrides,
  };
}

beforeEach(async () => {
  await mkdir(TEST_DIR, { recursive: true });
});

afterEach(async () => {
  await rm(TEST_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// hashFile
// ---------------------------------------------------------------------------

describe('hashFile', () => {
  it('returns a hex string for an existing file', async () => {
    const p = join(TEST_DIR, 'file.txt');
    await writeFile(p, 'hello world', 'utf-8');
    const hash = await hashFile(p);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns null for a missing file', async () => {
    const hash = await hashFile(join(TEST_DIR, 'nonexistent.txt'));
    expect(hash).toBeNull();
  });

  it('returns different hashes for different content', async () => {
    const a = join(TEST_DIR, 'a.txt');
    const b = join(TEST_DIR, 'b.txt');
    await writeFile(a, 'foo', 'utf-8');
    await writeFile(b, 'bar', 'utf-8');
    expect(await hashFile(a)).not.toBe(await hashFile(b));
  });

  it('returns the same hash for the same content', async () => {
    const a = join(TEST_DIR, 'c1.txt');
    const b = join(TEST_DIR, 'c2.txt');
    await writeFile(a, 'same content', 'utf-8');
    await writeFile(b, 'same content', 'utf-8');
    expect(await hashFile(a)).toBe(await hashFile(b));
  });
});

// ---------------------------------------------------------------------------
// hashDir
// ---------------------------------------------------------------------------

describe('hashDir', () => {
  it('returns null for a missing directory', async () => {
    const hash = await hashDir(join(TEST_DIR, 'no-such-dir'));
    expect(hash).toBeNull();
  });

  it('returns "empty" for an empty directory', async () => {
    const dir = join(TEST_DIR, 'empty-dir');
    await mkdir(dir, { recursive: true });
    expect(await hashDir(dir)).toBe('empty');
  });

  it('returns a hex string when files are present', async () => {
    const dir = join(TEST_DIR, 'rules');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'objective.md'), '# Goal', 'utf-8');
    const hash = await hashDir(dir);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns a different hash after a file changes', async () => {
    const dir = join(TEST_DIR, 'rules2');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'file.md'), 'before', 'utf-8');
    const before = await hashDir(dir);

    await writeFile(join(dir, 'file.md'), 'after', 'utf-8');
    const after = await hashDir(dir);

    expect(before).not.toBe(after);
  });

  it('detects a new file added to the directory', async () => {
    const dir = join(TEST_DIR, 'rules3');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), 'a', 'utf-8');
    const before = await hashDir(dir);

    await writeFile(join(dir, 'b.md'), 'b', 'utf-8');
    const after = await hashDir(dir);

    expect(before).not.toBe(after);
  });
});

// ---------------------------------------------------------------------------
// computeScore
// ---------------------------------------------------------------------------

describe('computeScore', () => {
  it('returns 0 when nothing changed', () => {
    const result = makeEval({ score: 0 });
    expect(computeScore(result)).toBe(0);
  });

  it('adds 1 for stateChanged', () => {
    expect(computeScore(makeEval({ stateChanged: true }))).toBe(1);
  });

  it('adds 3 for dashboardUpdated', () => {
    expect(computeScore(makeEval({ dashboardUpdated: true }))).toBe(3);
  });

  it('adds 1 for rulesUpdated', () => {
    expect(computeScore(makeEval({ rulesUpdated: true }))).toBe(1);
  });

  it('adds 1 per task created, max 2', () => {
    expect(computeScore(makeEval({ tasksCreated: 1 }))).toBe(1);
    expect(computeScore(makeEval({ tasksCreated: 2 }))).toBe(2);
    expect(computeScore(makeEval({ tasksCreated: 5 }))).toBe(2); // capped
  });

  it('adds 1 per message out, max 1', () => {
    expect(computeScore(makeEval({ messagesOut: 1 }))).toBe(1);
    expect(computeScore(makeEval({ messagesOut: 10 }))).toBe(1); // capped
  });

  it('caps total score at 10', () => {
    // stateChanged(+1) + dashboardUpdated(+3) + rulesUpdated(+1) + tasksCreated(+2) + tasksCompleted(+1) + messagesOut(+1) + memoryCalls(+1 analytical) = 10
    const result = makeEval({
      stateChanged: true,      // +1
      dashboardUpdated: true,  // +3
      rulesUpdated: true,      // +1
      tasksCreated: 5,         // +2 (capped)
      tasksCompleted: 5,       // +1 (capped)
      messagesOut: 5,          // +1 (capped)
      memoryCalls: 1,          // +1 analytical
    });
    expect(computeScore(result)).toBe(10);
  });

  // Partial credit for analytical work

  it('gives +1 for any memory calls', () => {
    expect(computeScore(makeEval({ memoryCalls: 1 }))).toBe(1);
    expect(computeScore(makeEval({ memoryCalls: 5 }))).toBe(1); // still just +1
  });

  it('gives +1 for any task management calls', () => {
    expect(computeScore(makeEval({ taskManagement: 1 }))).toBe(1);
    expect(computeScore(makeEval({ taskManagement: 10 }))).toBe(1); // still just +1
  });

  it('gives +1 for 3 or more file reads', () => {
    expect(computeScore(makeEval({ fileReads: 2 }))).toBe(0); // not enough
    expect(computeScore(makeEval({ fileReads: 3 }))).toBe(1);
    expect(computeScore(makeEval({ fileReads: 10 }))).toBe(1);
  });

  it('caps analytical partial credit at +2 even when all three signals fire', () => {
    const result = makeEval({ memoryCalls: 2, taskManagement: 2, fileReads: 5 });
    // memoryCalls→+1, taskManagement→+1, fileReads→+1 = 3, but capped at 2
    expect(computeScore(result)).toBe(2);
  });

  it('analytical-only run scores 1-2, not 0', () => {
    // Only file reads — not enough for +1
    expect(computeScore(makeEval({ fileReads: 1 }))).toBe(0);
    // Only memory calls — scores 1
    expect(computeScore(makeEval({ memoryCalls: 1 }))).toBe(1);
    // Memory + task management — scores 2
    expect(computeScore(makeEval({ memoryCalls: 1, taskManagement: 1 }))).toBe(2);
    // All analytical signals — capped at 2
    expect(computeScore(makeEval({ memoryCalls: 1, taskManagement: 1, fileReads: 3 }))).toBe(2);
  });

  it('analytical work on top of productive work still caps at 10', () => {
    const result = makeEval({
      stateChanged: true,      // +1
      dashboardUpdated: true,  // +3
      rulesUpdated: true,      // +1
      tasksCreated: 5,         // +2 (capped)
      tasksCompleted: 5,       // +1 (capped)
      messagesOut: 5,          // +1 (capped)
      memoryCalls: 3,          // +1 analytical (subtotal 9+1=10)
      taskManagement: 3,       // would add +1 but total already at 10→capped
    });
    expect(computeScore(result)).toBe(10);
  });

  it('backward compat: old EvalResult without new fields scores correctly', () => {
    // Simulate an old entry from evals.jsonl that lacks the new fields
    const oldResult = makeEval({
      stateChanged: true,
      tasksCreated: 1,
      messagesOut: 1,
      // memoryCalls, taskManagement, fileReads are undefined
    });
    // stateChanged(+1) + tasksCreated(+1) + messagesOut(+1) = 3; analytical = 0
    expect(computeScore(oldResult)).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// redundancyDeduction
// ---------------------------------------------------------------------------

describe('redundancyDeduction', () => {
  it('returns 0 when there are no redundant calls', () => {
    expect(redundancyDeduction(0, 20)).toBe(0);
  });

  it('returns 0 when redundant calls are exactly at 10% threshold', () => {
    // 2/20 = 10%, excess = 0
    expect(redundancyDeduction(2, 20)).toBe(0);
  });

  it('returns 0.5 when redundant calls are 20% of total', () => {
    // 4/20 = 20%, excess = 10, floor(10/10)*0.5 = 0.5
    expect(redundancyDeduction(4, 20)).toBe(0.5);
  });

  it('returns 2.0 when redundant calls are 50% of total', () => {
    // 10/20 = 50%, excess = 40, floor(40/10)*0.5 = 2.0
    expect(redundancyDeduction(10, 20)).toBe(2.0);
  });

  it('caps deduction at 3.0 when redundant calls are 75%', () => {
    // 15/20 = 75%, excess = 65, floor(65/10)*0.5 = 3.0 (capped)
    expect(redundancyDeduction(15, 20)).toBe(3.0);
  });

  it('returns 0 for MEMORY trigger regardless of redundancy', () => {
    expect(redundancyDeduction(50, 60, 'MEMORY: curate entries')).toBe(0);
  });

  it('returns 0 for RESEARCH trigger regardless of redundancy', () => {
    expect(redundancyDeduction(30, 40, 'RESEARCH: gather sources')).toBe(0);
  });

  it('returns 0 for CODE AUDIT trigger regardless of redundancy', () => {
    expect(redundancyDeduction(20, 25, 'CODE AUDIT: check style')).toBe(0);
  });

  it('returns 0 when totalToolCalls is 0 (no division by zero)', () => {
    expect(redundancyDeduction(0, 0)).toBe(0);
  });

  it('applies deduction for non-exempt trigger with context', () => {
    // 10/20 = 50%, excess = 40, deduction = 2.0
    expect(redundancyDeduction(10, 20, 'DASHBOARD: weekly cron')).toBe(2.0);
  });
});

// ---------------------------------------------------------------------------
// appendEval / detectWastedRuns
// ---------------------------------------------------------------------------

describe('appendEval', () => {
  it('creates evals.jsonl with a valid JSON line', async () => {
    const folder = join(TEST_DIR, 'obj-append');
    await mkdir(folder, { recursive: true });

    const result = makeEval({ runId: 'run-abc', score: 5 });
    await appendEval(folder, result);

    const raw = await readFile(join(folder, 'evals.jsonl'), 'utf-8');
    const lines = raw.trim().split('\n');
    expect(lines.length).toBe(1);

    const parsed = JSON.parse(lines[0]!) as EvalResult;
    expect(parsed.runId).toBe('run-abc');
    expect(parsed.score).toBe(5);
  });

  it('does not recreate a missing objective root', async () => {
    const folder = join(TEST_DIR, 'obj-deleted');
    await rm(folder, { recursive: true, force: true });

    await appendEval(folder, makeEval({ runId: 'run-x' }));

    expect(existsSync(folder)).toBe(false);
  });

  it('appends multiple lines', async () => {
    const folder = join(TEST_DIR, 'obj-multi');
    await mkdir(folder, { recursive: true });

    await appendEval(folder, makeEval({ runId: 'run-1', score: 0 }));
    await appendEval(folder, makeEval({ runId: 'run-2', score: 3 }));

    const lines = (await readFile(join(folder, 'evals.jsonl'), 'utf-8')).trim().split('\n');
    expect(lines.length).toBe(2);
    expect((JSON.parse(lines[1]!) as EvalResult).runId).toBe('run-2');
  });
});

// ---------------------------------------------------------------------------
// updateLastEval
// ---------------------------------------------------------------------------

describe('updateLastEval', () => {
  it('updates the last eval entry with new fields', async () => {
    const folder = join(TEST_DIR, 'obj-update-last');
    await mkdir(folder, { recursive: true });

    await appendEval(folder, makeEval({ runId: 'run-1', score: 3 }));
    await appendEval(folder, makeEval({ runId: 'run-2', score: 5 }));

    await updateLastEval(folder, {
      ceilingDetected: true,
    });

    const raw = await readFile(join(folder, 'evals.jsonl'), 'utf-8');
    const lines = raw.trim().split('\n');
    expect(lines.length).toBe(2);

    // First entry should be unchanged
    const first = JSON.parse(lines[0]!) as EvalResult;
    expect(first.runId).toBe('run-1');
    expect(first.ceilingDetected).toBeUndefined();

    // Last entry should have the new fields
    const last = JSON.parse(lines[1]!) as EvalResult;
    expect(last.runId).toBe('run-2');
    expect(last.score).toBe(5);
    expect(last.ceilingDetected).toBe(true);
  });

  it('is a no-op on empty file', async () => {
    const folder = join(TEST_DIR, 'obj-update-empty');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'evals.jsonl'), '', 'utf-8');

    await updateLastEval(folder, { ceilingDetected: true });

    const raw = await readFile(join(folder, 'evals.jsonl'), 'utf-8');
    expect(raw.trim()).toBe('');
  });

  it('preserves existing fields when updating', async () => {
    const folder = join(TEST_DIR, 'obj-update-preserve');
    await mkdir(folder, { recursive: true });

    await appendEval(folder, makeEval({
      runId: 'run-x', score: 7, memoryCalls: 3, taskManagement: 2, fileReads: 5,
    }));

    await updateLastEval(folder, { ceilingDetected: true });

    const raw = await readFile(join(folder, 'evals.jsonl'), 'utf-8');
    const last = JSON.parse(raw.trim()) as EvalResult;
    expect(last.memoryCalls).toBe(3);
    expect(last.taskManagement).toBe(2);
    expect(last.fileReads).toBe(5);
    expect(last.ceilingDetected).toBe(true);
  });
});

describe('detectWastedRuns', () => {
  it('returns false when evals.jsonl does not exist', async () => {
    const folder = join(TEST_DIR, 'obj-no-evals');
    await mkdir(folder, { recursive: true });
    expect(await detectWastedRuns(folder)).toBe(false);
  });

  it('returns false when fewer than windowSize entries exist', async () => {
    const folder = join(TEST_DIR, 'obj-few');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    // windowSize defaults to 3; only 2 entries
    expect(await detectWastedRuns(folder)).toBe(false);
  });

  it('returns true when last N runs all scored 0', async () => {
    const folder = join(TEST_DIR, 'obj-wasted');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    expect(await detectWastedRuns(folder, 3)).toBe(true);
  });

  it('returns false when any of the last N runs scored > 1', async () => {
    const folder = join(TEST_DIR, 'obj-notall');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 5 }));
    await appendEval(folder, makeEval({ score: 0 }));
    expect(await detectWastedRuns(folder, 3)).toBe(false);
  });

  it('returns true when last N runs all scored <= 1 (bookkeeping-only)', async () => {
    const folder = join(TEST_DIR, 'obj-bookkeeping');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 1 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 1 }));
    expect(await detectWastedRuns(folder, 3)).toBe(true);
  });

  it('returns false when one of the last N runs scored 2 (real work)', async () => {
    const folder = join(TEST_DIR, 'obj-score2');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 1 }));
    await appendEval(folder, makeEval({ score: 2 }));
    await appendEval(folder, makeEval({ score: 1 }));
    expect(await detectWastedRuns(folder, 3)).toBe(false);
  });

  it('only looks at the last N entries, ignoring older ones', async () => {
    const folder = join(TEST_DIR, 'obj-window');
    await mkdir(folder, { recursive: true });
    // Older run had a positive score — should not affect result
    await appendEval(folder, makeEval({ score: 8 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    expect(await detectWastedRuns(folder, 3)).toBe(true);
  });

  it('returns false when all recent entries are skipped (score 0 + skipped)', async () => {
    const folder = join(TEST_DIR, 'obj-all-skipped');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 0, skipped: true }));
    await appendEval(folder, makeEval({ score: 0, skipped: true }));
    await appendEval(folder, makeEval({ score: 0, skipped: true }));
    expect(await detectWastedRuns(folder, 3)).toBe(false);
  });

  it('returns false when mix of real zeros and skipped entries', async () => {
    const folder = join(TEST_DIR, 'obj-mixed-skipped');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0, skipped: true }));
    expect(await detectWastedRuns(folder, 3)).toBe(false);
  });

  it('returns true when 3 non-skipped entries all score 0', async () => {
    const folder = join(TEST_DIR, 'obj-real-zeros');
    await mkdir(folder, { recursive: true });
    // Skipped entry before the window should not matter
    await appendEval(folder, makeEval({ score: 0, skipped: true }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    await appendEval(folder, makeEval({ score: 0 }));
    expect(await detectWastedRuns(folder, 3)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// detectScoringCeiling
// ---------------------------------------------------------------------------

describe('detectScoringCeiling', () => {
  it('returns false when evals.jsonl does not exist', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-none');
    await mkdir(folder, { recursive: true });
    expect(await detectScoringCeiling(folder)).toBe(false);
  });

  it('returns false when fewer than windowSize entries exist', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-few');
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < 4; i++) {
      await appendEval(folder, makeEval({ score: 7, tasksCreated: 0 }));
    }
    // default windowSize=5, only 4 entries
    expect(await detectScoringCeiling(folder)).toBe(false);
  });

  it('returns true when last 5 runs all score >= 6 with 0 tasks created', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-true');
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < 5; i++) {
      await appendEval(folder, makeEval({ score: 7, tasksCreated: 0 }));
    }
    expect(await detectScoringCeiling(folder)).toBe(true);
  });

  it('returns false when any run has tasksCreated > 0', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-tasks');
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < 4; i++) {
      await appendEval(folder, makeEval({ score: 7, tasksCreated: 0 }));
    }
    await appendEval(folder, makeEval({ score: 7, tasksCreated: 1 }));
    expect(await detectScoringCeiling(folder)).toBe(false);
  });

  it('returns false when any run scores < 6', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-lowscore');
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < 4; i++) {
      await appendEval(folder, makeEval({ score: 7, tasksCreated: 0 }));
    }
    await appendEval(folder, makeEval({ score: 5, tasksCreated: 0 }));
    expect(await detectScoringCeiling(folder)).toBe(false);
  });

  it('only looks at the last windowSize entries', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-window');
    await mkdir(folder, { recursive: true });
    // Older entry with tasks created — should not matter
    await appendEval(folder, makeEval({ score: 8, tasksCreated: 3 }));
    for (let i = 0; i < 5; i++) {
      await appendEval(folder, makeEval({ score: 6, tasksCreated: 0 }));
    }
    expect(await detectScoringCeiling(folder)).toBe(true);
  });

  it('detects ceiling at exact threshold (score=6)', async () => {
    const folder = join(TEST_DIR, 'obj-ceiling-exact');
    await mkdir(folder, { recursive: true });
    for (let i = 0; i < 5; i++) {
      await appendEval(folder, makeEval({ score: 6, tasksCreated: 0 }));
    }
    expect(await detectScoringCeiling(folder)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// loadRecentEvals
// ---------------------------------------------------------------------------

describe('loadRecentEvals', () => {
  it('returns empty array when file does not exist', async () => {
    const result = await loadRecentEvals(join(TEST_DIR, 'nonexistent'), 5);
    expect(result).toEqual([]);
  });

  it('loads last N non-skipped evals', async () => {
    const folder = join(TEST_DIR, 'obj-recent');
    await mkdir(folder, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      await appendEval(folder, makeEval({ runId: `run-${i}`, score: i }));
    }

    const result = await loadRecentEvals(folder, 3);
    expect(result).toHaveLength(3);
    expect(result[0]!.runId).toBe('run-8');
    expect(result[1]!.runId).toBe('run-9');
    expect(result[2]!.runId).toBe('run-10');
  });

  it('filters out skipped evals', async () => {
    const folder = join(TEST_DIR, 'obj-recent-skip');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ runId: 'run-1', score: 3 }));
    await appendEval(folder, makeEval({ runId: 'run-2', score: 0, skipped: true }));
    await appendEval(folder, makeEval({ runId: 'run-3', score: 5 }));
    await appendEval(folder, makeEval({ runId: 'run-4', score: 0, skipped: true }));
    await appendEval(folder, makeEval({ runId: 'run-5', score: 7 }));

    const result = await loadRecentEvals(folder, 5);
    expect(result).toHaveLength(3);
    expect(result.every(e => !e.skipped)).toBe(true);
  });

  it('returns fewer than count when not enough non-skipped evals exist', async () => {
    const folder = join(TEST_DIR, 'obj-recent-few');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ runId: 'run-1', score: 5 }));
    await appendEval(folder, makeEval({ runId: 'run-2', score: 0, skipped: true }));

    const result = await loadRecentEvals(folder, 5);
    expect(result).toHaveLength(1);
    expect(result[0]!.runId).toBe('run-1');
  });

  it('still loads legacy eval lines that carry removed pass@k keys', async () => {
    const folder = join(TEST_DIR, 'obj-recent-legacy');
    await mkdir(folder, { recursive: true });
    // Legacy rows written before the pass@k metrics were removed keep unknown
    // keys; readers must not reject them.
    const legacy = { ...makeEval({ runId: 'run-legacy', score: 4 }), passAtK: 1, passHatK: 0 };
    await writeFile(
      join(folder, 'evals.jsonl'),
      JSON.stringify(legacy) + '\n',
      'utf-8',
    );

    const result = await loadRecentEvals(folder, 5);
    expect(result).toHaveLength(1);
    expect(result[0]!.runId).toBe('run-legacy');
    expect(result[0]!.score).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// detectWastedRunsByTrigger
// ---------------------------------------------------------------------------

describe('detectWastedRunsByTrigger', () => {
  it('returns false when evals.jsonl does not exist', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-none');
    await mkdir(folder, { recursive: true });
    expect(await detectWastedRunsByTrigger(folder, 'cron_triggered')).toBe(false);
  });

  it('returns false when fewer than windowSize entries for the trigger type', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-few');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    // windowSize defaults to 3; only 2 task_completed entries
    expect(await detectWastedRunsByTrigger(folder, 'task_completed')).toBe(false);
  });

  it('returns true when last N task_completed runs all scored 0', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-waste');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(true);
  });

  it('returns false when any of the last N runs for the trigger scored > 1', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-mixed');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 3 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(false);
  });

  it('returns true when last N runs for trigger all scored <= 1 (bookkeeping-only)', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-bookkeeping');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 1 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 1 }));
    expect(await detectWastedRunsByTrigger(folder, 'cron_triggered', 3)).toBe(true);
  });

  it('returns false when one of the last N trigger runs scored 2 (real work)', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-score2');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 1 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 2 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 1 }));
    expect(await detectWastedRunsByTrigger(folder, 'cron_triggered', 3)).toBe(false);
  });

  it('filters by trigger type — cron zeros do not affect task_completed', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-filter');
    await mkdir(folder, { recursive: true });
    // 3 cron zeros
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 0 }));
    // Only 2 task_completed zeros
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));

    expect(await detectWastedRunsByTrigger(folder, 'cron_triggered', 3)).toBe(true);
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(false);
  });

  it('ignores skipped entries', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-skip');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0, skipped: true }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    // Only 2 non-skipped task_completed entries
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(false);
  });

  it('only looks at the last N entries for the trigger type', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-window');
    await mkdir(folder, { recursive: true });
    // Older task_completed with positive score
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 5 }));
    // Last 3 are zeros
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(true);
  });

  it('works with mixed trigger types interleaved', async () => {
    const folder = join(TEST_DIR, 'obj-trigger-interleaved');
    await mkdir(folder, { recursive: true });
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 5 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'cron_triggered', score: 0 }));
    await appendEval(folder, makeEval({ triggerType: 'task_completed', score: 0 }));
    // task_completed: 3 zeros → true
    expect(await detectWastedRunsByTrigger(folder, 'task_completed', 3)).toBe(true);
    // cron_triggered: only 2 entries (one 5, one 0) → false
    expect(await detectWastedRunsByTrigger(folder, 'cron_triggered', 3)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Experiment helpers (merged from experiment-tracker)
// ---------------------------------------------------------------------------

function makeEvalData(overrides: Partial<Omit<EvalResult, 'score'>> = {}): Omit<EvalResult, 'score'> {
  return {
    runId: 'run-001',
    timestamp: new Date().toISOString(),
    triggerType: 'cron_triggered',
    tasksCreated: 0,
    tasksCompleted: 0,
    stateChanged: false,
    dashboardUpdated: false,
    messagesOut: 0,
    rulesUpdated: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// detectHypothesis
// ---------------------------------------------------------------------------

describe('detectHypothesis', () => {
  it('detects task creation', () => {
    const result = detectHypothesis(makeEvalData({ tasksCreated: 3 }));
    expect(result).toBe('Created 3 task(s)');
  });

  it('detects rules update', () => {
    const result = detectHypothesis(makeEvalData({ rulesUpdated: true }));
    expect(result).toBe('Updated agent rules/observations');
  });

  it('detects dashboard update', () => {
    const result = detectHypothesis(makeEvalData({ dashboardUpdated: true }));
    expect(result).toBe('Dashboard regeneration');
  });

  it('detects memory curation', () => {
    const result = detectHypothesis(makeEvalData({ memoryCalls: 5 }));
    expect(result).toBe('Memory curation session');
  });

  it('detects code audit', () => {
    const result = detectHypothesis(makeEvalData({ fileReads: 10 }));
    expect(result).toBe('Code audit / analysis');
  });

  it('detects research run', () => {
    const result = detectHypothesis(makeEvalData({ fileReads: 8, memoryCalls: 2, tasksCreated: 0 }));
    expect(result).toBe('Research / deep investigation');
  });

  it('falls back to general maintenance', () => {
    const result = detectHypothesis(makeEvalData());
    expect(result).toBe('General maintenance');
  });

  it('prioritizes tasksCreated over other signals', () => {
    const result = detectHypothesis(makeEvalData({
      tasksCreated: 2,
      rulesUpdated: true,
      dashboardUpdated: true,
    }));
    expect(result).toBe('Created 2 task(s)');
  });
});

// ---------------------------------------------------------------------------
// categorizeRun
// ---------------------------------------------------------------------------

describe('categorizeRun', () => {
  it('returns code-audit when tasks created and many file reads', () => {
    expect(categorizeRun(makeEvalData({ tasksCreated: 2, fileReads: 5 }))).toBe('code-audit');
  });

  it('returns feature when tasks created without many file reads', () => {
    expect(categorizeRun(makeEvalData({ tasksCreated: 1, fileReads: 1 }))).toBe('feature');
  });

  it('returns memory-curation for heavy memory usage', () => {
    expect(categorizeRun(makeEvalData({ memoryCalls: 5 }))).toBe('memory-curation');
  });

  it('returns rules-cleanup for rules update without state change', () => {
    expect(categorizeRun(makeEvalData({ rulesUpdated: true, stateChanged: false }))).toBe('rules-cleanup');
  });

  it('returns dashboard for dashboard update', () => {
    expect(categorizeRun(makeEvalData({ dashboardUpdated: true }))).toBe('dashboard');
  });

  it('returns research for high file reads with memory calls and no tasks', () => {
    expect(categorizeRun(makeEvalData({ fileReads: 8, memoryCalls: 2, tasksCreated: 0 }))).toBe('research');
  });

  it('returns other for generic runs', () => {
    expect(categorizeRun(makeEvalData())).toBe('other');
  });
});

// ---------------------------------------------------------------------------
// detectChanges
// ---------------------------------------------------------------------------

describe('detectChanges', () => {
  it('returns empty array for no changes', () => {
    expect(detectChanges(makeEvalData())).toEqual([]);
  });

  it('detects state.json change', () => {
    expect(detectChanges(makeEvalData({ stateChanged: true }))).toContain('state.json');
  });

  it('detects dashboard change', () => {
    expect(detectChanges(makeEvalData({ dashboardUpdated: true }))).toContain('dashboard/index.html');
  });

  it('detects rules change', () => {
    expect(detectChanges(makeEvalData({ rulesUpdated: true }))).toContain('.agent/rules/');
  });

  it('detects task creation', () => {
    const changes = detectChanges(makeEvalData({ tasksCreated: 3 }));
    expect(changes).toContain('3 tasks');
  });

  it('detects memory changes', () => {
    expect(detectChanges(makeEvalData({ memoryCalls: 2 }))).toContain('memories');
  });

  it('collects multiple changes', () => {
    const changes = detectChanges(makeEvalData({
      stateChanged: true,
      dashboardUpdated: true,
      rulesUpdated: true,
      tasksCreated: 1,
      memoryCalls: 1,
    }));
    expect(changes).toHaveLength(5);
  });
});

describe('loop rationale with identical-call redundancy', () => {
  const base = { ...makeEval(), stateChanged: true, tasksCreated: 5 } as Omit<EvalResult, 'score'>;

  it('152 calls with no identical repeats get no loop rationale', () => {
    const r = { ...base, totalToolCalls: 152, redundantCalls: 0 };
    expect(deriveRationale({ ...r, score: computeScore(r) })).not.toContain('loop penalty');
  });

  it('25 identical calls get the loop rationale', () => {
    const r = { ...base, totalToolCalls: 25, redundantCalls: 24 };
    expect(deriveRationale({ ...r, score: computeScore(r) })).toContain('loop penalty');
  });
});

describe('deriveTriggerLabel', () => {
  it('uses the leading uppercase word', () => {
    expect(deriveTriggerLabel('DRIVE: do things', 'cron_triggered')).toBe('DRIVE');
    expect(deriveTriggerLabel('  ANALYSIS of metrics', 'cron_triggered')).toBe('ANALYSIS');
    expect(deriveTriggerLabel('MORNING brief', 'cron_triggered')).toBe('MORNING');
  });
  it('falls back to triggerType', () => {
    expect(deriveTriggerLabel(undefined, 'task_completed')).toBe('task_completed');
    expect(deriveTriggerLabel('**Current State:** x', 'cron_triggered')).toBe('cron_triggered');
    expect(deriveTriggerLabel('Check progress', 'cron_triggered')).toBe('cron_triggered');
  });
});

describe('computeRunsByLabel', () => {
  it('averages last-24h runs per label and joins cost from run-stats', async () => {
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const rows = [
      makeEval({ runId: 'a', timestamp: iso(1000), triggerLabel: 'DRIVE', score: 4 }),
      makeEval({ runId: 'b', timestamp: iso(2000), triggerLabel: 'DRIVE', score: 6 }),
      makeEval({ runId: 'c', timestamp: iso(3000), triggerContext: 'ANALYSIS x', score: 8 }),
      makeEval({ runId: 'd', timestamp: iso(4000), score: 2 }),
      makeEval({ runId: 'old', timestamp: iso(48 * 3600_000), triggerLabel: 'DRIVE', score: 10 }),
      makeEval({ runId: 'sk', timestamp: iso(5000), triggerLabel: 'DRIVE', score: 0, skipped: true }),
    ];
    await writeFile(join(TEST_DIR, 'evals.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    await writeFile(join(TEST_DIR, 'run-stats.jsonl'), [
      { runId: 'a', costUsd: 1 }, { runId: 'b', costUsd: 3 }, { runId: 'c', costUsd: 0.5 },
    ].map(r => JSON.stringify(r)).join('\n') + '\n');

    const out = await computeRunsByLabel(TEST_DIR, now);
    expect(out['DRIVE']).toEqual({ n: 2, avgActivity: 5, avgEffective: 5, avgCostUsd: 2 });
    expect(out['ANALYSIS']).toEqual({ n: 1, avgActivity: 8, avgEffective: 8, avgCostUsd: 0.5 });
    expect(out['cron_triggered']).toEqual({ n: 1, avgActivity: 2, avgEffective: 2, avgCostUsd: 0 });
  });
});

describe('hashAgentState', () => {
  const F = '/tmp/carapa-evals-agentstate/state.json';
  beforeEach(async () => { await rm('/tmp/carapa-evals-agentstate', { recursive: true, force: true }); await mkdir('/tmp/carapa-evals-agentstate', { recursive: true }); });
  afterEach(async () => { await rm('/tmp/carapa-evals-agentstate', { recursive: true, force: true }); });

  it('returns null for a missing file', async () => {
    expect(await hashAgentState(F)).toBeNull();
  });

  it('falls back to the raw hash for unparseable JSON', async () => {
    await writeFile(F, '{not json');
    expect(await hashAgentState(F)).toBe(await hashFile(F));
  });

  it('ignores brain-owned metrics keys only', async () => {
    await writeFile(F, JSON.stringify({ progress: 1, metrics: { wip: 1 } }));
    const h = await hashAgentState(F);
    const noisy: Record<string, unknown> = { wip: 1 };
    for (const k of BRAIN_OWNED_STATE_METRIC_KEYS) noisy[k] = 'x';
    await writeFile(F, JSON.stringify({ progress: 1, metrics: noisy }, null, 4));
    expect(await hashAgentState(F)).toBe(h);
    await writeFile(F, JSON.stringify({ progress: 1, metrics: { wip: 2 } }));
    expect(await hashAgentState(F)).not.toBe(h);
  });
});

describe('computeObjectiveNoCardStreak', () => {
  const row = (ts: string, label: string, tasksCreated: number, extra: Partial<EvalResult> = {}) =>
    JSON.stringify({ runId: ts, timestamp: ts, triggerType: 'cron_triggered', triggerLabel: label, tasksCreated, ...extra });
  const write = (rows: string[]) => writeFile(join(TEST_DIR, 'evals.jsonl'), rows.join('\n') + '\n');

  it('counts work-label cron rows across labels; neutral rows neither add nor stop', async () => {
    await write([
      row('t0', 'ANALYSIS', 1), row('t1', 'DRIVE', 1), row('t2', 'DRIVE', 0), row('t3', 'ANALYSIS', 0),
      row('t4', 'REMIND', 0, { triggerType: 'self_reminder' }), row('t5', 'MORNING', 0), row('t6', 'DRIVE', 0),
    ]);
    expect(await computeObjectiveNoCardStreak(TEST_DIR)).toEqual({
      count: 3, since: 't2', lastCardAt: 't1', lastCardLabel: 'DRIVE',
    });
  });

  it('a non-cron row with a card resets the count to 0', async () => {
    await write([
      row('t1', 'DRIVE', 1), row('t2', 'DRIVE', 0),
      row('t3', 'REMIND', 2, { triggerType: 'self_reminder' }), row('t4', 'DRIVE', 0),
    ]);
    expect(await computeObjectiveNoCardStreak(TEST_DIR)).toEqual({
      count: 1, since: 't4', lastCardAt: 't3', lastCardLabel: 'REMIND',
    });
    await write([row('t1', 'DRIVE', 1), row('t2', 'REMIND', 2, { triggerType: 'self_reminder' })]);
    expect((await computeObjectiveNoCardStreak(TEST_DIR))?.count).toBe(0);
  });

  it('ignores skipped and accepted:false rows', async () => {
    await write([
      row('t1', 'DRIVE', 1), row('t2', 'DRIVE', 0), row('t3', 'DRIVE', 5, { skipped: true }),
      row('t4', 'DRIVE', 3, { accepted: false }), row('t5', 'DRIVE', 0),
    ]);
    expect(await computeObjectiveNoCardStreak(TEST_DIR)).toMatchObject({ count: 2, since: 't2' });
  });

  it('returns null without work labels or for a missing file', async () => {
    await write([row('t1', 'TRACK', 0), row('t2', 'TRACK', 0)]);
    expect(await computeObjectiveNoCardStreak(TEST_DIR)).toBeNull();
    expect(await computeObjectiveNoCardStreak(join(TEST_DIR, 'nope'))).toBeNull();
  });
});
