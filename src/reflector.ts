/**
 * Reflector — condenses session-reflections.md when it grows too large.
 *
 * Uses an LLM to merge redundant rules, remove generic advice,
 * and reduce the file size while preserving important knowledge.
 */

import { readFile, writeFile, rename, unlink, stat, mkdir } from 'fs/promises';
import { join, dirname, basename } from 'path';
import { projectIdFromObjectiveFolder, resolveSupportLLMConfig } from './support-runtime.js';
import { logger } from './logger.js';
import { llmComplete, type LLMResponse } from './llm-client.js';
import { config } from './config.js';
import { appendLLMStepMetric } from './llm-step-metrics.js';
import { loadPromptWithOverride, renderPromptTemplate, warnMissingPlaceholders } from './prompt-loader.js';
import { buildCoveredBlock, COVERED_DELIMITER, loadCoveredRules } from './reflector-covered-rules.js';
import { formatSessionReflectionsRule, FRONTMATTER_PATTERN, PENDING_RULES_FILE } from './session-reflections-rule.js';

const REFLECTOR_FALLBACK = `You are condensing an agent's behavioral rules file. The input contains rules extracted from past sessions. Many entries are redundant, outdated, or too generic.

Your job:
1. Merge duplicate or overlapping rules into single entries
2. Remove generic software engineering advice that any competent agent already knows
3. Keep only project-specific, hard-won lessons and concrete behavioral constraints
4. Preserve the markdown format with "- " prefixed bullet points
5. Keep date references for context but remove redundant timestamps

Output ONLY the condensed rules in markdown. Start with "# Session Reflections" header.
Target: reduce to 50% or less of the original line count.

## Output budget
At most {{budgetBytes}} bytes. Merge into the existing ### categories listed here: {{existingHeadings}}. Create a new category only if none fits.`;

/** Back-off window after a transient failed condensation attempt (LLM/IO error, file changed meanwhile). */
const BACKOFF_MS = 60 * 60 * 1000;
/**
 * Lines the file must grow by after a failure before condensation is retried. After a `transient` failure
 * this is an early retry (else BACKOFF_MS applies); after `not_shorter`/`invalid_output` it is the only way
 * to retry, since the model would return the same text. The failure record is persisted per objective in
 * `.agent/reflections/reflector-state.json`, so it survives restarts.
 */
const BACKOFF_GROWTH_LINES = 20;
/** Failure record file in the objective's `.agent/reflections/` folder (not auto-loaded). */
const REFLECTOR_STATE_FILE = 'reflector-state.json';
/** Pending rules older than this are appended verbatim if condensation keeps failing. */
const PENDING_FALLBACK_AGE_MS = 12 * 60 * 60 * 1000;
/** Pending rules this many times the min-growth lines are appended verbatim if condensation fails. */
const PENDING_FALLBACK_GROWTH_FACTOR = 3;
/** Last successful fold per rules file (in-memory). */
const lastFoldAt = new Map<string, number>();
/** Line count written by the last successful condensation per file (in-memory). */
const lastCondensedLines = new Map<string, number>();
/** Why a condensation did not rewrite the rules file. */
export type CondenseFailureReason = 'not_shorter' | 'invalid_output' | 'transient';
const FAILURE_REASONS: readonly string[] = ['not_shorter', 'invalid_output', 'transient'];
type FailureRecord = { at: number; lineCount: number; reason: CondenseFailureReason };
type CondenseResult = { ok: true } | { ok: false; reason: CondenseFailureReason };
const CONDENSED: CondenseResult = { ok: true };
const failed = (reason: CondenseFailureReason): CondenseResult => ({ ok: false, reason });
/** Last failed condensation per file (in-memory cache of the persisted record). */
const failedAttempts = new Map<string, FailureRecord>();
/** Rules files whose unreadable state file was already logged. */
const warnedStateFiles = new Set<string>();
/** Consecutive condensations that failed on a truncated LLM response (in-memory). */
const truncationStreaks = new Map<string, { count: number; at: number }>();
/** Consecutive truncations after which full-file retries stop until the long back-off elapses. */
const MAX_CONSECUTIVE_TRUNCATIONS = 3;
/** Back-off after MAX_CONSECUTIVE_TRUNCATIONS truncated condensations. */
const TRUNCATION_BACKOFF_MS = 24 * 60 * 60 * 1000;
/** Max LLM calls (chunks) per chunked condensation; newer sections beyond this stay verbatim. */
const MAX_CHUNKS_PER_CONDENSE = 4;
const H1_RE = /^# Session Reflections[^\n]*\n?/;

