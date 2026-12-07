import { isRecord } from './guards';

export type Rec = Record<string, unknown>;

/** Weekly usage window observation extracted from a provider-usage payload. */
export interface WeeklyWindowObservation {
  resetsAt: string;
  usedPercent: number;
}

/** A resetsAt shift larger than this means the weekly window rolled over (smaller shifts are board jitter). */
export const RESET_SHIFT_MS = 10 * 60_000;

export interface UsageTier {
  elapsedPct: number;
  pace: 'over' | 'on' | 'under';
  night: boolean;
  /** Hour of `now` in the user's time zone (the process's `TZ` unless one is passed). */
  localHour: number;
  tier: string;
}

const WEEK_MS = 7 * 86_400_000;
/** Measured weekly usage at or above this percentage throttles (the only throttle condition). */
export const WEEKLY_THROTTLE_PCT = 95;
const hourIn = (now: Date, timeZone?: string) =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(now));

/** Usage-pacing tier from weekly/5-hour usage; day/night in `timeZone` (default: the process's `TZ`). */
export function computeUsageTier(weeklyPct: number, weeklyResetsAt: Date, fiveHourPct: number | null, now: Date, timeZone?: string): UsageTier {
  const start = weeklyResetsAt.getTime() - WEEK_MS;
  const elapsedPct = Math.max(0, Math.min(1, (now.getTime() - start) / WEEK_MS)) * 100;
  // Descriptive label only: two measurements compared, no extrapolation.
  const pace = weeklyPct > elapsedPct + 10 ? 'over' : weeklyPct < elapsedPct - 10 ? 'under' : 'on';
  const localHour = hourIn(now, timeZone);
  const night = localHour >= 23 || localHour < 7;
  let tier: string;
  if (weeklyPct >= WEEKLY_THROTTLE_PCT) tier = `throttle (weekly usage >= ${WEEKLY_THROTTLE_PCT}%: alert the user)`;
  else if (!night && fiveHourPct !== null && fiveHourPct >= 70) tier = 'day>=70: task events only';
  else if (fiveHourPct === null || night || pace === 'under') tier = 'full (2-4 cards/lane, deep analysis ok)';
  else tier = 'normal (day: ~1 card/lane, no deep analysis)';
  return { elapsedPct, pace, night, localHour, tier };
}

function findWindow(windows: unknown[], re: RegExp): Rec | null {
  for (const w of windows) {
    if (isRecord(w) && typeof w['label'] === 'string' && re.test(w['label'])) return w;
  }
  return null;
}

type WeeklyOutcome =
  | { ok: true; value: WeeklyWindowObservation; windows: unknown[] }
  | { ok: false; reason: string };

/** Single implementation of the weekly-window parsing shared by extractWeeklyWindow and formatUsageLine. */
function weeklyOutcome(res: Rec | null): WeeklyOutcome {
  if (!res) return { ok: false, reason: 'board unreachable' };
  if (res['error']) return { ok: false, reason: 'provider usage unavailable' };
  const accounts = Array.isArray(res['accounts']) ? res['accounts'] : [];
  const account = accounts.find((a): a is Rec => isRecord(a) && a['provider'] === 'anthropic' && Array.isArray(a['windows']));
  if (!account) return { ok: false, reason: 'no anthropic usage data' };
  const windows = account['windows'] as unknown[];
  const weekly = findWindow(windows, /week/i);
  if (!weekly) return { ok: false, reason: 'no weekly window' };
  const weeklyPct = weekly['usedPercent'];
  if (typeof weeklyPct !== 'number' || !Number.isFinite(weeklyPct)) return { ok: false, reason: 'weekly usage not numeric' };
  const resetsRaw = weekly['resetsAt'];
  if (typeof resetsRaw !== 'string' || Number.isNaN(new Date(resetsRaw).getTime())) return { ok: false, reason: 'weekly reset time missing' };
  return { ok: true, value: { resetsAt: resetsRaw, usedPercent: weeklyPct }, windows };
}

/**
 * Weekly usage window extracted from a provider-usage payload.
 * Returns null on any malformed input; never throws.
 */
export function extractWeeklyWindow(res: Rec | null): WeeklyWindowObservation | null {
  try {
    const out = weeklyOutcome(res);
    return out.ok ? out.value : null;
  } catch {
    return null;
  }
}

