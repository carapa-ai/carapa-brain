import {
  computeDashboardStatus,
  readLatestReport,
  readObjectiveDefinition,
  readRecentEvents,
  readStateStrict,
  type DashboardStatus,
} from '../dashboard';
import { scanObjectiveFolders, type ObjectiveFolderEntry } from '../objective-dir';
import { projectIdFromState } from '../owning-project';
import type { ObjectiveState, ObjectiveStatus } from '../types';

export const MAX_LISTED_OBJECTIVES = 200;
export const MAX_METRIC_KEYS = 30;
export const MAX_METRIC_STRING_CHARS = 200;
export const MAX_RECENT_EVENTS = 10;
/** Tail of events.jsonl read per overview call; fewer than MAX_RECENT_EVENTS events may come back. */
export const EVENTS_TAIL_BYTES = 256 * 1024;

const OBJECTIVE_STATUSES: ReadonlySet<string> = new Set<ObjectiveStatus>([
  'active',
  'paused',
  'completed',
  'failed',
  'achieved',
]);

export interface ObjectiveSummary {
  objectiveId: string;
  projectId: string;
  title: string;
  status: ObjectiveStatus | null;
  dashboardStatus: DashboardStatus | null;
  progress: number | null;
  deadline: string | null;
  lastAssessedAt: string | null;
}

export interface ObjectiveOverview extends ObjectiveSummary {
  metrics: Record<string, number | string | boolean>;
  metricsOmitted: number;
  recentEvents: Array<{ type: string; timestamp: string | null }>;
  latestReport: { filename: string; timestamp: string } | null;
}

export type ObjectiveLookupError = 'not_found' | 'ambiguous' | 'state_unavailable';

/** A scanned objective folder with its strictly-read state (undefined when missing/unparsable). */
interface LoadedObjective {
  entry: ObjectiveFolderEntry;
  state: ObjectiveState | undefined;
  /** state.json `projectId`, else the project folder name. */
  projectId: string;
}

async function loadObjective(entry: ObjectiveFolderEntry): Promise<LoadedObjective> {
  const state = await readStateStrict(entry.folder);
  return { entry, state, projectId: projectIdFromState(state) || entry.projectDir };
}

