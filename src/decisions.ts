import { appendFile, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { isRecord } from './guards';
import { logger } from './logger';
import { uniqueTmpPath } from './atomic-tmp';
import { assertObjectiveRoot } from './objective-dir';

/**
 * Decision ledger: append-only `decisions.jsonl`. The current state of a
 * decision is the fold of all its lines by `id`, last write wins per field.
 */

export type DecisionStatus =
  | 'candidate' | 'accepted' | 'rejected' | 'tasked' | 'merged' | 'applied'
  | 'kept' | 'iterate' | 'reverted' | 'superseded';
export type DecisionVerdict = 'kept' | 'iterate' | 'reverted';

export interface DecisionMetric {
  name: string;
  baseline?: number | string;
  target?: number | string;
}

export interface DecisionFields {
  project: string;
  title: string;
  hypothesis: string;
  evidence: string;
  rejectedAlternatives: string[];
  metric: DecisionMetric;
  status: DecisionStatus;
  taskIds: string[];
  rationale: string;
  /** Condition under which a rejected candidate may be reconsidered. */
  reopen: string;
  /** Literal log text whose appearance in `file` (after rejection) signals the reopen condition. */
  watch: { file: string; text: string };
  mergedAt: string;
  mergeCommit: string | null;
  reviewScore: number | null;
  lastFailureAt: string;
  /** ISO time the merged change went live (deployed). */
  liveAt: string;
  /** ISO time the agent verified the live behaviour (distinct from legacy `verifiedAt`). */
  behaviourVerifiedAt: string;
  behaviourVerifiedNote: string;
  /** How the behaviour was checked: 'tests' (unit/test level only) or 'live' (exercised in the running build). Absent counts as live. */
  behaviourVerifiedLevel: BehaviourVerifiedLevel;
}

export const BEHAVIOUR_VERIFIED_LEVELS = ['tests', 'live'] as const;
export type BehaviourVerifiedLevel = (typeof BEHAVIOUR_VERIFIED_LEVELS)[number];

export interface LogWatch { file: string; text: string }

export const ACTION_WATCHES_MAX = 4;

export type ActionStatus = 'open' | 'done' | 'dropped';

export interface ActionFields {
  text: string;
  status: ActionStatus;
  due: string;
  /** 'user' or any other free-form waiting target */
  waitingOn: string;
  taskIds: string[];
  /** Decision this action belongs to; a verdict on it closes the action. */
  decisionId: string;
  /** One imperative step the user has to take; required for `--waiting-on user`. */
  ask: string;
  /** 1..{@link ACTION_WATCHES_MAX} literal log watches (OR); hits since creation are counted in the open view. */
  watches: LogWatch[];
}

export type ActionLine = { kind: 'action'; ts: string; id: string } & Partial<ActionFields>;

export interface ActionItem {
  decisionId?: string;
  id: string;
  text: string;
  status: ActionStatus;
  due?: string;
  waitingOn?: string;
  taskIds?: string[];
  /** The single step the user must take; rendered as `You: <ask>` in the open view. */
  ask?: string;
  watches?: LogWatch[];
  createdAt: string;
  /** ts of the line that moved the action from open to done/dropped; absent while open or when that line had no ts. */
  closedAt?: string;
}

export interface LedgerAnomaly {
  id: string;
  /** 1-based physical line number in decisions.jsonl. */
  line: number;
  reason: string;
}

export interface Ledger {
  decisions: Decision[];
  actions: ActionItem[];
  /** Lines that were silently folded or dropped; detection only. */
  anomalies: LedgerAnomaly[];
}

export type DecisionLine =
  | ActionLine
  | ({ kind: 'decision'; ts: string; id: string } & Partial<DecisionFields>)
  | ({ kind: 'update'; ts: string; id: string } & Partial<DecisionFields>)
  | { kind: 'verdict'; ts: string; id: string; verdict: DecisionVerdict; measured?: string; note?: string };

export interface Decision extends Partial<DecisionFields> {
  id: string;
  status: DecisionStatus;
  /** ts of the line that last set `status` */
  statusAt: string;
  /** earliest mergedAt seen across all lines */
  firstMergedAt?: string;
  verdict?: DecisionVerdict;
  measured?: string;
  verdictNote?: string;
  /**
   * Latest qualifying change: a status change into merged/applied/rejected/superseded, any verdict
   * line, or a newly set liveAt / behaviourVerifiedAt. Survives the live/verified resets of a new
   * deploy or reopen; restating a status or a commit change alone does not count.
   */
  lastChange?: { kind: ChangeKind; at: string };
  /** Set when the project is listed in the objective's `.agent/decisions.json` `liveRequiredProjects`. */
  liveRequired?: boolean;
}

export type ChangeKind = 'merged' | 'applied' | 'rejected' | 'superseded' | DecisionVerdict | 'live' | 'verified';
const CHANGE_STATUSES: readonly string[] = ['merged', 'applied', 'rejected', 'superseded'];

/** Keep the latest parsable change; an unparsable time never counts and the later of equal times wins. */
function noteChange(d: Decision, kind: ChangeKind, at: string): void {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return;
  const prev = d.lastChange ? Date.parse(d.lastChange.at) : NaN;
  if (!Number.isFinite(prev) || ms >= prev) d.lastChange = { kind, at };
}

export interface DecisionSummary {
  total: number;
  open: number;
  rejected: number;
  merged: number;
  measured: number;
  kept: number;
  iterate: number;
  reverted: number;
}

const LEDGER = 'decisions.jsonl';
const DAY_MS = 86_400_000;
const AWAITING_DEPLOY_AFTER_MS = 2 * DAY_MS;
const OPEN_STATUSES: DecisionStatus[] = ['accepted', 'tasked', 'merged', 'applied'];

const STATUSES: readonly string[] = [
  'candidate', 'accepted', 'rejected', 'tasked', 'merged', 'applied', 'kept', 'iterate', 'reverted', 'superseded',
];
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

/** True when both SHAs name the same commit: equal, or one is a >=7-char hex prefix of the other. */
export function sameCommit(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 7 || b.length < 7 || !/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.startsWith(y) || y.startsWith(x);
}

export const WATCH_TEXT_MAX = 200;
/** Watch text characters shown per pair in the open view. */
const WATCH_TEXT_SHOWN = 60;

const isLogWatch = (w: unknown): w is LogWatch =>
  isRecord(w) && isStr(w['file']) && isAbsolute(w['file']) && isStr(w['text']) && w['text'].length > 0 && w['text'].length <= WATCH_TEXT_MAX;

/** Natural order of ledger ids (`D-9` before `D-10`). */
export const compareIds = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

/** Drop the live stamp and its behaviour verification (a new deploy or reopened decision starts over). */
function clearLiveState(d: Decision): void {
  delete d.liveAt;
  delete d.behaviourVerifiedAt;
  delete d.behaviourVerifiedNote;
  delete d.behaviourVerifiedLevel;
}

/** Copy only known, well-typed DecisionFields from a raw ledger line. */
function pickValidFields(e: Record<string, unknown>): Partial<DecisionFields> {
  const out: Partial<DecisionFields> = {};
  for (const k of ['project', 'title', 'hypothesis', 'evidence', 'rationale', 'reopen', 'mergedAt', 'lastFailureAt', 'liveAt', 'behaviourVerifiedAt', 'behaviourVerifiedNote'] as const) {
    if (isStr(e[k])) out[k] = e[k];
  }
  if (isStr(e['behaviourVerifiedLevel']) && (BEHAVIOUR_VERIFIED_LEVELS as readonly string[]).includes(e['behaviourVerifiedLevel'])) {
    out.behaviourVerifiedLevel = e['behaviourVerifiedLevel'] as BehaviourVerifiedLevel;
  }
  if (isStr(e['status']) && STATUSES.includes(e['status'])) out.status = e['status'] as DecisionStatus;
  if (isStrArray(e['taskIds'])) out.taskIds = e['taskIds'];
  if (isStrArray(e['rejectedAlternatives'])) out.rejectedAlternatives = e['rejectedAlternatives'];
  if (e['mergeCommit'] === null || isStr(e['mergeCommit'])) out.mergeCommit = e['mergeCommit'];
  if (e['reviewScore'] === null || (typeof e['reviewScore'] === 'number' && Number.isFinite(e['reviewScore']))) {
    out.reviewScore = e['reviewScore'] as number | null;
  }
  const w = e['watch'];
  if (isLogWatch(w)) {
    out.watch = { file: w['file'], text: w['text'] };
  }
  const m = e['metric'];
  if (isRecord(m) && isStr(m['name'])) {
    const ok = (v: unknown): v is string | number => isStr(v) || (typeof v === 'number' && Number.isFinite(v));
    out.metric = {
      name: m['name'],
      ...(ok(m['baseline']) ? { baseline: m['baseline'] } : {}),
      ...(ok(m['target']) ? { target: m['target'] } : {}),
    };
  }
  return out;
}

const ACTION_STATUSES: readonly string[] = ['open', 'done', 'dropped'];

const invalidLiveConfigLogged = new Set<string>();

/**
 * Projects whose decisions go live only with an explicit `liveAt`, from the optional
 * `<objectiveDir>/.agent/decisions.json` (`{ "liveRequiredProjects": string[] }`). A missing file
 * means none; an unreadable file, invalid JSON or a missing/mistyped key also means none and is logged once.
 */
async function readLiveRequiredProjects(objectiveDir: string): Promise<ReadonlySet<string>> {
  const path = join(objectiveDir, '.agent', 'decisions.json');
  let reason: string | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf-8'));
    const list = isRecord(parsed) ? parsed['liveRequiredProjects'] : undefined;
    if (isStrArray(list)) return new Set(list.map((p) => p.trim()));
    reason = 'expected { "liveRequiredProjects": string[] }';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    reason = err instanceof Error ? err.message : String(err);
  }
  if (!invalidLiveConfigLogged.has(path)) {
    invalidLiveConfigLogged.add(path);
    logger.warn({ path, reason }, 'Invalid decisions.json — treating liveRequiredProjects as empty');
  }
  return new Set();
}

