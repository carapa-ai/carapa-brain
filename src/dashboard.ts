import path from 'path';
import { mkdir, writeFile, readFile, readdir, rename, unlink, open } from 'fs/promises';
import { parseExpression } from 'cron-parser';

import type { ObjectiveState, ObjectiveStatus } from './types.ts';
import { logger } from './logger.ts';
import { cronParseOptions } from './triggers.ts';
import { renderPage } from './templates/page.ts';
import { renderHeader } from './templates/header.ts';
import { renderProgress } from './templates/progress.ts';
import { renderTimeline, type Milestone } from './templates/timeline.ts';
import { renderEvents, type EventEntry } from './templates/events.ts';
import { renderAssessment } from './templates/assessment.ts';
import { renderCheckin } from './templates/checkin.ts';
import { renderRunStats, type RunStatEntry } from './templates/run-stats.ts';
import { renderEvalsChart } from './templates/evals-chart.ts';
import type { EvalResult } from './evals.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Status shown on the dashboard — extends ObjectiveStatus with "at-risk". */
export type DashboardStatus = 'active' | 'at-risk' | 'achieved' | 'failed' | 'paused';

export interface ParsedDefinition {
  title: string;
  /** Arbitrary H2 sections parsed from the definition file. */
  sections: Array<{ heading: string; content: string }>;
  deadline?: string;
  milestones: Milestone[];
}

interface TriggerEntry {
  type: string;
  expression?: string;
  /** Cron only: IANA zone of `expression`; UTC when absent. */
  timezone?: string;
  event?: string;
  priority?: number;
}

interface TriggerConfig {
  triggers: TriggerEntry[];
}

export interface LatestReport {
  content: string;
  timestamp: string;
  filename: string;
}

// ---------------------------------------------------------------------------
// Derived state helpers
// ---------------------------------------------------------------------------

/**
 * Map ObjectiveStatus → DashboardStatus, adding "at-risk" heuristic.
 * An active objective is considered at-risk when progress lags significantly
 * behind the time elapsed toward its deadline.
 */
export function computeDashboardStatus(state: ObjectiveState, deadline?: string): DashboardStatus {
  if (state.status === 'completed' || state.status === 'achieved') return 'achieved';
  if (state.status === 'failed') return 'failed';
  if (state.status === 'paused') return 'paused';

  // Explicit at-risk flag set by an assessor
  if (state.metrics['atRisk'] === true) return 'at-risk';

  // Derive at-risk from progress vs. elapsed time fraction
  if (deadline && state.status === 'active') {
    const created = new Date(state.createdAt).getTime();
    const totalMs = new Date(deadline).getTime() - created;
    if (totalMs > 0) {
      const fractionElapsed = Math.min(1, (Date.now() - created) / totalMs);
      const expectedProgress = fractionElapsed * 100;
      // At risk when progress is more than 25 percentage points behind expected
      if (state.progress < expectedProgress - 25) return 'at-risk';
    }
  }

  return 'active';
}

/**
 * Determine trend from state metrics.
 * Assessors can set `metrics.trend`, `metrics.previousProgress`, or
 * `metrics.progressHistory` (array of numbers) to drive the trend display.
 */
function computeTrend(state: ObjectiveState): 'improving' | 'declining' | 'stable' {
  const metrics = state.metrics;

  if (metrics['trend'] === 'improving') return 'improving';
  if (metrics['trend'] === 'declining') return 'declining';
  if (metrics['trend'] === 'stable') return 'stable';

  // Compare current progress with previous snapshot
  const prev = metrics['previousProgress'];
  if (typeof prev === 'number') {
    if (state.progress > prev + 2) return 'improving';
    if (state.progress < prev - 2) return 'declining';
    return 'stable';
  }

  // Use progress history array (assessors can append to it)
  const history = metrics['progressHistory'];
  if (Array.isArray(history) && history.length >= 2) {
    const recent = (history as unknown[])
      .slice(-3)
      .map(Number)
      .filter((n) => !isNaN(n));
    if (recent.length >= 2) {
      const last = recent[recent.length - 1]!;
      const secondLast = recent[recent.length - 2]!;
      if (last > secondLast + 2) return 'improving';
      if (last < secondLast - 2) return 'declining';
    }
  }

  return 'stable';
}

