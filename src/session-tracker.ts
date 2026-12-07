import { readFile, appendFile, writeFile, mkdir, readdir, rename, unlink, access } from 'node:fs/promises';
import { DEFAULT_TRANSCRIPT_CHARS, parseTranscript } from './transcript-parser.js';
import { join, basename, dirname } from 'node:path';
import { config } from './config';
import { llmComplete, type LLMEndpointConfig } from './llm-client.js';
import { appendLLMStepMetric } from './llm-step-metrics.js';
import { objectiveFolderExists, resolveObjectiveDir } from './objective-dir.js';
import { logger } from './logger';
import { loadPromptWithOverride, renderPromptTemplate, warnMissingPlaceholders } from './prompt-loader';
import { reflectIfNeeded } from './reflector.js';
import { PENDING_RULES_FILE, FRONTMATTER_PATTERN } from './session-reflections-rule.js';
import { readRunMetrics } from './run-metrics.js';
import { projectIdFromObjectiveFolder, resolveSupportLLMConfig } from './support-runtime.js';

const OBSERVATIONS_FETCH_TIMEOUT_MS = 30000;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface SessionEntry {
  runId: string;
  runType: 'brain-run' | 'board-run';
  timestamp: string;
  sessionId: string | null;
  workDir: string;
  groupFolder?: string | null;
  objectiveId: string | null;
  model: string | null;
  agentCmd: string;
  durationMs: number | null;
  numTurns: number | null;
  numSteps?: number | null;
  costUsd: number | null;
  exitCode: number;
  stopReason: string | null;
  usage: SessionUsage | null;
  reflected: boolean;
  /** Number of failed reflection attempts. After 3 failures, reflected is set to true to stop retrying. */
  reflectionAttempts?: number;
  /** Event type that triggered a brain-run (absent on board-runs and older log lines). */
  triggerType?: string | null;
  /** Card id of a board-run working on a kanban card (absent on chat turns, brain-runs and older log lines). */
  taskId?: string | null;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface ArgsJson {
  agentCmd?: string;
  workDir?: string;
  groupFolder?: string;
  taskId?: string;
  objectiveId?: string;
  sessionId?: string;
  startedAtMs?: number;
  model?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** True when `type` matches any pattern: a trailing `*` matches by prefix, a leading `*` by suffix, anything else exactly. */
export function matchesTriggerPattern(type: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => {
    if (p.length > 1 && p.endsWith('*')) return type.startsWith(p.slice(0, -1));
    if (p.length > 1 && p.startsWith('*')) return type.endsWith(p.slice(1));
    return p === type;
  });
}

/** Extract objectiveId from a workDir path like .../objectives/obj-xxx */
function extractObjectiveId(workDir: string): string | null {
  const match = /objectives\/([^/]+)/.exec(workDir);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// SessionTracker
// ---------------------------------------------------------------------------

/** Keep only `- ` bullet lines (plus indented wrapped continuations); drop placeholder prose. */
function extractBulletRules(section: string): string {
  const kept: string[] = [];
  let inBullet = false;
  for (const line of section.split('\n')) {
    if (line.startsWith('- ')) {
      kept.push(line.trimEnd());
      inBullet = true;
    } else if (inBullet && /^\s+\S/.test(line)) {
      kept.push(line.trimEnd());
    } else {
      inBullet = false;
    }
  }
  return kept.join('\n');
}

/**
 * Unified tracker for completed agent runs — both board-initiated (IPC runs)
 * and brain-initiated (brain-run) sessions.
 *
 * Responsibilities:
 * - Watch both run directories by polling for completed runs
 * - Accept direct `trackCompletedRun()` calls from the processor (for brain-runs,
 *   called BEFORE the run directory is deleted)
 * - Persist session metadata to session-log.jsonl
 * - Save run transcripts so reflection can access them after run dirs are gone
 * - Trigger lightweight LLM reflection runs when the processor is idle
 */
export class SessionTracker {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  /** runIds that have already been written to the log (in-memory dedup). */
  private trackedRunIds = new Set<string>();
  /** In-memory view of the session log (loaded on start, appended on track). */
  private sessions: SessionEntry[] = [];
  private readonly logPath: string;
  /** Run IDs launched by the processor that will call trackCompletedRun themselves. */
  private activeRunIds = new Set<string>();
  /** Callback used to determine whether the processor is currently idle. */
  private isProcessorIdle: () => boolean = () => true;
  /** Promise-based lock — non-null while a reflection is in progress. */
  private reflectionLock: Promise<void> | null = null;
  /** Promise-based write lock — serializes all file writes to logPath. */
  private writeLock: Promise<void> = Promise.resolve();
  /** Max time (ms) for the reflection LLM call (overridable in tests). */
  reflectionTimeoutMs = config.REFLECTION_TIMEOUT_MS;

  constructor(
    private readonly groupDir: string = config.GROUP_DIR,
    logPath?: string,
  ) {
    this.logPath = logPath ?? config.SESSION_LOG_PATH;
  }

  /**
   * Register a callback that returns true when the processor has no active
   * objectives and the queue is empty (idle state).
   */
  setIdleCallback(cb: () => boolean): void {
    this.isProcessorIdle = cb;
  }

  /** Mark a processor-owned run so the watcher does not track it first. */
  markRunActive(runId: string): void {
    this.activeRunIds.add(runId);
  }

  /** Release a processor-owned run once the processor is done with it. */
  markRunFinished(runId: string): void {
    this.activeRunIds.delete(runId);
  }

  /** Load existing session log and begin polling run directories. */
  async start(): Promise<void> {
    await this.loadSessionLog();
    this.pollTimer = setInterval(
      () => { this.poll().catch(err => logger.error({ err }, 'poll() failed')); },
      config.SESSION_POLL_INTERVAL_MS,
    );
    logger.info(
      { pollIntervalMs: config.SESSION_POLL_INTERVAL_MS, logPath: this.logPath },
      'SessionTracker started',
    );
  }

  /** Stop polling and flush any in-flight state. */
  async stop(): Promise<void> {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    logger.info('SessionTracker stopped');
  }

  /**
   * Track a completed run directly — call this BEFORE deleting the run
   * directory so the Run V1 pair (`output.v1.jsonl` + `output.v1.meta.json`)
   * can be read and, for brain runs, saved.
   */
  async trackCompletedRun(
    runDir: string,
    runType: 'brain-run' | 'board-run',
    objectiveFolder?: string,
    projectId?: string,
    triggerType?: string | null,
  ): Promise<void> {
    const runId = basename(runDir);
    if (this.trackedRunIds.has(runId)) return;

    try {
      const entry = await this.buildEntry(runDir, runId, runType);
      if (triggerType) entry.triggerType = triggerType;
      // Brain-run args carry no groupFolder; the processor knows the project.
      if (!entry.groupFolder && projectId) entry.groupFolder = projectId;
      // Save a copy of the transcript before the run directory is deleted,
      // so reflection can access it later. Board runs are skipped: the board
      // persists its own runs' V1 pair under the same names.
      if (runType === 'brain-run') await this.saveTranscript(runDir, runId);
      await this.savePrompt(runDir, runId);

      // After saveTranscript succeeds, trigger board-side observation extraction
      if (config.BOARD_OBSERVATION_RUN_TYPES.includes(runType)) {
        const transcriptPath = this.transcriptPath(runId);
        this.triggerBoardObservations(projectId ?? '', transcriptPath, objectiveFolder).catch((err) => {
          logger.debug({ err, runId }, 'Board observation extraction failed (non-blocking)');
        });
      }

      await this.appendEntry(entry);
      logger.info(
        { runId, runType, costUsd: entry.costUsd, exitCode: entry.exitCode },
        'Session tracked',
      );
    } catch (err) {
      logger.warn({ err, runId, runType }, 'Failed to track completed run');
    }
  }

  /** Returns all session entries that have not yet been reflected on.
   *  Skips instant-fail runs (durationMs === 0) — they have no transcript
   *  content worth reflecting on. */
  getUnreflectedSessions(): SessionEntry[] {
    return this.sessions.filter((s) => !s.reflected && (s.durationMs ?? 0) > 0);
  }

  /** Mark brain-run sessions whose trigger type is configured to skip reflection as reflected (no LLM call). */
  private async skipReflectionByTriggerType(): Promise<void> {
    const skipTypes = config.REFLECTION_SKIP_TRIGGER_TYPES;
    if (skipTypes.length === 0) return;
    const skipped = this.getUnreflectedSessions().filter(
      (s) => s.runType === 'brain-run' && !!s.triggerType && matchesTriggerPattern(s.triggerType, skipTypes),
    );
    if (skipped.length === 0) return;
    for (const s of skipped) {
      s.reflected = true;
      logger.info({ runId: s.runId, triggerType: s.triggerType }, 'Reflection skipped for trigger type');
    }
    try {
      await this.rewriteLog();
    } catch (err) {
      logger.warn({ err }, 'Could not persist skipped-reflection flags (non-fatal)');
    }
  }

  /**
   * Mark sessions whose reflection has no destination as reflected (no LLM call, no attempt counted):
   * card runs (a board-run on a kanban card) and sessions without an objective folder.
   */
  private async skipReflectionWithoutDestination(): Promise<void> {
    let skippedAny = false;
    for (const s of this.getUnreflectedSessions()) {
      let reason: 'card_run' | 'no_objective' | null = null;
      if (s.runType === 'board-run' && typeof s.taskId === 'string' && s.taskId) {
        reason = 'card_run';
      } else if ((await this.objectiveFolderForSession(s)) === null) {
        reason = 'no_objective';
      }
      if (!reason) continue;
      s.reflected = true;
      skippedAny = true;
      logger.info({ runId: s.runId, reason }, 'Reflection skipped: no destination');
    }
    if (!skippedAny) return;
    try {
      await this.rewriteLog();
    } catch (err) {
      logger.warn({ err }, 'Could not persist skipped-reflection flags (non-fatal)');
    }
  }

  private async reflectOldestUnreflected(): Promise<void> {
    await this.skipReflectionByTriggerType();
    await this.skipReflectionWithoutDestination();

    const unreflected = this.getUnreflectedSessions();
    if (unreflected.length === 0) return;

    // Oldest first
    const oldest = unreflected.slice().sort((a, b) => {
      const ta = new Date(a.timestamp).getTime();
      const tb = new Date(b.timestamp).getTime();
      if (isNaN(ta)) return 1;   // push invalid timestamps to end
      if (isNaN(tb)) return -1;
      return ta - tb;
    })[0];

    await this.runReflection(oldest);
  }

  /**
   * If the processor is idle and reflection is enabled, run a reflection for
   * the oldest unreflected session.  Safe to call on every poll tick.
   */
  async maybeReflect(): Promise<void> {
    if (this.reflectionLock) return;
    if (!this.isProcessorIdle()) return;

    this.reflectionLock = this.reflectOldestUnreflected().finally(() => {
      this.reflectionLock = null;
    });
    await this.reflectionLock;
  }

  // ---------------------------------------------------------------------------
  // Private — loading
  // ---------------------------------------------------------------------------

  private async loadSessionLog(): Promise<void> {
    try {
      const raw = await readFile(this.logPath, 'utf-8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as SessionEntry;
          this.sessions.push(entry);
          this.trackedRunIds.add(entry.runId);
        } catch {
          // skip malformed lines
        }
      }
      logger.debug({ count: this.sessions.length }, 'Loaded session log');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        logger.error({ err, path: this.logPath }, 'Failed to load session log — non-ENOENT error');
        throw err;  // Do not proceed with empty state — would cause duplicate tracking
      }
      // ENOENT is fine — log doesn't exist yet
    }
  }

  // ---------------------------------------------------------------------------
  // Private — polling
  // ---------------------------------------------------------------------------

  private async poll(): Promise<void> {
    await this.scanRunDir(config.IPC_RUNS_DIR, 'board-run');
    await this.scanRunDir(join(config.BRAIN_RUN_DIR, 'runs'), 'brain-run');
    await this.maybeReflect();
  }

  private async scanRunDir(
    runsDir: string,
    runType: 'brain-run' | 'board-run',
  ): Promise<void> {
    let entries: string[];
    try {
      const dirents = await readdir(runsDir, { withFileTypes: true });
      entries = dirents.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return; // directory doesn't exist
    }

    for (const name of entries) {
      if (this.trackedRunIds.has(name) || this.activeRunIds.has(name)) continue;
      const runDir = join(runsDir, name);
      // Only track completed runs (exit_code present)
      const hasExitCode = await access(join(runDir, 'exit_code')).then(() => true).catch(() => false);
      if (!hasExitCode) continue;
      await this.trackCompletedRun(runDir, runType);
    }
  }

  // ---------------------------------------------------------------------------
  // Private — building session entries
  // ---------------------------------------------------------------------------

  private async buildEntry(
    runDir: string,
    runId: string,
    runType: 'brain-run' | 'board-run',
  ): Promise<SessionEntry> {
    // Read args.json
    let args: ArgsJson = {};
    try {
      const raw = await readFile(join(runDir, 'args.json'), 'utf-8');
      args = JSON.parse(raw) as ArgsJson;
    } catch {
      // args.json missing or unreadable
    }

    // Read exit_code
    let exitCode = 1;  // default to failure — conservative
    try {
      const raw = await readFile(join(runDir, 'exit_code'), 'utf-8');
      const parsed = parseInt(raw.trim(), 10);
      exitCode = isNaN(parsed) ? 1 : parsed;
    } catch {
      logger.debug({ runId }, 'exit_code unreadable — defaulting to 1');
    }

    const metrics = await readRunMetrics(runDir);

    const workDir = args.workDir ?? runDir;
    const objectiveId = args.objectiveId || extractObjectiveId(workDir);

    const usage: SessionUsage | null = metrics?.usage
      ? {
        inputTokens: metrics.usage.inputTokens ?? 0,
        outputTokens: metrics.usage.outputTokens ?? 0,
        cacheReadTokens: metrics.usage.cachedInputTokens ?? 0,
        cacheCreationTokens: metrics.usage.cacheWriteTokens ?? 0,
      }
      : null;

    return {
      runId,
      runType,
      timestamp: new Date().toISOString(),
      sessionId: metrics?.sessionId ?? args.sessionId ?? null,
      workDir,
      groupFolder: args.groupFolder || null,
      objectiveId,
      ...(typeof args.taskId === 'string' && args.taskId ? { taskId: args.taskId } : {}),
      model: metrics?.model ?? args.model ?? null,
      agentCmd: args.agentCmd ?? 'claude',
      durationMs: metrics?.durationMs ?? null,
      numTurns: null,
      numSteps: metrics?.steps ?? null,
      costUsd: metrics?.costUsd ?? null,
      exitCode: metrics?.exitCode ?? exitCode,
      stopReason: null,
      usage,
      reflected: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Private — persistence
  // ---------------------------------------------------------------------------

  /**
   * Serialize writes to logPath through a promise chain.  Every caller queues
   * behind the previous write regardless of whether it succeeded or failed,
   * so concurrent `appendEntry` / `rewriteLog` calls never interleave.
   */
  private async serializedWrite(fn: () => Promise<void>): Promise<void> {
    const prev = this.writeLock;
    this.writeLock = prev.then(fn, fn); // chain regardless of prior result
    await this.writeLock;
  }

  private async appendEntry(entry: SessionEntry): Promise<void> {
    await this.serializedWrite(async () => {
      await mkdir(dirname(this.logPath), { recursive: true });
      this.sessions.push(entry);
      this.trackedRunIds.add(entry.runId);
      await appendFile(this.logPath, JSON.stringify(entry) + '\n', 'utf-8');
    });
  }

  /** Rewrite the entire log (used when updating a single entry's reflected flag). */
  private async rewriteLog(): Promise<void> {
    await this.serializedWrite(async () => {
      const content = this.sessions.map((s) => JSON.stringify(s)).join('\n') + '\n';
      const tmp = this.logPath + '.tmp.' + process.pid + '.' + Date.now();
      try {
        await writeFile(tmp, content, 'utf-8');
        await rename(tmp, this.logPath);
      } catch (writeErr) {
        try { await unlink(tmp); } catch { }
        throw writeErr;
      }
    });
  }

  /**
   * Copy the Run V1 pair (`output.v1.jsonl` + `output.v1.meta.json`) from runDir
   * to `session-transcripts/<runId>.v1.jsonl` / `<runId>.v1.meta.json` so it
   * survives run directory cleanup. A missing source file is skipped.
   */
  private async saveTranscript(runDir: string, runId: string): Promise<void> {
    const transcriptsDir = join(this.groupDir, 'session-transcripts');
    for (const [srcName, destName] of [
      ['output.v1.jsonl', `${runId}.v1.jsonl`],
      ['output.v1.meta.json', `${runId}.v1.meta.json`],
    ]) {
      const srcPath = join(runDir, srcName);
      if (!await access(srcPath).then(() => true).catch(() => false)) continue;
      try {
        await mkdir(transcriptsDir, { recursive: true });
        const destPath = join(transcriptsDir, destName);
        const content = await readFile(srcPath, 'utf-8');
        const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
        try {
          await writeFile(tmp, content, 'utf-8');
          await rename(tmp, destPath);
        } catch (writeErr) {
          try { await unlink(tmp); } catch { }
          throw writeErr;
        }
      } catch (err) {
        logger.debug({ err, runId, file: srcName }, 'Could not save transcript file (non-fatal)');
      }
    }
  }

  /** Preserve the exact invocation prompt before the temporary run is removed. */
  private async savePrompt(runDir: string, runId: string): Promise<void> {
    const srcPath = join(runDir, 'prompt.txt');
    if (!await access(srcPath).then(() => true).catch(() => false)) return;
    try {
      const transcriptsDir = join(this.groupDir, 'session-transcripts');
      await mkdir(transcriptsDir, { recursive: true });
      const destPath = join(transcriptsDir, `${runId}.prompt.txt`);
      const content = await readFile(srcPath, 'utf-8');
      const tmp = `${destPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        await writeFile(tmp, content, 'utf-8');
        await rename(tmp, destPath);
      } catch (writeErr) {
        try { await unlink(tmp); } catch { }
        throw writeErr;
      }
    } catch (err) {
      logger.debug({ err, runId }, 'Could not save invocation prompt (non-fatal)');
    }
  }

  /** Path where the Run V1 event stream for a run is saved. */
  private transcriptPath(runId: string): string {
    return join(this.groupDir, 'session-transcripts', `${runId}.v1.jsonl`);
  }

  private async triggerBoardObservations(
    groupFolder: string,
    transcriptPath: string,
    objectiveFolder?: string,
  ): Promise<void> {
    if (!config.BOARD_URL) return;

    const memoryProject = config.MEMORY_PROJECT || groupFolder;
    if (!memoryProject) return;

    const url = `${config.BOARD_URL}/api/groups/${memoryProject}/extract-observations`;

    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(OBSERVATIONS_FETCH_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${config.CARAPA_BOARD_API_TOKEN || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transcriptPath,
        workspaceRoot: objectiveFolder,
      }),
    });

    if (!res.ok) {
      logger.warn({ status: res.status, url }, 'Board extract-observations returned non-OK');
      return;
    }

    const result = await res.json() as { count?: number };
    logger.info(
      { count: result.count, runId: transcriptPath.split('/').pop() },
      'Board observation extraction completed',
    );
  }

  // ---------------------------------------------------------------------------
  // Private — reflection
  // ---------------------------------------------------------------------------

  private async runReflection(session: SessionEntry): Promise<void> {
    logger.info(
      { runId: session.runId, objectiveId: session.objectiveId },
      'Running reflection for session',
    );

    const { systemPrompt, userMessage } = await this.buildReflectionPrompts(session);

    // Pre-persist the incremented attempt counter BEFORE invoking the LLM.
    // This ensures that if the LLM call fails and the subsequent rewriteLog()
    // in the catch block also fails, the on-disk counter still reflects the
    // attempt — preventing an infinite retry loop across process restarts.
    session.reflectionAttempts = (session.reflectionAttempts ?? 0) + 1;
    try {
      await this.rewriteLog();
    } catch (preErr) {
      logger.warn({ err: preErr, runId: session.runId }, 'runReflection: could not pre-persist attempt counter (non-fatal)');
    }

    const startedAtMs = Date.now();
    let llmConfig: LLMEndpointConfig | undefined;
    try {
      const projectId = await this.projectIdForSession(session);
      llmConfig = await resolveSupportLLMConfig('reflector', projectId);
      const reflectionPromise = llmComplete(
        llmConfig,
        systemPrompt,
        userMessage,
        { timeoutMs: Math.max(1000, this.reflectionTimeoutMs - 1000) },
      );
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error(`Reflection LLM timeout after ${this.reflectionTimeoutMs}ms`)),
          this.reflectionTimeoutMs,
        );
      });

      let resp: Awaited<ReturnType<typeof llmComplete>>;
      try {
        resp = await Promise.race([reflectionPromise, timeoutPromise]);
      } finally {
        clearTimeout(timeoutId);
      }
      const objectiveFolder = await this.objectiveFolderForSession(session);
      if (objectiveFolder) {
        await appendLLMStepMetric(objectiveFolder, {
          parentRunId: session.runId,
          kind: 'reflection',
          attempt: session.reflectionAttempts,
          startedAtMs,
          config: llmConfig,
          response: resp,
        });
      }

      if (resp.content) {
        await this.writeReflection(session, resp.content);

        // Condense session-reflections.md if it has grown too large
        const objectiveFolder = await this.objectiveFolderForSession(session);
        if (objectiveFolder) {
          const rulesDir = join(objectiveFolder, '.agent', 'rules');
          await reflectIfNeeded(
            join(rulesDir, 'session-reflections.md'),
            config.REFLECTOR_MAX_LINES,
            join(rulesDir, '..', '..'),  // rulesDir is .agent/rules, so ../.. = objective folder
            projectId ?? undefined,
            session.runId,
          );
        }
      }

      // Mark as reflected in memory and on disk
      session.reflected = true;
      await this.rewriteLog();
      logger.info({ runId: session.runId }, 'Session marked as reflected');
    } catch (err) {
      const objectiveFolder = await this.objectiveFolderForSession(session);
      if (objectiveFolder) {
        await appendLLMStepMetric(objectiveFolder, {
          parentRunId: session.runId,
          kind: 'reflection',
          attempt: session.reflectionAttempts,
          startedAtMs,
          config: llmConfig,
          error: err,
        });
      }
      const isTimeout = err instanceof Error && /timeout|timed out/i.test(err.message);
      if (session.reflectionAttempts >= 3 || isTimeout) {
        logger.warn(
          { err, runId: session.runId, attempts: session.reflectionAttempts, isTimeout },
          'Reflection permanently failed — marking as reflected to prevent retry loop',
        );
        session.reflected = true;
      } else {
        logger.warn(
          { err, runId: session.runId, attempt: session.reflectionAttempts },
          'Reflection failed — will retry on next idle',
        );
      }
      try {
        await this.rewriteLog();
      } catch (logErr) {
        logger.error({ err: logErr, runId: session.runId }, 'runReflection: failed to persist state after error');
      }
    }
  }

  /** Project of a session: its groupFolder, else the objective's state.json, else the folder path. */
  private async projectIdForSession(session: SessionEntry): Promise<string | null> {
    if (session.groupFolder) return session.groupFolder;
    const objectiveFolder = (await this.objectiveFolderForSession(session)) ?? undefined;
    if (objectiveFolder) {
      try {
        const state = JSON.parse(await readFile(join(objectiveFolder, 'state.json'), 'utf-8')) as { projectId?: unknown };
        if (typeof state.projectId === 'string' && state.projectId.trim()) return state.projectId.trim();
      } catch {
        // missing or unreadable state.json — fall through to the path
      }
    }
    return projectIdFromObjectiveFolder(objectiveFolder);
  }

  /** The session's objective folder, or null when it has none or the folder no longer exists (deleted objective). */
  private async objectiveFolderForSession(session: SessionEntry): Promise<string | null> {
    if (!session.objectiveId) return null;
    const folder = session.groupFolder
      ? await resolveObjectiveDir(this.groupDir, session.objectiveId, session.groupFolder)
      : session.workDir?.match(/(.+\/objectives\/[^/]+)/)?.[1] ?? null;
    if (!folder) return null;
    try {
      if (!(await objectiveFolderExists(folder))) return null;
    } catch {
      // IO error on the check: keep the folder; the writers refuse to create a missing root themselves.
    }
    return folder;
  }

  private async writeReflection(session: SessionEntry, text: string): Promise<void> {
    // Parse the two-section response
    const rulesMatch = text.match(/## RULES\n([\s\S]*?)(?=## ANALYSIS|$)/);
    const analysisMatch = text.match(/## ANALYSIS\n([\s\S]*?)$/);
    const rules = extractBulletRules(rulesMatch?.[1] ?? '');
    const analysis = analysisMatch?.[1]?.trim() ?? '';

    const header = `## Reflection — ${session.runId} (${session.timestamp})`;

    // Stage RULES in .agent/reflections/pending-rules.md (not auto-loaded, so the
    // rules directory and the prompt-cache prefix stay stable). The reflector folds it
    // into .agent/rules/session-reflections.md in batches.
    if (rules) {
      const rulesContent = `\n${header}\n\n${rules}\n`;
      const objectiveFolder = await this.objectiveFolderForSession(session);
      if (objectiveFolder) {
        const pendingDir = join(objectiveFolder, '.agent', 'reflections');
        try {
          await mkdir(pendingDir, { recursive: true });
          await appendFile(join(pendingDir, PENDING_RULES_FILE), rulesContent, 'utf-8');
          logger.debug({ runId: session.runId }, 'Rules staged in pending-rules.md');
        } catch (err) {
          logger.debug({ err, pendingDir }, 'Could not stage rules in pending-rules.md (non-fatal)');
        }
      }
    }

    // Always write ANALYSIS to .agent/reflections/{runId}.md (not auto-loaded)
    const analysisContent = `${header}\n\n${analysis || text}\n`;
    const objectiveFolder = await this.objectiveFolderForSession(session);
    if (objectiveFolder) {
      const reflectionsDir = join(objectiveFolder, '.agent', 'reflections');
      try {
        await mkdir(reflectionsDir, { recursive: true });
        const analysisPath = join(reflectionsDir, `${session.runId}.md`);
        const tmp = `${analysisPath}.tmp.${process.pid}.${Date.now()}`;
        try {
          await writeFile(tmp, analysisContent, 'utf-8');
          await rename(tmp, analysisPath);
        } catch (writeErr) {
          try { await unlink(tmp); } catch { }
          throw writeErr;
        }
        logger.debug({ runId: session.runId, analysisPath }, 'Analysis written');
      } catch (err) {
        logger.debug({ err, reflectionsDir }, 'Could not write analysis to reflections dir (non-fatal)');
      }
    }
  }

  private async buildReflectionPrompts(
    session: SessionEntry,
  ): Promise<{ systemPrompt: string; userMessage: string }> {
    const parts: string[] = [
      '## Session to Reflect On',
      `- Run ID: ${session.runId}`,
      `- Type: ${session.runType}`,
      `- Timestamp: ${session.timestamp}`,
      `- Objective: ${session.objectiveId ?? 'unknown'}`,
      `- Work directory: ${session.workDir}`,
      `- Duration: ${session.durationMs != null ? `${Math.round(session.durationMs / 1000)}s` : 'unknown'}`,
      `- Cost: ${session.costUsd != null ? `$${session.costUsd.toFixed(4)}` : 'unknown'}`,
      `- Exit code: ${session.exitCode}`,
    ];
    const steps = session.numSteps ?? session.numTurns;
    if (steps != null) parts.push(`- Steps: ${steps}`);
    if (session.stopReason) parts.push(`- Stop reason: ${session.stopReason}`);

    // Include the run's saved invocation prompt (carries user corrections for chat runs)
    try {
      const promptRaw = await readFile(
        join(this.groupDir, 'session-transcripts', `${session.runId}.prompt.txt`),
        'utf-8',
      );
      const promptText = promptRaw.trim();
      if (promptText) {
        const max = 2000;
        parts.push(
          '',
          '## Invocation prompt',
          promptText.length > max ? `${promptText.slice(0, max)}…[truncated]` : promptText,
        );
      }
    } catch {
      // missing/unreadable — skip
    }

    // Include saved transcript if available
    const tPath = this.transcriptPath(session.runId);
    if (await access(tPath).then(() => true).catch(() => false)) {
      try {
        const parsed = await parseTranscript(tPath, DEFAULT_TRANSCRIPT_CHARS);
        if (parsed.turnCount > 0) {
          parts.push('', `## Agent Transcript (${parsed.turnCount} turns)`, parsed.condensed);
        }
      } catch {
        // transcript unreadable — proceed without it
      }
    }

    const objectiveFolder = (await this.objectiveFolderForSession(session)) ?? undefined;
    let existingRules: string | null = null;
    if (objectiveFolder) {
      const readOpt = async (path: string): Promise<string> => {
        try { return (await readFile(path, 'utf-8')).replace(FRONTMATTER_PATTERN, '').trim(); } catch { return ''; }
      };
      // Pending rules first: they are the newest (most likely to be re-emitted)
      // and stay small (folded by the reflector); the rules file fills the rest of the cap.
      const existing = [
        await readOpt(join(objectiveFolder, '.agent', 'reflections', PENDING_RULES_FILE)),
        await readOpt(join(objectiveFolder, '.agent', 'rules', 'session-reflections.md')),
      ].filter(Boolean).join('\n\n');
      if (existing) {
        const cap = 24000;
        let body = existing;
        if (body.length > cap) {
          const cut = body.slice(0, cap);
          const nl = cut.lastIndexOf('\n');
          body = `${nl > 0 ? cut.slice(0, nl) : cut}\n…[truncated]`;
        }
        existingRules = body;
      }
    }

    const REFLECTION_FALLBACK = [
      'Analyze the supplied session and produce exactly TWO sections in your response:',
      '',
      '## RULES',
      'Only include items that meet ALL of these criteria:',
      '- Project-specific (not general software engineering advice)',
      '- Hard-won (learned from a mistake, failure, or user correction)',
      '- Actionable (tells the agent what to DO or NOT DO in a specific situation)',
      '- Not already covered by existing rule files',
      '',
      'Each rule should be on its own line starting with "- ".',
      'If nothing qualifies as a RULE, return an empty RULES section.',
      'Do not invent rules just to fill the section.',
      '',
      '## ANALYSIS',
      'Everything else goes here:',
      '- General patterns observed',
      '- Token usage statistics',
      '- Coding conventions noted',
      '- Session metadata analysis',
      '',
      '## Existing rules (do not repeat)',
      '{{existingRules}}',
    ].join('\n');

    const reflectionTemplate = await loadPromptWithOverride('reflection', REFLECTION_FALLBACK, objectiveFolder);
    warnMissingPlaceholders('reflection', objectiveFolder, reflectionTemplate, ['existingRules']);
    const taskPrompt = renderPromptTemplate(reflectionTemplate, { existingRules });
    return {
      systemPrompt: [
        'You are an expert at extracting behavioral patterns from agent session transcripts.',
        taskPrompt,
      ].join('\n\n'),
      userMessage: parts.join('\n'),
    };
  }
}
