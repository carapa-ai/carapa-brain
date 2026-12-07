import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  ACTION_WATCHES_MAX, BEHAVIOUR_VERIFIED_LEVELS, WATCH_TEXT_MAX, anomalyLine, appendDecisionLine, awaitingBehaviourCheck, closedGateRefs, compareIds, escapeRegExp, listCandidates, liveSince, metricText, parkedBy, readLedger, renderOpenView, withLedgerLock, writeOpenView,
  type ActionItem, type BehaviourVerifiedLevel, type Decision, type DecisionLine, type DecisionStatus, type LogWatch,
} from './decisions.js';

/** `brain-decision` CLI core. Pure in/out so tests can run it in-process. */

export interface CliResult { code: number; stdout: string; stderr: string }

const ADD_STATUSES = ['candidate', 'accepted', 'tasked', 'rejected'];
const UPDATE_STATUSES = [...ADD_STATUSES, 'merged', 'applied', 'superseded'];
const VERDICTS = ['kept', 'iterate', 'reverted'];
/** Max length of the `--ask` text (one imperative step for the user). */
export const ASK_MAX = 200;

class UsageError extends Error {}

interface Parsed { positional: string[]; flags: Map<string, string[]>; bools: Set<string> }

const BOOL_FLAGS = new Set(['write', 'force', 'replace-tasks', 'json', 'all']);

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--help' || a === '-h') { bools.add('help'); continue; }
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const name = a.slice(2);
    if (BOOL_FLAGS.has(name)) { bools.add(name); continue; }
    const v = argv[++i];
    if (v === undefined) throw new UsageError(`Missing value for --${name}`);
    flags.set(name, [...(flags.get(name) ?? []), v]);
  }
  return { positional, flags, bools };
}

export function usage(): string {
  return [
    'Usage: brain-decision [--dir DIR] <command>',
    '  add <id> | --auto-id <prefix> --project P --title T --hypothesis H --metric-name N [--baseline B] [--target X]',
    '           [--task id]... [--status candidate|accepted|tasked|rejected] [--rationale R]',
    '  reject <id> --reason R --reopen C [--project P --title T] [--watch-file F --watch-text S]  (project/title required only when <id> is new; no metric needed)',
    '  update <id> (--task appends to existing tasks; --replace-tasks overwrites them) [--status S (adds also: merged|applied|superseded)] [--task id]... [--replace-tasks] [--rationale R] [--title T] [--merged-at ISO --merge-commit SHA --review-score N]',
    '  verdict <id> kept|iterate|reverted [--measured TEXT] [--note TEXT] [--force]  (only merged/applied and live, no prior verdict; --force needs --note)',
    '  verified <id> --note TEXT [--at ISO] [--force] [--level tests|live]  (merged/applied and live; records the post-go-live check; --level default live)',
    '  live <id>... [--at ISO] | live --project P --merged-before ISO [--at ISO]',
    '  action add "<text>" [--due ISO] [--waiting-on user] [--ask "<what the user does>"] [--task id] [--decision id]',
    '                 (--waiting-on user requires --ask: one imperative step, 1..200 chars)',
    '                 [--watch-file F --watch-text S]... (1-4 pairs by position, OR; F absolute existing file, S 1..200 chars without " or \\;',
    '                 literal substring of the log tail; JSON lines count only if time > action creation, plain-text lines always count;',
    '                 open view "Watched actions" shows hits per pair and FIRED: check now)',
    '  action done <A-id> | action drop <A-id>',
    '  open [--write]',
    '  due [--live-before ISO] [--project P] [--exclude-title REGEX] [--limit N] [--all]  (live, no verdict, not behaviour-verified; default cutoff now-48h, limit 50; decisions named by an open action not yet due fold into parked-under lines, --all lists them)',
    '  candidates [--project P] [--json]  (decisions still at status candidate; text: ID — title — project — metric[ — gate refs closed: A-n done DATE, D-n kept DATE]; none / [] when empty; --json adds closedRefs)',
    '  show <id>... [--json]  (folded decision state as readLedger sees it; unknown ids reported, exit 1 if any unknown)',
    '  list [--status S]... [--project P] [--verified-level tests|live] [--limit N] [--json]  (decisions sorted by id; default limit 50)',
    '  lint',
  ].join('\n');
}

