import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appendDecisionLine, linkTaskResultToDecisions, readDecisions, withLedgerLock } from './decisions.js';
import { logger } from './logger.js';
import { objectiveFolderExists } from './objective-dir.js';
import { bareToolName, readRunV1, runV1ToolCalls } from './run-v1.js';
import type { RunV1Event } from './run-v1.js';

/**
 * Outcome ledger: append-only `outcomes.jsonl` linking board tasks created by
 * brain runs to their eventual result (merged / completed / failed).
 */

export interface CreatedOutcome {
  ts: string;
  runId: string;
  taskId: string;
  kind: 'created';
}

export interface ResultOutcome {
  ts: string;
  taskId: string;
  kind: 'result';
  result: 'merged' | 'completed' | 'failed';
  reviewScore: number | null;
  mergeCommit: string | null;
  costUsd: number | null;
  createdByRunId: string | null;
  rejectionCount?: number | null;
  testingFailureCount?: number | null;
  /** Never-reset testing failure total (rework signal); absent in older ledger lines. */
  testingFailureTotal?: number | null;
  /** Count of "accepted with nits" polish passes; null when the board did not report it. */
  nitRoundCount?: number | null;
  /** Set when the result was derived by polling the board rather than from an event. */
  source?: 'reconcile' | 'backfill';
  /** Set when no created line existed: the result came from an objective-tagged task event. */
  origin?: 'tagged';
  /** Owning project, when known. */
  project?: string;
}

/** A deploy notice for an already-merged task/commit; informational only. */
export interface DeployedOutcome {
  ts: string;
  taskId: string;
  kind: 'deployed';
  commit: string;
}

/** Why reviews rejected a reworked task; one line per task, written once. */
export interface ReworkOutcome {
  ts: string;
  taskId: string;
  kind: 'rework';
  rounds: Array<{ summary: string; issues: string[]; nonBlocking: number }>;
}

export type OutcomeEntry = CreatedOutcome | ResultOutcome | DeployedOutcome | ReworkOutcome;

export interface ReworkSummary {
  /** Rework lines with at least one stored review round. */
  reasonsKnown: number;
  issues: number;
  nonBlockingIssues: number;
  /** Reworked tasks rejected once, for a single blocking issue. */
  singleBlockingRejections: number;
}

export interface ObjectiveSummary {
  merged: number;
  failed: number;
  avgReviewScore: number | null;
  firstPassRate: number | null;
  avgRejections: number | null;
  rejectionKnown: number;
  /** Share of merged outcomes with rejectionCount 0 and testingFailureTotal 0, among those where both are known. */
  strictFirstPassRate: number | null;
  /** Merged outcomes with known rejectionCount and testingFailureTotal (strictFirstPassRate denominator). */
  reworkKnown: number;
  /** Merged outcomes whose testingFailureTotal (or rejectionCount) is unknown. */
  reworkUnknown: number;
  costPerMerged: number | null;
  /** Merged results with a known cost (the costPerMerged denominator). */
  costKnown: number;
  /** Stored review-rejection reasons for reworked tasks. */
  rework?: ReworkSummary;
  /** Per-project breakdown (project 'unknown' when not recorded). */
  byProject?: Record<string, ObjectiveSummary>;
}

export interface OutcomeSummary {
  created: number;
  merged: number;
  failed: number;
  mergedRate: number;
  avgReviewScore: number | null;
  costPerMerged: number | null;
  runsScored: number;
  avgRunOutcomeScore: number | null;
  firstPassRate: number | null;
  avgRejections: number | null;
  rejectionKnown: number;
  strictFirstPassRate: number | null;
  reworkKnown: number;
  reworkUnknown: number;
  /** KPIs over ALL results (latest per task), including tasks without a created line. */
  objective?: ObjectiveSummary;
}

const LEDGER = 'outcomes.jsonl';
const TASK_ID_RE = /task-\d+-[a-z0-9]+/i;

function asText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
        ? (c as { text: string }).text : typeof c === 'string' ? c : ''))
      .join('\n');
  }
  if (content && typeof content === 'object') return asText((content as { content?: unknown }).content);
  return '';
}

