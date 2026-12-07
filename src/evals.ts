import { createHash } from 'crypto';
import { readFile, writeFile, appendFile, readdir, rename, unlink } from 'fs/promises';
import { join } from 'path';
import { isRecord } from './guards';
import { objectiveFolderExists } from './objective-dir';
import { logger } from './logger';
import { hasNoObservableOutput, BRAIN_OWNED_STATE_METRIC_KEYS } from './run-output';
import { computeRunOutcomeScores, readOutcomes } from './outcomes';

export { hasNoObservableOutput, BRAIN_OWNED_STATE_METRIC_KEYS };

/** MEMORY, RESEARCH and CODE AUDIT triggers legitimately repeat calls, so they are exempt from redundancy limits. */
function isRedundancyExempt(triggerContext?: string): boolean {
  if (!triggerContext) return false;
  const upper = triggerContext.trimStart().toUpperCase();
  return upper.startsWith('MEMORY') || upper.startsWith('RESEARCH') || upper.startsWith('CODE AUDIT');
}

function redundantCallsCap(triggerContext?: string): number {
  return isRedundancyExempt(triggerContext) ? 200 : 20;
}

export function redundancyDeduction(
  redundantCalls: number,
  totalToolCalls: number,
  triggerContext?: string
): number {
  if (isRedundancyExempt(triggerContext)) return 0;
  if (totalToolCalls === 0) return 0;
  const pct = (redundantCalls / totalToolCalls) * 100;
  const excess = Math.max(0, pct - 10);
  return Math.min(3.0, Math.floor(excess / 10) * 0.5);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExperimentCategory =
  | 'code-audit'
  | 'feature'
  | 'memory-curation'
  | 'research'
  | 'dashboard'
  | 'rules-cleanup'
  | 'other';

export interface EvalResult {
  runId: string;
  timestamp: string;
  triggerType: string;
  triggerLabel?: string;    // leading uppercase word of the trigger prompt (DRIVE, ANALYSIS…) or triggerType
  triggerContext?: string;  // trigger context for per-context waste detection
  // Did the run produce measurable output?
  tasksCreated: number;
  tasksCompleted: number;
  stateChanged: boolean;      // did state.json change?
  dashboardUpdated: boolean;  // did dashboard/index.html change?
  messagesOut: number;        // messages sent to user
  rulesUpdated: boolean;      // did .agent/rules/ change?
  score: number;              // 0-10 composite score
  skipped?: boolean;          // true when the invocation was skipped (no agent spawn)
  memoryCalls?: number;       // memorize + recall + forget tool calls
  taskManagement?: number;    // update_task + add_task_comment + list_tasks + get_task calls
  fileReads?: number;         // Read tool calls (indicates analytical work)
  totalToolCalls?: number;    // total tool_use blocks found
  uniqueToolNames?: number;   // count of distinct tool names used
  redundantCalls?: number;    // repeats of an identical earlier call (same tool + same input) — loop indicator
  correctionYield?: number;   // how many times agent self-corrected (re-read after edit, re-checked after fail)
  ceilingDetected?: boolean;  // true when scoring ceiling pattern detected

  // Experiment fields (all optional for backward compat)
  hypothesis?: string;
  category?: ExperimentCategory;
  preScore?: number;
  scoreDelta?: number;
  accepted?: boolean;
  stateChanges?: string[];

  // Memory attribution — IDs of memories auto-recalled and injected into the curator brief
  injectedMemoryIds?: string[];
  // recall tool calls the agent made during the run
  recallCalls?: number;
  // Injected ids that appear in any tool call input of the run (written only when ids were injected)
  citedMemoryIds?: string[];
  // Query used by run-memory-recall to produce the injected section
  runRecallQuery?: string;
  // True only when the curator brief was put into the agent prompt
  briefInjected?: boolean;

  rationale?: string;  // deterministic failure-mode classification
  noOutput?: boolean;  // true when the run produced no observable output (see hasNoObservableOutput)
}

// ---------------------------------------------------------------------------
// File hashing
// ---------------------------------------------------------------------------

/**
 * Hash of state.json ignoring formatting and brain-owned metrics keys, so only
 * agent-driven changes alter it. Missing file → null; unparseable → raw hash.
 */
export async function hashAgentState(filePath: string): Promise<string | null> {
  let content: Buffer;
  try {
    content = await readFile(filePath);
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(content.toString('utf-8'));
    const metrics = isRecord(parsed) ? parsed.metrics : undefined;
    if (isRecord(metrics)) {
      for (const key of BRAIN_OWNED_STATE_METRIC_KEYS) delete metrics[key];
    }
    return createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
  } catch {
    return createHash('sha256').update(content).digest('hex');
  }
}

/** SHA-256 hash of a file's content, or null if missing / unreadable. */
export async function hashFile(filePath: string): Promise<string | null> {
  try {
    const content = await readFile(filePath);
    return createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Recursively hash all files under a directory (sorted by path for stability).
 * Returns null if the directory does not exist.
 */
export async function hashDir(dirPath: string): Promise<string | null> {
  const paths: string[] = [];

  async function collect(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await collect(full);
      } else {
        paths.push(full);
      }
    }
  }

  // Check the directory exists before collecting
  try {
    await readdir(dirPath);
  } catch {
    return null;
  }

  await collect(dirPath);

  if (paths.length === 0) return 'empty';

  const hasher = createHash('sha256');
  for (const p of paths) {
    try {
      const content = await readFile(p);
      hasher.update(p);       // include path so renames are detected
      hasher.update(content);
    } catch {
      // skip unreadable entries
    }
  }
  return hasher.digest('hex');
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Compute a 0–10 composite effectiveness score for a brain run.
 *
 * Scoring breakdown:
 *   stateChanged      → +1  (any state change, including bookkeeping)
 *   dashboardUpdated  → +3  (always agent-driven and productive)
 *   rulesUpdated      → +1
 *   tasksCreated      → +1 each, max +2
 *   tasksCompleted    → +1 each, max +1
 *   messagesOut       → +1 per message, max +1
 *
 * Partial credit for analytical work (max +2 combined):
 *   memoryCalls ≥ 1   → +1
 *   taskManagement ≥ 1 → +1
 *   fileReads ≥ 3     → +1
 *
 * Result is capped at 10.
 */
export function computeScore(result: Omit<EvalResult, 'score'>): number {
  let score = 0;
  if (result.stateChanged) score += 1;
  if (result.dashboardUpdated) score += 3;
  if (result.rulesUpdated) score += 1;
  score += Math.min(result.tasksCreated, 2);
  score += Math.min(result.tasksCompleted ?? 0, 1);
  score += Math.min(result.messagesOut, 1);

  // Partial credit for analytical work (max +2)
  const analyticalScore =
    Math.min(result.memoryCalls ?? 0, 1) +
    Math.min(result.taskManagement ?? 0, 1) +
    ((result.fileReads ?? 0) >= 3 ? 1 : 0);
  score += Math.min(analyticalScore, 2);

  // Trace-level adjustments
  if ((result.redundantCalls ?? 0) >= redundantCallsCap(result.triggerContext)) score -= 1;  // loop detection penalty
  score -= redundancyDeduction(
    result.redundantCalls ?? 0,
    result.totalToolCalls ?? 0,
    result.triggerContext
  );
  if ((result.uniqueToolNames ?? 0) >= 4) score += 1;  // breadth of tool usage bonus

  return Math.min(Math.max(score, 0), 10);
}

/** Deterministic failure-mode classification derived from computed metrics. */
export function deriveRationale(r: Omit<EvalResult, 'score'> & { score: number }): string {
  if (hasNoObservableOutput(r)) return 'No observable output';
  if ((r.redundantCalls ?? 0) >= redundantCallsCap(r.triggerContext))
    return `Excessive redundant tool calls (${r.redundantCalls}/${r.totalToolCalls ?? '?'}) — loop penalty applied`;
  if (r.dashboardUpdated && r.stateChanged && r.tasksCreated > 0) return 'Full pipeline: task + dashboard + state';
  if (r.dashboardUpdated && r.stateChanged) return 'Dashboard + state updated';
  if (r.tasksCreated > 0) return `${r.tasksCreated} task(s) created`;
  if (r.rulesUpdated && r.stateChanged) return 'Rules + state updated';
  if (r.rulesUpdated) return 'Rules/observations updated only';
  if (r.stateChanged) return 'State updated only';
  return `Mixed output: ${(r.stateChanges ?? []).join(', ') || 'partial'}`;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Per-file async mutex: serialises appendEval and updateLastEval for a given
 * evals.jsonl path so that a concurrent appendEval cannot be lost between the
 * readFile and writeFile inside updateLastEval.
 */
const evalFileLocks = new Map<string, Promise<void>>();

function withEvalLock<T>(evalsPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = evalFileLocks.get(evalsPath) ?? Promise.resolve();
  let resolveLock!: () => void;
  const next = new Promise<void>((res) => { resolveLock = res; });
  evalFileLocks.set(evalsPath, next);
  return prev.then(() => fn()).finally(() => {
    resolveLock();
    // Clean up the map entry once no further work is queued on this key.
    if (evalFileLocks.get(evalsPath) === next) {
      evalFileLocks.delete(evalsPath);
    }
  });
}

/** Append an eval result as a JSON line to `{objectiveFolder}/evals.jsonl`. */
export function appendEval(objectiveFolder: string, result: EvalResult): Promise<void> {
  const evalsPath = join(objectiveFolder, 'evals.jsonl');
  return withEvalLock(evalsPath, async () => {
    // Never recreate a deleted objective's root: skip the write instead.
    if (!(await objectiveFolderExists(objectiveFolder))) {
      logger.warn({ runId: result.runId, objectiveFolder }, 'appendEval: objective folder missing — eval not recorded');
      return;
    }
    await appendFile(evalsPath, JSON.stringify(result) + '\n', 'utf-8');
    logger.debug(
      { runId: result.runId, score: result.score, triggerType: result.triggerType },
      'Eval recorded',
    );
  });
}

/**
 * Update the last eval entry in `{objectiveFolder}/evals.jsonl` with additional fields.
 * Used to attach the scoring-ceiling flag after it is computed post-append.
 */
export function updateLastEval(
  objectiveFolder: string,
  fields: Partial<EvalResult>,
): Promise<void> {
  const evalsPath = join(objectiveFolder, 'evals.jsonl');
  return withEvalLock(evalsPath, async () => {
    let raw: string;
    try {
      raw = await readFile(evalsPath, 'utf-8');
    } catch {
      return; // file missing or unreadable — nothing to update
    }
    const lines = raw.split('\n').filter(l => l.trim());
    if (lines.length === 0) return;
    let last: EvalResult;
    try {
      last = JSON.parse(lines[lines.length - 1]!) as EvalResult;
    } catch {
      logger.warn({ path: evalsPath }, 'updateLastEval: last line is malformed — skipping update');
      return;
    }
    Object.assign(last, fields);
    lines[lines.length - 1] = JSON.stringify(last);
    const tmp = evalsPath + '.tmp.' + process.pid + '.' + Date.now();
    try {
      await writeFile(tmp, lines.join('\n') + '\n', 'utf-8');
      await rename(tmp, evalsPath);
    } catch (err) {
      try { await unlink(tmp); } catch {}
      throw err;
    }
  });
}

// ---------------------------------------------------------------------------
// Recent eval loading
// ---------------------------------------------------------------------------

/**
 * Load the last `count` non-skipped eval results from `{objectiveFolder}/evals.jsonl`.
 * Returns an empty array if the file doesn't exist or contains fewer entries.
 */
export async function loadRecentEvals(objectiveFolder: string, count: number): Promise<EvalResult[]> {
  const evalsPath = join(objectiveFolder, 'evals.jsonl');
  try {
    const raw = await readFile(evalsPath, 'utf-8');
    const lines = raw.split('\n').filter(l => l.trim());
    const evals: EvalResult[] = [];
    for (const line of lines) {
      try {
        const entry = JSON.parse(line) as EvalResult;
        if (!entry.skipped) evals.push(entry);
      } catch { /* skip malformed */ }
    }
    return evals.slice(-count);
  } catch {
    return [];
  }
}

/**
 * Objective-wide no-card streak. Work labels = labels of cron_triggered rows that created >= 1 card
 * at some point. Walking back from the newest row, a row with a card (any label) ends the streak;
 * each work-label cron_triggered row with 0 cards adds 1; all other rows are neutral.
 * Null when the file is unreadable or there are no work labels; count 0 when the streak is 0.
 */
export async function computeObjectiveNoCardStreak(
  objectiveFolder: string,
): Promise<{ count: number; since: string | null; lastCardAt: string | null; lastCardLabel: string | null } | null> {
  let raw: string;
  try {
    raw = await readFile(join(objectiveFolder, 'evals.jsonl'), 'utf-8');
  } catch {
    return null;
  }
  const rows: Array<{ r: EvalResult; label: string }> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as EvalResult;
      if (r.skipped || r.accepted === false) continue;
      rows.push({ r, label: r.triggerLabel ?? deriveTriggerLabel(r.triggerContext, r.triggerType) });
    } catch { /* skip malformed */ }
  }
  const workLabels = new Set(
    rows.filter(({ r }) => r.triggerType === 'cron_triggered' && (r.tasksCreated ?? 0) > 0).map(({ label }) => label),
  );
  if (workLabels.size === 0) return null;
  let count = 0;
  let since: string | null = null;
  let lastCardAt: string | null = null;
  let lastCardLabel: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { r, label } = rows[i];
    if ((r.tasksCreated ?? 0) > 0) {
      lastCardAt = r.timestamp;
      lastCardLabel = label;
      break;
    }
    if (r.triggerType === 'cron_triggered' && workLabels.has(label)) {
      count++;
      since = r.timestamp;
    }
  }
  return { count, since, lastCardAt, lastCardLabel };
}

