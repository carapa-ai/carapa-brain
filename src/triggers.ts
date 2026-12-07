import { createHash } from 'node:crypto';
import { parseExpression } from 'cron-parser';
import { z } from 'zod';
import type { BrainEvent } from './types';

// ---------------------------------------------------------------------------
// Trigger config schemas — mirrors the triggers.json format
// ---------------------------------------------------------------------------

/** Runtime tiers the board resolves to one complete launch contract (harness, model, reasoning, env). */
export const RUNTIME_TIERS = ['fast', 'balanced', 'frontier'] as const;
export type RuntimeTier = (typeof RUNTIME_TIERS)[number];

/** Optional `tier` on a trigger; mutually exclusive with `agent_cmd`/`agent_model` (see TriggerConfigSchema). */
const RuntimeTierSchema = z.enum(RUNTIME_TIERS).optional();

/** Fields every trigger type accepts. */
const commonTriggerFields = {
  context: z.string().optional(),
  agent_cmd: z.string().optional(),
  agent_model: z.string().optional(),
  tier: RuntimeTierSchema,
  /** When true, skip eval recording and waste detection for this trigger. */
  skip_eval: z.boolean().optional(),
  /** When true, this trigger is ignored during evaluation. */
  disabled: z.boolean().optional(),
};

/**
 * True when `name` is an IANA time zone that both `Intl` and cron-parser can use.
 * cron-parser only fails on an unknown zone later, while iterating ("CronDate: unhandled timestamp"),
 * so a probe iteration runs here.
 */
export function isValidTimeZone(name: string): boolean {
  if (name === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    parseExpression('* * * * *', { currentDate: new Date(0), tz: name }).next();
    return true;
  } catch {
    return false;
  }
}

export const CronTriggerSchema = z.object({
  type: z.literal('cron'),
  expression: z.string().min(1),
  priority: z.number().int(),
  ...commonTriggerFields,
  /** Fire the latest missed occurrence once after downtime (default true). `false` opts out. */
  catch_up: z.boolean().optional(),
  /** Catch-up window in minutes; overrides the default min(6 h, half the interval). */
  max_lateness_minutes: z.number().int().min(1).max(10080).optional(),
  /** IANA zone (e.g. `Europe/Helsinki`) the expression is evaluated in; UTC when absent. */
  timezone: z.string().refine(isValidTimeZone, { message: 'not a valid IANA time zone (e.g. "Europe/Helsinki")' }).optional(),
});

/**
 * External CarapaBoard event types that objectives can subscribe to.
 * These match the EventType union minus internal-only types.
 */
const EXTERNAL_EVENT_TYPES = [
  'task_completed',
  'task_failed',
  'task_question',
  'agent_answer',
  'objective_message',
  'objective_created',
  'objective_updated',
  'webhook_received',
  'self_reminder',
] as const;

export const TaskEventTriggerSchema = z.object({
  type: z.literal('task_event'),
  event: z.enum(EXTERNAL_EVENT_TYPES),
  /** All key/value pairs in filter must be present and equal in the event payload. */
  filter: z.record(z.string(), z.unknown()).optional(),
  priority: z.number().int(),
  ...commonTriggerFields,
  /** task_completed only: log a deterministic VERIFY line for clean, decision-linked merges instead of enqueueing a run. Default off. */
  auto_verify_clean: z.boolean().optional(),
});

export const ObjectiveEventTriggerSchema = z.object({
  type: z.literal('objective_event'),
  source_objective_id: z.string().min(1),
  /** Arbitrary event name emitted by the source objective (e.g. "progress_updated"). */
  event: z.string().min(1),
  priority: z.number().int(),
  ...commonTriggerFields,
});

export const ManualTriggerSchema = z.object({
  type: z.literal('manual'),
  priority: z.number().int(),
  ...commonTriggerFields,
});

export const StartupTriggerSchema = z.object({
  type: z.literal('startup'),
  priority: z.number().int(),
  ...commonTriggerFields,
});

/** Board/box service lifecycle events that a system_event trigger can subscribe to. */
export const SYSTEM_EVENT_TYPES = ['board_started', 'box_started'] as const;

export const SystemEventTriggerSchema = z.object({
  type: z.literal('system_event'),
  event: z.enum(SYSTEM_EVENT_TYPES),
  priority: z.number().int(),
  ...commonTriggerFields,
});