function taskIdFromResultText(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const task = (parsed['task'] && typeof parsed['task'] === 'object' ? parsed['task'] : parsed) as Record<string, unknown>;
    for (const k of ['id', 'task_id', 'taskId']) {
      if (typeof task[k] === 'string' && task[k]) return task[k] as string;
    }
  } catch { /* not JSON */ }
  return text.match(TASK_ID_RE)?.[0] ?? null;
}

/**
 * Extract IDs of tasks created through `create_task` from Run V1 events: calls
 * whose final status is `completed`, in first-seen order, deduplicated.
 */
export function extractCreatedTaskIds(events: RunV1Event[]): string[] {
  const ids: string[] = [];
  for (const call of runV1ToolCalls(events)) {
    if (bareToolName(call.name) !== 'create_task' || call.status !== 'completed') continue;
    const id = taskIdFromResultText(asText(call.output));
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export async function readOutcomes(objectiveDir: string): Promise<OutcomeEntry[]> {
  let raw: string;
  try {
    raw = await readFile(join(objectiveDir, LEDGER), 'utf-8');
  } catch {
    return [];
  }
  const out: OutcomeEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as OutcomeEntry;
      if (e && typeof e === 'object' && typeof e.taskId === 'string' && (e.kind === 'created' || e.kind === 'result' || e.kind === 'deployed' || e.kind === 'rework')) {
        out.push(e);
      }
    } catch { /* skip malformed */ }
  }
  return out;
}

async function appendEntries(objectiveDir: string, entries: OutcomeEntry[]): Promise<void> {
  if (entries.length === 0) return;
  // Never recreate a deleted objective's root: skip the write instead.
  if (!(await objectiveFolderExists(objectiveDir))) {
    logger.warn({ objectiveDir }, 'Outcome ledger: objective folder missing — entries not recorded');
    return;
  }
  await appendFile(
    join(objectiveDir, LEDGER),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf-8',
  );
}

export async function recordCreatedTasks(objectiveDir: string, runId: string, taskIds: string[]): Promise<void> {
  const ts = new Date().toISOString();
  await appendEntries(objectiveDir, taskIds.map((taskId) => ({ ts, runId, taskId, kind: 'created' as const })));
}

/**
 * Read a run's Run V1 events and record any tasks it created. Safe to call
 * from a finally block on any exit path; a missing V1 file is a no-op.
 */
export async function recordCreatedTasksFromRun(
  objectiveDir: string,
  runId: string,
  runDir: string,
): Promise<string[]> {
  const run = await readRunV1(runDir);
  if (!run) return [];
  const ids = extractCreatedTaskIds(run.events);
  await recordCreatedTasks(objectiveDir, runId, ids);
  return ids;
}

function pick(payload: Record<string, unknown>, ...keys: string[]): unknown {
  const nested = payload['data'] && typeof payload['data'] === 'object'
    ? payload['data'] as Record<string, unknown> : {};
  for (const src of [payload, nested]) {
    for (const k of keys) if (src[k] !== undefined && src[k] !== null && src[k] !== '') return src[k];
  }
  return undefined;
}