function checkFlags(p: Parsed, allowed: string[], maxPositional: number, allowWrite = false, allowForce = false): void {
  if (p.bools.has('force') && !allowForce) throw new UsageError('Unknown flag --force');
  if (p.bools.has('replace-tasks') && !allowed.includes('replace-tasks')) throw new UsageError('Unknown flag --replace-tasks');
  if (p.bools.has('json') && !allowed.includes('json')) throw new UsageError('Unknown flag --json');
  if (p.bools.has('all') && !allowed.includes('all')) throw new UsageError('Unknown flag --all');
  if (p.bools.has('write') && !allowWrite) throw new UsageError('Unknown flag --write');
  if (p.positional.length > maxPositional) {
    throw new UsageError(`Unexpected argument '${p.positional[maxPositional]}'`);
  }
  for (const k of p.flags.keys()) {
    if (k !== 'dir' && !allowed.includes(k)) throw new UsageError(`Unknown flag --${k}`);
  }
}

const one = (p: Parsed, k: string): string | undefined => p.flags.get(k)?.at(-1);
function required(p: Parsed, k: string): string {
  const v = one(p, k);
  if (!v) throw new UsageError(`Missing required --${k}`);
  return v;
}
function oneOf(v: string, allowed: string[], what: string): string {
  if (!allowed.includes(v)) throw new UsageError(`Invalid ${what} '${v}' (expected ${allowed.join('|')})`);
  return v;
}
function isoDate(v: string, what: string): string {
  if (!Number.isFinite(Date.parse(v))) throw new UsageError(`Invalid ${what} '${v}' (expected ISO date)`);
  return v;
}
const numOrStr = (v: string): string | number => (v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
/** Shared by `reject` and `action add`: an absolute, existing regular file and 1..WATCH_TEXT_MAX chars of text. */
function checkWatch(file: string, text: string): LogWatch {
  if (!isAbsolute(file)) throw new UsageError(`--watch-file must be an absolute path: '${file}'`);
  if (!text || text.length > WATCH_TEXT_MAX) throw new UsageError(`--watch-text must be 1-${WATCH_TEXT_MAX} chars`);
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
  } catch {
    throw new UsageError(`--watch-file does not exist: '${file}'`);
  }
  return { file, text };
}