// ---------------------------------------------------------------------------
// Waste detection
// ---------------------------------------------------------------------------

/**
 * Return true when the last `windowSize` eval results (across all trigger types)
 * all have score <= 1.  Used for a warning log only — NOT for skip decisions.
 * For per-trigger skip logic, use detectWastedRunsByTrigger().
 *
 * Returns false when there is insufficient history (fewer than windowSize evals).
 */
export async function detectWastedRuns(
  objectiveFolder: string,
  windowSize = 3,
): Promise<boolean> {
  const path = join(objectiveFolder, 'evals.jsonl');
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch {
    return false; // no eval history yet
  }

  const allEntries: EvalResult[] = [];
  for (const line of raw.split('\n').filter((l) => l.trim())) {
    try {
      const r = JSON.parse(line) as EvalResult;
      if (!r.skipped) allEntries.push(r);
    } catch {}
  }
  const recent = allEntries.slice(-windowSize);
  if (recent.length < windowSize) return false;
  return recent.every(r => r.score <= 1);
}

// ---------------------------------------------------------------------------
// Run score blending
// ---------------------------------------------------------------------------

/**
 * Blend a run's activity score with its downstream task outcome score (both 0-10).
 * Returns the activity score unchanged when no outcome is known yet.
 */
export function effectiveRunScore(activity: number, outcome: number | undefined): number {
  if (outcome === undefined) return activity;
  const blended = Math.round((0.4 * activity + 0.6 * outcome) * 10) / 10;
  return Math.min(10, Math.max(0, blended));
}

