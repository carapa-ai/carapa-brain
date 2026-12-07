import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { uniqueTmpPath } from './atomic-tmp.js';
import { config } from './config.js';
import type { LLMEndpointConfig, LLMResponse } from './llm-client.js';
import { logger } from './logger.js';
import { objectiveFolderExists } from './objective-dir.js';

export type LLMStepKind = 'curator' | 'reflection' | 'reflector';

export interface LLMStepMetric {
  stepId: string;
  parentRunId: string;
  kind: LLMStepKind;
  attempt: number;
  timestamp: string;
  durationMs: number;
  model: string;
  baseUrl: string;
  wireApi: 'chat_completions' | 'responses';
  reasoningEffort: string | null;
  status: 'completed' | 'failed';
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  /** Input tokens served from the provider's prompt cache (absent on older lines). */
  cachedInputTokens: number | null;
  /** Input tokens written to the provider's prompt cache (absent on older lines). */
  cacheWriteTokens: number | null;
  /** Output tokens spent on reasoning (null when the provider omits it or on older lines). */
  reasoningTokens: number | null;
  /** Persisted response text so support-step output can be inspected in the UI. */
  output: string | null;
  error: string | null;
}

const STEPS_FILE = 'llm-steps.jsonl';
const ARCHIVE_FILE = 'llm-steps.archive.jsonl';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
/** Files at or below this size are not worth pruning. */
const PRUNE_MIN_BYTES = 256 * 1024;

/** Per-folder promise chain: appends and prunes of one objective folder never interleave. */
const folderChains = new Map<string, Promise<void>>();