/** Finite number >= 0, else null. */
function nonNegNum(v: unknown): number | null {
  const n = num(v);
  return n !== null && n >= 0 ? n : null;
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * Detect a deploy notice: a task_completed event whose status is not
 * 'completed' for a task/commit that already has a merged result. Appends a
 * 'deployed' line and returns true (caller should skip enqueueing a run).
 * Anything without an identical prior merge returns false.
 */
export async function recordDeployNotice(
  objectiveDir: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const status = payload['status'];
  if (typeof status !== 'string' || status === 'completed') return false;
  const taskId = pick(payload, 'task_id', 'taskId');
  const commitRaw = pick(payload, 'merge_commit', 'mergeCommit', 'merge_commit_sha');
  if (typeof taskId !== 'string' || !taskId || typeof commitRaw !== 'string' || !commitRaw) return false;

  const merged = (await readOutcomes(objectiveDir)).some(
    (e) => e.kind === 'result' && e.taskId === taskId && e.result === 'merged' && e.mergeCommit === commitRaw,
  );
  if (!merged) return false;
  await appendEntries(objectiveDir, [{ ts: new Date().toISOString(), taskId, kind: 'deployed', commit: commitRaw }]);
  return true;
}

/**
 * A merged A/B variant child is not listed by the decision; the forked parent
 * (which never runs) is. Swap the parent id for the child in every open decision
 * listing it, so the normal result linking marks those decisions merged.
 * The board lookup runs outside the ledger lock; eligibility is re-checked and
 * the parent replaced in the current `taskIds` under the lock, so a concurrent
 * `brain-decision update` is never overwritten.
 * Best effort: never throws; at most one `fetchParent` call. Returns true if a
 * decision was remapped.
 */
export async function linkAbWinnerToParentDecision(
  objectiveDir: string,
  taskId: string,
  mergeCommit: string | null,
  fetchParent: (taskId: string) => Promise<string | null>,
): Promise<boolean> {
  if (!mergeCommit) return false;
  try {
    if ((await readDecisions(objectiveDir)).some((d) => d.taskIds?.includes(taskId))) return false;
    const parent = await fetchParent(taskId);
    if (!parent || parent === taskId) return false;
    return await withLedgerLock(objectiveDir, async () => {
      const decisions = await readDecisions(objectiveDir);
      if (decisions.some((d) => d.taskIds?.includes(taskId))) return false;
      const open = decisions.filter((x) => x.taskIds?.includes(parent) && x.status !== 'rejected' && x.status !== 'superseded' && !x.verdict);
      if (open.length === 0) return false;
      for (const d of open) {
        await appendDecisionLine(objectiveDir, {
          kind: 'update', ts: new Date().toISOString(), id: d.id,
          taskIds: (d.taskIds ?? []).map((id) => (id === parent ? taskId : id)),
          rationale: `A/B winner ${taskId} merged; replaces forked parent ${parent}`,
        });
      }
      return true;
    });
  } catch (err) {
    logger.warn({ err, taskId }, 'Failed to link A/B winner to its parent decision');
    return false;
  }
}

/**
 * Credit a task_completed / task_failed event to the ledger. Tasks without a
 * created line (chat-created, adopted, or finished before their creating run
 * wrote it) are still recorded, with createdByRunId null and origin 'tagged'.
 * Returns true if a result entry was appended.
 */
export async function recordTaskResult(
  objectiveDir: string,
  eventType: string,
  payload: Record<string, unknown>,
  /** Returns the forked A/B parent id of a card, or null; when absent, A/B winners are not re-linked. */
  fetchAbParent?: (taskId: string) => Promise<string | null>,
): Promise<boolean> {
  if (eventType !== 'task_completed' && eventType !== 'task_failed') return false;
  const taskId = pick(payload, 'task_id', 'taskId');
  if (typeof taskId !== 'string' || !taskId) return false;

  const created = (await readOutcomes(objectiveDir)).find(
    (e): e is CreatedOutcome => e.kind === 'created' && e.taskId === taskId,
  );

  const mergeRaw = pick(payload, 'merge_commit', 'mergeCommit', 'merge_commit_sha');
  const mergeCommit = typeof mergeRaw === 'string' ? mergeRaw : null;
  const result: ResultOutcome['result'] = eventType === 'task_failed'
    ? 'failed' : mergeCommit ? 'merged' : 'completed';

  const remapped = result === 'merged' && fetchAbParent
    ? await linkAbWinnerToParentDecision(objectiveDir, taskId, mergeCommit, fetchAbParent)
    : false;

  const reviewScore = num(pick(payload, 'review_score', 'reviewScore'));
  // Without a created line (chat-created, adopted, or finished before its
  // creating run wrote the line) the result is still recorded, tagged by origin.
  // Note: reconcileOutcomes only polls created tasks, so chat-created tasks
  // whose event never arrives stay unrecorded.
  const project = pick(payload, 'project_id', 'projectId');
  return appendResult(objectiveDir, { taskId, createdByRunId: created?.runId ?? null }, {
    origin: created ? undefined : 'tagged',
    project: typeof project === 'string' ? project : undefined,
    result,
    mergeCommit,
    reviewScore,
    costUsd: num(pick(payload, 'cost_usd', 'costUsd', 'total_cost_usd')),
    rejectionCount: num(pick(payload, 'rejection_count', 'rejectionCount')),
    testingFailureCount: num(pick(payload, 'testing_failure_count', 'testingFailureCount')),
    testingFailureTotal: nonNegNum(pick(payload, 'testing_failure_total', 'testingFailureTotal')),
    nitRoundCount: nonNegNum(pick(payload, 'nit_round_count', 'nitRoundCount')),
  }, remapped);
}

/**
 * Append a result line (unless the latest one is identical) and link it to
 * decisions. Returns true if a line was written.
 */
async function appendResult(
  objectiveDir: string,
  owner: { taskId: string; createdByRunId: string | null },
  r: Pick<ResultOutcome, 'result' | 'mergeCommit' | 'reviewScore' | 'costUsd' | 'rejectionCount' | 'testingFailureCount' | 'testingFailureTotal'> & Partial<Pick<ResultOutcome, 'nitRoundCount'>> & { source?: 'reconcile'; origin?: 'tagged'; project?: string },
  /** A decision was just remapped to this task: link even when the identical outcome is already recorded. */
  relink = false,
): Promise<boolean> {
  const taskId = owner.taskId;
  let latest: ResultOutcome | undefined;
  const latestByTask = new Map<string, ResultOutcome>();
  for (const e of await readOutcomes(objectiveDir)) {
    if (e.kind !== 'result') continue;
    latestByTask.set(e.taskId, e);
    if (e.taskId === taskId) latest = e;
  }
  const duplicate = !!latest && latest.result === r.result && (latest.mergeCommit ?? null) === r.mergeCommit;
  if (duplicate && !relink) return false;

  // A duplicate fold keeps the persisted timestamp so an old merge does not look newest among a decision's tasks.
  const ts = duplicate && latest ? latest.ts : new Date().toISOString();
  const link = () => linkTaskResultToDecisions(
    objectiveDir,
    { taskId, result: r.result, mergeCommit: r.mergeCommit, reviewScore: r.reviewScore },
    ts,
    (err) => logger.warn({ err, taskId }, 'Failed to link task result to decisions'),
    latestByTask,
  );
  if (duplicate) {
    await link();
    return false;
  }
  const entry: ResultOutcome = {
    ts,
    taskId,
    kind: 'result',
    result: r.result,
    reviewScore: r.reviewScore,
    mergeCommit: r.mergeCommit,
    costUsd: r.costUsd,
    createdByRunId: owner.createdByRunId,
    rejectionCount: r.rejectionCount ?? null,
    testingFailureCount: r.testingFailureCount ?? null,
    testingFailureTotal: r.testingFailureTotal ?? null,
    nitRoundCount: r.nitRoundCount ?? null,
  };
  if (r.source) entry.source = r.source;
  if (r.origin) entry.origin = r.origin;
  if (r.project) entry.project = r.project;
  await appendEntries(objectiveDir, [entry]);
  await link();
  return true;
}

/**
 * Append result lines for tasks whose latest merged/failed task event in
 * events.jsonl has no result line in the ledger. Existing lines are never
 * rewritten and decisions are not linked. Idempotent. Returns lines written.
 */
export async function backfillOutcomesFromEvents(objectiveDir: string): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(join(objectiveDir, 'events.jsonl'), 'utf-8');
  } catch {
    return 0;
  }
  const entries = await readOutcomes(objectiveDir);
  const hasResult = new Set<string>();
  const hasCreated = new Set<string>();
  for (const e of entries) (e.kind === 'result' ? hasResult : hasCreated).add(e.taskId);

  const latest = new Map<string, ResultOutcome>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let ev: { type?: unknown; timestamp?: unknown; payload?: unknown };
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type !== 'task_completed' && ev.type !== 'task_failed') continue;
    if (typeof ev.timestamp !== 'string' || !ev.payload || typeof ev.payload !== 'object') continue;
    const payload = ev.payload as Record<string, unknown>;
    const taskId = pick(payload, 'task_id', 'taskId');
    if (typeof taskId !== 'string' || !taskId || hasResult.has(taskId)) continue;
    const mergeRaw = pick(payload, 'merge_commit', 'mergeCommit', 'merge_commit_sha');
    const mergeCommit = typeof mergeRaw === 'string' ? mergeRaw : null;
    if (ev.type === 'task_completed' && !mergeCommit) continue;
    const project = pick(payload, 'project_id', 'projectId');
    const entry: ResultOutcome = {
      ts: ev.timestamp,
      taskId,
      kind: 'result',
      result: ev.type === 'task_failed' ? 'failed' : 'merged',
      reviewScore: num(pick(payload, 'review_score', 'reviewScore')),
      mergeCommit,
      costUsd: num(pick(payload, 'cost_usd', 'costUsd', 'total_cost_usd')),
      createdByRunId: null,
      rejectionCount: num(pick(payload, 'rejection_count', 'rejectionCount')),
      testingFailureCount: num(pick(payload, 'testing_failure_count', 'testingFailureCount')),
      testingFailureTotal: nonNegNum(pick(payload, 'testing_failure_total', 'testingFailureTotal')),
      nitRoundCount: nonNegNum(pick(payload, 'nit_round_count', 'nitRoundCount')),
      source: 'backfill',
    };
    if (!hasCreated.has(taskId)) entry.origin = 'tagged';
    if (typeof project === 'string') entry.project = project;
    latest.set(taskId, entry);
  }
  await appendEntries(objectiveDir, [...latest.values()]);
  return latest.size;
}