export const TriggerConfigSchema = z.discriminatedUnion('type', [
  CronTriggerSchema,
  TaskEventTriggerSchema,
  ObjectiveEventTriggerSchema,
  ManualTriggerSchema,
  StartupTriggerSchema,
  SystemEventTriggerSchema,
]).superRefine((trigger, ctx) => {
  // A tier resolves harness, model and reasoning together; mixing it with an
  // explicit agent_cmd/agent_model would recreate the invalid pairs it prevents.
  if (trigger.tier && (trigger.agent_cmd || trigger.agent_model)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['tier'],
      message: '`tier` cannot be combined with `agent_cmd` or `agent_model`: the tier resolves the complete harness/model/reasoning contract',
    });
  }
});

/** Default cron tick interval (worker check cadence and look-ahead window). */
export const CRON_CHECK_INTERVAL_MS = 60_000;

/** A cron whose occurrence after the next is further away than this is a one-shot: the cron worker removes it once it fires. */
export const ONE_SHOT_THRESHOLD_MS = 364 * 24 * 60 * 60 * 1000;

/**
 * The one place that decides which zone a cron expression is evaluated in:
 * the trigger's `timezone`, else UTC. Spread it into every `parseExpression` call.
 * Never pass `utc: true` together with `tz`: cron-parser lets `utc` win.
 */
export function cronParseOptions(trigger: { timezone?: string }): { utc: true } | { tz: string } {
  return trigger.timezone ? { tz: trigger.timezone } : { utc: true };
}

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

/** Local wall-clock minute (`YYYY-MM-DD HH:mm`) of an instant in `timeZone`. */
export function wallClockMinute(ms: number, timeZone: string): string {
  let fmt = wallClockFormats.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    wallClockFormats.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p['year']}-${p['month']}-${p['day']} ${p['hour']}:${p['minute']}`;
}

/**
 * Key of one cron trigger in `cron-state.json` and the worker's dedup map:
 * objective + expression + a short hash of `context`, so two triggers of one
 * objective with the same expression and different context stay apart.
 * A zoned trigger appends its zone; a UTC trigger keeps the key it always had.
 */
export function cronStateKey(
  objectiveId: string,
  expression: string,
  context: string | undefined,
  timezone?: string,
): string {
  const hash = createHash('sha256').update(context ?? '').digest('hex').slice(0, 8);
  return `${objectiveId}:${expression}:${hash}${timezone ? `:${timezone}` : ''}`;
}

export interface RejectedTrigger {
  index: number;
  issue: string;
}

export interface ParsedTriggersFile {
  triggers: TriggerConfig[];
  rejected: RejectedTrigger[];
  /** Set when the file as a whole is unusable (not an object with a `triggers` array). */
  fileError?: string;
}

/**
 * Parse a decoded triggers.json per entry so one invalid entry does not
 * discard its valid siblings. A structurally invalid file yields `fileError`.
 */
export function parseTriggersFile(raw: unknown): ParsedTriggersFile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { triggers: [], rejected: [], fileError: 'triggers.json must be an object' };
  }
  const entries = (raw as { triggers?: unknown }).triggers;
  if (!Array.isArray(entries)) {
    return { triggers: [], rejected: [], fileError: '`triggers` must be an array' };
  }
  const triggers: TriggerConfig[] = [];
  const rejected: RejectedTrigger[] = [];
  entries.forEach((entry, index) => {
    const r = TriggerConfigSchema.safeParse(entry);
    if (r.success) triggers.push(r.data);
    else rejected.push({ index, issue: r.error.issues.map((i) => `${i.path.join('.') || '(entry)'}: ${i.message}`).join('; ') });
  });
  return { triggers, rejected };
}

export type TaskEventTrigger = z.infer<typeof TaskEventTriggerSchema>;
export type ObjectiveEventTrigger = z.infer<typeof ObjectiveEventTriggerSchema>;
export type StartupTrigger = z.infer<typeof StartupTriggerSchema>;
export type SystemEventTrigger = z.infer<typeof SystemEventTriggerSchema>;
export type TriggerConfig = z.infer<typeof TriggerConfigSchema>;

// ---------------------------------------------------------------------------
// Filter matching helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if every key/value pair in `filter` is present and strictly
 * equal in `payload`. Missing keys or mismatched values return false.
 */
export function matchesFilter(
  filter: Record<string, unknown>,
  payload: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (payload[key] !== expected) return false;
  }
  return true;
}

/**
 * Returns true if a BrainEvent satisfies a task_event trigger's event type
 * and optional payload filter.
 */
export function matchesTaskEventTrigger(trigger: TaskEventTrigger, event: BrainEvent): boolean {
  if (event.type !== trigger.event) return false;
  if (trigger.filter && !matchesFilter(trigger.filter, event.payload)) return false;
  return true;
}