/** True when condensed output lacks the H1 header or any '## ' section, or echoes the covered-rules delimiter. */
const hasInvalidHeaders = (condensed: string): boolean =>
  !condensed.startsWith('# Session Reflections') || !condensed.includes('## ') || condensed.includes(COVERED_DELIMITER);

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf-8');
const lineCount = (text: string): number => (text === '' ? 0 : text.split('\n').length);

function inTruncationBackoff(filePath: string): boolean {
  const streak = truncationStreaks.get(filePath);
  return !!streak && streak.count >= MAX_CONSECUTIVE_TRUNCATIONS && Date.now() - streak.at < TRUNCATION_BACKOFF_MS;
}

/** Split lines into pieces of at most maxChars at line boundaries (a single longer line stays alone). */
function splitAtLines(lines: string[], maxChars: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (cur.length && len + line.length + 1 > maxChars) {
      out.push(cur.join('\n'));
      cur = [];
      len = 0;
    }
    cur.push(line);
    len += line.length + (cur.length > 1 ? 1 : 0);
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

/** Split lines at lines starting with `prefix`, keeping each heading with its content. */
function splitAtHeading(lines: string[], prefix: string): string[][] {
  const parts: string[][] = [];
  let cur: string[] = [];
  for (const line of lines) {
    if (line.startsWith(prefix) && cur.length) {
      parts.push(cur);
      cur = [];
    }
    cur.push(line);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/**
 * Merge `### ` sections that share the same heading text within one `## ` parent (text before the first
 * `## ` is its own parent). The first occurrence keeps its position; later bodies are appended to it.
 * Returns the input unchanged when there are no duplicates.
 */
export function mergeDuplicateCategories(markdown: string): string {
  let changed = false;
  const trimEnd = (lines: string[]): string[] => {
    const out = [...lines];
    while (out.length && out[out.length - 1]!.trim() === '') out.pop();
    return out;
  };
  const lines = splitAtHeading(markdown.split('\n'), '## ').flatMap((parent) => {
    const seen = new Map<string, string[]>();
    const kept: string[][] = [];
    for (const part of splitAtHeading(parent, '### ')) {
      const heading = part[0]!;
      const first = heading.startsWith('### ') ? seen.get(heading.trim()) : undefined;
      if (first) {
        first.push(...trimEnd(part.slice(1)));
        changed = true;
        continue;
      }
      if (heading.startsWith('### ')) {
        const block = trimEnd(part);
        seen.set(heading.trim(), block);
        kept.push(block);
      } else {
        kept.push(part);
      }
    }
    // Each ### block ends with exactly one blank separator, added here so merged bodies stay contiguous.
    return kept.flatMap((block) => (block[0]?.startsWith('### ') ? [...block, ''] : block));
  });
  return changed ? lines.join('\n') : markdown;
}

/**
 * Split a rules body into section groups, each at most maxChars. A '## ' section longer than maxChars is
 * split at '### ' headings, then at line boundaries; a single line longer than maxChars stays alone.
 */
function groupSections(body: string, maxChars: number): string[] {
  const pieces: string[] = [];
  for (const sec of splitAtHeading(body.split('\n'), '## ')) {
    if (sec.join('\n').length <= maxChars) {
      pieces.push(sec.join('\n'));
      continue;
    }
    for (const sub of splitAtHeading(sec, '### ')) {
      pieces.push(...splitAtLines(sub, maxChars));
    }
  }
  const groups: string[] = [];
  let group = '';
  for (const piece of pieces) {
    if (group && group.length + piece.length + 1 > maxChars) {
      groups.push(group);
      group = '';
    }
    group = group ? `${group}\n${piece}` : piece;
  }
  if (group) groups.push(group);
  return groups;
}

const failureStatePath = (objectiveFolder: string): string =>
  join(objectiveFolder, '.agent', 'reflections', REFLECTOR_STATE_FILE);

/** Read the persisted failure records; a missing, corrupt or malformed file yields no record. */
async function readFailureState(objectiveFolder: string, filePath: string): Promise<Record<string, FailureRecord>> {
  const statePath = failureStatePath(objectiveFolder);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(statePath, 'utf-8'));
  } catch (err: any) { // any — need to check Node.js error .code property
    if (err?.code !== 'ENOENT' && !warnedStateFiles.has(filePath)) {
      warnedStateFiles.add(filePath);
      logger.debug({ err, statePath }, 'Reflector state file unreadable, treating as no recorded failure');
    }
    return {};
  }
  const out: Record<string, FailureRecord> = {};
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
  for (const [key, rec] of Object.entries(parsed)) {
    const r = rec as Partial<FailureRecord> | null;
    if (r && Number.isFinite(r.at) && Number.isFinite(r.lineCount) && FAILURE_REASONS.includes(r.reason as string)) {
      out[key] = { at: r.at!, lineCount: r.lineCount!, reason: r.reason! };
    }
  }
  return out;
}

async function writeFailureState(objectiveFolder: string, state: Record<string, FailureRecord>): Promise<void> {
  const statePath = failureStatePath(objectiveFolder);
  try {
    await mkdir(dirname(statePath), { recursive: true });
    await writeAtomic(statePath, JSON.stringify(state, null, 2));
  } catch (err) {
    logger.warn({ err, statePath }, 'Failed to persist reflector failure record');
  }
}

async function loadFailure(filePath: string, objectiveFolder?: string): Promise<FailureRecord | undefined> {
  const cached = failedAttempts.get(filePath);
  if (cached || !objectiveFolder) return cached;
  const stored = (await readFailureState(objectiveFolder, filePath))[filePath];
  if (stored) failedAttempts.set(filePath, stored);
  return stored;
}

async function recordFailure(filePath: string, record: FailureRecord, objectiveFolder?: string): Promise<void> {
  failedAttempts.set(filePath, record);
  if (!objectiveFolder) return;
  const state = await readFailureState(objectiveFolder, filePath);
  state[filePath] = record;
  await writeFailureState(objectiveFolder, state);
}

/** Forget the failure record (memory and disk), e.g. after the rules file was rewritten. */
async function clearFailure(filePath: string, objectiveFolder?: string): Promise<void> {
  failedAttempts.delete(filePath);
  if (!objectiveFolder) return;
  const state = await readFailureState(objectiveFolder, filePath);
  if (!(filePath in state)) return;
  delete state[filePath];
  await writeFailureState(objectiveFolder, state);
}

/**
 * Check if a reflections file needs condensation, and run it if so.
 * @param filePath - absolute path to session-reflections.md
 * @param maxLines - threshold above which condensation is triggered
 * @param parentRunId - runId of the reflected session, recorded on the llm-steps row
 * @returns true if condensation was attempted.
 */
export async function reflectIfNeeded(filePath: string, maxLines: number, objectiveFolder?: string, projectId?: string, parentRunId?: string, minGrowthLines: number = config.REFLECTOR_MIN_GROWTH_LINES): Promise<boolean> {
  let folded = false;
  // Shared across the fold and the follow-up condense so llm-steps stepIds stay unique per run.
  const attempts = { n: 0 };
  if (objectiveFolder) {
    folded = await foldPendingRules(filePath, join(objectiveFolder, '.agent', 'reflections', PENDING_RULES_FILE), objectiveFolder, projectId, parentRunId, minGrowthLines, attempts);
  }
  let content: string;
  try {
    content = await readFile(filePath, 'utf-8');
  } catch (err: any) { // any — need to check Node.js error .code property
    if (err?.code === 'ENOENT') return folded;
    throw err;
  }
  const lineCount = content.split('\n').length;

  if (folded || lineCount <= maxLines) {
    return folded;
  }

  const lastCondensed = lastCondensedLines.get(filePath);
  if (lastCondensed !== undefined && lineCount - lastCondensed < minGrowthLines) {
    logger.info({ filePath, lineCount, lastCondensed, minGrowthLines }, 'Reflector skipped: insufficient growth since last condensation');
    return false;
  }

  if (inTruncationBackoff(filePath)) {
    logger.info({ filePath, lineCount }, 'Reflector backing off after repeated truncations, skipping');
    return false;
  }

  const failure = await loadFailure(filePath, objectiveFolder);
  if (failure && lineCount - failure.lineCount < BACKOFF_GROWTH_LINES) {
    // Same input gives the same output: only growth retries a not_shorter/invalid_output failure.
    const waiting = failure.reason !== 'transient' || Date.now() - failure.at < BACKOFF_MS;
    if (waiting) {
      logger.info({ filePath, lineCount, reason: failure.reason }, 'Reflector backing off after failed condensation, skipping');
      return false;
    }
  }

  logger.info(
    { filePath, lineCount, threshold: maxLines },
    'session-reflections.md exceeds threshold, running reflector',
  );

  const result = await condenseReflections(filePath, content, objectiveFolder, projectId, parentRunId, content, attempts);
  if (!result.ok) await recordFailure(filePath, { at: Date.now(), lineCount, reason: result.reason }, objectiveFolder);
  return true;
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmp, content, 'utf-8');
    await rename(tmp, path);
  } catch (err) {
    try { await unlink(tmp); } catch {}
    throw err;
  }
}

