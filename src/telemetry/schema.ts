import type { EventType } from '../types';

/**
 * Closed telemetry schema: the only event names, metric names, attribute keys and attribute types
 * that can reach a sink. `filterAttributes` drops everything else before the local file and OTLP.
 */

/** Runtime list of `EventType`; the type check below fails when an event type is added without it. */
const EVENT_TYPES = [
  'task_completed', 'task_failed', 'task_question', 'agent_answer', 'objective_message',
  'objective_created', 'objective_updated', 'webhook_received', 'self_reminder', 'shared_knowledge',
  'deploy_ready', 'board_started', 'box_started', 'cron_triggered', 'objective_event',
  'objective_assessed', 'startup', 'agent_invoked', 'agent_interrupted',
] as const satisfies readonly EventType[];
export type EventTypesComplete = Exclude<EventType, (typeof EVENT_TYPES)[number]> extends never ? true : never;

const TRIGGER_TYPES: readonly string[] = [...EVENT_TYPES, 'other'];

/** `trigger_type` value for an event type: the type itself, or `other` when it is not in the list. */
export function triggerTypeAttribute(type: string): string {
  return EVENT_TYPES.includes(type as EventType) ? type : 'other';
}

export type AttributeDef =
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'boolean' }
  /** Integer in [min, max]; `bucket` rounds the (already validated) value to the nearest multiple. */
  | { kind: 'int'; min: number; max: number; bucket?: number }
  /** Number in [min, max], rounded to one decimal after validation. */
  | { kind: 'decimal'; min: number; max: number };

export type AttributeValue = string | number | boolean;

export interface EventDef {
  /** Counter name; numeric attributes become histograms named `<metric>.<attribute>`. */
  metric: string;
  attributes: Record<string, AttributeDef>;
}

export const DROPPED_ATTRIBUTES_METRIC = 'carapa.telemetry.dropped_attributes';

export const EVENTS: Record<string, EventDef> = {
  objective_run: {
    metric: 'carapa.telemetry.objective_run',
    attributes: {
      trigger_type: { kind: 'enum', values: TRIGGER_TYPES },
      recall_outcome: { kind: 'enum', values: ['ok', 'empty', 'error', 'disabled'] },
      recall_query_source: { kind: 'enum', values: ['handoff', 'trigger', 'fallback', 'none'] },
      recall_query_terms: { kind: 'int', min: 0, max: 100 },
      recall_injected: { kind: 'int', min: 0, max: 100 },
      recall_cited: { kind: 'int', min: 0, max: 100 },
      recent_lines: { kind: 'int', min: 0, max: 20 },
      recall_chars: { kind: 'int', min: 0, max: 100_000, bucket: 100 },
      curator_injected: { kind: 'int', min: 0, max: 100 },
      curator_brief: { kind: 'boolean' },
      recall_calls: { kind: 'int', min: 0, max: 1000 },
      score: { kind: 'decimal', min: 0, max: 10 },
      no_output: { kind: 'boolean' },
    },
  },
};

/** Value accepted by `def`, normalised (bucketed / rounded), or `undefined` when it must be dropped. */
function accept(def: AttributeDef, value: unknown): AttributeValue | undefined {
  switch (def.kind) {
    case 'enum':
      return typeof value === 'string' && def.values.includes(value) ? value : undefined;
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined;
    case 'int':
      // Bounds and integer-ness are checked on the original value, before bucketing.
      if (typeof value !== 'number' || !Number.isInteger(value) || value < def.min || value > def.max) return undefined;
      return def.bucket ? Math.round(value / def.bucket) * def.bucket : value;
    case 'decimal':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < def.min || value > def.max) return undefined;
      return Math.round(value * 10) / 10;
  }
}

/**
 * Keep only allowlisted keys with a valid value. Returns the clean attributes and how many keys were
 * dropped (unknown key, wrong type, out of range, free string); `undefined` for an unknown event.
 */
export function filterAttributes(
  event: string,
  raw: Record<string, unknown>,
): { attributes: Record<string, AttributeValue>; dropped: number } | undefined {
  if (!Object.hasOwn(EVENTS, event)) return undefined;
  const defs = EVENTS[event]!.attributes;
  const attributes: Record<string, AttributeValue> = {};
  let dropped = 0;
  for (const key of Object.keys(raw)) {
    const def = Object.hasOwn(defs, key) ? defs[key] : undefined;
    const value = def ? accept(def, raw[key]) : undefined;
    if (value === undefined) dropped++;
    else attributes[key] = value;
  }
  return { attributes, dropped };
}
