import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface RunToolCall {
  id: string | null;
  name: string;
  kind: string;
  input: Record<string, unknown>;
}

export interface RunMetrics {
  version: 1;
  harness: string | null;
  model: string | null;
  sessionId: string | null;
  durationMs: number | null;
  exitCode: number;
  status: 'success' | 'error';
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    cacheWriteTokens: number | null;
    reasoningOutputTokens: number | null;
    raw: unknown;
  } | null;
  cost: { amount: number; currency: string; pricingModel: string; source: string } | null;
  costUsd: number | null;
  steps: number;
  toolCalls: RunToolCall[];
}

export async function readRunMetrics(runDir: string): Promise<RunMetrics | null> {
  try {
    const parsed = JSON.parse(await readFile(join(runDir, 'metrics.json'), 'utf8')) as RunMetrics;
    return parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** Identity of a tool call: tool name plus canonical (key-sorted) JSON of its input. */
export function callKey(name: string, input: unknown): string {
  try {
    return `${name}:${JSON.stringify(canonicalize(input)) ?? String(input)}`;
  } catch {
    return `${name}:${String(input)}`;
  }
}

/** Tool name without an MCP prefix (`mcp__carapa-board__recall` -> `recall`). */
function bareToolName(name: string): string {
  const i = name.lastIndexOf('__');
  return i >= 0 ? name.slice(i + 2) : name;
}

export function summarizeToolCalls(toolCalls: RunToolCall[]) {
  let tasksCreated = 0;
  let messagesOut = 0;
  let memoryCalls = 0;
  let recallCalls = 0;
  let taskManagement = 0;
  let fileReads = 0;
  let redundantCalls = 0;
  const seen = new Set<string>();
  const unique = new Set<string>();

  for (const { name, input } of toolCalls) {
    const key = callKey(name, input);
    if (seen.has(key)) redundantCalls++;
    else seen.add(key);
    unique.add(name);
    if (bareToolName(name) === 'recall') recallCalls++;
    if (name === 'create_task') tasksCreated++;
    else if (name === 'send_message' || name === 'notify_user') messagesOut++;
    else if (name === 'memorize' || name === 'recall' || name === 'forget') memoryCalls++;
    else if (name === 'update_task' || name === 'add_task_comment' || name === 'list_tasks' || name === 'get_task') taskManagement++;
    else if (name === 'Read') fileReads++;
  }

  return {
    tasksCreated,
    messagesOut,
    memoryCalls,
    recallCalls,
    taskManagement,
    fileReads,
    totalToolCalls: toolCalls.length,
    uniqueToolNames: unique.size,
    redundantCalls,
  };
}

const MIN_CITED_ID_LENGTH = 8;
const ID_CHAR = /[A-Za-z0-9_-]/;

/** True when `id` occurs in `text` as a whole id (not followed by an id character). */
function containsId(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) {
    const next = text[at + id.length];
    if (next === undefined || !ID_CHAR.test(next)) return true;
  }
  return false;
}

/**
 * Injected memory ids that appear in any tool call input (any tool, e.g. a Bash grep
 * or a log write), in injected order, deduped. Case-sensitive; ids under 8 chars are
 * ignored as too ambiguous; calls whose input cannot be serialized are skipped.
 */
export function citedMemoryIds(toolCalls: RunToolCall[], injectedIds: string[]): string[] {
  const candidates = [...new Set(injectedIds)].filter(id => id.length >= MIN_CITED_ID_LENGTH);
  if (!candidates.length) return [];
  const inputs: string[] = [];
  for (const { input } of toolCalls) {
    try {
      const text = JSON.stringify(input);
      if (typeof text === 'string') inputs.push(text);
    } catch { /* unserializable input: skip this call */ }
  }
  return candidates.filter(id => inputs.some(text => containsId(text, id)));
}