/** True when the project (or any part of a composite 'a+b') is in `required`. */
const inProjectSet = (project: string | undefined, required: ReadonlySet<string>): boolean =>
  required.size > 0 && (project ?? '').split('+').some((p) => required.has(p.trim()));

/** Read and fold the ledger into decisions and action items. */
export async function readLedger(objectiveDir: string): Promise<Ledger> {
  let raw: string;
  try {
    raw = await readFile(join(objectiveDir, LEDGER), 'utf-8');
  } catch {
    return { decisions: [], actions: [], anomalies: [] };
  }
  const liveRequiredProjects = await readLiveRequiredProjects(objectiveDir);
  const byId = new Map<string, Decision>();
  const actionsById = new Map<string, ActionItem>();
  const anomalies: LedgerAnomaly[] = [];
  const firstDecision = new Map<string, { title?: unknown; project?: unknown; line: number }>();
  const lastLineOf = new Map<string, number>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const lineNo = i + 1;
    if (!line.trim()) continue;
    let e: unknown;
    try { e = JSON.parse(line); } catch { continue; }
    if (!isRecord(e) || typeof e['id'] !== 'string' || !e['id']) continue;
    const id = e['id'];
    const ts = typeof e['ts'] === 'string' ? e['ts'] : '';
    const kind = e['kind'];

    if (kind === 'action') {
      let act = actionsById.get(id);
      if (!act) {
        if (!isStr(e['text']) || !e['text']) continue;
        act = { id, text: e['text'], status: 'open', createdAt: ts };
        actionsById.set(id, act);
      } else if (isStr(e['text']) && e['text']) act.text = e['text'];
      if (isStr(e['status']) && ACTION_STATUSES.includes(e['status'])) {
        const next = e['status'] as ActionStatus;
        if (next === 'open') delete act.closedAt;
        else if (act.status === 'open' && ts) act.closedAt = ts;
        act.status = next;
      }
      if (isStr(e['due'])) act.due = e['due'];
      if (isStr(e['waitingOn'])) act.waitingOn = e['waitingOn'];
      if (isStr(e['ask']) && e['ask']) act.ask = e['ask'];
      if (isStrArray(e['taskIds'])) act.taskIds = e['taskIds'];
      const ws = e['watches'];
      if (Array.isArray(ws) && ws.length >= 1 && ws.length <= ACTION_WATCHES_MAX && ws.every(isLogWatch)) {
        act.watches = ws.map((w) => ({ file: w.file, text: w.text }));
      }
      if (isStr(e['decisionId']) && e['decisionId']) act.decisionId = e['decisionId'];
      continue;
    }
    if (kind === 'verdict') {
      const cur = byId.get(id);
      const v = e['verdict'];
      if (!cur || (v !== 'kept' && v !== 'iterate' && v !== 'reverted')) continue;
      noteChange(cur, v, ts);
      cur.verdict = v;
      cur.status = v;
      cur.statusAt = ts;
      if (typeof e['measured'] === 'string') cur.measured = e['measured'];
      if (typeof e['note'] === 'string') cur.verdictNote = e['note'];
      for (const a of actionsById.values()) {
        if (a.decisionId !== id || a.status !== 'open') continue;
        a.status = 'done';
        if (ts) a.closedAt = ts;
      }
      continue;
    }
    if (kind !== 'decision' && kind !== 'update') {
      anomalies.push({ id, line: lineNo, reason: `missing or unknown kind (${JSON.stringify(kind ?? null)}); line ignored` });
      continue;
    }
    if (kind === 'decision') {
      const first = firstDecision.get(id);
      if (!first) firstDecision.set(id, { title: e['title'], project: e['project'], line: lineNo });
      else if (
        (e['title'] !== undefined && e['title'] !== first.title) ||
        (e['project'] !== undefined && e['project'] !== first.project)
      ) {
        anomalies.push({ id, line: lineNo, reason: `duplicate decision id with different title/project (first defined on line ${first.line}); folded into the first record` });
      }
    }

    let cur = byId.get(id);
    if (!cur) {
      if (kind === 'update') continue;
      cur = { id, status: 'candidate', statusAt: ts };
      byId.set(id, cur);
    }
    const valid = pickValidFields(e);
    if (e['status'] !== undefined && !valid.status) {
      anomalies.push({ id, line: lineNo, reason: `unknown status ${JSON.stringify(e['status'])}; status ignored` });
    }
    lastLineOf.set(id, lineNo);
    const liveBefore = cur.liveAt;
    const verifiedBefore = cur.behaviourVerifiedAt;
    // Reopening a decision that has a verdict clears the verdict.
    const reopens = cur.verdict && (valid.status === 'accepted' || valid.status === 'tasked' || valid.status === 'merged' || valid.status === 'applied');
    if (reopens) {
      delete cur.verdict;
      delete cur.measured;
      delete cur.verdictNote;
      delete cur.firstMergedAt;
      clearLiveState(cur);
    }
    // A different mergeCommit is a new deploy: drop the old live base and restart from this merge.
    const newCommit = valid.mergeCommit && cur.mergeCommit && !sameCommit(valid.mergeCommit, cur.mergeCommit);
    // Same commit restated in short/full form: keep the longer SHA so ancestor checks stay stable.
    if (valid.mergeCommit && cur.mergeCommit && !newCommit && cur.mergeCommit.length > valid.mergeCommit.length) {
      valid.mergeCommit = cur.mergeCommit;
    }
    if (newCommit) {
      clearLiveState(cur);
      cur.firstMergedAt = valid.mergedAt ?? ts;
    }
    if (valid.status && CHANGE_STATUSES.includes(valid.status) && valid.status !== cur.status) {
      noteChange(cur, valid.status as ChangeKind, ts);
    }
    Object.assign(cur, valid);
    if (valid.status) cur.statusAt = ts;
    // A non-code change takes effect immediately: it is live from the line's ts. A direct commit
    // ('applied' + mergeCommit) of a live-required project waits for an explicit liveAt like a merged card;
    // without a mergedAt it ships at the first merged/applied line (restating the status keeps that time).
    if ((valid.status === 'applied' || valid.status === 'merged') && !cur.liveAt) {
      const liveRequired = inProjectSet(cur.project, liveRequiredProjects);
      if (liveRequired && (valid.status === 'merged' || cur.mergeCommit)) cur.firstMergedAt ||= ts;
      else if (valid.status === 'applied') cur.liveAt = valid.liveAt ?? ts;
    }
    if (cur.liveAt && cur.liveAt !== liveBefore) noteChange(cur, 'live', cur.liveAt);
    if (cur.behaviourVerifiedAt && cur.behaviourVerifiedAt !== verifiedBefore) noteChange(cur, 'verified', cur.behaviourVerifiedAt);
    if (reopens && valid.status === 'merged') cur.firstMergedAt = valid.mergedAt ?? ts;
    if (valid.mergedAt && !newCommit && (!cur.firstMergedAt || valid.mergedAt < cur.firstMergedAt)) {
      cur.firstMergedAt = valid.mergedAt;
    }
  }
  for (const d of byId.values()) if (inProjectSet(d.project, liveRequiredProjects)) d.liveRequired = true;
  return { decisions: [...byId.values()], actions: [...actionsById.values()], anomalies };
}