export interface ReconcileTask {
  status: string;
  project_id?: string | null;
  merge_commit: string | null;
  quality_score: number | null;
  rejection_count?: number | null;
  testing_failure_count?: number | null;
  testing_failure_total?: number | null;
  nit_round_count?: number | null;
}

export interface ReconcileOptions {
  maxTasks: number;
  minAgeMs: number;
}

/**
 * Poll the board for created tasks that still lack a merged result line, so outcomes
 * are recorded even when task events are never delivered. Returns the number
 * of result lines recorded.
 */
export async function reconcileOutcomes(
  objectiveDir: string,
  fetchTask: (taskId: string) => Promise<ReconcileTask | null>,
  now: Date = new Date(),
  opts: ReconcileOptions = { maxTasks: 20, minAgeMs: 10 * 60_000 },
): Promise<number> {
  const entries = await readOutcomes(objectiveDir);
  // Only a merge is final; completed (stage handoff) and failed (may be retried) stay eligible.
  const done = new Set(
    entries.filter((e) => e.kind === 'result' && e.result === 'merged').map((e) => e.taskId),
  );
  const seen = new Set<string>();
  const pending = entries
    .filter((e): e is CreatedOutcome => {
      if (e.kind !== 'created' || done.has(e.taskId) || seen.has(e.taskId)) return false;
      const age = now.getTime() - Date.parse(e.ts);
      if (!(age >= opts.minAgeMs)) return false;
      seen.add(e.taskId);
      return true;
    })
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    .slice(0, opts.maxTasks);

  let recorded = 0;
  for (const created of pending) {
    try {
      const task = await fetchTask(created.taskId);
      if (!task) continue;
      const status = task.status;
      const mergeCommit = task.merge_commit || null;
      const result: ResultOutcome['result'] | null = mergeCommit ? 'merged'
        : status === 'failed' ? 'failed'
        : status === 'done' || status === 'completed' ? 'completed'
        : null;
      if (!result) continue;
      const wrote = await appendResult(objectiveDir, { taskId: created.taskId, createdByRunId: created.runId }, {
        result,
        mergeCommit,
        reviewScore: task.quality_score,
        costUsd: null,
        // A merged task passed review; the board only stores a count once a review rejects.
        rejectionCount: task.rejection_count ?? (result === 'merged' ? 0 : null),
        testingFailureCount: task.testing_failure_count ?? null,
        // The board writes testing_failure_total only on a Testing failure and its events default a missing value to 0.
        testingFailureTotal: nonNegNum(task.testing_failure_total) ?? (result === 'merged' ? 0 : null),
        nitRoundCount: nonNegNum(task.nit_round_count),
        source: 'reconcile',
        project: task.project_id || undefined,
      });
      if (wrote) recorded++;
    } catch (err) {
      logger.warn({ err, taskId: created.taskId }, 'Outcome reconcile failed for task');
    }
  }
  return recorded;
}