/**
 * Find the next check-in from cron triggers.
 * Returns the nearest upcoming cron fire time, or undefined.
 */
export function computeNextCheckIn(
  triggers: TriggerEntry[],
  now: Date = new Date(),
): { datetime: string; label: string } | undefined {
  let earliest: { date: Date; label: string } | undefined;

  for (const trigger of triggers) {
    if (trigger.type !== 'cron' || !trigger.expression) continue;
    try {
      const interval = parseExpression(trigger.expression, { currentDate: now, ...cronParseOptions(trigger) });
      const next = interval.next().toDate();
      if (!earliest || next < earliest.date) {
        earliest = { date: next, label: `Scheduled (${trigger.expression})` };
      }
    } catch {
      // skip invalid cron expressions
    }
  }

  return earliest
    ? { datetime: earliest.date.toISOString(), label: earliest.label }
    : undefined;
}

// ---------------------------------------------------------------------------
// File readers
// ---------------------------------------------------------------------------

/** Read and parse state.json. Returns a default state on error/absence. */
async function readState(
  objectivePath: string,
  objectiveId: string,
  projectId: string,
): Promise<ObjectiveState> {
  const filePath = path.join(objectivePath, 'state.json');
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as ObjectiveState;
  } catch {
    // Return a sensible default so the dashboard still renders
    const now = new Date().toISOString();
    const status: ObjectiveStatus = 'active';
    return {
      objectiveId,
      projectId,
      status,
      lastAssessed: null,
      lastAssessedSummary: null,
      progress: 0,
      metrics: {},
      createdAt: now,
      updatedAt: now,
    };
  }
}

/**
 * Strict variant of readState: the parsed state.json object, or undefined when the
 * file is missing, unreadable, not JSON or not a JSON object. Never a default.
 */
export async function readStateStrict(objectivePath: string): Promise<ObjectiveState | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(objectivePath, 'state.json'), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as ObjectiveState;
  } catch {
    return undefined;
  }
}

/** Parse the objective definition from .agent/rules/objective-definition.md. */
export async function readObjectiveDefinition(
  objectivePath: string,
  objectiveId: string,
): Promise<ParsedDefinition | undefined> {
  const filePath = path.join(objectivePath, '.agent', 'rules', 'objective-definition.md');
  try {
    const content = await readFile(filePath, 'utf-8');
    return parseObjectiveDefinition(content, objectiveId);
  } catch {
    return undefined;
  }
}

/** Parse .agent/triggers.json, returning undefined on absence/error. */
async function readTriggerConfig(objectivePath: string): Promise<TriggerConfig | undefined> {
  const filePath = path.join(objectivePath, '.agent', 'triggers.json');
  try {
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as TriggerConfig;
  } catch {
    return undefined;
  }
}

/**
 * Read the last `limit` events from events.jsonl in reverse-chronological order.
 * `maxBytes` bounds the read to the file's tail (see readJsonlEntries).
 */
export async function readRecentEvents(objectivePath: string, limit = 20, maxBytes?: number): Promise<EventEntry[]> {
  const entries = await readJsonlEntries<EventEntry>(
    path.join(objectivePath, 'events.jsonl'),
    limit,
    maxBytes,
  );
  return entries.reverse();
}