/** `action add` watches: --watch-file/--watch-text pairs by position (1..ACTION_WATCHES_MAX). */
function actionWatches(p: Parsed): LogWatch[] {
  const files = p.flags.get('watch-file') ?? [];
  const texts = p.flags.get('watch-text') ?? [];
  if (files.length !== texts.length) {
    throw new UsageError(`--watch-file and --watch-text must be given the same number of times (got ${files.length} and ${texts.length})`);
  }
  if (files.length > ACTION_WATCHES_MAX) {
    throw new UsageError(`At most ${ACTION_WATCHES_MAX} --watch-file/--watch-text pairs allowed (got ${files.length})`);
  }
  return files.map((file, i) => {
    const text = texts[i] as string;
    if (/["\\]/.test(text)) {
      throw new UsageError(`--watch-text must not contain '"' or '\\': JSON log lines escape them, so the raw line would never match: '${text}'`);
    }
    return checkWatch(file, text);
  });
}

function posId(p: Parsed, idx: number, what = 'id'): string {
  const v = p.positional[idx];
  if (!v) throw new UsageError(`Missing ${what}`);
  return v;
}

export async function runDecisionCli(argv: string[], cwd: string, now: Date = new Date()): Promise<CliResult> {
  try {
    const p = parseArgs(argv);
    if (p.bools.has('help')) return { code: 0, stdout: `${usage()}\n`, stderr: '' };
    const dir = resolve(cwd, one(p, 'dir') ?? '.');
    const ts = now.toISOString();
    const [cmd, ...rest] = p.positional;
    const sub: Parsed = { ...p, positional: rest };
    const tasks = p.flags.get('task');

    switch (cmd) {
      case 'add': {
        checkFlags(sub, ['auto-id', 'project', 'title', 'hypothesis', 'metric-name', 'baseline', 'target', 'task', 'status', 'rationale'], 1);
        const rawAutoPrefix = one(p, 'auto-id');
        if ((sub.positional.length > 0) === (rawAutoPrefix !== undefined)) {
          throw new UsageError('Provide exactly one of <id> or --auto-id <prefix>');
        }
        const autoPrefix = rawAutoPrefix?.replace(/-+$/, '');
        if (autoPrefix !== undefined && !autoPrefix) throw new UsageError('Empty --auto-id prefix');
        const status = oneOf(one(p, 'status') ?? 'candidate', ADD_STATUSES, 'status') as DecisionStatus;
        const baseline = one(p, 'baseline');
        const target = one(p, 'target');
        const build = (id: string): DecisionLine => ({
          kind: 'decision', ts, id,
          project: required(p, 'project'), title: required(p, 'title'), hypothesis: required(p, 'hypothesis'),
          evidence: '',
          metric: {
            name: required(p, 'metric-name'),
            ...(baseline !== undefined ? { baseline: numOrStr(baseline) } : {}),
            ...(target !== undefined ? { target: numOrStr(target) } : {}),
          },
          status,
          ...(tasks ? { taskIds: tasks } : {}),
          ...(one(p, 'rationale') ? { rationale: one(p, 'rationale') } : {}),
        });
        build(''); // validate required flags before taking the lock
        const id = await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          let newId: string;
          if (autoPrefix !== undefined) {
            const re = new RegExp(`^${escapeRegExp(autoPrefix)}-(\\d+)$`);
            const max = decisions.reduce((m, d) => Math.max(m, Number(re.exec(d.id)?.[1] ?? 0)), 0);
            newId = `${autoPrefix}-${max + 1}`;
          } else {
            newId = posId(sub, 0);
            const existing = decisions.find((d) => d.id === newId);
            if (existing) {
              throw new UsageError(`Decision ${newId} already exists (title: ${existing.title}); use update, or add --auto-id <prefix>`);
            }
          }
          await appendDecisionLine(dir, build(newId));
          return newId;
        });
        return ok(`Added decision ${id}`);
      }
      case 'reject': {
        checkFlags(sub, ['reason', 'reopen', 'project', 'title', 'watch-file', 'watch-text'], 1);
        const id = posId(sub, 0);
        const reason = required(p, 'reason');
        const reopen = required(p, 'reopen');
        const watchFile = one(p, 'watch-file');
        const watchText = one(p, 'watch-text');
        if ((watchFile === undefined) !== (watchText === undefined)) {
          throw new UsageError('--watch-file and --watch-text must be given together');
        }
        let watchField: { watch: { file: string; text: string } } | undefined;
        if (watchFile !== undefined && watchText !== undefined) {
          watchField = { watch: checkWatch(watchFile, watchText) };
        }
        await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          if (decisions.some((d) => d.id === id)) {
            await appendDecisionLine(dir, { kind: 'update', ts, id, status: 'rejected', rationale: reason, reopen, ...watchField });
            return;
          }
          await appendDecisionLine(dir, {
            kind: 'decision', ts, id, project: required(p, 'project'), title: required(p, 'title'),
            hypothesis: '', evidence: '', metric: { name: 'n/a' }, status: 'rejected', rationale: reason, reopen, ...watchField,
          });
        });
        return ok(`Rejected decision ${id}`);
      }
      case 'update': {
        checkFlags(sub, ['status', 'task', 'replace-tasks', 'rationale', 'title', 'merged-at', 'merge-commit', 'review-score'], 1);
        const id = posId(sub, 0);
        const title = p.flags.has('title') ? required(sub, 'title') : undefined;
        const st = one(p, 'status');
        const score = one(p, 'review-score');
        if (score !== undefined && !Number.isFinite(Number(score))) throw new UsageError(`Invalid review-score '${score}'`);
        const mergedAtFlag = one(p, 'merged-at');
        const defaultsMergedAt = st === 'merged' && !mergedAtFlag;
        const mergedAt = defaultsMergedAt ? ts : mergedAtFlag;
        const replace = p.bools.has('replace-tasks');
        if (replace && !tasks) throw new UsageError('--replace-tasks requires --task');
        const mergeCommitFlag = one(p, 'merge-commit');
        if (mergeCommitFlag !== undefined && !/^[0-9a-f]{7,40}$/i.test(mergeCommitFlag)) {
          throw new UsageError(`Invalid merge-commit '${mergeCommitFlag}' (expected 7-40 hex chars)`);
        }
        const build = (taskIds: string[] | undefined): DecisionLine => ({
          kind: 'update', ts, id,
          ...(st ? { status: oneOf(st, UPDATE_STATUSES, 'status') as DecisionStatus } : {}),
          ...(taskIds ? { taskIds } : {}),
          ...(one(p, 'rationale') !== undefined ? { rationale: one(p, 'rationale') } : {}),
          ...(title ? { title } : {}),
          ...(mergedAt ? { mergedAt: isoDate(mergedAt, 'merged-at') } : {}),
          ...(mergeCommitFlag ? { mergeCommit: mergeCommitFlag } : {}),
          ...(score !== undefined ? { reviewScore: Number(score) } : {}),
        });
        if (Object.keys(build(tasks)).length <= 3) throw new UsageError('Nothing to update');
        await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          const existing = decisions.find((d) => d.id === id);
          if (!existing) throw new UsageError(`Unknown decision ${id}`);
          const taskIds = tasks && !replace ? [...new Set([...(existing.taskIds ?? []), ...tasks])] : tasks;
          await appendDecisionLine(dir, build(taskIds));
        });
        return ok(`Updated decision ${id}${defaultsMergedAt ? `\nNote: --merged-at not given; defaulted to ${ts}` : ''}`);
      }
      case 'live': {
        checkFlags(sub, ['at', 'project', 'merged-before'], Infinity);
        const at = isoDate(one(p, 'at') ?? ts, 'at');
        const project = one(p, 'project');
        const before = one(p, 'merged-before');
        const bulk = project !== undefined || before !== undefined;
        if (bulk === (sub.positional.length > 0)) {
          throw new UsageError('Provide either <id>... or --project P --merged-before ISO');
        }
        if (bulk && (!project || !before)) throw new UsageError('Bulk live requires both --project and --merged-before');
        const beforeMs = bulk ? Date.parse(isoDate(before as string, 'merged-before')) : 0;
        const marked = await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          let ids: string[];
          if (bulk) {
            ids = decisions
              .filter((d) => d.status === 'merged' && !d.verdict && !d.liveAt && d.project === project
                && d.firstMergedAt !== undefined && Date.parse(d.firstMergedAt) < beforeMs)
              .map((d) => d.id);
          } else {
            ids = [...new Set(sub.positional)];
            for (const id of ids) if (!decisions.some((d) => d.id === id)) throw new UsageError(`Unknown decision ${id}`);
          }
          for (const id of ids) await appendDecisionLine(dir, { kind: 'update', ts, id, liveAt: at });
          return ids;
        });
        return ok(marked.length ? `Marked live at ${at}: ${marked.join(', ')}` : 'No matching decisions');
      }
      case 'verified': {
        checkFlags(sub, ['note', 'at', 'level'], 1, false, true);
        const id = posId(sub, 0);
        const note = required(p, 'note').trim();
        if (!note) throw new UsageError('--note must be non-empty');
        const at = isoDate(one(p, 'at') ?? ts, 'at');
        const level = oneOf(one(p, 'level') ?? 'live', [...BEHAVIOUR_VERIFIED_LEVELS], 'level') as BehaviourVerifiedLevel;
        const force = p.bools.has('force');
        await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          const d = decisions.find((x) => x.id === id);
          if (!d) throw new UsageError(`Unknown decision ${id}`);
          if (!force) {
            if (d.status !== 'merged' && d.status !== 'applied') {
              throw new UsageError(`Refusing verified for ${id}: not merged/applied (status=${d.status}); use --force to override`);
            }
            if (!d.liveAt) {
              throw new UsageError(`Refusing verified for ${id}: not live yet; run brain-decision live ${id} once deployed (use --force to override)`);
            }
            if (d.behaviourVerifiedAt) {
              throw new UsageError(`Refusing verified for ${id}: already behaviour-verified at ${d.behaviourVerifiedAt}; use --force to override`);
            }
          }
          await appendDecisionLine(dir, { kind: 'update', ts, id, behaviourVerifiedAt: at, behaviourVerifiedNote: note, behaviourVerifiedLevel: level });
        });
        return ok(`Recorded behaviour verified for ${id}`);
      }
      case 'verdict': {
        checkFlags(sub, ['measured', 'note'], 2, false, true);
        const id = posId(sub, 0);
        const verdict = oneOf(posId(sub, 1, 'verdict'), VERDICTS, 'verdict') as 'kept' | 'iterate' | 'reverted';
        const force = p.bools.has('force');
        if (force && !one(p, 'note')?.trim()) throw new UsageError('--force requires a non-empty --note');
        await withLedgerLock(dir, async () => {
          const { decisions } = await readLedger(dir);
          const d = decisions.find((x) => x.id === id);
          if (!d) throw new UsageError(`Unknown decision ${id}`);
          if (!force) {
            if (d.verdict) throw new UsageError(`Refusing verdict for ${id}: already has verdict ${d.verdict}; use --force --note TEXT to override`);
            if (d.status !== 'merged' && d.status !== 'applied') {
              throw new UsageError(`Refusing verdict for ${id}: not merged/applied (status=${d.status}); use --force --note TEXT to override`);
            }
            if (!liveSince(d)) {
              throw new UsageError(`Refusing verdict for ${id}: not live yet; run brain-decision live ${id} once deployed (use --force --note TEXT to override)`);
            }
          }
          await appendDecisionLine(dir, {
            kind: 'verdict', ts, id, verdict,
            ...(one(p, 'measured') ? { measured: one(p, 'measured') } : {}),
            ...(one(p, 'note') ? { note: one(p, 'note') } : {}),
          });
        });
        return ok(`Recorded verdict ${verdict} for ${id}`);
      }
      case 'action': {
        const [verb, ...args] = rest;
        const asub: Parsed = { ...p, positional: args };
        if (verb === 'add') {
          checkFlags(asub, ['due', 'waiting-on', 'task', 'decision', 'ask', 'watch-file', 'watch-text'], 1);
          const text = posId(asub, 0, 'action text');
          const due = one(p, 'due');
          const dueIso = due ? isoDate(due, 'due') : undefined;
          const decisionId = one(p, 'decision');
          const waitingOn = one(p, 'waiting-on');
          const ask = one(p, 'ask');
          const askTrimmed = ask?.trim();
          if (waitingOn === 'user' && !askTrimmed) {
            throw new UsageError('Missing required --ask for --waiting-on user');
          }
          if (ask !== undefined && (!askTrimmed || askTrimmed.length > ASK_MAX)) {
            throw new UsageError(`Invalid --ask (expected 1..${ASK_MAX} characters after trim)`);
          }
          const watches = actionWatches(p);
          const id = await withLedgerLock(dir, async () => {
            const { actions, decisions } = await readLedger(dir);
            const linked = decisionId ? decisions.find((d) => d.id === decisionId) : undefined;
            if (decisionId && !linked) throw new UsageError(`Unknown decision ${decisionId}`);
            const next = actions.reduce((m, a) => Math.max(m, Number(/^A-(\d+)$/.exec(a.id)?.[1] ?? 0)), 0) + 1;
            const newId = `A-${next}`;
            await appendDecisionLine(dir, {
              kind: 'action', ts, id: newId, text, status: 'open',
              ...(dueIso ? { due: dueIso } : {}),
              ...(waitingOn ? { waitingOn } : {}),
              ...(askTrimmed ? { ask: askTrimmed } : {}),
              ...(tasks ? { taskIds: tasks } : {}),
              ...(decisionId ? { decisionId } : {}),
              ...(watches.length ? { watches } : {}),
            });
            return newId;
          });
          return ok(id + await refreshOpenView(dir, now));
        }
        if (verb === 'done' || verb === 'drop') {
          checkFlags(asub, [], 1);
          const id = posId(asub, 0, 'action id');
          const { actions } = await readLedger(dir);
          if (!actions.some((a) => a.id === id)) throw new UsageError(`Unknown action ${id}`);
          await appendDecisionLine(dir, { kind: 'action', ts, id, status: verb === 'done' ? 'done' : 'dropped' });
          return ok(`${id} ${verb === 'done' ? 'done' : 'dropped'}${await refreshOpenView(dir, now)}`);
        }
        throw new UsageError('Expected action add|done|drop');
      }
      case 'open': {
        checkFlags(sub, [], 0, true);
        const view = p.bools.has('write') ? await writeOpenView(dir, now) : await renderOpenView(dir, now);
        return ok(view.trimEnd());
      }
      case 'due': {
        checkFlags(sub, ['live-before', 'project', 'exclude-title', 'limit', 'all'], 0);
        const beforeFlag = one(p, 'live-before');
        const beforeMs = beforeFlag !== undefined ? Date.parse(isoDate(beforeFlag, '--live-before')) : now.getTime() - 2 * 86_400_000;
        const project = one(p, 'project');
        const limitFlag = one(p, 'limit');
        const limit = limitFlag === undefined ? 50 : Number(limitFlag);
        if (limitFlag !== undefined && (limitFlag.trim() === '' || !Number.isInteger(limit) || limit < 0)) {
          throw new UsageError(`Invalid --limit '${limitFlag}' (expected non-negative integer)`);
        }
        const excludeFlag = one(p, 'exclude-title');
        let exclude: RegExp | undefined;
        if (excludeFlag !== undefined) {
          try { exclude = new RegExp(excludeFlag, 'i'); } catch { throw new UsageError(`Invalid --exclude-title regex '${excludeFlag}'`); }
        }
        const { decisions, actions } = await readLedger(dir);
        const due = awaitingBehaviourCheck(decisions, { liveBeforeMs: beforeMs }).filter((d) =>
          (project === undefined || (d.project ?? '').split('+').some((x) => x.trim() === project))
          && !exclude?.test(d.title ?? ''));
        const parkedMap = p.bools.has('all') ? new Map<string, ActionItem>() : parkedBy(decisions, actions, now.getTime());
        const rows = due.filter((d) => !parkedMap.has(d.id));
        const lines = rows.slice(0, limit).map((d) => {
          const live = new Date(Date.parse(liveSince(d) as string)).toISOString().slice(0, 16);
          return `${d.id}  ${d.project ?? ''}  live ${live}Z  ${(d.title ?? '').slice(0, 70)}  | metric: ${(d.metric?.name ?? '').slice(0, 60)}`;
        });
        // parkedMap iterates in action order, so the groups come out in open-view action order.
        const dueIds = new Set(due.map((d) => d.id));
        const parkedUnder = new Map<string, { action: ActionItem; ids: string[] }>();
        for (const [id, action] of parkedMap) {
          if (!dueIds.has(id)) continue;
          const group = parkedUnder.get(action.id) ?? { action, ids: [] };
          group.ids.push(id);
          parkedUnder.set(action.id, group);
        }
        const parkedLines = [...parkedUnder.values()].map(({ action, ids }) =>
          `parked under ${action.id} (${action.due ? `due ${action.due}` : 'no due'}): ${ids.sort(compareIds).join(', ')}`);
        const parkedCount = due.length - rows.length;
        const count = parkedCount > 0
          ? `${due.length} due (shown ${lines.length}, parked ${parkedCount} under ${parkedUnder.size} actions; --all lists them)`
          : `${due.length} due (shown ${lines.length})`;
        return ok([...lines, ...parkedLines, count].join('\n'));
      }
      case 'candidates': {
        checkFlags(sub, ['project', 'json'], 0);
        const { decisions, actions } = await readLedger(dir);
        const list = listCandidates(decisions, { project: one(p, 'project') });
        const refsOf = (d: Decision) => closedGateRefs(d, decisions, actions);
        if (p.bools.has('json')) return ok(JSON.stringify(list.map((d) => ({
          id: d.id, title: d.title ?? '', project: d.project ?? '', status: d.status, metric: d.metric ?? null,
          closedRefs: refsOf(d),
        })), null, 2));
        if (!list.length) return ok('none');
        return ok(list.map((d) => {
          const refs = refsOf(d).map((r) => `${r.id} ${r.state}${r.at ? ` ${r.at}` : ''}`);
          return `${d.id} — ${d.title ?? ''} — ${d.project ?? ''} — ${metricText(d.metric)}${refs.length ? ` — gate refs closed: ${refs.join(', ')}` : ''}`;
        }).join('\n'));
      }
      case 'show': {
        checkFlags(sub, ['json'], Infinity);
        const ids = [...new Set(sub.positional)];
        if (!ids.length) throw new UsageError('show needs at least one <id>');
        const { decisions } = await readLedger(dir);
        const byId = new Map(decisions.map((d) => [d.id, d]));
        const found: Decision[] = [];
        const unknown: string[] = [];
        for (const id of ids) {
          const d = byId.get(id);
          if (d) found.push(d); else unknown.push(id);
        }
        if (p.bools.has('json')) {
          // stdout stays parseable JSON; unknown ids are reported on stderr.
          const out = ok(JSON.stringify(found, null, 2));
          if (unknown.length) { out.code = 1; out.stderr = `${unknown.map((id) => `${id} not found`).join('\n')}\n`; }
          return out;
        }
        const lines: string[] = [];
        for (const id of ids) {
          const d = byId.get(id);
          if (d) lines.push(...showBlock(d));
          else lines.push(`${id} not found`);
        }
        const out = ok(lines.join('\n'));
        if (unknown.length) out.code = 1;
        return out;
      }
      case 'list': {
        checkFlags(sub, ['status', 'project', 'verified-level', 'limit', 'json'], 0);
        const statuses = (p.flags.get('status') ?? []).map((s) => oneOf(s, UPDATE_STATUSES, 'status'));
        const project = one(p, 'project');
        const verifiedLevelFlag = one(p, 'verified-level');
        const verifiedLevel = verifiedLevelFlag === undefined ? undefined : oneOf(verifiedLevelFlag, [...BEHAVIOUR_VERIFIED_LEVELS], 'verified-level') as BehaviourVerifiedLevel;
        const limitFlag = one(p, 'limit');
        const limit = limitFlag === undefined ? 50 : Number(limitFlag);
        if (limitFlag !== undefined && (limitFlag.trim() === '' || !Number.isInteger(limit) || limit < 0)) {
          throw new UsageError(`Invalid --limit '${limitFlag}' (expected non-negative integer)`);
        }
        const matching = (await readLedger(dir)).decisions
          .filter((d) => (statuses.length === 0 || statuses.includes(d.status))
            && (project === undefined || (d.project ?? '').split('+').some((x) => x.trim() === project))
            && (verifiedLevel === undefined || (!!d.behaviourVerifiedAt && (d.behaviourVerifiedLevel ?? 'live') === verifiedLevel)))
          .sort((a, b) => compareIds(a.id, b.id));
        const shown = matching.slice(0, limit);
        if (p.bools.has('json')) return ok(JSON.stringify(shown, null, 2));
        if (!matching.length) return ok('none');
        return ok([...shown.map(listLine), `${matching.length} decisions (shown ${shown.length})`].join('\n'));
      }
      case 'lint': {
        checkFlags(sub, [], 0);
        const { anomalies } = await readLedger(dir);
        if (!anomalies.length) return ok('Ledger OK');
        return { code: 1, stdout: `${anomalies.map(anomalyLine).join('\n')}\n`, stderr: '' };
      }
      default:
        throw new UsageError(cmd ? `Unknown command '${cmd}'` : 'Missing command');
    }
  } catch (err) {
    if (err instanceof UsageError) return { code: 2, stdout: '', stderr: `${err.message}\n${usage()}\n` };
    return { code: 1, stderr: `Error: ${err instanceof Error ? err.message : String(err)}\n`, stdout: '' };
  }
}