export interface ReworkRound { summary: string; issues: string[] }

const REWORK_MAX_PER_PASS = 10;

/**
 * Append one rework line per merged/failed task with rejectionCount > 0 that has none yet.
 * Append-only; never touches existing lines. Returns the number of lines appended.
 */
export async function recordReworkReasons(
  objectiveDir: string,
  fetchRounds: (taskId: string) => Promise<ReworkRound[] | null>,
  now: Date = new Date(),
  max: number = REWORK_MAX_PER_PASS,
): Promise<number> {
  const entries = await readOutcomes(objectiveDir);
  const hasRework = new Set<string>();
  const latest = new Map<string, ResultOutcome>();
  for (const e of entries) {
    if (e.kind === 'rework') hasRework.add(e.taskId);
    else if (e.kind === 'result') latest.set(e.taskId, e);
  }
  const pending = [...latest.values()]
    .filter((r) => (r.result === 'merged' || r.result === 'failed')
      && (num(r.rejectionCount) ?? 0) > 0 && !hasRework.has(r.taskId))
    .slice(0, max);

  const lines: ReworkOutcome[] = [];
  for (const r of pending) {
    try {
      const rounds = await fetchRounds(r.taskId);
      if (!rounds) continue;
      lines.push({
        ts: now.toISOString(),
        taskId: r.taskId,
        kind: 'rework',
        rounds: rounds.map((rd) => ({
          summary: rd.summary.slice(0, 240),
          issues: rd.issues.slice(0, 6).map((i) => i.slice(0, 120)),
          nonBlocking: rd.issues.filter((i) => i.includes('Non-blocking')).length,
        })),
      });
    } catch (err) {
      logger.warn({ err, taskId: r.taskId }, 'Rework reason fetch failed for task');
    }
  }
  await appendEntries(objectiveDir, lines);
  return lines.length;
}

