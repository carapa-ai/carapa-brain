import { describe, beforeAll, afterAll, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';

// ---------------------------------------------------------------------------
// Mock llm-client — hoisted before SessionTracker is imported.
// Tests control behaviour via the exported control object.
// ---------------------------------------------------------------------------

export const llmControl = { throwMessage: '', shouldThrow: false, neverResolve: false, callCount: 0, lastUserMessage: '', lastSystemPrompt: '', lastOptions: undefined as { timeoutMs?: number } | undefined };

mock.module('./llm-client.js', () => ({
  llmComplete: async (_cfg: unknown, sys: string, userMessage: string, options?: { timeoutMs?: number }) => {
    llmControl.callCount++;
    llmControl.lastOptions = options;
    llmControl.lastUserMessage = userMessage;
    llmControl.lastSystemPrompt = sys;
    if (llmControl.shouldThrow) {
      throw new Error(llmControl.throwMessage || 'LLM network error (mocked)');
    }
    if (llmControl.neverResolve) {
      return new Promise<never>(() => {}); // hangs forever
    }
    return { content: '## RULES\n- test rule\n## ANALYSIS\ntest analysis' };
  },
}));

// Mock reflector — records calls
const reflectCalls: unknown[][] = [];
mock.module('./reflector.js', () => ({
  reflectIfNeeded: async (...args: unknown[]) => { reflectCalls.push(args); },
}));

import { logger } from './logger';
import { SessionTracker, type SessionEntry } from './session-tracker.js';

// Support steps resolve their model from Board only; stub that lookup per file.
import * as supportRuntime from './support-runtime.js';
const TEST_SUPPORT_RUNTIME = { baseUrl: 'http://llm.test/v1', model: 'test-support-model', wireApi: 'chat_completions' as const, maxTokens: 4096 };
let supportRuntimeSpy: ReturnType<typeof spyOn>;
beforeAll(() => {
  supportRuntimeSpy = spyOn(supportRuntime, 'resolveSupportLLMConfig').mockResolvedValue(TEST_SUPPORT_RUNTIME);
});
afterAll(() => supportRuntimeSpy.mockRestore());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_DIR = '/tmp/carapa-brain-session-tracker-test';
const LOG_PATH = join(TEST_DIR, 'session-log.jsonl');

const V1_META = JSON.stringify({ format: 'carapa-run', version: 1, harness: 'claude', requestedModel: null });

/** Write the Run V1 pair (`output.v1.jsonl` + `output.v1.meta.json`) into a run dir. */
async function writeV1Pair(runDir: string, finalText: string): Promise<string> {
  const events = [
    { type: 'message', id: 'm1', role: 'assistant', content: finalText, status: 'completed' },
    { type: 'run', status: 'completed' },
  ];
  const jsonl = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  await writeFile(join(runDir, 'output.v1.jsonl'), jsonl, 'utf-8');
  await writeFile(join(runDir, 'output.v1.meta.json'), V1_META, 'utf-8');
  return jsonl;
}

function makeSessionJson(overrides: Partial<SessionEntry> = {}): string {
  const entry: SessionEntry = {
    runId: `run-${crypto.randomUUID()}`,
    runType: 'brain-run',
    timestamp: new Date().toISOString(),
    sessionId: null,
    workDir: join(TEST_DIR, 'objectives', 'obj-test'),
    objectiveId: 'obj-test',
    model: null,
    agentCmd: 'claude',
    durationMs: 1000,
    numTurns: 2,
    costUsd: 0.001,
    exitCode: 0,
    stopReason: 'end_turn',
    usage: null,
    reflected: false,
    ...overrides,
  };
  return JSON.stringify(entry);
}

type TrackerInternals = {
  maybeReflect: () => Promise<void>;
  appendEntry: (entry: SessionEntry) => Promise<void>;
  rewriteLog: () => Promise<void>;
  sessions: SessionEntry[];
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SessionTracker — reflection retry limit', () => {
  beforeEach(async () => {
    await mkdir(join(TEST_DIR, 'objectives', 'obj-test'), { recursive: true });
    llmControl.shouldThrow = false;
    llmControl.neverResolve = false;
    llmControl.throwMessage = '';
    llmControl.callCount = 0;
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('increments reflectionAttempts on each failure and stops retrying after 3 attempts', async () => {
    llmControl.shouldThrow = true;

    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // Simulate 4 idle ticks
    for (let i = 0; i < 4; i++) {
      await internals.maybeReflect();
    }

    await tracker.stop();

    // LLM should have been called exactly 3 times (not 4)
    expect(llmControl.callCount).toBe(3);

    // The persisted log should show reflectionAttempts=3 and reflected=true
    const raw = await readFile(LOG_PATH, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const persisted = JSON.parse(lines[lines.length - 1]) as SessionEntry;

    expect(persisted.reflectionAttempts).toBe(3);
    expect(persisted.reflected).toBe(true);
  });

  it('passes the derived timeoutMs to llmComplete (default >= 58000)', async () => {
    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();
    expect(llmControl.lastOptions?.timeoutMs).toBeGreaterThanOrEqual(58000);
  });

  it('passes remaining budget minus 1s and fails with the configured value in the outer timeout error', async () => {
    llmControl.neverResolve = true;
    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');
    const warnSpy = spyOn(logger, 'warn');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.reflectionTimeoutMs = 50;
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();
    expect(llmControl.lastOptions?.timeoutMs).toBe(1000); // floor
    expect(llmControl.callCount).toBe(1);
    const errs = warnSpy.mock.calls.map((c) => (c[0] as { err?: Error }).err?.message);
    expect(errs.some((m) => m?.includes('after 50ms'))).toBe(true);
    warnSpy.mockRestore();
    const lines = (await readFile(LOG_PATH, 'utf-8')).trim().split('\n');
    expect((JSON.parse(lines[lines.length - 1]) as SessionEntry).reflected).toBe(true);
  });

  it('derives timeoutMs = reflectionTimeoutMs - 1000 above the floor', async () => {
    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.reflectionTimeoutMs = 3000;
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();
    expect(llmControl.lastOptions?.timeoutMs).toBe(2000);
  });

  it('treats LLM-layer "timed out" errors as permanent (reflected=true after one attempt)', async () => {
    llmControl.shouldThrow = true;
    llmControl.throwMessage = 'LLM request timed out after 59000ms';
    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    const internals = tracker as unknown as TrackerInternals;
    await internals.maybeReflect();
    await internals.maybeReflect();
    await tracker.stop();
    expect(llmControl.callCount).toBe(1);
    const lines = (await readFile(LOG_PATH, 'utf-8')).trim().split('\n');
    expect((JSON.parse(lines[lines.length - 1]) as SessionEntry).reflected).toBe(true);
  });

  it('marks reflected=true after exactly the 3rd failure', async () => {
    llmControl.shouldThrow = true;

    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // After 1st failure: not yet reflected
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(false);
    expect(internals.sessions[0].reflectionAttempts).toBe(1);

    // After 2nd failure: still not reflected
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(false);
    expect(internals.sessions[0].reflectionAttempts).toBe(2);

    // After 3rd failure: reflected=true
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(true);
    expect(internals.sessions[0].reflectionAttempts).toBe(3);

    // 4th call: session is reflected, nothing to do
    await internals.maybeReflect();
    expect(llmControl.callCount).toBe(3);

    await tracker.stop();
  });

  it('does not mark reflected=true before the 3rd failure', async () => {
    llmControl.shouldThrow = true;

    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(false);
    expect(internals.sessions[0].reflectionAttempts).toBe(1);

    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(false);
    expect(internals.sessions[0].reflectionAttempts).toBe(2);

    await tracker.stop();
  });

  it('concurrent maybeReflect calls only trigger one LLM call (promise-based lock)', async () => {
    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // Fire two concurrent calls — neither awaits before both are started.
    await Promise.all([
      internals.maybeReflect(),
      internals.maybeReflect(),
    ]);

    await tracker.stop();

    // Only one LLM call should have been made despite two simultaneous triggers.
    expect(llmControl.callCount).toBe(1);
  });

  it('concurrent appendEntry + rewriteLog calls never lose entries (50 rounds)', async () => {
    await writeFile(LOG_PATH, '', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // Fire 50 interleaved appendEntry + rewriteLog pairs concurrently.
    const ROUNDS = 50;
    const ops: Promise<void>[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const entry = JSON.parse(makeSessionJson({ runId: `run-concurrent-${i}` })) as SessionEntry;
      ops.push(internals.appendEntry(entry));
      ops.push(internals.rewriteLog());
    }
    await Promise.all(ops);

    await tracker.stop();

    // Every entry must be present in the final log.
    const raw = await readFile(LOG_PATH, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const ids = new Set(lines.map((l) => (JSON.parse(l) as SessionEntry).runId));
    for (let i = 0; i < ROUNDS; i++) {
      expect(ids.has(`run-concurrent-${i}`)).toBe(true);
    }
  });

  it('entries appended during a rewrite are preserved', async () => {
    await writeFile(LOG_PATH, '', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // Append a first entry so rewriteLog has something to write.
    const first = JSON.parse(makeSessionJson({ runId: 'run-first' })) as SessionEntry;
    await internals.appendEntry(first);

    // Now fire rewriteLog and a second appendEntry simultaneously.
    const second = JSON.parse(makeSessionJson({ runId: 'run-second' })) as SessionEntry;
    await Promise.all([internals.rewriteLog(), internals.appendEntry(second)]);

    await tracker.stop();

    const raw = await readFile(LOG_PATH, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const ids = new Set(lines.map((l) => (JSON.parse(l) as SessionEntry).runId));
    expect(ids.has('run-first')).toBe(true);
    expect(ids.has('run-second')).toBe(true);
  });

  it('marks reflected=true immediately when LLM never resolves (timeout fires)', async () => {
    // Use fake timers so the 30s timeout fires instantly
    const originalSetTimeout = globalThis.setTimeout;

    // Patch setTimeout so any timer created during the test fires after 1ms real time
    globalThis.setTimeout = ((fn: () => void, _delay: number) => {
      // Schedule via the real setTimeout with a tiny delay so Promise.race can run
      return originalSetTimeout(fn, 1) as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    llmControl.neverResolve = true;

    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // maybeReflect should resolve (timeout fires, not stuck forever)
    await internals.maybeReflect();

    // Restore real setTimeout
    globalThis.setTimeout = originalSetTimeout;

    await tracker.stop();

    // Session must be marked reflected immediately (no retry for timeouts)
    expect(internals.sessions[0].reflected).toBe(true);
    expect(internals.sessions[0].reflectionAttempts).toBe(1);

    // Persisted log must agree
    const raw = await readFile(LOG_PATH, 'utf-8');
    const lines = raw.trim().split('\n').filter(Boolean);
    const persisted = JSON.parse(lines[lines.length - 1]) as SessionEntry;
    expect(persisted.reflected).toBe(true);
    expect(persisted.reflectionAttempts).toBe(1);
  });

  it('brain-run: writes reflection only to objective folder, not groupDir or workDir', async () => {
    const objectiveDir = join(TEST_DIR, 'group', 'proj-1', 'objectives', 'obj-abc');
    const workDir = join(objectiveDir, 'run-work');
    await mkdir(workDir, { recursive: true });

    const entry = makeSessionJson({
      runType: 'brain-run',
      objectiveId: 'obj-abc',
      workDir,
    });
    await writeFile(LOG_PATH, entry + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;
    await internals.maybeReflect();
    await tracker.stop();

    // Reflection must be in the objective's rules folder
    const objectiveReflect = join(objectiveDir, '.agent', 'reflections', 'pending-rules.md');
    const objectiveAnalysis = join(objectiveDir, '.agent', 'reflections');

    const { existsSync } = await import('node:fs');

    expect(existsSync(objectiveReflect)).toBe(true);
    expect(existsSync(objectiveAnalysis)).toBe(true);
    expect(await readFile(objectiveReflect, 'utf-8')).toContain('## Reflection — ');
    expect(existsSync(join(objectiveDir, '.agent', 'rules', 'session-reflections.md'))).toBe(false);

    // Must NOT be written to the group-level .agent/rules
    const groupReflect = join(TEST_DIR, '.agent', 'rules', 'session-reflections.md');
    expect(existsSync(groupReflect)).toBe(false);

    // Must NOT be written directly to workDir/.agent/rules
    const workDirReflect = join(workDir, '.agent', 'rules', 'session-reflections.md');
    expect(existsSync(workDirReflect)).toBe(false);
  });

  it('does not write reflection artifacts when objectiveId is null', async () => {
    const workDir = join(TEST_DIR, 'source-repository');
    await mkdir(workDir, { recursive: true });
    const entry = makeSessionJson({
      runType: 'brain-run',
      objectiveId: null,
      workDir,
    });
    await writeFile(LOG_PATH, entry + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;
    await internals.maybeReflect();
    await tracker.stop();

    const { existsSync } = await import('node:fs');
    expect(existsSync(join(workDir, '.agent', 'rules', 'session-reflections.md'))).toBe(false);
    expect(existsSync(join(workDir, '.agent', 'reflections'))).toBe(false);
  });

  it('uses board args metadata to write chat-turn reflections to the objective folder', async () => {
    const runDir = join(TEST_DIR, 'runs', 'run-board-task');
    const workDir = join(TEST_DIR, 'source-repository', '.worktrees', 'task-branch');
    await mkdir(runDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await mkdir(join(TEST_DIR, 'objectives', 'obj-abc'), { recursive: true });
    await writeFile(join(runDir, 'args.json'), JSON.stringify({
      groupFolder: 'acme',
      taskId: '',
      objectiveId: 'obj-abc',
      workDir,
      agentCmd: 'codex',
    }));
    await writeFile(join(runDir, 'exit_code'), '0\n');
    await writeV1Pair(runDir, 'completed task work');
    await writeFile(join(runDir, 'metrics.json'), JSON.stringify({
      version: 1,
      harness: 'codex',
      model: 'gpt-test',
      sessionId: 'session-123',
      durationMs: 1000,
      exitCode: 0,
      status: 'success',
      usage: null,
      cost: null,
      costUsd: null,
      steps: 1,
      toolCalls: [],
    }));

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await tracker.trackCompletedRun(runDir, 'board-run');

    const internals = tracker as unknown as TrackerInternals;
    await internals.maybeReflect();
    await tracker.stop();

    const { existsSync } = await import('node:fs');
    const objectiveDir = join(TEST_DIR, 'objectives', 'obj-abc');
    expect(existsSync(join(objectiveDir, '.agent', 'reflections', 'pending-rules.md'))).toBe(true);
    expect(existsSync(join(objectiveDir, '.agent', 'reflections', 'run-board-task.md'))).toBe(true);
    // Project ID travels as metadata (flat folder carries no project segment)
    const lastCall = reflectCalls[reflectCalls.length - 1];
    expect(lastCall?.[2]).toBe(objectiveDir);
    expect(lastCall?.[3]).toBe('acme');
    expect(existsSync(join(workDir, '.agent'))).toBe(false);
  });

  it('does not reflect or recreate the folder of a deleted objective', async () => {
    const objectiveDir = join(TEST_DIR, 'objectives', 'obj-deleted');
    await writeFile(
      LOG_PATH,
      makeSessionJson({ runId: 'run-deleted', objectiveId: 'obj-deleted', workDir: objectiveDir, groupFolder: 'acme' }) + '\n',
      'utf-8',
    );
    const before = llmControl.callCount;

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();

    const { existsSync } = await import('node:fs');
    expect(existsSync(objectiveDir)).toBe(false);
    expect(llmControl.callCount).toBe(before);
    expect((JSON.parse((await readFile(LOG_PATH, 'utf-8')).trim().split('\n').pop()!) as SessionEntry).reflected).toBe(true);
  });

  it('brain-run: stores the processor projectId so reflection resolves the reflector for it', async () => {
    const runDir = join(TEST_DIR, 'runs', 'run-brain-proj');
    const objectiveDir = join(TEST_DIR, 'objectives', 'obj-abc');
    await mkdir(runDir, { recursive: true });
    await mkdir(objectiveDir, { recursive: true });
    await writeFile(join(runDir, 'args.json'), JSON.stringify({ objectiveId: 'obj-abc', workDir: objectiveDir }));
    await writeFile(join(runDir, 'exit_code'), '0\n');
    await writeV1Pair(runDir, 'done');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await tracker.trackCompletedRun(runDir, 'brain-run', objectiveDir, 'main', 'cron_triggered');
    const internals = tracker as unknown as TrackerInternals;
    expect(internals.sessions[0].groupFolder).toBe('main');
    internals.sessions[0].durationMs = 1000;
    supportRuntimeSpy.mockClear();
    await internals.maybeReflect();
    await tracker.stop();

    expect(supportRuntimeSpy).toHaveBeenCalledWith('reflector', 'main');
  });

  it('stores args.taskId on the entry and does not reflect the card run', async () => {
    const runDir = join(TEST_DIR, 'runs', 'run-card');
    const workDir = join(TEST_DIR, 'source-repository');
    await mkdir(runDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(join(runDir, 'args.json'), JSON.stringify({
      groupFolder: 'acme', taskId: 'task-123', objectiveId: 'obj-abc', workDir, agentCmd: 'codex',
    }));
    await writeFile(join(runDir, 'exit_code'), '0\n');
    await writeV1Pair(runDir, 'card work');
    await writeFile(join(runDir, 'metrics.json'), JSON.stringify({
      version: 1, harness: 'codex', model: 'gpt-test', sessionId: 's-1', durationMs: 1000, exitCode: 0,
      status: 'success', usage: null, cost: null, costUsd: null, steps: 1, toolCalls: [],
    }));

    llmControl.callCount = 0;
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await tracker.trackCompletedRun(runDir, 'board-run');
    const internals = tracker as unknown as TrackerInternals;
    expect(internals.sessions[0].taskId).toBe('task-123');
    await internals.maybeReflect();
    await tracker.stop();

    expect(internals.sessions[0].reflected).toBe(true);
    expect(internals.sessions[0].reflectionAttempts).toBeUndefined();
    expect(llmControl.callCount).toBe(0);
  });

  it('legacy entry without groupFolder: takes the project from the objective state.json for reflection and fold', async () => {
    const objectiveDir = join(TEST_DIR, 'objectives', 'obj-abc');
    await mkdir(objectiveDir, { recursive: true });
    await writeFile(join(objectiveDir, 'state.json'), JSON.stringify({ objectiveId: 'obj-abc', projectId: 'x' }));
    await writeFile(
      LOG_PATH,
      makeSessionJson({ runId: 'run-legacy', objectiveId: 'obj-abc', workDir: objectiveDir, groupFolder: null }) + '\n',
      'utf-8',
    );

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    supportRuntimeSpy.mockClear();
    reflectCalls.length = 0;
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();

    expect(supportRuntimeSpy).toHaveBeenCalledWith('reflector', 'x');
    expect(reflectCalls[reflectCalls.length - 1]?.[3]).toBe('x');
  });

  it('stages rules in pending-rules.md and leaves the rules dir untouched', async () => {
    const objectiveDir = join(TEST_DIR, 'group', 'proj-1', 'objectives', 'obj-abc');
    const rulesDir = join(objectiveDir, '.agent', 'rules');
    await mkdir(rulesDir, { recursive: true });
    const legacy = '# Session Reflections\n\n## Existing\n\n- existing rule\n';
    await writeFile(join(rulesDir, 'session-reflections.md'), legacy, 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    const internals = tracker as unknown as TrackerInternals & {
      writeReflection: (session: SessionEntry, text: string) => Promise<void>;
    };
    const session = JSON.parse(
      makeSessionJson({ objectiveId: 'obj-abc', workDir: objectiveDir }),
    ) as SessionEntry;

    await internals.writeReflection(
      session,
      '## RULES\n- newly extracted rule\n## ANALYSIS\nanalysis',
    );

    expect(await readFile(join(rulesDir, 'session-reflections.md'), 'utf-8')).toBe(legacy);
    const pending = await readFile(join(objectiveDir, '.agent', 'reflections', 'pending-rules.md'), 'utf-8');
    expect(pending).toContain('- newly extracted rule');
  });

  describe('writeReflection bullet filtering', () => {
    async function stage(text: string) {
      const objectiveDir = join(TEST_DIR, 'group', 'proj-1', 'objectives', 'obj-abc');
      await mkdir(objectiveDir, { recursive: true });
      const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
      const internals = tracker as unknown as {
        writeReflection: (session: SessionEntry, text: string) => Promise<void>;
      };
      const session = JSON.parse(
        makeSessionJson({ objectiveId: 'obj-abc', workDir: objectiveDir }),
      ) as SessionEntry;
      await internals.writeReflection(session, text);
      const file = join(objectiveDir, '.agent', 'reflections', 'pending-rules.md');
      const { existsSync } = await import('node:fs');
      return existsSync(file) ? await readFile(file, 'utf-8') : null;
    }

    it('does not stage placeholder-only RULES', async () => {
      expect(
        await stage('## RULES\n(No rules extracted. The session was a clean status check.)\n## ANALYSIS\na'),
      ).toBeNull();
    });

    it('does not stage empty RULES', async () => {
      expect(await stage('## RULES\n\n## ANALYSIS\na')).toBeNull();
    });

    it('stages only bullet lines of a mixed response', async () => {
      const pending = await stage('## RULES\nHere are rules:\n- rule one\n- rule two\n(done)\n## ANALYSIS\na');
      expect(pending).toContain('- rule one\n- rule two\n');
      expect(pending).not.toContain('Here are rules');
      expect(pending).not.toContain('(done)');
    });

    it('keeps a normal multi-bullet response with wrapped continuations', async () => {
      const pending = await stage('## RULES\n- a rule\n  wrapped part\n- b rule\n## ANALYSIS\na');
      expect(pending).toContain('- a rule\n  wrapped part\n- b rule\n');
    });
  });

  it('succeeds on retry after a transient failure (1 fail then success)', async () => {
    // First call throws, subsequent calls succeed
    llmControl.shouldThrow = true;

    await writeFile(LOG_PATH, makeSessionJson() + '\n', 'utf-8');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();

    const internals = tracker as unknown as TrackerInternals;

    // 1st tick: LLM throws
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(false);
    expect(internals.sessions[0].reflectionAttempts).toBe(1);

    // Allow next call to succeed
    llmControl.shouldThrow = false;

    // 2nd tick: LLM succeeds → reflected=true
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(true);

    await tracker.stop();
  });
});

describe('SessionTracker — invocation prompt persistence', () => {
  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await mkdir(join(TEST_DIR, 'objectives', 'obj-test'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('preserves prompt.txt and the V1 pair of a brain run; never writes <runId>.jsonl', async () => {
    const runDir = join(TEST_DIR, 'runs', 'run-prompt-test');
    await mkdir(runDir, { recursive: true });
    await Promise.all([
      writeFile(join(runDir, 'prompt.txt'), 'Exact invocation prompt', 'utf-8'),
      writeFile(join(runDir, 'args.json'), JSON.stringify({ workDir: TEST_DIR }), 'utf-8'),
      writeFile(join(runDir, 'exit_code'), '0\n', 'utf-8'),
    ]);
    const jsonl = await writeV1Pair(runDir, 'done');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    await tracker.trackCompletedRun(runDir, 'brain-run');

    const dest = join(TEST_DIR, 'session-transcripts');
    expect(await readFile(join(dest, 'run-prompt-test.prompt.txt'), 'utf-8')).toBe('Exact invocation prompt');
    expect(await readFile(join(dest, 'run-prompt-test.v1.jsonl'), 'utf-8')).toBe(jsonl);
    expect(await readFile(join(dest, 'run-prompt-test.v1.meta.json'), 'utf-8')).toBe(V1_META);
    expect(existsSync(join(dest, 'run-prompt-test.jsonl'))).toBe(false);
  });

  it('board run: writes no transcript file but still saves the prompt and the session entry', async () => {
    const runDir = join(TEST_DIR, 'ipc-runs', 'run-board-prompt');
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'prompt.txt'), 'Board prompt', 'utf-8');
    await writeFile(join(runDir, 'exit_code'), '0\n', 'utf-8');
    await writeV1Pair(runDir, 'done');

    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    await tracker.trackCompletedRun(runDir, 'board-run');

    const dest = join(TEST_DIR, 'session-transcripts');
    expect(readdirSync(dest)).toEqual(['run-board-prompt.prompt.txt']);
    expect((tracker as unknown as TrackerInternals).sessions.map((s) => s.runId)).toEqual(['run-board-prompt']);
  });
});

describe('SessionTracker — reflection prompt content', () => {
  async function reflectWith(
    overrides: Partial<SessionEntry>,
    promptFile?: string,
  ): Promise<string> {
    const entry = JSON.parse(makeSessionJson(overrides)) as SessionEntry;
    await mkdir(join(TEST_DIR, 'session-transcripts'), { recursive: true });
    if (promptFile !== undefined) {
      await writeFile(join(TEST_DIR, 'session-transcripts', `${entry.runId}.prompt.txt`), promptFile, 'utf-8');
    }
    await writeFile(LOG_PATH, JSON.stringify(entry) + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();
    return llmControl.lastUserMessage;
  }

  beforeEach(async () => {
    await mkdir(join(TEST_DIR, 'objectives', 'obj-test'), { recursive: true });
    llmControl.shouldThrow = false;
    llmControl.neverResolve = false;
    llmControl.callCount = 0;
    llmControl.lastUserMessage = '';
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('includes the invocation prompt and omits Stop reason when null', async () => {
    const msg = await reflectWith({ stopReason: null }, 'fix X, not Y');
    expect(msg).toContain('## Invocation prompt');
    expect(msg).toContain('fix X, not Y');
    expect(msg).not.toContain('Stop reason');
  });

  it('truncates the invocation prompt to 2000 chars', async () => {
    const msg = await reflectWith({}, 'a'.repeat(5000));
    expect(msg).toContain('a'.repeat(2000) + '…[truncated]');
    expect(msg).not.toContain('a'.repeat(2001));
  });

  it('includes the condensed V1 transcript when <runId>.v1.jsonl exists', async () => {
    const entry = JSON.parse(makeSessionJson({ runId: 'run-v1-reflect' })) as SessionEntry;
    await mkdir(join(TEST_DIR, 'session-transcripts'), { recursive: true });
    await writeFile(
      join(TEST_DIR, 'session-transcripts', 'run-v1-reflect.v1.jsonl'),
      `${JSON.stringify({ type: 'message', id: 'm1', role: 'assistant', content: 'V1_ASSISTANT_TEXT', status: 'completed' })}\n`,
      'utf-8',
    );
    await writeFile(LOG_PATH, JSON.stringify(entry) + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    await (tracker as unknown as TrackerInternals).maybeReflect();
    await tracker.stop();
    expect(llmControl.lastUserMessage).toContain('## Agent Transcript (1 turns)');
    expect(llmControl.lastUserMessage).toContain('[ASSISTANT] V1_ASSISTANT_TEXT');
  });

  it('skips the section when no prompt file exists', async () => {
    const msg = await reflectWith({});
    expect(llmControl.callCount).toBe(1);
    expect(msg).not.toContain('## Invocation prompt');
  });

  describe('existing rules', () => {
    const folder = join(TEST_DIR, 'objectives', 'obj-1');
    const rulesFile = join(folder, '.agent', 'rules', 'session-reflections.md');
    const pendingFile = join(folder, '.agent', 'reflections', 'pending-rules.md');

    beforeEach(async () => {
      await mkdir(join(folder, '.agent', 'rules'), { recursive: true });
      await mkdir(join(folder, '.agent', 'reflections'), { recursive: true });
    });

    it('includes rules (frontmatter stripped) and pending rules', async () => {
      await writeFile(rulesFile, '---\ntrigger: always_on\n---\n\n# Session Reflections\n- RULE_ONE\n', 'utf-8');
      await writeFile(pendingFile, '- PENDING_ONE\n', 'utf-8');
      await reflectWith({ workDir: folder, objectiveId: "obj-1" });
      const msg = llmControl.lastSystemPrompt;
      expect(msg).toContain('## Existing rules (do not repeat)');
      expect(msg).toContain('RULE_ONE');
      expect(msg).toContain('PENDING_ONE');
      expect(msg).not.toContain('{{existingRules}}');
      expect(msg).not.toContain('trigger: always_on');
      expect(llmControl.lastUserMessage).not.toContain('RULE_ONE');
    });

    it('caps the section at 24000 chars at a line boundary', async () => {
      await writeFile(rulesFile, Array.from({ length: 1000 }, (_, i) => `- line ${i} ${'r'.repeat(50)}`).join('\n'), 'utf-8');
      await reflectWith({ workDir: folder, objectiveId: "obj-1" });
      const section = llmControl.lastSystemPrompt.split('## Existing rules (do not repeat)\n')[1]!;
      expect(section.length).toBeLessThanOrEqual(24000 + '\n…[truncated]'.length);
      expect(section.endsWith('\n…[truncated]')).toBe(true);
      expect(section).not.toContain('line 999');
    });

    it('keeps pending rules when the rules file alone exceeds the cap', async () => {
      await writeFile(rulesFile, Array.from({ length: 1000 }, (_, i) => `- line ${i} ${'r'.repeat(50)}`).join('\n'), 'utf-8');
      await writeFile(pendingFile, '- PENDING_X\n', 'utf-8');
      await reflectWith({ workDir: folder, objectiveId: "obj-1" });
      expect(llmControl.lastSystemPrompt).toContain('PENDING_X');
      expect(llmControl.lastSystemPrompt).toContain('line 0 ');
    });

    it('omits the section when no files exist', async () => {
      await reflectWith({ workDir: folder, objectiveId: "obj-1" });
      expect(llmControl.lastSystemPrompt).not.toContain('Existing rules');
      expect(llmControl.lastSystemPrompt).not.toContain('{{existingRules}}');
      expect(llmControl.lastSystemPrompt).toContain('## ANALYSIS');
    });

    it('injects nothing when an override template lacks the placeholder', async () => {
      await writeFile(rulesFile, '# Session Reflections\n- RULE_ONE\n', 'utf-8');
      await mkdir(join(folder, '.agent', 'prompts'), { recursive: true });
      await writeFile(join(folder, '.agent', 'prompts', 'reflection.md'), 'Custom reflection prompt', 'utf-8');
      await reflectWith({ workDir: folder, objectiveId: "obj-1" });
      expect(llmControl.lastSystemPrompt).toContain('Custom reflection prompt');
      expect(llmControl.lastSystemPrompt).not.toContain('RULE_ONE');
      expect(llmControl.lastSystemPrompt).not.toContain('do not repeat');
      expect(llmControl.lastUserMessage).not.toContain('RULE_ONE');
    });
  });

  it('prints the stop reason when known', async () => {
    const msg = await reflectWith({ stopReason: 'end_turn' });
    expect(msg).toContain('- Stop reason: end_turn');
  });
});

describe('SessionTracker — skip reflection by trigger type', () => {
  beforeEach(async () => {
    await mkdir(join(TEST_DIR, 'objectives', 'obj-test'), { recursive: true });
    llmControl.shouldThrow = false;
    llmControl.neverResolve = false;
    llmControl.callCount = 0;
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    const { config } = await import('./config.js');
    (config as { REFLECTION_SKIP_TRIGGER_TYPES: string[] }).REFLECTION_SKIP_TRIGGER_TYPES = ['task_completed', '*_started', 'startup'];
  });

  async function run(entries: Partial<SessionEntry>[], skip?: string[]) {
    if (skip) {
      const { config } = await import('./config.js');
      (config as { REFLECTION_SKIP_TRIGGER_TYPES: string[] }).REFLECTION_SKIP_TRIGGER_TYPES = skip;
    }
    await writeFile(LOG_PATH, entries.map((e) => makeSessionJson(e)).join('\n') + '\n', 'utf-8');
    const tracker = new SessionTracker(TEST_DIR, LOG_PATH);
    tracker.setIdleCallback(() => true);
    await tracker.start();
    const internals = tracker as unknown as TrackerInternals;
    await internals.maybeReflect();
    await tracker.stop();
    const lines = (await readFile(LOG_PATH, 'utf-8')).trim().split('\n');
    return lines.map((l) => JSON.parse(l) as SessionEntry);
  }

  it('marks task_completed brain-run reflected without calling the LLM', async () => {
    const [s] = await run([{ triggerType: 'task_completed' }]);
    expect(s.reflected).toBe(true);
    expect(s.reflectionAttempts).toBeUndefined();
    expect(llmControl.callCount).toBe(0);
  });

  it('skips task_completed, *_started and startup brain-runs by default, but reflects task_failed and task_question', async () => {
    const skipped = await run([
      { triggerType: 'startup' },
      { triggerType: 'task_completed' },
      { triggerType: 'box_started' },
      { triggerType: 'board_started' },
    ]);
    expect(skipped.every((s) => s.reflected && s.reflectionAttempts === undefined)).toBe(true);
    expect(llmControl.callCount).toBe(0);

    for (const triggerType of ['task_failed', 'task_question']) {
      llmControl.callCount = 0;
      const [s] = await run([{ triggerType }]);
      expect(s.reflectionAttempts).toBe(1);
      expect(llmControl.callCount).toBe(1);
    }
  });

  it('still reflects self_reminder brain-runs under the default patterns', async () => {
    const [s] = await run([{ triggerType: 'self_reminder' }]);
    expect(s.reflectionAttempts).toBe(1);
    expect(llmControl.callCount).toBe(1);
  });

  it('exact-only override does not skip other task_* types', async () => {
    const [s] = await run([{ triggerType: 'task_failed' }], ['task_completed']);
    expect(s.reflectionAttempts).toBe(1);
    expect(llmControl.callCount).toBe(1);
  });

  it('reflects cron_triggered brain-run via the LLM', async () => {
    const [s] = await run([{ triggerType: 'cron_triggered' }]);
    expect(s.reflected).toBe(true);
    expect(s.reflectionAttempts).toBe(1);
    expect(llmControl.callCount).toBe(1);
  });

  it('reflects an objective chat turn (board-run without taskId) via the LLM and writes the reflection', async () => {
    const objDir = join(TEST_DIR, 'objectives', 'obj-test');
    await mkdir(objDir, { recursive: true });
    const [s] = await run([{ runType: 'board-run', taskId: '' }]);
    expect(s.reflectionAttempts).toBe(1);
    expect(llmControl.callCount).toBe(1);
    expect(existsSync(join(objDir, '.agent', 'reflections', 'pending-rules.md'))).toBe(true);
  });

  it('skips a card run (board-run with taskId) without an LLM call, with and without an objective', async () => {
    const out = await run([
      { runType: 'board-run', taskId: 'task-1' },
      { runType: 'board-run', taskId: 'task-2', objectiveId: null, workDir: TEST_DIR },
    ]);
    expect(out.every((s) => s.reflected && s.reflectionAttempts === undefined)).toBe(true);
    expect(llmControl.callCount).toBe(0);
  });

  it('skips a session without an objective without an LLM call', async () => {
    const out = await run([
      { runType: 'board-run', objectiveId: null, workDir: TEST_DIR },
      { runType: 'brain-run', triggerType: 'self_reminder', objectiveId: null, workDir: TEST_DIR },
    ]);
    expect(out.every((s) => s.reflected && s.reflectionAttempts === undefined)).toBe(true);
    expect(llmControl.callCount).toBe(0);
  });

  it('never skips a brain-run as a card run, whatever its taskId', async () => {
    const [s] = await run([{ runType: 'brain-run', triggerType: 'self_reminder', taskId: 'task-9' }]);
    expect(s.reflectionAttempts).toBe(1);
    expect(llmControl.callCount).toBe(1);
  });

  it('empty skip list skips nothing', async () => {
    await run([{ triggerType: 'task_completed' }], []);
    expect(llmControl.callCount).toBe(1);
  });

  it('skips every configured trigger type', async () => {
    const out = await run(
      [{ triggerType: 'task_completed' }, { triggerType: 'self_reminder' }],
      ['task_completed', 'self_reminder'],
    );
    expect(out.every((s) => s.reflected && s.reflectionAttempts === undefined)).toBe(true);
    expect(llmControl.callCount).toBe(0);
  });

  it('loads log lines without triggerType', async () => {
    const [s] = await run([{ runType: 'board-run', taskId: 'task-1' }]);
    expect(s.triggerType).toBeUndefined();
  });
});

describe('SessionTracker — board observation forwarding and watcher race', () => {
  const origFetch = globalThis.fetch;
  let posts: string[];
  let cfg: Record<string, unknown>;
  const saved: Record<string, unknown> = {};

  beforeEach(async () => {
    await mkdir(join(TEST_DIR, 'objectives', 'obj-test'), { recursive: true });
    llmControl.callCount = 0;
    posts = [];
    globalThis.fetch = (async (url: string) => {
      posts.push(String(url));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const { config } = await import('./config.js');
    cfg = config as unknown as Record<string, unknown>;
    for (const k of ['BOARD_URL', 'MEMORY_PROJECT', 'BOARD_OBSERVATION_RUN_TYPES', 'IPC_RUNS_DIR', 'BRAIN_RUN_DIR']) saved[k] = cfg[k];
    cfg.BOARD_URL = 'http://board.test';
    cfg.MEMORY_PROJECT = 'grp';
    cfg.BOARD_OBSERVATION_RUN_TYPES = ['brain-run'];
    cfg.IPC_RUNS_DIR = join(TEST_DIR, 'ipc-runs');
    cfg.BRAIN_RUN_DIR = join(TEST_DIR, 'brain');
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    Object.assign(cfg, saved);
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  async function makeRun(dir: string, runId: string): Promise<string> {
    const runDir = join(dir, runId);
    await mkdir(runDir, { recursive: true });
    await writeFile(join(runDir, 'exit_code'), '0', 'utf-8');
    await writeV1Pair(runDir, 'done');
    return runDir;
  }

  async function newTracker() {
    const t = new SessionTracker(TEST_DIR, LOG_PATH);
    await t.start();
    await t.stop();
    return t;
  }

  it('does not forward board-run by default', async () => {
    const t = await newTracker();
    await t.trackCompletedRun(await makeRun(join(TEST_DIR, 'ipc-runs'), 'run-board-1'), 'board-run');
    expect(posts).toHaveLength(0);
    expect((t as unknown as TrackerInternals).sessions).toHaveLength(1);
  });

  it('does not forward brain-run by default', async () => {
    cfg.BOARD_OBSERVATION_RUN_TYPES = [];
    const t = await newTracker();
    await t.trackCompletedRun(await makeRun(join(TEST_DIR, 'brain', 'runs'), 'run-brain-default'), 'brain-run', '/obj', 'proj', 'task_completed');
    expect(posts).toHaveLength(0);
    expect((t as unknown as TrackerInternals).sessions).toHaveLength(1);
  });

  it('forwards a task_completed brain-run exactly once', async () => {
    const t = await newTracker();
    await t.trackCompletedRun(await makeRun(join(TEST_DIR, 'brain', 'runs'), 'run-brain-1'), 'brain-run', '/obj', 'proj', 'task_completed');
    expect(posts).toEqual(['http://board.test/api/groups/grp/extract-observations']);
  });

  it('forwards board-run when configured', async () => {
    cfg.BOARD_OBSERVATION_RUN_TYPES = ['brain-run', 'board-run'];
    const t = await newTracker();
    await t.trackCompletedRun(await makeRun(join(TEST_DIR, 'ipc-runs'), 'run-board-2'), 'board-run');
    expect(posts).toHaveLength(1);
  });

  it('does not let the watcher track an active run; processor call keeps triggerType', async () => {
    const t = await newTracker();
    const brainRuns = join(TEST_DIR, 'brain', 'runs');
    const runDir = await makeRun(brainRuns, 'run-active-1');
    t.markRunActive('run-active-1');
    await (t as unknown as { poll: () => Promise<void> }).poll();
    const internals = t as unknown as TrackerInternals;
    expect(internals.sessions).toHaveLength(0);

    await t.trackCompletedRun(runDir, 'brain-run', '/obj', 'proj', 'task_completed');
    expect(internals.sessions[0].triggerType).toBe('task_completed');
    internals.sessions[0].durationMs = 1000; // empty test output has no duration; reflection ignores 0-length runs
    await internals.maybeReflect();
    expect(internals.sessions[0].reflected).toBe(true);
    expect(llmControl.callCount).toBe(0);
  });

  it('tracks orphan and finished runs from the watcher', async () => {
    const t = await newTracker();
    const brainRuns = join(TEST_DIR, 'brain', 'runs');
    await makeRun(brainRuns, 'run-orphan-1');
    await makeRun(brainRuns, 'run-finished-1');
    t.markRunActive('run-finished-1');
    t.markRunFinished('run-finished-1');
    await (t as unknown as { poll: () => Promise<void> }).poll();
    const ids = (t as unknown as TrackerInternals).sessions.map((s) => s.runId).sort();
    expect(ids).toEqual(['run-finished-1', 'run-orphan-1']);
  });
});