/**
 * Return true when the last `windowSize` eval results **for a specific trigger type**
 * all have score <= 1, indicating no measurable output was produced by recent runs
 * of that trigger kind (score 0 = nothing, score 1 = bookkeeping-only state change).
 *
 * Only considers non-skipped, non-failed entries whose `triggerType` matches.
 * Returns false when there is insufficient history (fewer than windowSize matching evals).
 */
export async function detectWastedRunsByTrigger(
  objectiveFolder: string,
  triggerType: string,
  windowSize = 3,
  triggerContext?: string,
): Promise<boolean> {
  const path = join(objectiveFolder, 'evals.jsonl');
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch {
    return false;
  }

  const lines = raw.split('\n').filter(l => l.trim());
  const triggerEvals: EvalResult[] = [];
  for (const line of lines) {
    try {
      const r = JSON.parse(line) as EvalResult;
      // Rejected runs represent execution/configuration failures, not evidence
      // that the trigger itself is unproductive. Legacy entries without an
      // accepted field remain eligible.
      if (r.triggerType === triggerType && !r.skipped && r.accepted !== false) {
        if (triggerContext && r.triggerContext !== triggerContext) continue;
        triggerEvals.push(r);
      }
    } catch { /* skip malformed */ }
  }

  const recent = triggerEvals.slice(-windowSize);
  if (recent.length < windowSize) return false;
  return recent.every(r => r.score <= 1);
}