/** Version of the outcome-score formula (2 = merged value penalises rejections and testing failures). */
export const OUTCOME_SCORE_VERSION = 2;

/** Value of a merged task: rejection/testing-failure penalised when known, else reviewScore ?? 7. */
function mergedTaskValue(r: ResultOutcome): number {
  const rc = num(r.rejectionCount);
  if (rc === null) return num(r.reviewScore) ?? 7;
  const tf = nonNegNum(r.testingFailureTotal) ?? 0;
  return Math.max(1, 10 - 3 * Math.min(Math.max(rc, 0), 2) - (tf > 0 ? 1 : 0));
}

/**
 * Per-run outcome score (0-10): mean task value over the run's resolved tasks.
 * Latest result per task wins; merged = 10 - 3*min(rejections,2) - (testing
 * failures ? 1 : 0), floored at 1 (reviewScore ?? 7 when rejectionCount is
 * unknown), completed = 5, failed = 0. Runs with no resolved tasks are absent.
 * See OUTCOME_SCORE_VERSION.
 */
export function computeRunOutcomeScores(
  entries: OutcomeEntry[],
): Map<string, { score: number; resolved: number }> {
  const creator = new Map<string, string>();
  const results = new Map<string, ResultOutcome>();
  for (const e of entries) {
    if (e.kind === 'created') {
      if (!creator.has(e.taskId)) creator.set(e.taskId, e.runId);
    } else if (e.kind === 'result') results.set(e.taskId, e);
  }
  const sums = new Map<string, { sum: number; resolved: number }>();
  for (const [taskId, r] of results) {
    const runId = creator.get(taskId) ?? r.createdByRunId;
    if (!runId) continue;
    const value = r.result === 'merged' ? mergedTaskValue(r) : r.result === 'completed' ? 5 : 0;
    const agg = sums.get(runId) ?? { sum: 0, resolved: 0 };
    agg.sum += value;
    agg.resolved++;
    sums.set(runId, agg);
  }
  const out = new Map<string, { score: number; resolved: number }>();
  for (const [runId, a] of sums) out.set(runId, { score: a.sum / a.resolved, resolved: a.resolved });
  return out;
}