function serialized<T>(folder: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(folder);
  const result = (folderChains.get(key) ?? Promise.resolve()).then(task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  folderChains.set(key, tail);
  void tail.then(() => {
    if (folderChains.get(key) === tail) folderChains.delete(key);
  });
  return result;
}

async function writeSynced(path: string, data: string, flag: 'a' | 'w'): Promise<void> {
  const handle = await open(path, flag);
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** True when the line is a JSON row whose `timestamp` parses and is older than `cutoffMs`. */
function isOlderThan(line: string, cutoffMs: number): boolean {
  try {
    const row = JSON.parse(line) as { timestamp?: unknown } | null;
    const ts = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN;
    return Number.isFinite(ts) && ts < cutoffMs;
  } catch {
    return false;
  }
}

/**
 * Move rows older than `retentionDays` from `llm-steps.jsonl` to `llm-steps.archive.jsonl`
 * (order kept), then replace the live file via temp file + rename. Unparsable lines and rows
 * without a valid timestamp stay. The archive is written (fsynced) first, so a crash in between
 * can duplicate archived rows but never lose any. Returns the number of archived rows; throws on
 * I/O failure, leaving the original file untouched. `retentionDays <= 0` is a no-op.
 */
export async function pruneLLMStepMetrics(
  objectiveFolder: string,
  retentionDays: number,
  opts: { now?: number; /** Test seam to simulate a rename failure. */ rename?: typeof rename } = {},
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoffMs = (opts.now ?? Date.now()) - retentionDays * DAY_MS;
  const stepsPath = join(objectiveFolder, STEPS_FILE);
  return serialized(objectiveFolder, async () => {
    let raw: string;
    try {
      raw = await readFile(stepsPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }
    const old: string[] = [];
    const kept: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      (isOlderThan(line, cutoffMs) ? old : kept).push(line);
    }
    if (old.length === 0) return 0;

    await writeSynced(join(objectiveFolder, ARCHIVE_FILE), `${old.join('\n')}\n`, 'a');
    const tmpPath = uniqueTmpPath(stepsPath);
    try {
      await writeSynced(tmpPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'w');
      await (opts.rename ?? rename)(tmpPath, stepsPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
    return old.length;
  });
}

let retentionDaysCache: number | null = null;

/** `LLM_STEPS_RETENTION_DAYS`: a non-negative integer (0 disables); anything else falls back to 30 with one warning. */
function resolveRetentionDays(): number {
  if (retentionDaysCache !== null) return retentionDaysCache;
  const raw = config.LLM_STEPS_RETENTION_DAYS?.trim();
  let days = DEFAULT_RETENTION_DAYS;
  if (raw) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) days = n;
    else logger.warn({ value: raw }, `Invalid LLM_STEPS_RETENTION_DAYS; using ${DEFAULT_RETENTION_DAYS}`);
  }
  retentionDaysCache = days;
  return days;
}

const lastPruneAt = new Map<string, number>();

/**
 * Run-stats hook: prune at most once per 24 h per objective folder (in-memory), and only when
 * `llm-steps.jsonl` exceeds 256 KB. Never throws; failures are logged at warn.
 */
export async function maybePruneLLMStepMetrics(objectiveFolder: string): Promise<void> {
  try {
    const days = resolveRetentionDays();
    if (days <= 0) return;
    const key = resolve(objectiveFolder);
    const now = Date.now();
    if (now - (lastPruneAt.get(key) ?? 0) < DAY_MS) return;
    const size = await stat(join(objectiveFolder, STEPS_FILE)).then(
      (s) => s.size,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return 0;
        throw err;
      },
    );
    if (size <= PRUNE_MIN_BYTES) return;
    lastPruneAt.set(key, now);
    const archived = await pruneLLMStepMetrics(objectiveFolder, days, { now });
    if (archived > 0) logger.info({ objectiveFolder, archived, retentionDays: days }, 'Pruned llm-steps.jsonl');
  } catch (err) {
    logger.warn({ err, objectiveFolder }, 'Failed to prune llm-steps.jsonl');
  }
}

export async function appendLLMStepMetric(
  objectiveFolder: string,
  args: {
    parentRunId: string;
    kind: LLMStepKind;
    attempt?: number;
    startedAtMs: number;
    /** Absent when the runtime could not be resolved (recorded as model `unresolved`). */
    config?: LLMEndpointConfig;
    response?: LLMResponse;
    error?: unknown;
    /** Persisted as `output` instead of the response text (e.g. a size summary when the text is too large to store). */
    outputSummary?: string;
  },
): Promise<void> {
  const attempt = args.attempt ?? 1;
  const error = args.error instanceof Error ? args.error.message : args.error ? String(args.error) : null;
  const metric: LLMStepMetric = {
    stepId: `${args.parentRunId}:${args.kind}:${attempt}`,
    parentRunId: args.parentRunId,
    kind: args.kind,
    attempt,
    timestamp: new Date(args.startedAtMs).toISOString(),
    durationMs: Math.max(0, Date.now() - args.startedAtMs),
    model: args.config?.model ?? 'unresolved',
    baseUrl: args.config?.baseUrl ?? '',
    wireApi: args.config?.wireApi ?? 'chat_completions',
    reasoningEffort: args.config?.reasoningEffort ?? null,
    status: error ? 'failed' : 'completed',
    inputTokens: args.response?.usage?.prompt_tokens ?? null,
    outputTokens: args.response?.usage?.completion_tokens ?? null,
    totalTokens: args.response?.usage?.total_tokens ?? null,
    cachedInputTokens: args.response?.usage?.cached_input_tokens ?? null,
    cacheWriteTokens: args.response?.usage?.cache_write_tokens ?? null,
    reasoningTokens: args.response?.usage?.reasoning_tokens ?? null,
    output: args.outputSummary !== undefined ? args.outputSummary : (args.response?.content ?? null),
    error,
  };

  try {
    // Never recreate a deleted objective's root: skip the write instead.
    if (!(await objectiveFolderExists(objectiveFolder))) {
      logger.warn({ parentRunId: args.parentRunId, kind: args.kind }, 'LLM step metric not recorded: objective folder missing');
      return;
    }
    await serialized(objectiveFolder, async () => {
      const handle = await open(join(objectiveFolder, STEPS_FILE), 'a');
      try {
        await handle.writeFile(`${JSON.stringify(metric)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
    });
  } catch (writeError) {
    logger.warn(
      { err: writeError, parentRunId: args.parentRunId, kind: args.kind },
      'Failed to persist LLM step metrics',
    );
  }
}