// ---------------------------------------------------------------------------
// Scoring ceiling detection
// ---------------------------------------------------------------------------

/**
 * Detect if the agent is hitting a scoring ceiling — getting consistent
 * high scores via the same mechanical pattern without variance.
 * Returns true when last `windowSize` scores are all >= 6 AND
 * tasksCreated is 0 for all of them (indicator of formula-gaming).
 */
export async function detectScoringCeiling(
  objectiveFolder: string,
  windowSize = 5,
): Promise<boolean> {
  const path = join(objectiveFolder, 'evals.jsonl');
  let raw: string;
  try { raw = await readFile(path, 'utf-8'); } catch { return false; }

  const allEntries: EvalResult[] = [];
  for (const line of raw.split('\n').filter(l => l.trim())) {
    try {
      const r = JSON.parse(line) as EvalResult;
      if (!r.skipped) allEntries.push(r);
    } catch {}
  }
  const recent = allEntries.slice(-windowSize);
  if (recent.length < windowSize) return false;
  return recent.every(r => r.score >= 6 && r.tasksCreated === 0);
}

// ---------------------------------------------------------------------------
// Experiment helper functions (merged from experiment-tracker)
// ---------------------------------------------------------------------------

/**
 * Auto-detect what the agent tried from its tool calls and eval data.
 */