async function summarize(loaded: LoadedObjective & { state: ObjectiveState }): Promise<ObjectiveSummary> {
  const { entry, state, projectId } = loaded;
  const definition = await readObjectiveDefinition(entry.folder, entry.objectiveId);
  const deadline = typeof definition?.deadline === 'string' ? definition.deadline : null;
  const status = OBJECTIVE_STATUSES.has(state.status) ? state.status : null;
  const progress = typeof state.progress === 'number' && Number.isFinite(state.progress) ? state.progress : null;
  const dashboardStatus =
    status === null
      ? null
      : computeDashboardStatus(
          {
            ...state,
            progress: progress ?? 0,
            metrics: isPlainObject(state.metrics) ? state.metrics : {},
            createdAt: typeof state.createdAt === 'string' ? state.createdAt : '',
          },
          deadline ?? undefined,
        );
  return {
    objectiveId: entry.objectiveId,
    projectId,
    title: definition?.title || entry.objectiveId,
    status,
    dashboardStatus,
    progress,
    deadline,
    lastAssessedAt: typeof state.lastAssessed === 'string' ? state.lastAssessed : null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const byProjectThenObjective = (a: LoadedObjective, b: LoadedObjective): number =>
  a.projectId < b.projectId ? -1
    : a.projectId > b.projectId ? 1
      : a.entry.objectiveId < b.entry.objectiveId ? -1
        : a.entry.objectiveId > b.entry.objectiveId ? 1
          : 0;

/** Objectives sorted by project then objective ID, at most MAX_LISTED_OBJECTIVES; `total` counts all valid ones. */
export async function listObjectives(
  groupDir: string,
  projectId?: string,
): Promise<{ objectives: ObjectiveSummary[]; total: number; skipped: number }> {
  const loaded = await Promise.all((await scanObjectiveFolders(groupDir)).map(loadObjective));
  const inScope = projectId === undefined ? loaded : loaded.filter((o) => o.projectId === projectId);
  const valid = inScope.filter((o): o is LoadedObjective & { state: ObjectiveState } => o.state !== undefined);
  valid.sort(byProjectThenObjective);
  const objectives = await Promise.all(valid.slice(0, MAX_LISTED_OBJECTIVES).map(summarize));
  return { objectives, total: valid.length, skipped: inScope.length - valid.length };
}

/** Scalar metrics only (capped in count and string length) and how many keys were left out. */
export function filterMetrics(metrics: unknown): { metrics: ObjectiveOverview['metrics']; metricsOmitted: number } {
  const source = isPlainObject(metrics) ? metrics : {};
  const kept: ObjectiveOverview['metrics'] = {};
  let keptCount = 0;
  const keys = Object.keys(source);
  for (const key of keys) {
    if (keptCount >= MAX_METRIC_KEYS) break;
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) kept[key] = value;
    else if (typeof value === 'boolean') kept[key] = value;
    else if (typeof value === 'string') kept[key] = value.slice(0, MAX_METRIC_STRING_CHARS);
    else continue;
    keptCount++;
  }
  return { metrics: kept, metricsOmitted: keys.length - keptCount };
}

/**
 * The one objective matching `objectiveId` (and `projectId` when given), with its strictly-read state.
 * A group-level objective with no owning project yet (`projectId` empty everywhere) is only a fallback
 * when no objective matches `projectId` exactly; it never matches over a different explicit project.
 */
async function resolveObjective(
  groupDir: string,
  objectiveId: string,
  projectId?: string,
): Promise<{ match: LoadedObjective & { state: ObjectiveState } } | { error: ObjectiveLookupError }> {
  const candidates = (await scanObjectiveFolders(groupDir)).filter((e) => e.objectiveId === objectiveId);
  const loaded = await Promise.all(candidates.map(loadObjective));
  let matches = loaded;
  if (projectId !== undefined) {
    matches = loaded.filter((o) => o.projectId === projectId);
    if (matches.length === 0) matches = loaded.filter((o) => o.entry.projectDir === '' && o.projectId === '');
  }
  if (matches.length === 0) return { error: 'not_found' };
  if (matches.length > 1) return { error: 'ambiguous' };
  const [match] = matches;
  if (!match?.state) return { error: 'state_unavailable' };
  return { match: { ...match, state: match.state } };
}

/** Summary and folder of one objective, for the dashboard snapshot tool (same lookup and errors as the overview). */
export async function getObjectiveForDashboard(
  groupDir: string,
  objectiveId: string,
  projectId?: string,
): Promise<{ summary: ObjectiveSummary; folder: string } | { error: ObjectiveLookupError }> {
  const resolved = await resolveObjective(groupDir, objectiveId, projectId);
  if ('error' in resolved) return resolved;
  return { summary: await summarize(resolved.match), folder: resolved.match.entry.folder };
}

export async function getObjectiveOverview(
  groupDir: string,
  objectiveId: string,
  projectId?: string,
): Promise<{ overview: ObjectiveOverview } | { error: ObjectiveLookupError }> {
  const resolved = await resolveObjective(groupDir, objectiveId, projectId);
  if ('error' in resolved) return resolved;
  const { match } = resolved;
  const { entry, state } = match;
  const [summary, events, report] = await Promise.all([
    summarize(match),
    readRecentEvents(entry.folder, MAX_RECENT_EVENTS, EVENTS_TAIL_BYTES),
    readLatestReport(entry.folder),
  ]);
  return {
    overview: {
      ...summary,
      ...filterMetrics(state.metrics),
      recentEvents: events
        .filter((e) => isPlainObject(e) && typeof e.type === 'string')
        .map((e) => ({ type: e.type, timestamp: typeof e.timestamp === 'string' ? e.timestamp : null })),
      latestReport: report ? { filename: report.filename, timestamp: report.timestamp } : null,
    },
  };
}