function aggregateResults(results: Iterable<ResultOutcome>, withProjects = false): ObjectiveSummary {
  const list = [...results];
  let merged = 0;
  let failed = 0;
  let mergedCost = 0;
  let costKnown = 0;
  let scoreSum = 0;
  let scoreN = 0;
  let rejKnown = 0;
  let rejSum = 0;
  let firstPass = 0;
  let strictKnown = 0;
  let strictPass = 0;
  let reworkUnknown = 0;
  for (const r of list) {
    if (r.result === 'merged') {
      merged++;
      const cost = num(r.costUsd);
      if (cost !== null) { mergedCost += cost; costKnown++; }
      const rc = num(r.rejectionCount);
      const polished = (nonNegNum(r.nitRoundCount) ?? 0) > 0;
      if (rc !== null) {
        rejKnown++;
        rejSum += rc;
        if (rc === 0 && !polished) firstPass++;
      }
      const tf = nonNegNum(r.testingFailureTotal);
      if (rc !== null && tf !== null) {
        strictKnown++;
        if (rc === 0 && tf === 0 && !polished) strictPass++;
      } else reworkUnknown++;
    } else if (r.result === 'failed') failed++;
    const s = num(r.reviewScore);
    if (s !== null) { scoreSum += s; scoreN++; }
  }
  let byProject: Record<string, ObjectiveSummary> | undefined;
  if (withProjects) {
    const groups = new Map<string, ResultOutcome[]>();
    for (const r of list) {
      const key = r.project || 'unknown';
      const g = groups.get(key);
      if (g) g.push(r); else groups.set(key, [r]);
    }
    byProject = {};
    for (const [key, g] of groups) byProject[key] = aggregateResults(g);
  }
  return {
    merged,
    failed,
    avgReviewScore: scoreN > 0 ? scoreSum / scoreN : null,
    firstPassRate: rejKnown > 0 ? firstPass / rejKnown : null,
    avgRejections: rejKnown > 0 ? rejSum / rejKnown : null,
    rejectionKnown: rejKnown,
    strictFirstPassRate: strictKnown > 0 ? strictPass / strictKnown : null,
    reworkKnown: strictKnown,
    reworkUnknown,
    costPerMerged: costKnown > 0 ? mergedCost / costKnown : null,
    costKnown,
    ...(byProject ? { byProject } : {}),
  };
}

/**
 * Summarize the ledger. Latest result per task wins. Top-level fields cover
 * only tasks with a created line; `objective` covers every result.
 */
export async function summarizeOutcomes(objectiveDir: string): Promise<OutcomeSummary> {
  const entries = await readOutcomes(objectiveDir);
  const created = new Set<string>();
  const results = new Map<string, ResultOutcome>();
  const reworks = new Map<string, ReworkOutcome>();
  for (const e of entries) {
    if (e.kind === 'created') created.add(e.taskId);
    else if (e.kind === 'result') results.set(e.taskId, e);
    else if (e.kind === 'rework') reworks.set(e.taskId, e);
  }
  const rework: ReworkSummary = { reasonsKnown: 0, issues: 0, nonBlockingIssues: 0, singleBlockingRejections: 0 };
  for (const w of reworks.values()) {
    if (w.rounds.length === 0) continue;
    rework.reasonsKnown++;
    let issues = 0;
    let nonBlocking = 0;
    for (const rd of w.rounds) { issues += rd.issues.length; nonBlocking += rd.nonBlocking; }
    rework.issues += issues;
    rework.nonBlockingIssues += nonBlocking;
    if (w.rounds.length === 1 && issues - nonBlocking === 1) rework.singleBlockingRejections++;
  }

  const createdAgg = aggregateResults([...results.values()].filter((r) => created.has(r.taskId)));
  const runScores = [...computeRunOutcomeScores(entries).values()];

  return {
    created: created.size,
    merged: createdAgg.merged,
    failed: createdAgg.failed,
    mergedRate: created.size > 0 ? createdAgg.merged / created.size : 0,
    avgReviewScore: createdAgg.avgReviewScore,
    costPerMerged: createdAgg.costPerMerged,
    runsScored: runScores.length,
    avgRunOutcomeScore: runScores.length > 0
      ? runScores.reduce((a, r) => a + r.score, 0) / runScores.length : null,
    firstPassRate: createdAgg.firstPassRate,
    avgRejections: createdAgg.avgRejections,
    rejectionKnown: createdAgg.rejectionKnown,
    strictFirstPassRate: createdAgg.strictFirstPassRate,
    reworkKnown: createdAgg.reworkKnown,
    reworkUnknown: createdAgg.reworkUnknown,
    objective: { ...aggregateResults(results.values(), true), rework },
  };
}