export function detectHypothesis(evalData: Omit<EvalResult, 'score'>): string {
  if (evalData.tasksCreated > 0) return `Created ${evalData.tasksCreated} task(s)`;
  if (evalData.rulesUpdated) return 'Updated agent rules/observations';
  if (evalData.dashboardUpdated) return 'Dashboard regeneration';
  if ((evalData.fileReads ?? 0) > 5 && (evalData.memoryCalls ?? 0) > 0 && evalData.tasksCreated === 0) return 'Research / deep investigation';
  if ((evalData.memoryCalls ?? 0) > 3) return 'Memory curation session';
  if ((evalData.fileReads ?? 0) > 5) return 'Code audit / analysis';
  return 'General maintenance';
}

/**
 * Categorize a run based on eval data.
 */
export function categorizeRun(evalData: Omit<EvalResult, 'score'>): ExperimentCategory {
  if (evalData.tasksCreated > 0 && (evalData.fileReads ?? 0) > 3) return 'code-audit';
  if (evalData.tasksCreated > 0) return 'feature';
  if ((evalData.fileReads ?? 0) > 5 && (evalData.memoryCalls ?? 0) > 0 && evalData.tasksCreated === 0) return 'research';
  if ((evalData.memoryCalls ?? 0) > 3) return 'memory-curation';
  if (evalData.rulesUpdated && !evalData.stateChanged) return 'rules-cleanup';
  if (evalData.dashboardUpdated) return 'dashboard';
  return 'other';
}