export async function readDecisions(objectiveDir: string): Promise<Decision[]> {
  return (await readLedger(objectiveDir)).decisions;
}

export async function appendDecisionLine(objectiveDir: string, line: DecisionLine): Promise<void> {
  await assertObjectiveRoot(objectiveDir);
  await appendFile(join(objectiveDir, LEDGER), JSON.stringify(line) + '\n', 'utf-8');
}

const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 10000;

/**
 * Run `fn` while holding an exclusive `decisions.jsonl.lock` so concurrent
 * processes can check, allocate ids and append atomically. A lock whose mtime
 * is older than 10 s is treated as stale and removed.
 */
export async function withLedgerLock<T>(objectiveDir: string, fn: () => Promise<T>): Promise<T> {
  await assertObjectiveRoot(objectiveDir);
  const lockPath = join(objectiveDir, `${LEDGER}.lock`);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    try {
      const st = await stat(lockPath);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
    } catch {
      continue; // lock vanished between open and stat; retry immediately
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${LOCK_TIMEOUT_MS} ms waiting for ledger lock ${lockPath}`);
    }
    await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

/** Time the change went live; live-required decisions have no merge fallback. */
export function liveSince(d: Decision): string | undefined {
  return d.liveRequired ? d.liveAt : d.liveAt ?? d.firstMergedAt;
}

/** Merged (code) or applied (non-code) decisions. */
const isShipped = (d: Decision): boolean => d.status === 'merged' || d.status === 'applied';

export interface AwaitingBehaviourOpts {
  /** Only decisions live strictly after this instant (ms). */
  liveAfterMs?: number;
  /** Only decisions live strictly before this instant (ms). */
  liveBeforeMs?: number;
  /** Require an explicit `liveAt`, ignoring the merge-time fallback liveSince gives decisions that do not require an explicit liveAt. */
  explicitLiveOnly?: boolean;
}

/** Shipped decisions that are live, have no verdict and no behaviour check; oldest live first, then id. */
export function awaitingBehaviourCheck(decisions: Decision[], opts: AwaitingBehaviourOpts = {}): Decision[] {
  const liveMs = (d: Decision): number => Date.parse((opts.explicitLiveOnly ? d.liveAt : liveSince(d)) ?? '');
  return decisions
    .filter((d) => {
      if (!isShipped(d) || d.verdict || d.behaviourVerifiedAt) return false;
      const ms = liveMs(d);
      if (!Number.isFinite(ms)) return false;
      return (opts.liveAfterMs === undefined || ms > opts.liveAfterMs) && (opts.liveBeforeMs === undefined || ms < opts.liveBeforeMs);
    })
    .sort((a, b) => liveMs(a) - liveMs(b) || compareIds(a.id, b.id));
}

/** Decisions still at status `candidate` (no verdict), optionally for one project; sorted by id. */
export function listCandidates(decisions: Decision[], opts: { project?: string } = {}): Decision[] {
  return decisions
    .filter((d) => d.status === 'candidate' && !d.verdict
      && (opts.project === undefined || (d.project ?? '').split('+').some((x) => x.trim() === opts.project)))
    .sort((a, b) => compareIds(a.id, b.id));
}

/** Decision statuses that close a gate naming the decision (candidate, accepted and tasked stay open). */
const GATE_CLOSED_STATUSES: readonly DecisionStatus[] = ['rejected', 'superseded', 'kept', 'iterate', 'reverted', 'applied', 'merged'];

export interface ClosedGateRef { id: string; state: string; at?: string }

/**
 * Closed items a candidate's reopen gate refers to: whole-word `A-n`/`D-n` ids in its title (title order,
 * deduped, never its own id), then actions linked to it by `decisionId` that are no longer open.
 */
export function closedGateRefs(d: Decision, decisions: Decision[], actions: ActionItem[]): ClosedGateRef[] {
  const ids = new Set((d.title ?? '').match(/(?<![\w-])[AD]-\d+(?![\w-])/g) ?? []);
  ids.delete(d.id);
  for (const a of actions) if (a.decisionId === d.id && a.status !== 'open') ids.add(a.id);
  const decisionsById = new Map(decisions.map((x) => [x.id, x]));
  const actionsById = new Map(actions.map((a) => [a.id, a]));
  const out: ClosedGateRef[] = [];
  for (const id of ids) {
    const act = actionsById.get(id);
    const dec = decisionsById.get(id);
    if (act) {
      if (act.status !== 'open') out.push({ id, state: act.status, ...(act.closedAt ? { at: dateOf(act.closedAt) } : {}) });
    } else if (dec) {
      if (dec.liveAt) out.push({ id, state: 'live', at: dateOf(dec.liveAt) });
      else if (GATE_CLOSED_STATUSES.includes(dec.status)) out.push({ id, state: dec.status, ...(dec.statusAt ? { at: dateOf(dec.statusAt) } : {}) });
    } else out.push({ id, state: 'not in ledger' });
  }
  return out;
}

function summarize(decisions: Decision[]): DecisionSummary {
  const s: DecisionSummary = {
    total: decisions.length, open: 0, rejected: 0, merged: 0, measured: 0,
    kept: 0, iterate: 0, reverted: 0,
  };
  for (const d of decisions) {
    if (!d.verdict && OPEN_STATUSES.includes(d.status)) s.open++;
    if (d.status === 'rejected') s.rejected++;
    if (d.firstMergedAt || d.status === 'merged') s.merged++;
    if (d.verdict) { s.measured++; s[d.verdict]++; }
  }
  return s;
}

export async function summarizeDecisions(objectiveDir: string): Promise<DecisionSummary> {
  return summarize(await readDecisions(objectiveDir));
}

export function metricText(m?: DecisionMetric): string {
  if (!m?.name) return '-';
  const parts = [m.name];
  if (m.baseline !== undefined) parts.push(`baseline ${m.baseline}`);
  if (m.target !== undefined) parts.push(`target ${m.target}`);
  return parts.join(' ');
}

/** Curator `## Decisions` section, or '' when there is no ledger content. */
export async function renderDecisionsSection(objectiveDir: string, now: Date = new Date()): Promise<string> {
  const decisions = await readDecisions(objectiveDir);
  if (decisions.length === 0) return '';

  const open = decisions
    .filter((d) => !d.verdict && OPEN_STATUSES.includes(d.status))
    .slice(0, 10);
  const cutoff = now.getTime() - 30 * DAY_MS;
  const rejected = decisions
    .filter((d) => d.status === 'rejected' && Date.parse(d.statusAt) >= cutoff)
    .sort((a, b) => Date.parse(b.statusAt) - Date.parse(a.statusAt))
    .slice(0, 5);

  const lines = ['## Decisions', '', 'Open (do not re-propose):'];
  lines.push(...(open.length ? open.map((d) => `- ${d.id} — ${d.title ?? ''} — ${d.status} — ${metricText(d.metric)}`) : ['- none']));
  lines.push('', 'Recently rejected (last 30 days, do not re-propose):');
  lines.push(...(rejected.length ? rejected.map(rejectedLine) : ['- none']));
  return lines.join('\n');
}

/**
 * Link a task result to decisions listing the task in `taskIds`. Best effort:
 * never throws.
 */
export async function linkTaskResultToDecisions(
  objectiveDir: string,
  result: { taskId: string; result: 'merged' | 'completed' | 'failed'; mergeCommit: string | null; reviewScore: number | null },
  ts: string,
  onError?: (err: unknown) => void,
  /** Latest result per task id (including this result), used to tell whether all of a decision's tasks are resolved. */
  latestByTask?: ReadonlyMap<string, { result: 'merged' | 'completed' | 'failed'; mergeCommit: string | null; ts?: string }>,
): Promise<void> {
  try {
    const linked = (await readDecisions(objectiveDir)).filter((d) => d.taskIds?.includes(result.taskId));
    for (const d of linked) {
      if (result.result === 'failed') {
        await appendDecisionLine(objectiveDir, { kind: 'update', ts, id: d.id, lastFailureAt: ts });
        continue;
      }
      if (d.verdict) continue;
      if (d.status === 'rejected' || d.status === 'superseded') {
        // The merge is ground truth: a card restored or merged after the decision was closed still shipped code,
        // so record it (else open.md hides it and no behaviour check is ever due; D-602, 2026-10-23).
        if (result.result === 'merged' && result.mergeCommit && !d.mergeCommit) {
          await appendDecisionLine(objectiveDir, {
            kind: 'update', ts, id: d.id, status: 'merged', mergedAt: ts, mergeCommit: result.mergeCommit,
            reviewScore: result.reviewScore,
            rationale: `${result.taskId} merged ${result.mergeCommit} after the decision was ${d.status}`,
          });
        }
        continue;
      }
      const ids = d.taskIds ?? [result.taskId];
      const latestOf = (id: string) =>
        id === result.taskId ? { result: result.result, mergeCommit: result.mergeCommit, ts } : latestByTask?.get(id);
      const done = (id: string) => {
        const r = latestOf(id)?.result;
        return r === 'merged' || r === 'completed';
      };
      // A failed task is superseded by any later-listed task that merged (retry appended via `--task`).
      const unresolved = ids.filter((id, i) => !done(id) && !(latestOf(id)?.result === 'failed' && ids.slice(i + 1).some(done)));
      // Merge commit of the task that merged last (this result wins ties).
      let lastCommit: string | null = null;
      let lastTs = '';
      for (const id of ids) {
        const r = latestOf(id);
        if (r?.result === 'merged' && r.mergeCommit && (r.ts ?? '') >= lastTs) {
          lastCommit = r.mergeCommit;
          lastTs = r.ts ?? '';
        }
      }
      if (!lastCommit) continue;
      if (d.status === 'merged') {
        if (result.mergeCommit && !sameCommit(d.mergeCommit ?? '', result.mergeCommit)) {
          await appendDecisionLine(objectiveDir, { kind: 'update', ts, id: d.id, mergeCommit: result.mergeCommit, mergedAt: ts });
        }
      } else if (unresolved.length) {
        if (!result.mergeCommit) continue;
        await appendDecisionLine(objectiveDir, {
          kind: 'update', ts, id: d.id,
          rationale: `partial merge: ${result.taskId} merged ${result.mergeCommit}; waiting for ${unresolved.join(', ')}`,
        });
      } else {
        await appendDecisionLine(objectiveDir, {
          kind: 'update', ts, id: d.id, status: 'merged', mergedAt: ts,
          mergeCommit: lastCommit, reviewScore: result.reviewScore,
        });
      }
    }
  } catch (err) {
    onError?.(err);
  }
}

// ── Open view (decisions/open.md) ─────────────────────────────────────────

const OPEN_VIEW_CAP = 15;
const REJECTED_CAP = 20;

function rejectedLine(d: Decision): string {
  return `- ${d.id} — ${d.title ?? ''} — ${d.rationale ?? ''}${d.reopen ? ` — reopen: ${d.reopen}` : ''}`;
}
const SHIPPED_CAP = 12;
const SHIPPED_TITLE_MAX = 70;

function section(title: string, lines: string[], cap = OPEN_VIEW_CAP): string[] {
  const out = [`## ${title}`, ''];
  if (lines.length === 0) return [...out, '- none', ''];
  out.push(...lines.slice(0, cap));
  if (lines.length > cap) out.push(`- +${lines.length - cap} more`);
  return [...out, ''];
}

interface ActionCtx { byId: Map<string, Decision>; byTask: Map<string, Decision>; nowMs: number }

const dateOf = (iso: string) => iso.slice(0, 10);
const isMine = (a: ActionItem) => a.waitingOn === 'agent' || a.waitingOn === 'brain';

interface ActionRef { text: string; settled: boolean; decision?: Decision }

/** An action is stale when a referenced decision changed state more than this long after it was written. */
const STALE_GRACE_MS = 60_000;

/** Decisions whose id the action text names (exact boundary, any ledger id), in order of appearance. */
function namedDecisions(a: ActionItem, ctx: ActionCtx): Decision[] {
  const named: { d: Decision; pos: number }[] = [];
  for (const [id, d] of ctx.byId) {
    if (!a.text.includes(id)) continue;
    const pos = idPosition(a.text, id);
    if (pos >= 0) named.push({ d, pos });
  }
  return named
    .sort((x, y) => x.pos - y.pos || compareIds(x.d.id, y.d.id))
    .map(({ d }) => d);
}

/** Status of the decisions an action refers to (`named`, then those owning its linked tasks). */
function collectRefs(a: ActionItem, ctx: ActionCtx, named: Decision[]): ActionRef[] {
  const refs: ActionRef[] = [];
  const seen = new Set<string>();
  const add = (d: Decision) => {
    if (seen.has(d.id)) return;
    seen.add(d.id);
    if (d.liveAt) refs.push({ text: `${d.id} live ${dateOf(d.liveAt)}`, settled: true, decision: d });
    else if (d.firstMergedAt) refs.push({ text: `${d.id} merged ${dateOf(d.firstMergedAt)}`, settled: true, decision: d });
    else refs.push({ text: `${d.id} ${d.status}`, settled: false, decision: d });
  };
  named.forEach(add);
  for (const t of a.taskIds ?? []) {
    const d = ctx.byTask.get(t);
    if (d) add(d);
    else refs.push({ text: `${t.split('-').pop()} no decision`, settled: false });
  }
  return refs;
}

/** `D-n` ids only: the refs resolution that actions without a stale flag keep. */
function legacyNamed(a: ActionItem, ctx: ActionCtx): Decision[] {
  const out: Decision[] = [];
  for (const id of new Set(a.text.match(/\bD-\d+\b/g) ?? [])) {
    const d = ctx.byId.get(id);
    if (d && namesId(a.text, id)) out.push(d);
  }
  return out;
}

/**
 * `stale? <id> <kind> <date>` entries for decisions the action names (any ledger id) or links
 * through its tasks, when they changed after the action was written. Waiting-on-user actions
 * and actions without a parsable createdAt are never flagged.
 */
function staleEntries(a: ActionItem, ctx: ActionCtx): string[] {
  const createdMs = Date.parse(a.createdAt);
  if (a.waitingOn === 'user' || !Number.isFinite(createdMs)) return [];
  const out: string[] = [];
  for (const r of collectRefs(a, ctx, namedDecisions(a, ctx))) {
    const ch = r.decision?.lastChange;
    const ms = ch ? Date.parse(ch.at) : NaN;
    if (r.decision && ch && ms > createdMs + STALE_GRACE_MS) {
      out.push(`stale? ${r.decision.id} ${ch.kind} ${new Date(ms).toISOString().slice(0, 10)}`);
    }
  }
  return out;
}

/** `D-n` ids and linked tasks only; the set the ready-first order has always used. */
const legacyRefs = (a: ActionItem, ctx: ActionCtx): ActionRef[] => collectRefs(a, ctx, legacyNamed(a, ctx));

function actionLine(a: ActionItem, ctx: ActionCtx): string {
  // A waiting-on-user action leads with the single step the user must take; the rest of the
  // line (context) follows so the dashboard can answer "what do I need to do?" at a glance.
  const head = a.waitingOn === 'user' && a.ask ? `- ${a.id} — You: ${a.ask} — ${a.text}` : `- ${a.id} — ${a.text}`;
  const parts = [head];
  if (a.due) parts.push(`due ${a.due}`);
  if (isMine(a)) parts.push('mine');
  else if (a.waitingOn && a.waitingOn !== 'user') parts.push(`waiting on ${a.waitingOn}`);
  if (a.taskIds?.length) parts.push(`tasks ${a.taskIds.join(', ')}`);
  const group: string[] = [];
  const createdMs = Date.parse(a.createdAt);
  if (Number.isFinite(createdMs)) group.push(`open ${Math.max(0, Math.floor((ctx.nowMs - createdMs) / DAY_MS))}d`);
  // Facts-only status of decisions named in the text and decisions owning linked tasks. To keep the
  // view byte-identical for everything else, only an action carrying a stale flag gets the full
  // named-id resolution (any ledger id); user-waiting and unflagged actions keep `D-n` ids only.
  const stale = staleEntries(a, ctx);
  const refs = stale.length ? collectRefs(a, ctx, namedDecisions(a, ctx)) : legacyRefs(a, ctx);
  if (refs.length) group.push(`refs ${refs.map((r) => r.text).join(', ')}`);
  group.push(...stale);
  if (group.length) parts.push(`[${group.join(' · ')}]`);
  return parts.join(' — ');
}

function actionCtx(decisions: Decision[], nowMs: number): ActionCtx {
  const ctx: ActionCtx = { byId: new Map(decisions.map((d) => [d.id, d])), byTask: new Map(), nowMs };
  for (const d of decisions) for (const t of d.taskIds ?? []) if (!ctx.byTask.has(t)) ctx.byTask.set(t, d);
  return ctx;
}

const dueKey = (a: ActionItem) => a.due ?? '\uffff';
const byDueThenId = (a: ActionItem, b: ActionItem) =>
  dueKey(a).localeCompare(dueKey(b)) || a.createdAt.localeCompare(b.createdAt) || compareIds(a.id, b.id);

/**
 * Decisions an open action already holds, mapped to that action: the action names them in its text
 * (open-view resolution), carries their `decisionId`, or links a task they own. An action whose
 * `due` is missing parks until further notice; one whose `due` has passed (or does not parse)
 * parks nothing. When several actions park a decision the first in open-view order wins.
 * The map's insertion order follows the action order.
 */
export function parkedBy(decisions: Decision[], actions: ActionItem[], nowMs: number): Map<string, ActionItem> {
  const ctx = actionCtx(decisions, nowMs);
  const parked = new Map<string, ActionItem>();
  for (const a of actions.filter((x) => x.status === 'open').sort(byDueThenId)) {
    if (a.due !== undefined && !(Date.parse(a.due) > nowMs)) continue;
    const held = collectRefs(a, ctx, namedDecisions(a, ctx)).flatMap((r) => (r.decision ? [r.decision.id] : []));
    const own = a.decisionId !== undefined ? ctx.byId.get(a.decisionId) : undefined;
    if (own) held.push(own.id);
    for (const id of held) if (!parked.has(id)) parked.set(id, a);
  }
  return parked;
}

export function anomalyLine(a: LedgerAnomaly): string {
  return `- ${a.id} — line ${a.line} — ${a.reason}`;
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Index of the first whole-id occurrence of `id` in `text` (not part of a longer id), or -1. */
function idPosition(text: string, id: string): number {
  return new RegExp(`(^|[^\\w-])${escapeRegExp(id)}($|[^\\w-])`).exec(text)?.index ?? -1;
}

function namesId(text: string | undefined, id: string): boolean {
  return !!text && idPosition(text, id) >= 0;
}

/** iterate/reverted decisions with no follow-up action or later decision naming them. */
function verdictFollowUps(decisions: Decision[], actions: ActionItem[]): string[] {
  return decisions
    .filter((d) => (d.verdict === 'iterate' || d.verdict === 'reverted') && !(
      actions.some((a) => a.decisionId === d.id && a.createdAt > d.statusAt) ||
      decisions.some((o) => o.id !== d.id && o.statusAt > d.statusAt && namesId(o.rationale, d.id))
    ))
    .sort((a, b) => compareIds(a.id, b.id))
    .map((d) => `- ${d.id} — ${d.title ?? ''} — ${d.verdict}${d.verdictNote ? ` — ${d.verdictNote}` : ''}`);
}

export const WATCH_TAIL_BYTES = 32 * 1024 * 1024;

/** Last `capBytes` of a file as whole lines (a leading partial line is dropped). */
export async function readWatchTail(file: string, capBytes: number): Promise<string[]> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    // Read one byte before the window so a window starting exactly on a line start keeps that line.
    const start = Math.max(0, size - capBytes);
    const from = start > 0 ? start - 1 : 0;
    const buf = Buffer.alloc(size - from);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, from + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    let slice = buf.subarray(0, got);
    if (start > 0) {
      const nl = slice.indexOf(0x0a);
      slice = nl < 0 ? slice.subarray(slice.length) : slice.subarray(nl + 1);
    }
    return slice.toString('utf-8').split('\n');
  } finally {
    await fh.close();
  }
}

export interface OpenViewOptions {
  /** Max trailing bytes read per watched file. */
  watchTailBytes?: number;
  /** File reader for watches (injectable for tests); defaults to {@link readWatchTail}. */
  readWatchLines?: (file: string, capBytes: number) => Promise<string[]>;
}

/** Time of a JSON log line in ms, or NaN for plain-text lines and lines without a parseable `time`. */
function lineTimeMs(line: string): number {
  let time: unknown;
  if (line.startsWith('{')) {
    try { time = (JSON.parse(line) as Record<string, unknown> | null)?.['time']; } catch { /* non-JSON line */ }
  }
  // board.log (pino) writes ISO strings; epoch numbers are also accepted.
  return typeof time === 'number' ? time : typeof time === 'string' ? Date.parse(time) : NaN;
}

/** Time of the oldest line with a parseable `time`, or NaN. */
function firstLineTimeMs(lines: string[]): number {
  for (const line of lines) {
    const ms = lineTimeMs(line);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

function countWatchHits(lines: string[], text: string, sinceMs: number): number {
  let n = 0;
  for (const line of lines) {
    if (!line.includes(text)) continue;
    const ms = lineTimeMs(line);
    if (Number.isFinite(ms) && !(ms > sinceMs)) continue;
    n++;
  }
  return n;
}

/** Reads each watched file at most once per render. */
function cachedTailReader(opts: OpenViewOptions): (file: string) => Promise<string[]> {
  const read = opts.readWatchLines ?? readWatchTail;
  const cap = opts.watchTailBytes ?? WATCH_TAIL_BYTES;
  const reads = new Map<string, Promise<string[]>>();
  return (file) => {
    let p = reads.get(file);
    if (!p) { p = read(file, cap); reads.set(file, p); }
    return p;
  };
}

const errReason = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err));

/** One line per open action with watches: per-pair hit counts since the action was created. */
async function watchedActionLines(actions: ActionItem[], readTail: (file: string) => Promise<string[]>): Promise<string[]> {
  const out: string[] = [];
  for (const a of actions.filter((x) => x.watches).sort((x, y) => compareIds(x.id, y.id))) {
    const parsedSince = Date.parse(a.createdAt);
    const sinceMs = Number.isFinite(parsedSince) ? parsedSince : -Infinity;
    let total = 0;
    let anyUnknown = false;
    const pairs: string[] = [];
    for (const { file, text } of a.watches ?? []) {
      const head = `"${text.slice(0, WATCH_TEXT_SHOWN)}" in ${basename(file)}: `;
      try {
        const lines = await readTail(file);
        const hits = countWatchHits(lines, text, sinceMs);
        total += hits;
        // The tail may start after the action was created (rotated away): say where the log begins.
        const first = firstLineTimeMs(lines);
        const gap = Number.isFinite(first) && first > sinceMs ? ` (log from ${new Date(first).toISOString().slice(0, 10)})` : '';
        pairs.push(`${head}${hits}${gap}`);
      } catch (err) {
        anyUnknown = true;
        pairs.push(`${head}unknown (${errReason(err)})`);
      }
    }
    const totalText = total === 0 && anyUnknown ? 'unknown' : `${total} hits since ${dateOf(a.createdAt) || 'start'}`;
    out.push(`- ${a.id} — ${pairs.join(', ')} — ${totalText}${total > 0 ? ' — FIRED: check now' : ''}`);
  }
  return out;
}

async function watchLines(decisions: Decision[], readTail: (file: string) => Promise<string[]>): Promise<string[]> {
  const out: string[] = [];
  const watched = decisions
    .filter((d) => d.status === 'rejected' && d.watch)
    .sort((a, b) => compareIds(a.id, b.id));
  for (const d of watched) {
    const { file, text } = d.watch as { file: string; text: string };
    const head = `- ${d.id} — "${text}" in ${basename(file)} — `;
    try {
      const hits = countWatchHits(await readTail(file), text, Date.parse(d.statusAt));
      out.push(`${head}${hits} hits since ${dateOf(d.statusAt)}${hits > 0 ? ' — FIRED: re-evaluate' : ''}`);
    } catch (err) {
      out.push(`${head}unknown (${errReason(err)})`);
    }
  }
  return out;
}

/** Accepted decisions without a task older than this leave In flight (see renderOpenView). */
const STALE_ACCEPTED_MS = DAY_MS;

/** Deterministic markdown view of everything still open in the ledger. */
export async function renderOpenView(objectiveDir: string, now: Date = new Date(), opts: OpenViewOptions = {}): Promise<string> {
  const { decisions, actions, anomalies } = await readLedger(objectiveDir);
  const nowMs = now.getTime();
  const openActions = actions.filter((a) => a.status === 'open').sort(byDueThenId);
  const waiting = openActions.filter((a) => a.waitingOn === 'user');
  const ctx = actionCtx(decisions, nowMs);
  const ready = (a: ActionItem) => {
    if (!isMine(a)) return false;
    const refs = legacyRefs(a, ctx);
    return refs.length > 0 && refs.every((r) => r.settled);
  };
  const rest = openActions.filter((a) => a.waitingOn !== 'user');
  const staleIds = new Set(rest.filter((a) => staleEntries(a, ctx).length > 0).map((a) => a.id));
  const stale = (a: ActionItem) => staleIds.has(a.id);
  // Flagged actions lead; each group keeps the ready-first order.
  const ordered = [...rest.filter(ready), ...rest.filter((a) => !ready(a))];
  const others = [...ordered.filter(stale), ...ordered.filter((a) => !stale(a))];
  const open = decisions
    .filter((d) => !d.verdict && (d.status === 'accepted' || d.status === 'tasked'))
    .sort((a, b) => compareIds(a.id, b.id));
  // Accepted with no task for >24h = applied practice or direct commit never closed. Kept out of
  // In flight: that section seeds the cron recall query, and a stale bullet pins it for days
  // (D-240, D-469, D-513: each found and closed by hand).
  const isStale = (d: Decision) =>
    d.status === 'accepted' && !d.taskIds?.length && Date.parse(d.statusAt) + STALE_ACCEPTED_MS <= nowMs;
  const flightLine = (d: Decision) =>
    `- ${d.id} — ${d.title ?? ''} — ${d.status}${d.taskIds?.length ? ` — tasks ${d.taskIds.join(', ')}` : ''}`;
  const inFlight = open.filter((d) => !isStale(d)).map(flightLine);
  const staleAccepted = open.filter(isStale).map(flightLine);
  const awaitingDeploy = decisions
    .filter((d) => isShipped(d) && !d.verdict && d.liveRequired && !d.liveAt && d.firstMergedAt
      && Date.parse(d.firstMergedAt) + AWAITING_DEPLOY_AFTER_MS <= nowMs)
    .map((d) => d.id)
    .sort(compareIds);
  const cappedIdLine = (ids: string[]): string[] =>
    ids.length
      ? [`- ${ids.slice(0, OPEN_VIEW_CAP).join(', ')}${ids.length > OPEN_VIEW_CAP ? ` (+${ids.length - OPEN_VIEW_CAP} more)` : ''}`]
      : [];
  const awaitingLines = cappedIdLine(awaitingDeploy);
  const unverified = awaitingBehaviourCheck(decisions, { liveAfterMs: nowMs - 2 * DAY_MS, explicitLiveOnly: true }).map((d) => d.id);
  const unverifiedLines = cappedIdLine(unverified);
  const testsOnly = decisions.filter((d) => isShipped(d) && !d.verdict && d.behaviourVerifiedLevel === 'tests').length;
  const testsOnlyLines = testsOnly ? [`- verified at tests level only: ${testsOnly} (brain-decision list --verified-level tests)`] : [];
  const cutoff = nowMs - 14 * DAY_MS;
  const rejected = decisions
    .filter((d) => d.status === 'rejected' && Date.parse(d.statusAt) >= cutoff)
    .sort((a, b) => Date.parse(b.statusAt) - Date.parse(a.statusAt) || a.id.localeCompare(b.id))
    .map(rejectedLine);
  const readTail = cachedTailReader(opts);
  const watches = await watchLines(decisions, readTail);
  const watchedActions = await watchedActionLines(openActions, readTail);

  const shipped = decisions
    .map((d) => ({ d, ms: Date.parse(d.firstMergedAt ?? d.mergedAt ?? '') }))
    .filter(({ ms }) => Number.isFinite(ms) && ms > nowMs - DAY_MS && ms <= nowMs)
    .sort((a, b) => b.ms - a.ms || compareIds(a.d.id, b.d.id))
    .map(({ d, ms }) => {
      const title = (d.title ?? '').slice(0, SHIPPED_TITLE_MAX);
      return `- ${d.id} — ${title} — ${d.project ?? ''} — merged ${new Date(ms).toISOString().slice(11, 16)}Z${d.liveAt ? ' — live' : ''}`;
    });
  const integrityLines = anomalies.length
    ? [`- ${anomalies.length} anomalies (oldest line ${Math.min(...anomalies.map((a) => a.line))}); run brain-decision lint`]
    : [];

  return [
    '# Open items', '',
    ...section('In flight', inFlight),
    ...(staleAccepted.length
      ? section('Stale accepted (no task, >24h: close with update --status applied|rejected)', staleAccepted, Infinity)
      : []),
    ...section('Shipped (24h)', shipped, SHIPPED_CAP),
    ...section('Awaiting deploy (merged, not live)', awaitingLines),
    ...section('Live, behaviour not verified (48h)', [...unverifiedLines, ...testsOnlyLines]),
    ...(watchedActions.length ? section('Watched actions', watchedActions, Infinity) : []),
    ...section('Waiting on user', waiting.map((a) => actionLine(a, ctx)), Infinity),
    ...section('Open actions', others.map((a) => actionLine(a, ctx)), Infinity),
    ...section('Verdict follow-up', verdictFollowUps(decisions, actions)),
    ...section('Reopen watches', watches, Infinity),
    ...section('Recently rejected (14d)', rejected, REJECTED_CAP),
    ...(anomalies.length ? section('Ledger integrity', integrityLines) : []),
  ].join('\n').trimEnd() + '\n';
}

/** Atomically write `<objectiveDir>/decisions/open.md`; returns the rendered content. Throws on failure. */
export async function writeOpenView(objectiveDir: string, now: Date = new Date()): Promise<string> {
  const content = await renderOpenView(objectiveDir, now);
  const dir = join(objectiveDir, 'decisions');
  const target = join(dir, 'open.md');
  const tmp = uniqueTmpPath(target);
  await assertObjectiveRoot(objectiveDir);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, content, 'utf-8');
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return content;
}
