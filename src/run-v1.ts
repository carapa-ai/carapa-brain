import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface RunV1Manifest {
  format: 'carapa-run';
  version: 1;
  harness: string;
  requestedModel: string | null;
}

export type RunV1Error = { message: string; code?: string; details?: unknown };

export type RunV1ToolStatus = 'started' | 'in_progress' | 'completed' | 'failed';

export type RunV1Event =
  | { type: 'session'; id: string; status: 'started' | 'resumed' }
  | {
    type: 'run';
    status: 'started' | 'in_progress' | 'completed' | 'interrupted' | 'failed';
    model?: string;
    reasoningEffort?: string;
    mode?: string;
    stopReason?: string;
    error?: RunV1Error;
    metrics?: { durationMs?: number; timeToFirstOutputMs?: number; costUsd?: number; contextSize?: number };
  }
  | { type: 'message_delta'; id: string; role: 'assistant' | 'system'; delta: string }
  | {
    type: 'message';
    id: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    format?: 'markdown' | 'text';
    status: 'completed' | 'interrupted';
  }
  | { type: 'thought_delta'; id: string; delta: string }
  | { type: 'thought'; id: string; content: string; format?: 'markdown' | 'text'; status: 'completed' | 'interrupted' }
  | {
    type: 'tool_call';
    id: string;
    status: RunV1ToolStatus;
    name?: string;
    category?: 'execute' | 'read' | 'edit' | 'search' | 'mcp' | 'other';
    input?: unknown;
    outputDelta?: unknown;
    output?: unknown;
    exitCode?: number | null;
    error?: RunV1Error;
  }
  | {
    type: 'interaction';
    id: string;
    status: 'requested' | 'answered' | 'cancelled';
    questions?: unknown[];
    answers?: Record<string, string[]>;
  }
  | {
    type: 'plan';
    id: string;
    entries: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' }>;
  }
  | {
    type: 'usage';
    scope: 'incremental' | 'cumulative';
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    reasoningOutputTokens?: number;
    cacheTtlSeconds?: number;
  }
  | { type: 'background_tasks'; tasks: Array<{ id: string; description: string; startedAt: number }> }
  | { type: 'error'; message: string; fatal: boolean; code?: string; details?: unknown };

export interface RunV1ToolCall {
  id: string;
  /** Taken from any event of the id; '' when none carried a name. */
  name: string;
  /** Last defined input. */
  input: unknown;
  /** Status, output and error come from the last event of the id. */
  status: RunV1ToolStatus;
  output: unknown;
  error: RunV1Error | undefined;
}

/** One event per non-empty line; lines that are not JSON or lack a string `type` are skipped. */
export function parseRunV1Events(text: string): RunV1Event[] {
  const events: RunV1Event[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof (parsed as { type?: unknown }).type === 'string') {
        events.push(parsed as RunV1Event);
      }
    } catch { /* partial or malformed line */ }
  }
  return events;
}

async function readManifest(runDir: string): Promise<RunV1Manifest | null> {
  try {
    const parsed = JSON.parse(await readFile(join(runDir, 'output.v1.meta.json'), 'utf-8')) as Partial<RunV1Manifest> | null;
    return parsed && parsed.format === 'carapa-run' && parsed.version === 1 ? (parsed as RunV1Manifest) : null;
  } catch {
    return null;
  }
}

/** `null` when `output.v1.jsonl` is missing. A terminal run event is not required. */
export async function readRunV1(
  runDir: string,
): Promise<{ manifest: RunV1Manifest | null; events: RunV1Event[] } | null> {
  let raw: string;
  try {
    raw = await readFile(join(runDir, 'output.v1.jsonl'), 'utf-8');
  } catch {
    return null;
  }
  return { manifest: await readManifest(runDir), events: parseRunV1Events(raw) };
}

/** The part of a tool name after the last `__` or `/` (`mcp__x__create_task`, `x/create_task`). */
export function bareToolName(name: string): string {
  const afterUnderscores = name.lastIndexOf('__');
  const afterSlash = name.lastIndexOf('/');
  return name.slice(Math.max(afterUnderscores < 0 ? 0 : afterUnderscores + 2, afterSlash + 1));
}

/** One entry per tool-call id, in first-seen order. */
export function runV1ToolCalls(events: RunV1Event[]): RunV1ToolCall[] {
  const calls = new Map<string, RunV1ToolCall>();
  for (const ev of events) {
    if (ev.type !== 'tool_call' || typeof ev.id !== 'string') continue;
    const prev = calls.get(ev.id);
    calls.set(ev.id, {
      id: ev.id,
      name: (typeof ev.name === 'string' && ev.name) || prev?.name || '',
      input: ev.input !== undefined ? ev.input : prev?.input,
      status: ev.status,
      output: ev.output,
      error: ev.error,
    });
  }
  return [...calls.values()];
}