/** True only when the file (ENOENT = '') still equals `expected`. */
async function fileUnchanged(path: string, expected: string): Promise<boolean> {
  try {
    return (await readFile(path, 'utf-8')) === expected;
  } catch (err: any) { // any — need to check Node.js error .code property
    if (err?.code === 'ENOENT') return expected === '';
    throw err;
  }
}

/** Age (ms) of the oldest pending block, from its first header timestamp, else file mtime. */
async function pendingAgeMs(pendingPath: string, pending: string): Promise<number> {
  const ts = pending.match(/^## Reflection — .*? \(([^)]+)\)/m)?.[1];
  const parsed = ts ? Date.parse(ts) : NaN;
  if (!Number.isNaN(parsed)) return Date.now() - parsed;
  return Date.now() - (await stat(pendingPath)).mtimeMs;
}

/**
 * Fold staged rules (pending-rules.md) into the rules file in batches, so the
 * auto-loaded rules directory rarely changes. Pending is cleared only after the
 * rules file was written successfully.
 * @returns true if pending was folded into the rules file.
 */
export async function foldPendingRules(rulesPath: string, pendingPath: string, objectiveFolder?: string, projectId?: string, parentRunId?: string, minGrowthLines: number = config.REFLECTOR_MIN_GROWTH_LINES, attempts: { n: number } = { n: 0 }): Promise<boolean> {
  let pending: string;
  try {
    pending = await readFile(pendingPath, 'utf-8');
  } catch (err: any) { // any — need to check Node.js error .code property
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (!pending.trim()) return false;
  const pendingLines = pending.trim().split('\n').length;
  if (pendingLines < minGrowthLines) return false;

  let existing = '';
  try {
    existing = await readFile(rulesPath, 'utf-8');
  } catch (err: any) { // any — need to check Node.js error .code property
    if (err?.code !== 'ENOENT') throw err;
  }

  let lastFold = lastFoldAt.get(rulesPath);
  if (lastFold === undefined) {
    try { lastFold = (await stat(rulesPath)).mtimeMs; } catch { lastFold = 0; }
  }
  if (Date.now() - lastFold < config.REFLECTOR_FOLD_INTERVAL_MS) return false;

  const base = existing.trim() ? existing : '# Session Reflections\n';
  const combined = `${base.trimEnd()}\n${pending}`;

  let ok = false;
  try {
    if (inTruncationBackoff(rulesPath)) {
      logger.info({ rulesPath }, 'Skipping condensation: backing off after repeated truncations');
    } else {
      ok = (await condenseReflections(rulesPath, combined, objectiveFolder, projectId, parentRunId, existing, attempts)).ok;
    }
  } catch (err) {
    logger.error({ err, rulesPath }, 'Folding pending rules failed');
  }

  if (!ok) {
    const tooOld = (await pendingAgeMs(pendingPath, pending)) >= PENDING_FALLBACK_AGE_MS;
    const tooBig = pendingLines >= minGrowthLines * PENDING_FALLBACK_GROWTH_FACTOR;
    if (!tooOld && !tooBig) return false;
    logger.warn({ rulesPath, pendingLines, tooOld, tooBig }, 'Condensation failed, appending pending rules verbatim');
    try {
      await mkdir(dirname(rulesPath), { recursive: true });
      if (!(await fileUnchanged(rulesPath, existing))) {
        logger.warn({ rulesPath }, 'Rules file changed during condensation, skipping write');
        return false;
      }
      await writeAtomic(rulesPath, formatSessionReflectionsRule(combined));
    } catch (err) {
      logger.error({ err, rulesPath }, 'Failed to append pending rules, keeping pending');
      return false;
    }
    await clearFailure(rulesPath, objectiveFolder);
  }

  lastFoldAt.set(rulesPath, Date.now());
  try {
    // Keep anything appended while folding.
    const current = await readFile(pendingPath, 'utf-8');
    if (current.startsWith(pending)) {
      await writeFile(pendingPath, current.slice(pending.length), 'utf-8');
    } else {
      logger.warn({ pendingPath }, 'pending-rules changed during fold, not cleared');
    }
  } catch (err) {
    logger.error({ err, pendingPath }, 'Failed to clear pending rules after fold');
  }
  return true;
}

/** Track consecutive truncation failures for back-off; always a transient failure. */
function recordTruncation(filePath: string, truncated: boolean): CondenseResult {
  if (truncated) {
    const count = (truncationStreaks.get(filePath)?.count ?? 0) + 1;
    truncationStreaks.set(filePath, { count, at: Date.now() });
    if (count >= MAX_CONSECUTIVE_TRUNCATIONS) {
      logger.warn({ filePath, count }, 'Reflector output truncated repeatedly, backing off full-file retries');
    }
  }
  return failed('transient');
}

/**
 * Backup path for a condensed file. Every file in a `rules/` dir is auto-loaded
 * by some harness, so a backup there would be loaded too: put it in the sibling
 * `archive/` dir instead. Other files keep `<file>.bak` next to them.
 */
export function reflectorBackupPath(filePath: string): string {
  const dir = dirname(filePath);
  if (basename(dir) !== 'rules') return filePath + '.bak';
  return join(dirname(dir), 'archive', basename(filePath) + '.bak');
}

/**
 * Run the reflector on a reflections file.
 * Backs up the original (see reflectorBackupPath) before overwriting.
 * @returns `{ ok: true }` if the file was rewritten, else `{ ok: false, reason }`.
 */
async function condenseReflections(filePath: string, original: string, objectiveFolder?: string, projectId?: string, parentRunId?: string, backupContent: string = original, attempts: { n: number } = { n: 0 }): Promise<CondenseResult> {
  const originalLineCount = original.split('\n').length;

  const reflectorTemplate = await loadPromptWithOverride('reflector', REFLECTOR_FALLBACK, objectiveFolder);
  warnMissingPlaceholders('reflector', objectiveFolder, reflectorTemplate, ['budgetBytes', 'existingHeadings']);

  const startedAtMs = Date.now();
  const runId = parentRunId ?? `reflector-${startedAtMs}`;
  let baseConfig: Awaited<ReturnType<typeof resolveSupportLLMConfig>>;
  try {
    baseConfig = await resolveSupportLLMConfig(
      'reflector',
      projectId ?? projectIdFromObjectiveFolder(objectiveFolder),
    );
  } catch (err) {
    logger.error({ err, filePath }, 'Reflector runtime unavailable');
    if (objectiveFolder) {
      await appendLLMStepMetric(objectiveFolder, { parentRunId: runId, kind: 'reflector', startedAtMs, attempt: ++attempts.n, error: err });
    }
    return failed('transient');
  }
  const llmConfig = { ...baseConfig, maxTokens: Math.max(baseConfig.maxTokens, config.REFLECTOR_CONDENSE_MAX_TOKENS) };

  const headings = [...new Set(original.split('\n').filter((l) => l.startsWith('### ')))];

  // Other rule files the agent loads, appended to every call's input as read-only context.
  const covered = objectiveFolder ? await loadCoveredRules(objectiveFolder, filePath) : undefined;
  const coveredBlock = buildCoveredBlock(covered?.text ?? '');
  if (covered) {
    logger.info(
      { filePath, coveredFiles: covered.files, coveredBytes: covered.bytes, coveredSkipped: covered.skipped },
      'Reflector covered rules loaded',
    );
  }

  /** One LLM call. Returns the trimmed content, or null on error/truncation (recorded in llm-steps). */
  const callLLM = async (input: string, budgetBytes: number): Promise<{ content: string | null; truncated: boolean }> => {
    const attempt = ++attempts.n;
    const reflectorPrompt = renderPromptTemplate(reflectorTemplate, {
      budgetBytes: String(budgetBytes),
      existingHeadings: headings.length ? headings.join('; ') : '(none)',
    });
    let response: LLMResponse;
    try {
      response = await llmComplete(llmConfig, reflectorPrompt, input + coveredBlock, { timeoutMs: config.REFLECTOR_TIMEOUT_MS });
    } catch (err) {
      logger.error({ err, filePath }, 'Reflector LLM call failed');
      if (objectiveFolder) {
        await appendLLMStepMetric(objectiveFolder, { parentRunId: runId, kind: 'reflector', startedAtMs, attempt, config: llmConfig, error: err });
      }
      return { content: null, truncated: false };
    }
    if (objectiveFolder) {
      // Counts only: never copy the file body (input or response) into llm-steps.jsonl.
      const outputSummary =
        `reflector call ${attempt}: in ${lineCount(input)} lines / ${byteLength(input)} B` +
        ` -> out ${lineCount(response.content)} lines / ${byteLength(response.content)} B, budget ${budgetBytes} B` +
        (response.truncated ? ', truncated at token limit' : '');
      await appendLLMStepMetric(objectiveFolder, {
        parentRunId: runId,
        kind: 'reflector',
        startedAtMs,
        attempt,
        config: llmConfig,
        response,
        error: response.truncated ? 'Reflector output truncated at token limit' : undefined,
        outputSummary,
      });
    }
    if (response.truncated) {
      logger.warn({ filePath, maxTokens: llmConfig.maxTokens }, 'Reflector output truncated at token limit, leaving input unchanged');
      return { content: null, truncated: true };
    }
    return { content: response.content.trim(), truncated: false };
  };

  const target = config.REFLECTOR_TARGET_BYTES;
  let condensed: string;
  let truncated = false;
  if (original.length <= config.REFLECTOR_CHUNK_MAX_CHARS) {
    const res = await callLLM(original, target);
    truncated = res.truncated;
    if (res.content === null) return recordTruncation(filePath, truncated);
    condensed = res.content;
    // Validate the result looks like a rules/reflections file
    if (hasInvalidHeaders(condensed)) {
      logger.warn({ filePath }, 'Reflector output does not contain expected headers, skipping');
      return failed('invalid_output');
    }
  } else {
    // Input too large for one call's output cap: condense the oldest section groups
    // chunk by chunk; failed chunks and groups beyond the call cap stay verbatim.
    const body = original.replace(FRONTMATTER_PATTERN, '').trimStart().replace(H1_RE, '').trim();
    const groups = groupSections(body, config.REFLECTOR_CHUNK_MAX_CHARS);
    const parts: string[] = [];
    let condensedChunks = 0;
    let calls = 0;
    let noOutput = false;
    for (const group of groups) {
      if (calls >= MAX_CHUNKS_PER_CONDENSE) {
        parts.push(group);
        continue;
      }
      calls++;
      const chunkBudget = Math.floor((target * group.length) / Math.max(body.length, 1));
      const res = await callLLM(`# Session Reflections\n\n${group}`, chunkBudget);
      truncated ||= res.truncated;
      const out = res.content;
      if (out === null) noOutput = true;
      if (out !== null && !hasInvalidHeaders(out) && out.length < group.length) {
        parts.push(out.replace(H1_RE, '').trim());
        condensedChunks++;
      } else {
        parts.push(group);
      }
    }
    logger.info({ filePath, groups: groups.length, calls, condensedChunks }, 'Reflector chunked condensation finished');
    if (condensedChunks === 0) {
      // Every chunk answered but none got shorter: retrying the same input is pointless.
      return noOutput ? recordTruncation(filePath, truncated) : failed('not_shorter');
    }
    condensed = mergeDuplicateCategories(`# Session Reflections\n\n${parts.join('\n\n')}`);
    // Whole-file second pass so the model can merge categories across chunks.
    if (byteLength(formatSessionReflectionsRule(condensed)) > target && condensed.length <= 2 * config.REFLECTOR_CHUNK_MAX_CHARS) {
      const second = await callLLM(condensed, target);
      truncated ||= second.truncated;
      if (second.content !== null && !hasInvalidHeaders(second.content) && second.content.length < condensed.length) {
        condensed = second.content;
      }
    }
  }
  truncationStreaks.delete(filePath);

  const formattedCondensed = formatSessionReflectionsRule(condensed);

  if (byteLength(formattedCondensed) > target) {
    logger.warn({ filePath, bytes: byteLength(formattedCondensed), target }, 'Reflector output over byte budget');
  }

  // Reject output that is not shorter than the input — the whole point of condensation.
  if (formattedCondensed.length >= original.length) {
    logger.warn({ filePath, originalLen: original.length, condensedLen: formattedCondensed.length }, 'Reflector output is not shorter than input, skipping');
    return failed('not_shorter');
  }

  const condensedLineCount = formattedCondensed.split('\n').length;
  const reduction = Math.round((1 - condensedLineCount / originalLineCount) * 100);

  // The LLM call can take minutes; never overwrite edits made meanwhile.
  if (!(await fileUnchanged(filePath, backupContent))) {
    logger.warn({ filePath }, 'Rules file changed during condensation, skipping write');
    return failed('transient');
  }

  // Backup original — only overwrite the main file if backup succeeds.
  const backupPath = reflectorBackupPath(filePath);
  try {
    await mkdir(dirname(backupPath), { recursive: true });
    await writeAtomic(backupPath, backupContent);
  } catch (err) {
    logger.error({ err, filePath, backupPath }, 'Failed to write backup, aborting condensation to prevent data loss');
    return failed('transient');
  }

  try {
    await writeAtomic(filePath, formattedCondensed);
  } catch (err) {
    logger.error({ err, filePath }, 'Failed to write condensed reflections');
    return failed('transient');
  }

  logger.info(
    { filePath, originalLineCount, condensedLineCount, reductionPct: reduction },
    'session-reflections.md condensed',
  );
  lastCondensedLines.set(filePath, condensedLineCount);
  await clearFailure(filePath, objectiveFolder);
  return CONDENSED;
}
