import { config } from './config';
import { readDecisions } from './decisions';
import { logger } from './logger';

const STAGES = ['in_progress', 'testing', 'review', 'question', 'failed', 'backlog'] as const;
const STALL_AGE_MS = 15 * 60_000;
/** Stages whose tagged cards are expected to have a ledger row (not backlog, not finished). */
const LEDGER_STAGES: readonly string[] = STAGES.filter((s) => s !== 'backlog');
const MERGED_WINDOW_MS = 7 * 86_400_000;

interface LaneTask {
  id: string;
  status: string;
  running?: boolean;
  queued?: boolean;
  waiting?: boolean;
  started_at?: unknown;
  created_at?: unknown;
  depends_on_ids?: unknown;
  objective_id?: unknown;
  archived?: unknown;
  ab_fork_commit?: unknown;
  abForkCommit?: unknown;
}

type LaneResult = { lane: string; tasks: LaneTask[]; unfinishedIds: Set<string> } | { lane: string; error: string };

/** IDs of unfinished cards (lane stages; completed, done and custom done stages count as finished). Built from every card in the lane, tagged or not, so a dependency on an untagged card renders HELD. */
function unfinishedIdsOf(tasks: readonly { id: string; status: string }[]): Set<string> {
  return new Set(tasks.filter((t) => (STAGES as readonly string[]).includes(t.status)).map((t) => t.id));
}

/** Distinct lane projects: ledger decisions accepted/tasked or merged within 7 days, plus the objective's own project. */
export async function laneProjects(objectiveFolder: string, projectId: string, now = Date.now()): Promise<string[]> {
  const lanes = new Set<string>();
  if (projectId) lanes.add(projectId);
  const decisions = await readDecisions(objectiveFolder).catch(() => []);
  for (const d of decisions) {
    if (!d.project) continue;
    const merged = d.status === 'merged' && now - Date.parse(d.mergedAt ?? d.statusAt) <= MERGED_WINDOW_MS;
    if (d.status !== 'accepted' && d.status !== 'tasked' && !merged) continue;
    for (const part of d.project.split('+')) {
      const lane = part.trim();
      if (lane) lanes.add(lane);
    }
  }
  return [...lanes];
}

/** Every task id named in any decision's taskIds (all statuses). Empty when the ledger is missing, empty or unreadable. */
async function ledgerTaskIds(objectiveFolder: string): Promise<Set<string>> {
  const decisions = await readDecisions(objectiveFolder).catch(() => []);
  return new Set(decisions.flatMap((d) => d.taskIds ?? []));
}

function toTime(v: unknown): number {
  return typeof v === 'string' || typeof v === 'number' ? Date.parse(String(v)) : NaN;
}

export function renderLane(
  lane: string,
  tasks: LaneTask[],
  now: number,
  unfinishedIds: Set<string>,
  ledgerIds: ReadonlySet<string> = new Set(),
): string {
  const parts: string[] = [];
  for (const stage of STAGES) {
    const ids = tasks.filter((t) => t.status === stage).map((t) => t.id);
    if (ids.length > 0) parts.push(`${stage} ${ids.length} [${ids.join(', ')}]`);
  }
  const held: string[] = [];
  const forked: string[] = [];
  const stalls = tasks
    .filter((t) => {
      if (t.status !== 'in_progress' || t.running || t.queued || t.waiting || t.started_at) return false;
      // A forked A/B parent never runs itself (queue hold ab_parent_forked); its variant children carry the work.
      if (t.ab_fork_commit || t.abForkCommit) {
        forked.push(t.id);
        return false;
      }
      const created = toTime(t.created_at);
      if (!Number.isFinite(created) || now - created <= STALL_AGE_MS) return false;
      const unfinished = Array.isArray(t.depends_on_ids)
        ? t.depends_on_ids.filter((d): d is string => typeof d === 'string' && unfinishedIds.has(d))
        : [];
      if (unfinished.length > 0) {
        held.push(`${t.id}<-${unfinished.join(',')}`);
        return false;
      }
      return true;
    })
    .map((t) => t.id);
  const parked = tasks.filter((t) => t.status === 'backlog').map((t) => t.id);
  // An empty set means the ledger is unknown (missing, empty or unreadable): flag nothing rather than every card.
  const noLedger =
    ledgerIds.size === 0
      ? []
      : tasks.filter((t) => LEDGER_STAGES.includes(t.status) && !ledgerIds.has(t.id)).map((t) => t.id);
  const flags: string[] = [];
  if (stalls.length) flags.push(`STALL [${stalls.join(', ')}]`);
  if (forked.length) flags.push(`FORKED [${forked.join(', ')}]`);
  if (held.length) flags.push(`HELD [${held.join('; ')}]`);
  if (parked.length) flags.push(`PARKED [${parked.join(', ')}]`);
  if (noLedger.length) flags.push(`NO-LEDGER [${noLedger.join(', ')}]`);
  const body = parts.length ? parts.join('; ') : 'no tagged cards';
  return `- ${lane}: ${body}${flags.length ? ` — ${flags.join(' ')}` : ''}`;
}

async function fetchLane(lane: string, objectiveId: string, signal: AbortSignal): Promise<LaneResult> {
  try {
    const res = await fetch(`${config.BOARD_URL}/api/projects/${lane}/tasks`, {
      headers: { Authorization: `Bearer ${config.CARAPA_BOARD_API_TOKEN}` },
      signal,
    });
    if (!res.ok) return { lane, error: `HTTP ${res.status}` };
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body)) return { lane, error: 'invalid response' };
    // Archived cards (cancelled/void) keep their old stage but are not WIP.
    const valid = body.filter(
      (t): t is LaneTask =>
        !!t && typeof t === 'object' && typeof t.id === 'string' && typeof t.status === 'string' && !t.archived,
    );
    const tasks = valid.filter((t) => t.objective_id === objectiveId);
    return { lane, tasks, unfinishedIds: unfinishedIdsOf(valid) };
  } catch {
    return { lane, error: 'fetch failed' };
  }
}

/** "## Lanes (live board)" section, or '' when disabled / board not configured. */
export async function renderLaneSnapshot(
  objectiveFolder: string,
  objectiveId: string,
  projectId: string,
  timeoutMs = 10_000,
): Promise<string> {
  if (!config.BOARD_URL || !config.CARAPA_BOARD_API_TOKEN) return '';
  try {
    const lanes = await laneProjects(objectiveFolder, projectId);
    if (lanes.length === 0) return '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let results: LaneResult[];
    try {
      results = await Promise.all(lanes.map((l) => fetchLane(l, objectiveId, controller.signal)));
    } finally {
      clearTimeout(timer);
    }
    const ledgerIds = await ledgerTaskIds(objectiveFolder);
    const now = Date.now();
    const lines = results.map((r) =>
      'error' in r ? `- ${r.lane}: unknown (${r.error})` : renderLane(r.lane, r.tasks, now, r.unfinishedIds, ledgerIds),
    );
    return `## Lanes (live board)\nCards tagged to this objective, per project (real-time).\n${lines.join('\n')}`;
  } catch (err) {
    logger.warn({ err, objectiveId }, 'Lane snapshot failed — running without it');
    return '';
  }
}