/** Read the most recent assessment report from the reports/ directory. */
export async function readLatestReport(objectivePath: string): Promise<LatestReport | undefined> {
  const reportsDir = path.join(objectivePath, 'reports');
  try {
    const files = await readdir(reportsDir);
    const reportFiles = files
      .filter((f) => f.endsWith('.md') || f.endsWith('.txt') || f.endsWith('.json'))
      .sort(); // ISO-timestamp filenames sort lexicographically = chronologically

    if (reportFiles.length === 0) return undefined;

    const filename = reportFiles[reportFiles.length - 1]!;
    const content = await readFile(path.join(reportsDir, filename), 'utf-8');

    // Extract timestamp from filename like "2026-03-12T09-00-00-000Z.md"
    const tsMatch = filename.match(/(\d{4}-\d{2}-\d{2}T[\d:.-]+Z)/);
    const timestamp = tsMatch ? tsMatch[1] : undefined;

    return { content, timestamp: timestamp ?? filename, filename };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Markdown parser for objective-definition.md
// ---------------------------------------------------------------------------

function parseObjectiveDefinition(content: string, objectiveId: string): ParsedDefinition {
  // Extract title from first H1 heading
  let title = objectiveId;
  const titleMatch = content.match(/^#\s+(.+)$/m);
  if (titleMatch) {
    title = titleMatch[1]!.replace(/^Objective:\s*/i, '').trim();
  }

  // Extract all H2 sections generically
  const sections: Array<{ heading: string; content: string }> = [];
  const sectionPattern = /^##\s+(.+)$/gm;
  let secMatch: RegExpExecArray | null;
  const sectionStarts: Array<{ heading: string; start: number }> = [];
  while ((secMatch = sectionPattern.exec(content)) !== null) {
    sectionStarts.push({ heading: secMatch[1]!.trim(), start: secMatch.index + secMatch[0].length });
  }
  for (let i = 0; i < sectionStarts.length; i++) {
    const end = i + 1 < sectionStarts.length
      ? content.lastIndexOf('\n##', sectionStarts[i + 1]!.start)
      : content.length;
    const text = content.slice(sectionStarts[i]!.start, end).trim();
    if (text) sections.push({ heading: sectionStarts[i]!.heading, content: text });
  }

  // Extract deadline date
  let deadline: string | undefined;
  const deadlineMatch = content.match(/Deadline:\s*(\d{4}-\d{2}-\d{2})/i);
  if (deadlineMatch) deadline = deadlineMatch[1];

  // Extract milestones: lines matching "- YYYY-MM-DD: label"
  const milestones: Milestone[] = [];
  const msPattern = /^[-*]\s+(\d{4}-\d{2}-\d{2}):\s+(.+)$/gm;
  let msMatch: RegExpExecArray | null;
  const now = new Date();
  while ((msMatch = msPattern.exec(content)) !== null) {
    const date = msMatch[1]!;
    const label = msMatch[2]!.trim();
    milestones.push({ date, label, achieved: new Date(date) < now });
  }

  return {
    title,
    sections,
    deadline,
    milestones,
  };
}

/** Text of the file, or of its last `maxBytes` bytes without the (possibly cut) first line. */
async function readJsonlText(filePath: string, maxBytes?: number): Promise<string> {
  if (maxBytes === undefined) return readFile(filePath, 'utf-8');
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, bytesRead).toString('utf-8');
    if (start === 0) return text;
    const firstNewline = text.indexOf('\n');
    return firstNewline === -1 ? '' : text.slice(firstNewline + 1);
  } finally {
    await handle.close();
  }
}

/**
 * Read the last `limit` entries from a JSONL file. Returns empty array on error/absence.
 * With `maxBytes` only the file's tail is read, so fewer than `limit` entries may come back.
 */
async function readJsonlEntries<T>(filePath: string, limit = 20, maxBytes?: number): Promise<T[]> {
  try {
    const raw = await readJsonlText(filePath, maxBytes);
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    const recent = lines.slice(-limit);
    const entries: T[] = [];
    for (const line of recent) {
      try {
        entries.push(JSON.parse(line) as T);
      } catch {
        // skip malformed lines
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/** Read the last `limit` run-stats entries from run-stats.jsonl. */
async function readRunStatsEntries(objectivePath: string, limit = 20): Promise<RunStatEntry[]> {
  return readJsonlEntries<RunStatEntry>(path.join(objectivePath, 'run-stats.jsonl'), limit);
}

/** Read the last `limit` eval entries from evals.jsonl. */
async function readEvalEntries(objectivePath: string, limit = 20): Promise<EvalResult[]> {
  return readJsonlEntries<EvalResult>(path.join(objectivePath, 'evals.jsonl'), limit);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface GenerateDashboardParams {
  /** Absolute path to the objective folder, e.g. group/proj/objectives/obj-123 */
  objectivePath: string;
  projectId: string;
  objectiveId: string;
}

/**
 * Generate (or regenerate) the static HTML dashboard for an objective.
 *
 * Reads state.json, events.jsonl, reports/, and .agent/rules/ then writes
 * dashboard/index.html (styles.css is provided by init_agent during objective creation).
 *
 * Called by the processor after each assessment and available on-demand.
 */
export async function generateDashboard({
  objectivePath,
  projectId,
  objectiveId,
}: GenerateDashboardParams): Promise<void> {
  const log = logger.child({ objectiveId, projectId });

  try {
    // ── 1. Read data sources ────────────────────────────────────────────────
    const [state, definition, triggerConfig, recentEvents, latestReport, runStats, evalEntries] =
      await Promise.all([
        readState(objectivePath, objectiveId, projectId),
        readObjectiveDefinition(objectivePath, objectiveId),
        readTriggerConfig(objectivePath),
        readRecentEvents(objectivePath, 20),
        readLatestReport(objectivePath),
        readRunStatsEntries(objectivePath, 50),
        readEvalEntries(objectivePath, 50),
      ]);

    // ── 2. Derive computed values ────────────────────────────────────────────
    const dashboardStatus = computeDashboardStatus(state, definition?.deadline);
    const trend = computeTrend(state);
    const nextCheckIn = computeNextCheckIn(triggerConfig?.triggers ?? []);
    const title = definition?.title ?? objectiveId;

    // ── 3. Ensure dashboard directory exists ─────────────────────────────────
    const dashboardDir = path.join(objectivePath, 'dashboard');
    // Non-recursive: a missing objective root (deleted objective) must not be recreated.
    try {
      await mkdir(dashboardDir);
    } catch (mkdirErr) {
      const code = (mkdirErr as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        log.warn({ objectivePath }, 'Objective folder missing — dashboard not generated');
        return;
      }
      if (code !== 'EEXIST') throw mkdirErr;
    }

    // ── 4. Render sections ────────────────────────────────────────────────────
    const headerHtml = renderHeader({
      objectiveId,
      projectId,
      title,
      status: dashboardStatus,
      lastAssessed: state.lastAssessed,
    });

    const progressHtml = renderProgress({
      progress: state.progress,
      metrics: state.metrics,
      trend,
      status: dashboardStatus,
    });

    // Render any H2 sections from the definition file as summary cards
    const definitionHtml = definition && definition.sections.length > 0
      ? definition.sections.map((s) =>
        `<div class="glass-card">\n  <div class="section-label">${s.heading}</div>\n  <p>${s.content}</p>\n</div>`
      ).join('\n')
      : '';

    const timelineHtml =
      definition?.deadline || (definition?.milestones.length ?? 0) > 0
        ? renderTimeline({
          deadline: definition!.deadline,
          milestones: definition!.milestones,
          createdAt: state.createdAt,
          status: dashboardStatus,
        })
        : '';

    const checkinHtml = renderCheckin({
      nextCheckIn: nextCheckIn?.datetime,
      triggerType: nextCheckIn?.label,
    });

    const eventsHtml = renderEvents({ events: recentEvents });

    const assessmentHtml = renderAssessment({
      content: latestReport?.content,
      timestamp: latestReport?.timestamp,
      filename: latestReport?.filename,
    });

    const runStatsHtml = renderRunStats({ entries: runStats, metrics: state.metrics });
    const evalsChartHtml = renderEvalsChart({ entries: evalEntries, runStats });

    // ── 6. Compose layout ────────────────────────────────────────────────────
    // Row with progress on the left and check-in on the right
    const midRow =
      timelineHtml
        ? `<div class="grid-2">\n${progressHtml}\n${checkinHtml}\n</div>\n${timelineHtml}`
        : `<div class="grid-2">\n${progressHtml}\n${checkinHtml}\n</div>`;

    // Side-by-side run stats and eval scores (both may be empty-state cards)
    const statsRow = `<div class="grid-2">\n${runStatsHtml}\n${evalsChartHtml}\n</div>`;

    const content = [headerHtml, midRow, definitionHtml, assessmentHtml, statsRow, eventsHtml]
      .filter(Boolean)
      .join('\n');

    // ── 7. Write HTML ────────────────────────────────────────────────────────
    const generatedAt = new Date().toISOString();
    const html = renderPage({ objectiveId, title, content, generatedAt });
    const target = path.join(dashboardDir, 'index.html');
    const tmp = target + '.tmp';
    try {
      await writeFile(tmp, html, 'utf-8');
      await rename(tmp, target);
    } catch (err) {
      try { await unlink(tmp); } catch {}
      throw err;
    }

    log.info({ dashboardDir }, 'Dashboard generated');
  } catch (err) {
    log.error({ err }, 'Failed to generate dashboard');
    throw err;
  }
}