/**
 * Detect which files/metrics changed during a run.
 */
export function detectChanges(evalData: Omit<EvalResult, 'score'>): string[] {
  const changes: string[] = [];
  if (evalData.stateChanged) changes.push('state.json');
  if (evalData.dashboardUpdated) changes.push('dashboard/index.html');
  if (evalData.rulesUpdated) changes.push('.agent/rules/');
  if (evalData.tasksCreated > 0) changes.push(`${evalData.tasksCreated} tasks`);
  if ((evalData.memoryCalls ?? 0) > 0) changes.push('memories');
  return changes;
}

// ---------------------------------------------------------------------------
// Trigger labels & rolling 24h per-label metrics
// ---------------------------------------------------------------------------

/** Leading uppercase word of the trigger prompt (e.g. DRIVE), else the trigger type. */
export function deriveTriggerLabel(triggerContext: string | undefined, triggerType: string): string {
  const m = triggerContext?.match(/^\s*([A-Z][A-Z0-9_]{2,})\b/);
  return m ? m[1]! : triggerType;
}

export interface RunsByLabelStats {
  n: number;
  avgActivity: number;
  avgEffective: number;
  avgCostUsd: number;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Aggregate non-skipped runs from the last 24h by trigger label.
 * Cost is joined from run-stats.jsonl by runId (runs without cost are excluded from
 * the cost average). Old rows are read-only: label is derived on the fly when missing.
 */
export async function computeRunsByLabel(
  objectiveFolder: string,
  now = Date.now(),
): Promise<Record<string, RunsByLabelStats>> {
  const cutoff = now - 24 * 60 * 60 * 1000;
  let raw: string;
  try { raw = await readFile(join(objectiveFolder, 'evals.jsonl'), 'utf-8'); } catch { return {}; }

  const costs = new Map<string, number>();
  try {
    const statsRaw = await readFile(join(objectiveFolder, 'run-stats.jsonl'), 'utf-8');
    for (const line of statsRaw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as { runId?: string; costUsd?: unknown };
        if (e.runId && typeof e.costUsd === 'number' && Number.isFinite(e.costUsd)) costs.set(e.runId, e.costUsd);
      } catch { /* skip malformed */ }
    }
  } catch { /* no stats */ }

  const outcomes = computeRunOutcomeScores(await readOutcomes(objectiveFolder));
  const acc = new Map<string, { n: number; act: number; eff: number; cost: number; costN: number }>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as EvalResult;
      if (r.skipped) continue;
      const ts = Date.parse(r.timestamp);
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      const label = r.triggerLabel ?? deriveTriggerLabel(r.triggerContext, r.triggerType);
      const a = acc.get(label) ?? { n: 0, act: 0, eff: 0, cost: 0, costN: 0 };
      a.n++;
      a.act += r.score;
      a.eff += effectiveRunScore(r.score, outcomes.get(r.runId)?.score);
      const c = costs.get(r.runId);
      if (c !== undefined) { a.cost += c; a.costN++; }
      acc.set(label, a);
    } catch { /* skip malformed */ }
  }

  const out: Record<string, RunsByLabelStats> = {};
  for (const [label, a] of acc) {
    out[label] = {
      n: a.n,
      avgActivity: round2(a.act / a.n),
      avgEffective: round2(a.eff / a.n),
      avgCostUsd: a.costN ? Math.round((a.cost / a.costN) * 1e6) / 1e6 : 0,
    };
  }
  return out;
}