/** One decision as `show` prints it: a header line plus the folded state that is set. */
function showBlock(d: Decision): string[] {
  const lines = [`${d.id} — ${d.status} — ${d.project ?? ''} — ${d.title ?? ''}`];
  if (d.taskIds?.length) lines.push(`tasks ${d.taskIds.join(', ')}`);
  const merged = [d.firstMergedAt, d.mergeCommit].filter((v) => !!v).join(' ');
  if (merged) lines.push(`merged ${merged}`);
  if (d.liveAt) lines.push(`live ${d.liveAt}`);
  if (d.behaviourVerifiedAt) lines.push(`verified ${d.behaviourVerifiedAt}${d.behaviourVerifiedLevel === 'tests' ? ' (tests)' : ''}`);
  if (d.verdict) lines.push(`verdict ${d.verdict}`);
  lines.push(`metric ${metricText(d.metric)}`);
  return lines;
}

/** One decision as `list` prints it: id, status, project, truncated title and the dates it has. */
function listLine(d: Decision): string {
  const dates: string[] = [];
  if (d.firstMergedAt) dates.push(`merged ${d.firstMergedAt.slice(0, 10)}`);
  if (d.liveAt) dates.push(`live ${d.liveAt.slice(0, 10)}`);
  return [d.id, d.status, d.project ?? '', (d.title ?? '').slice(0, 70), ...dates].join(' — ');
}

/** Keeps decisions/open.md (read by the dashboard) in step with action changes; the ledger line is already written, so a failed view write only warns. */
async function refreshOpenView(dir: string, now: Date): Promise<string> {
  try { await writeOpenView(dir, now); return ''; } catch (err) { return `\nwarning: decisions/open.md not refreshed (${(err as Error).message}); run brain-decision open --write`; }
}

function ok(msg: string): CliResult { return { code: 0, stdout: `${msg}\n`, stderr: '' }; }

if (import.meta.main) {
  const r = await runDecisionCli(process.argv.slice(2), process.cwd());
  // process.exit() before a piped write drains cuts large output, so wait for both writes first.
  const flush = (stream: NodeJS.WriteStream, data: string) =>
    new Promise<void>((resolve) => { stream.write(data, () => resolve()); });
  await Promise.all([flush(process.stdout, r.stdout), flush(process.stderr, r.stderr)]);
  process.exit(r.code);
}