/** Accounts with a smaller numeric capacity (small free tiers) are not reported as over pace. */
const OTHER_ACCOUNT_MIN_CAPACITY = 10;

/** First /week/i window with a finite numeric usedPercent and a parseable resetsAt; malformed ones are skipped. */
function validWeeklyWindow(windows: unknown[]): { usedPercent: number; resetsAt: Date } | null {
  for (const w of windows) {
    if (!isRecord(w) || typeof w['label'] !== 'string' || !/week/i.test(w['label'])) continue;
    const usedPercent = w['usedPercent'];
    const resetsRaw = w['resetsAt'];
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || typeof resetsRaw !== 'string') continue;
    const resetsAt = new Date(resetsRaw);
    if (Number.isNaN(resetsAt.getTime())) continue;
    return { usedPercent, resetsAt };
  }
  return null;
}

/**
 * Informational clause naming non-anthropic accounts whose weekly window is over pace
 * (descriptive `pace === 'over'` label, informational only). Empty string when none; malformed entries are skipped.
 */
function otherAccountsOverPace(res: Rec | null, now: Date): string {
  try {
    const accounts = res && Array.isArray(res['accounts']) ? res['accounts'] : [];
    const entries: string[] = [];
    for (const a of accounts) {
      if (!isRecord(a) || a['provider'] === 'anthropic' || !Array.isArray(a['windows'])) continue;
      const capacity = a['capacity'];
      if (typeof capacity === 'number' && capacity < OTHER_ACCOUNT_MIN_CAPACITY) continue;
      const weekly = validWeeklyWindow(a['windows']);
      if (!weekly) continue;
      const { usedPercent: pct, resetsAt } = weekly;
      const t = computeUsageTier(pct, resetsAt, null, now);
      if (t.pace !== 'over') continue;
      const name = [a['label'], a['provider']].find((n): n is string => typeof n === 'string' && n !== '') ?? 'unknown';
      entries.push(`${name} ${Math.round(pct)}% at ${t.elapsedPct.toFixed(1)}% elapsed (resets ${resetsAt.toISOString()})`);
    }
    return entries.length === 0 ? '' : ` Other accounts over weekly pace: ${entries.join(', ')}.`;
  } catch {
    return '';
  }
}

/**
 * One-line usage-tier snapshot for the Run context; never throws on malformed input.
 * The tier comes from the anthropic account; other accounts over weekly pace are appended
 * as an informational clause only (never used for routing or throttling).
 */
export function formatUsageLine(res: Rec | null, now: Date, opts?: { boardConfigured?: boolean; timeZone?: string }): string {
  const unknown = (reason: string) => `Usage tier: unknown (${reason}); call get_provider_usage yourself.`;
  const parsed = weeklyOutcome(res);
  if (!parsed.ok) {
    return unknown(!res && opts?.boardConfigured === false ? 'board not configured (BOARD_URL unset)' : parsed.reason);
  }
  const windows = parsed.windows;
  const weeklyPct = parsed.value.usedPercent;
  const resetsRaw = parsed.value.resetsAt;
  const resetsAt = new Date(resetsRaw);
  const five = findWindow(windows, /5.?h/i);
  const fivePct = five && typeof five['usedPercent'] === 'number' && Number.isFinite(five['usedPercent']) ? five['usedPercent'] : null;
  const t = computeUsageTier(weeklyPct, resetsAt, fivePct, now, opts?.timeZone);
  const hh = String(t.localHour).padStart(2, '0');
  const zone = new Intl.DateTimeFormat('en-GB', { timeZone: opts?.timeZone }).resolvedOptions().timeZone;
  return `Usage tier (as of ${now.toISOString()}): ${t.tier} — weekly ${Math.round(weeklyPct)}% used at ${t.elapsedPct.toFixed(1)}% elapsed (${t.pace} pace, resets ${resetsAt.toISOString()}); 5h ${fivePct === null ? 'n/a' : Math.round(fivePct)}%; local ${hh}h ${zone} ${t.night ? 'night' : 'day'}. Snapshot at run start: re-check get_provider_usage only after waiting >1h in this run.${otherAccountsOverPace(res, now)}`;
}
