/**
 * Tests for reflector.ts header-validation fix.
 *
 * Architecture note — why subprocess isolation?
 * ─────────────────────────────────────────────
 * Bun shares a single, unified module registry across all test files in the
 * same run. `session-tracker.test.ts` calls `mock.module('./reflector.js', noOp)`
 * at the top level to prevent real reflections during its tests. Because Bun
 * hoists all top-level `mock.module` calls globally (before any imports run),
 * this mock is active by the time this file tries to import `./reflector.js` —
 * regardless of whether we use ESM `import` or CJS `createRequire`.
 *
 * To get the *real* reflector code we use two strategies:
 *
 *  1. Inline unit tests — test the validation condition as a pure expression.
 *     Zero imports needed; zero risk of mock pollution.
 *
 *  2. Source-code assertion — read reflector.ts from disk and verify the fixed
 *     condition string is present. Guarantees the fix exists in the actual file.
 *
 *  3. Subprocess integration tests — spawn an isolated `bun -e` process that
 *     has its own module registry with no mocks. The real reflector runs, and
 *     we inspect the filesystem side-effects (written file, backup) to verify
 *     behaviour.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { dirname, join } from 'node:path';
import { mkdir, writeFile, rm, readFile, exists } from 'node:fs/promises';
import { formatSessionReflectionsRule } from './session-reflections-rule.js';
import { COVERED_DELIMITER } from './reflector-covered-rules.js';

// ---------------------------------------------------------------------------
// Paths & helpers
// ---------------------------------------------------------------------------

const TEST_DIR = '/tmp/carapa-brain-reflector-test';
const REFLECTIONS_FILE = join(TEST_DIR, 'session-reflections.md');
/** Absolute path to the real reflector source — used in subprocess imports. */
const REFLECTOR_PATH = new URL('./reflector.ts', import.meta.url).pathname;

/** Returns a markdown string with `n` bullet-point lines. */
function makeContent(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `- rule ${i}`).join('\n');
}

/**
 * Script lines that answer Board's support-runtimes lookup in-process (the
 * reflector's only model source) with a runtime pointing at `llmUrlExpr`, a JS
 * expression. Other fetches pass through, so LLM hits stay countable.
 */
function boardRuntimeStub(llmUrlExpr: string, wireApi: 'responses' | 'chat_completions'): string {
  return [
    `process.env.BOARD_URL = 'http://board.test';`,
    `process.env.CARAPA_BOARD_API_TOKEN = 'test-token';`,
    `process.env.MEMORY_PROJECT = 'reflector-test';`,
    `{ const rt = { baseUrl: ${llmUrlExpr}, model: 'test-model', wireApi: '${wireApi}', reasoningEffort: null, maxTokens: null };`,
    `  const passThrough = globalThis.fetch;`,
    `  globalThis.fetch = (input, init) => { const url = String(input instanceof Request ? input.url : input);`,
    `    if (url.includes('/support-runtimes')) return Promise.resolve(Response.json({ curator: rt, reflector: rt }));`,
    `    if (url.startsWith('http://board.test')) return Promise.resolve(new Response('not found', { status: 404 }));`,
    `    return passThrough(input, init); }; }`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Subprocess helper — runs the real reflector in an isolated Bun process.
// ---------------------------------------------------------------------------

/**
 * Spawns an isolated `bun -e` process that:
 *   1. Mocks `globalThis.fetch` to return `llmContent` as the LLM response.
 *   2. Imports the real reflector module (no test mocks active).
 *   3. Calls `reflectIfNeeded(filePath, maxLines)`.
 *
 * Returns after the subprocess exits. Filesystem side-effects (file written,
 * backup created) are observable by the caller.
 */
async function runReflectorInSubprocess(
  llmContent: string,
  filePath: string,
  maxLines = 10,
): Promise<void> {
  const script = [
    // Intercept every fetch call and return the desired LLM content.
    `globalThis.fetch = () => Promise.resolve(new Response(`,
    `  JSON.stringify({ choices: [{ message: { content: ${JSON.stringify(llmContent)} } }] }),`,
    `  { status: 200, headers: { 'Content-Type': 'application/json' } }`,
    `));`,
    boardRuntimeStub(`'http://llm.test/v1'`, 'chat_completions'),
    // Import the real reflector via its absolute path — bypasses all mock registries.
    `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
    `await reflectIfNeeded(${JSON.stringify(filePath)}, ${maxLines});`,
  ].join('\n');

  const proc = Bun.spawn(['bun', '-e', script], {
    // Propagate current env so config.ts gets the test token digest.
    env: {
      ...process.env,
    },
    // Suppress subprocess log output from the test console.
    stdout: 'pipe',
    stderr: 'pipe',
  });
  await proc.exited;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('reflector — header validation fix', () => {
  beforeEach(async () => {
    await mkdir(TEST_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  // ── 1. Pure unit tests for the validation condition ──────────────────────
  //
  // These mirror the fixed condition at line 75 of reflector.ts exactly:
  //   `!condensed.startsWith('# Session Reflections') || !condensed.includes('## ')`
  //
  // No module import needed — entirely safe from mock pollution.

  describe('validation condition logic', () => {
    /** The fixed condition: output must have BOTH H1 header AND H2 subsections. */
    const isValid = (content: string) =>
      content.startsWith('# Session Reflections') && content.includes('## ');

    it('rejects H1-only output (missing ## subsections)', () => {
      expect(isValid('# Session Reflections\n- rule one\n- rule two')).toBe(false);
    });

    it('rejects output containing only ## subsections (missing H1)', () => {
      expect(isValid('## Rules\n- rule one\n## Analysis\n- note')).toBe(false);
    });

    it('accepts output with both # Session Reflections and ## subsections', () => {
      expect(isValid('# Session Reflections\n## Core Rules\n- rule one')).toBe(true);
    });

    it('rejects output with no markdown headers at all', () => {
      expect(isValid('plain text\n- with bullets\nbut no headers')).toBe(false);
    });

    it('rejects garbage that happens to contain ## somewhere', () => {
      expect(isValid('random garbage\nwith ## in the middle\nno real structure')).toBe(false);
    });
  });

  // ── 2. Source code assertion ─────────────────────────────────────────────
  //
  // Reads reflector.ts directly from disk to verify the fix is present in the
  // actual source, independently of how the module is loaded.

  it('reflector.ts source has the fixed H1/H2 header condition with || (strict validation)', async () => {
    const source = await readFile(REFLECTOR_PATH, 'utf-8');

    // The old buggy condition with && must be gone.
    expect(source).not.toMatch(/!condensed\.startsWith\(.*\)\s*&&\s*!condensed\.includes/);

    // The new condition must use || to require BOTH H1 and H2.
    expect(source).toContain("condensed.startsWith('# Session Reflections')");
    expect(source).toContain("condensed.includes('## ')");
    expect(source).toMatch(/!condensed\.startsWith\(.*\)\s*\|\|\s*!condensed\.includes/);
  });

  it('reflector.ts source has the length guard — rejects output longer than input', async () => {
    const source = await readFile(REFLECTOR_PATH, 'utf-8');
    expect(source).toContain('formattedCondensed.length >= original.length');
  });

  // ── 3. Subprocess integration tests ─────────────────────────────────────
  //
  // Each test spawns an isolated Bun process so the *real* reflector code runs
  // with no mock-module interference. Assertions inspect filesystem state.

  it('integration: a file in .agent/rules/ is backed up to .agent/archive/, never inside rules/', async () => {
    const rulesFile = join(TEST_DIR, '.agent', 'rules', 'session-reflections.md');
    await mkdir(dirname(rulesFile), { recursive: true });
    const original = makeContent(200);
    await writeFile(rulesFile, original, 'utf-8');

    await runReflectorInSubprocess('# Session Reflections\n## Core Rules\n- rule one', rulesFile);

    expect(await readFile(rulesFile, 'utf-8')).toContain('## Core Rules');
    expect(await exists(rulesFile + '.bak')).toBe(false);
    expect(await readFile(join(TEST_DIR, '.agent', 'archive', 'session-reflections.md.bak'), 'utf-8')).toBe(original);
  });

  it('integration: output with both H1 and ## is accepted — file is condensed and backup created', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    await runReflectorInSubprocess(
      '# Session Reflections\n## Core Rules\n- rule one\n- rule two',
      REFLECTIONS_FILE,
    );

    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toStartWith(
      '---\ntrigger: always_on\ndescription: Durable objective-specific rules extracted from prior agent sessions.\n---\n\n',
    );
    expect(written).toContain('# Session Reflections');
    expect(written).toContain('## Core Rules');
    expect(written).not.toBe(original); // file was overwritten
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(true);
  });

  it('integration: H1-only output is rejected — original file is preserved', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    await runReflectorInSubprocess(
      '# Session Reflections\n- rule one\n- rule two',
      REFLECTIONS_FILE,
    );

    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toBe(original);
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(false);
  });

  it('integration: ## subsection only output is rejected — original file is preserved', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    await runReflectorInSubprocess(
      '## Rules\n- rule one\n## Analysis\n- analysis note',
      REFLECTIONS_FILE,
    );

    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toBe(original);
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(false);
  });

  it('integration: verbose output longer than input is rejected — original file is preserved', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    // LLM returns valid headers but output is longer than the input
    const verboseOutput = '# Session Reflections\n## Rules\n' + makeContent(300);
    await runReflectorInSubprocess(verboseOutput, REFLECTIONS_FILE);

    // File must NOT have been overwritten.
    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toBe(original);
    // No backup should have been created.
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(false);
  });

  it('integration: no-header output is rejected — original file is preserved', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    await runReflectorInSubprocess(
      'just plain text\n- with bullets\nbut no headers at all',
      REFLECTIONS_FILE,
    );

    // File must NOT have been overwritten.
    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toBe(original);
    // No backup should have been created.
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(false);
  });

  // ── 4. TOCTOU race test — file disappears between check and read ────────

  it('integration: TOCTOU — reflectIfNeeded returns false when file does not exist (no crash)', async () => {
    // Call reflectIfNeeded on a path that never existed — should return false, not throw.
    const script = [
      `globalThis.fetch = () => Promise.resolve(new Response('{}', { status: 200 }));`,
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const result = await reflectIfNeeded(${JSON.stringify(REFLECTIONS_FILE)}, 10);`,
      `if (result !== false) { process.exit(1); }`,
      `process.exit(0);`,
    ].join('\n');

    const proc = Bun.spawn(['bun', '-e', script], {
      env: { ...process.env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
  });

  it('integration: TOCTOU — file deleted between existence check and read does not crash', async () => {
    // Create the file, then unlink it right before calling reflectIfNeeded.
    // Simulates the TOCTOU window: file exists at one moment, gone the next.
    const vanishingPath = join(TEST_DIR, 'vanishing-reflections.md');
    const script = [
      `const fs = await import('fs/promises');`,
      // Create and immediately delete — guarantees ENOENT on readFile.
      `await fs.writeFile(${JSON.stringify(vanishingPath)}, 'placeholder', 'utf-8');`,
      `await fs.unlink(${JSON.stringify(vanishingPath)});`,
      `globalThis.fetch = () => Promise.resolve(new Response('{}', { status: 200 }));`,
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const result = await reflectIfNeeded(${JSON.stringify(vanishingPath)}, 10);`,
      `if (result !== false) process.exit(1);`,
      `process.exit(0);`,
    ].join('\n');

    const proc = Bun.spawn(['bun', '-e', script], {
      env: { ...process.env },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const exitCode = await proc.exited;
    expect(exitCode).toBe(0);
  });

  // ── 5. Backup write failure test ────────────────────────────────────────

  it('integration: backup write failure preserves original file', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');

    // Make the backup path a directory so writeFile fails
    const backupDir = REFLECTIONS_FILE + '.bak';
    await mkdir(backupDir, { recursive: true });

    await runReflectorInSubprocess(
      '# Session Reflections\n## Core Rules\n- condensed rule',
      REFLECTIONS_FILE,
    );

    // Original file must be preserved — backup write should have failed,
    // preventing the condensed version from overwriting the original.
    const written = await readFile(REFLECTIONS_FILE, 'utf-8');
    expect(written).toBe(original);
  });
});

// ---------------------------------------------------------------------------
// Truncation guard, telemetry and back-off (fake SSE server, subprocess)
// ---------------------------------------------------------------------------

/**
 * Starts a local Bun.serve fake Responses-API SSE server inside an isolated
 * `bun -e` process and calls `reflectIfNeeded` `calls` times.
 * Prints the number of LLM requests served to stdout.
 */
async function runWithFakeServer(
  mode: 'truncated' | 'complete',
  calls: number,
  objectiveFolder: string,
): Promise<number> {
  const complete = '# Session Reflections\n## Core Rules\n- condensed rule';
  const events = mode === 'truncated'
    ? [
      { type: 'response.output_text.delta', delta: '# Session Reflections\n## Core' },
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
    ]
    : [
      { type: 'response.output_text.delta', delta: complete },
      { type: 'response.completed', response: {} },
    ];
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  const script = [
    `let hits = 0;`,
    `const server = Bun.serve({ port: 0, fetch() { hits++; return new Response(${JSON.stringify(body)}, { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
    boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
    `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
    `for (let i = 0; i < ${calls}; i++) await reflectIfNeeded(${JSON.stringify(REFLECTIONS_FILE)}, 10, ${JSON.stringify(objectiveFolder)}, undefined, 'run-1');`,
    `console.log('HITS=' + hits);`,
    `server.stop(true);`,
  ].join('\n');
  const proc = Bun.spawn(['bun', '-e', script], {
    env: {
      ...process.env,
      REFLECTOR_TIMEOUT_MS: '5000',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return Number(/HITS=(\d+)/.exec(out)?.[1] ?? -1);
}

describe('reflector — truncation, telemetry and back-off', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');

  beforeEach(async () => {
    await mkdir(objectiveFolder, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  async function readSteps(): Promise<Array<Record<string, unknown>>> {
    const raw = await readFile(join(objectiveFolder, 'llm-steps.jsonl'), 'utf-8');
    return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it('truncated response leaves the file unchanged and records a failed step', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');
    expect(await runWithFakeServer('truncated', 1, objectiveFolder)).toBe(1);
    expect(await readFile(REFLECTIONS_FILE, 'utf-8')).toBe(original);
    expect(await exists(REFLECTIONS_FILE + '.bak')).toBe(false);
    const steps = await readSteps();
    expect(steps[0]?.status).toBe('failed');
    expect(steps[0]?.output).toMatch(/^reflector call 1: in .* -> out 2 lines \/ \d+ B, budget \d+ B, truncated at token limit$/);
  });

  it('complete response rewrites the file, keeps .bak, and appends a reflector step', async () => {
    const original = makeContent(200);
    await writeFile(REFLECTIONS_FILE, original, 'utf-8');
    expect(await runWithFakeServer('complete', 1, objectiveFolder)).toBe(1);
    expect(await readFile(REFLECTIONS_FILE, 'utf-8')).toContain('## Core Rules');
    expect(await readFile(REFLECTIONS_FILE + '.bak', 'utf-8')).toBe(original);
    const steps = await readSteps();
    expect(steps).toHaveLength(1);
    expect(steps[0]?.kind).toBe('reflector');
    expect(steps[0]?.status).toBe('completed');
    expect(steps[0]?.parentRunId).toBe('run-1');
    // Counts only; the condensed file body is never persisted.
    expect(steps[0]?.output).toMatch(
      /^reflector call 1: in \d+ lines \/ \d+ B -> out 3 lines \/ 52 B, budget \d+ B$/,
    );
  });

  it('backs off after a failed attempt — second call does not hit the LLM', async () => {
    await writeFile(REFLECTIONS_FILE, makeContent(200), 'utf-8');
    expect(await runWithFakeServer('truncated', 2, objectiveFolder)).toBe(1);
    expect(await readSteps()).toHaveLength(1);
  });
});

describe('reflector — growth guard', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');

  beforeEach(async () => {
    await mkdir(objectiveFolder, { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('re-condenses only after min-growth lines were appended', async () => {
    const complete = '# Session Reflections\n## Core Rules\n- condensed rule';
    const body = [
      { type: 'response.output_text.delta', delta: complete },
      { type: 'response.completed', response: {} },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const script = [
      `const fs = await import('fs/promises');`,
      `let hits = 0;`,
      `const server = Bun.serve({ port: 0, fetch() { hits++; return new Response(${JSON.stringify(body)}, { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const f = ${JSON.stringify(REFLECTIONS_FILE)}; const o = ${JSON.stringify(objectiveFolder)};`,
      `const call = () => reflectIfNeeded(f, 5, o, undefined, 'run-1', 10);`,
      `const append = async (n) => fs.appendFile(f, '\\n' + Array.from({ length: n }, (_, i) => '- extra ' + i).join('\\n'));`,
      `const r = [];`,
      `r.push(await call(), hits);`,
      `await append(6); r.push(await call(), hits);`,
      `await append(5); r.push(await call(), hits);`,
      `console.log('R=' + JSON.stringify(r));`,
      `server.stop(true);`,
    ].join('\n');
    await writeFile(REFLECTIONS_FILE, makeContent(50), 'utf-8');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: {
        ...process.env,
        REFLECTOR_TIMEOUT_MS: '5000',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    // condensed file is 3 lines; +6 lines = 9 (<5? over max 5, growth 6 < 10) → skipped; +5 more = 14 → growth 11 → runs
    expect(/R=(.*)/.exec(out)?.[1]).toBe('[true,1,false,1,true,2]');
  });
});

describe('reflector — failure back-off by reason, persisted', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');
  const statePath = join(objectiveFolder, '.agent', 'reflections', 'reflector-state.json');
  const sse = (text: string): string =>
    [{ type: 'response.output_text.delta', delta: text }, { type: 'response.completed', response: {} }]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  const SHORT = sse('# Session Reflections\n## Core Rules\n- condensed rule');
  /** Valid headers but longer than the 200-line input (~2 KB): a not-shorter result. */
  const LONGER = sse(`# Session Reflections\n## Core Rules\n${makeContent(400)}`);

  /**
   * Runs `steps` in an isolated process against a fake LLM whose reply (`mode`: 'short' | 'longer' | 'error')
   * can be switched with `setMode`. Helpers: `call()` runs reflectIfNeeded (max 10 lines, growth 10),
   * `append(n)`, `skipTime(ms)` advances Date.now, `hits()` counts LLM requests. Prints `R=<json of out>`.
   */
  async function scenario(mode: 'short' | 'longer' | 'error', steps: string): Promise<unknown> {
    const script = [
      `const fs = await import('fs/promises');`,
      `let hits = 0; let mode = ${JSON.stringify(mode)};`,
      `const bodies = { short: ${JSON.stringify(SHORT)}, longer: ${JSON.stringify(LONGER)} };`,
      `const server = Bun.serve({ port: 0, fetch() { hits++; if (mode === 'error') return new Response('boom', { status: 500 }); return new Response(bodies[mode], { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `let offset = 0; const realNow = Date.now; Date.now = () => realNow() + offset;`,
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const f = ${JSON.stringify(REFLECTIONS_FILE)}; const o = ${JSON.stringify(objectiveFolder)};`,
      `const call = () => reflectIfNeeded(f, 10, o, undefined, 'run-1', 10);`,
      `const append = (n) => fs.appendFile(f, '\\n' + Array.from({ length: n }, (_, i) => '- extra ' + i).join('\\n'));`,
      `const skipTime = (ms) => { offset += ms; };`,
      `const setMode = (m) => { mode = m; };`,
      `const out = [];`,
      steps,
      `console.log('R=' + JSON.stringify(out));`,
      `server.stop(true);`,
    ].join('\n');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: { ...process.env, REFLECTOR_TIMEOUT_MS: '5000' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(/R=(.*)/.exec(stdout)?.[1] ?? 'null');
  }

  beforeEach(async () => {
    await mkdir(objectiveFolder, { recursive: true });
    await writeFile(REFLECTIONS_FILE, makeContent(200), 'utf-8');
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('not-shorter result retries only after 20 new lines, never by time', async () => {
    const out = await scenario('longer', [
      `await call(); out.push(hits);`,
      `skipTime(2 * 3600e3); await append(19); await call(); out.push(hits);`,
      `await append(1); await call(); out.push(hits);`,
    ].join('\n'));
    expect(out).toEqual([1, 1, 2]);
    const state = JSON.parse(await readFile(statePath, 'utf-8')) as Record<string, { lineCount: number; reason: string }>;
    expect(state[REFLECTIONS_FILE]).toMatchObject({ lineCount: 220, reason: 'not_shorter' });
  });

  it('transient failure still retries after one hour without growth', async () => {
    const out = await scenario('error', [
      `await call(); const first = hits; out.push(first > 0);`,
      `skipTime(30 * 60e3); await call(); out.push(hits === first);`,
      `skipTime(31 * 60e3); await call(); out.push(hits > first);`,
    ].join('\n'));
    expect(out).toEqual([true, true, true]);
    const state = JSON.parse(await readFile(statePath, 'utf-8')) as Record<string, { reason: string }>;
    expect(state[REFLECTIONS_FILE]?.reason).toBe('transient');
  });

  it('failure record survives a restart, and success clears it', async () => {
    expect(await scenario('longer', `await call(); out.push(hits);`)).toEqual([1]);
    // Second process = restart: in-memory state is gone, the state file remains.
    expect(await scenario('short', [
      `skipTime(2 * 3600e3); await call(); out.push(hits);`,
      `await append(20); await call(); out.push(hits);`,
    ].join('\n'))).toEqual([0, 1]);
    expect(await readFile(REFLECTIONS_FILE, 'utf-8')).toContain('condensed rule');
    expect(JSON.parse(await readFile(statePath, 'utf-8'))).toEqual({});
  });

  it('a corrupt state file is treated as no recorded failure', async () => {
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(statePath, '{not json', 'utf-8');
    expect(await scenario('short', `await call(); out.push(hits);`)).toEqual([1]);
  });
});

describe('reflector — pending rules fold', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');
  const rulesPath = join(objectiveFolder, '.agent', 'rules', 'session-reflections.md');
  const pendingPath = join(objectiveFolder, '.agent', 'reflections', 'pending-rules.md');

  beforeEach(async () => {
    await mkdir(join(objectiveFolder, '.agent', 'rules'), { recursive: true });
    await mkdir(join(objectiveFolder, '.agent', 'reflections'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /** Runs reflectIfNeeded once against a fake LLM; `ok=false` makes the LLM return a 500. */
  async function run(opts: { ok: boolean; foldIntervalMs?: string; pendingLines: number; pendingTs?: string; maxLines?: number; duringCall?: string }): Promise<{ result: boolean }> {
    const complete = '# Session Reflections\n## Core Rules\n- condensed rule';
    const body = [
      { type: 'response.output_text.delta', delta: complete },
      { type: 'response.completed', response: {} },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const script = [
      `const server = Bun.serve({ port: 0, fetch() { ${opts.duringCall ?? ''}; return ${opts.ok} ? new Response(${JSON.stringify(body)}, { headers: { 'Content-Type': 'text/event-stream' } }) : new Response('err', { status: 500 }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const r = await reflectIfNeeded(${JSON.stringify(rulesPath)}, ${opts.maxLines ?? 1000}, ${JSON.stringify(objectiveFolder)}, undefined, 'run-1', 10);`,
      `console.log('R=' + r);`,
      `server.stop(true);`,
    ].join('\n');
    const ts = opts.pendingTs ?? new Date().toISOString();
    const pending = Array.from({ length: opts.pendingLines }, (_, i) => (i === 0 ? `## Reflection — run-x (${ts})` : `- pending ${i}`)).join('\n') + '\n';
    await writeFile(pendingPath, pending, 'utf-8');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: {
        ...process.env,
        REFLECTOR_TIMEOUT_MS: '5000',
        REFLECTOR_FOLD_INTERVAL_MS: opts.foldIntervalMs ?? '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return { result: /R=(.*)/.exec(out)?.[1] === 'true' };
  }

  it('does not fold when pending is below the min-growth lines', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const { result } = await run({ ok: true, pendingLines: 5 });
    expect(result).toBe(false);
    expect(await readFile(rulesPath, 'utf-8')).toBe('# Session Reflections\n- a\n');
  });

  it('does not fold before the fold interval has elapsed', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const { result } = await run({ ok: true, pendingLines: 20, foldIntervalMs: '3600000' });
    expect(result).toBe(false);
    expect(await readFile(rulesPath, 'utf-8')).toBe('# Session Reflections\n- a\n');
    expect((await readFile(pendingPath, 'utf-8')).length).toBeGreaterThan(0);
  });

  it('folds via LLM condensation at the thresholds and clears pending', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const { result } = await run({ ok: true, pendingLines: 20 });
    expect(result).toBe(true);
    expect(await readFile(rulesPath, 'utf-8')).toContain('- condensed rule');
    expect(await readFile(pendingPath, 'utf-8')).toBe('');
  });

  it('keeps pending when condensing fails and pending is small and fresh', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const { result } = await run({ ok: false, pendingLines: 20 });
    expect(result).toBe(false);
    expect(await readFile(rulesPath, 'utf-8')).toBe('# Session Reflections\n- a\n');
    expect((await readFile(pendingPath, 'utf-8')).length).toBeGreaterThan(0);
  });

  it('logs unique reflector stepIds when a failed fold falls through to a second condense', async () => {
    const big = ['# Session Reflections', ...Array.from({ length: 52 }, (_, i) => `- rule ${i}`)].join('\n') + '\n';
    await writeFile(rulesPath, big, 'utf-8');
    const { result } = await run({ ok: false, pendingLines: 13, maxLines: 10 });
    expect(result).toBe(true);
    const rows = (await readFile(join(objectiveFolder, 'llm-steps.jsonl'), 'utf-8')).trim().split('\n').map((l) => JSON.parse(l) as { kind: string; stepId: string });
    const ids = rows.filter((r) => r.kind === 'reflector').map((r) => r.stepId);
    expect(ids).toEqual(['run-1:reflector:1', 'run-1:reflector:2']);
  });

  it('appends pending verbatim when condensing fails and pending is >= 12h old', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const old = new Date(Date.now() - 13 * 3600_000).toISOString();
    const { result } = await run({ ok: false, pendingLines: 20, pendingTs: old });
    expect(result).toBe(true);
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules).toContain('- a');
    expect(rules).toContain('- pending 19');
    expect(await readFile(pendingPath, 'utf-8')).toBe('');
  });

  it('appends pending verbatim when condensing fails and pending has >= 3x min-growth lines', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const { result } = await run({ ok: false, pendingLines: 30 });
    expect(result).toBe(true);
    expect(await readFile(rulesPath, 'utf-8')).toContain('- pending 29');
    expect(await readFile(pendingPath, 'utf-8')).toBe('');
  });

  it('keeps a rules edit made during the condense LLM call and writes nothing', async () => {
    const big = ['# Session Reflections', ...Array.from({ length: 52 }, (_, i) => `- rule ${i}`)].join('\n') + '\n';
    await writeFile(rulesPath, big, 'utf-8');
    const edit = `require('fs').appendFileSync(${JSON.stringify(rulesPath)}, '- concurrent edit\\n');`;
    await run({ ok: true, pendingLines: 5, maxLines: 10, duringCall: edit });
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules).toContain('- concurrent edit');
    expect(rules).not.toContain('- condensed rule');
  });

  it('keeps a rules edit and leaves pending untouched when the fold fallback sees a changed rules file', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const old = new Date(Date.now() - 13 * 3600_000).toISOString();
    const edit = `require('fs').appendFileSync(${JSON.stringify(rulesPath)}, '- concurrent edit\\n');`;
    await run({ ok: false, pendingLines: 20, pendingTs: old, duringCall: edit });
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules).toContain('- concurrent edit');
    expect(rules).not.toContain('- pending 19');
    const pending = await readFile(pendingPath, 'utf-8');
    expect(pending).toContain('- pending 19');
    expect(pending).toContain('## Reflection — run-x');
  });

  it('does not empty pending-rules.md when it was edited in place during a successful fold', async () => {
    await writeFile(rulesPath, '# Session Reflections\n- a\n', 'utf-8');
    const edit = `require('fs').writeFileSync(${JSON.stringify(pendingPath)}, '- hand edited pending\\n');`;
    const { result } = await run({ ok: true, pendingLines: 20, duringCall: edit });
    expect(result).toBe(true);
    expect(await readFile(pendingPath, 'utf-8')).toBe('- hand edited pending\n');
  });
});

describe('reflector — chunked condensation bound', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');
  const rulesPath = join(objectiveFolder, '.agent', 'rules', 'session-reflections.md');
  const pendingPath = join(objectiveFolder, '.agent', 'reflections', 'pending-rules.md');

  beforeEach(async () => {
    await mkdir(join(objectiveFolder, '.agent', 'rules'), { recursive: true });
    await mkdir(join(objectiveFolder, '.agent', 'reflections'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /**
   * Fake LLM: truncates when the request body exceeds `limit` chars, otherwise
   * "condenses" to a 2-line summary. Runs `rounds` folds, each with a fresh pending batch.
   */
  async function replay(rounds: number, limit: number, extraEnv: Record<string, string> = {}, truncateMarker = ''): Promise<{ lines: number[]; hits: number[] }> {
    const trunc = [
      { type: 'response.output_text.delta', delta: '# Session Reflections\n## Core' },
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const ok = [
      { type: 'response.output_text.delta', delta: '# Session Reflections\n## Core Rules\n- condensed rule' },
      { type: 'response.completed', response: {} },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const script = [
      `const fs = await import('fs/promises');`,
      `let hits = 0;`,
      `const server = Bun.serve({ port: 0, async fetch(req) { hits++; const t = await req.text(); return new Response(t.length > ${limit} || (${JSON.stringify(truncateMarker)} && t.includes(${JSON.stringify(truncateMarker)})) ? ${JSON.stringify(trunc)} : ${JSON.stringify(ok)}, { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `const lines = [], h = [];`,
      `for (let r = 0; r < ${rounds}; r++) {`,
      `  const pending = Array.from({ length: 95 }, (_, i) => i % 5 === 0 ? '## Reflection — run-' + r + '-' + i + ' (' + new Date().toISOString() + ')' : '- pending rule ' + r + ' ' + i + ' ' + 'x'.repeat(60)).join('\\n') + '\\n';`,
      `  await fs.writeFile(${JSON.stringify(pendingPath)}, pending);`,
      `  const before = hits;`,
      `  await reflectIfNeeded(${JSON.stringify(rulesPath)}, 100, ${JSON.stringify(objectiveFolder)}, undefined, 'run-1', 30);`,
      `  h.push(hits - before);`,
      `  lines.push((await fs.readFile(${JSON.stringify(rulesPath)}, 'utf-8')).split('\\n').length);`,
      `}`,
      `console.log('R=' + JSON.stringify({ lines, hits: h }));`,
      `server.stop(true);`,
    ].join('\n');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: {
        ...process.env,
        REFLECTOR_TIMEOUT_MS: '5000',
        REFLECTOR_FOLD_INTERVAL_MS: '0',
        REFLECTOR_CHUNK_MAX_CHARS: '6000',
        ...extraEnv,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(/R=(.*)/.exec(out)![1]!);
  }

  async function seedBigRules(withFrontmatter = false): Promise<void> {
    const blocks = Array.from({ length: 60 }, (_, i) => `## Reflection — run-${i} (2026-01-01T00:00:00Z)\n` + Array.from({ length: 4 }, (_, j) => `- old rule ${i}.${j} ${'y'.repeat(60)}`).join('\n'));
    const body = `# Session Reflections\n\n${blocks.join('\n\n')}\n`;
    await writeFile(rulesPath, withFrontmatter ? formatSessionReflectionsRule(body) : body, 'utf-8');
  }

  it('chunks large input so calls fit under the limit: file shrinks and calls per fold are bounded', async () => {
    await seedBigRules();
    const { lines, hits } = await replay(3, 12000);
    expect(Math.max(...hits)).toBeLessThanOrEqual(4);
    expect(lines[0]!).toBeLessThan(150);
    expect(lines[2]!).toBeLessThanOrEqual(lines[0]!);
  });

  it('stays bounded even when every call truncates: rules file does not keep growing unbounded and retries stop after 3 truncations', async () => {
    await seedBigRules();
    const { lines, hits } = await replay(6, 10);
    // Fold rounds 1-3 may try (each <= 4 calls); afterwards the back-off stops LLM calls.
    for (const h of hits.slice(0, 3)) expect(h).toBeLessThanOrEqual(4);
    expect(hits.slice(3)).toEqual([0, 0, 0]);
    expect(lines.length).toBe(6);
  });

  it('keeps exactly one H1 header on a frontmatter-prefixed file when the first chunk fails', async () => {
    await seedBigRules(true);
    // Only the chunk containing the first block ("run-0 ") is truncated.
    await replay(2, 1_000_000, {}, 'run-0 (');
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules.split('\n').filter((l) => l.startsWith('# Session Reflections'))).toHaveLength(1);
    expect(rules.startsWith('---\n')).toBe(true);
    expect(rules).toContain('- condensed rule');
  });
});

describe('reflector — oversized single-section splitting', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');
  const rulesPath = join(objectiveFolder, '.agent', 'rules', 'session-reflections.md');
  const CHUNK = 30000;
  const H1_PREFIX = '# Session Reflections\n\n';

  beforeEach(async () => {
    await mkdir(join(objectiveFolder, '.agent', 'rules'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /** Runs one condensation against a recording fake LLM; returns every request's input text. */
  async function run(): Promise<string[]> {
    const ok = [
      { type: 'response.output_text.delta', delta: '# Session Reflections\n### Core\n- condensed rule' },
      { type: 'response.completed', response: {} },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const script = [
      `const inputs = [];`,
      `const server = Bun.serve({ port: 0, async fetch(req) { const b = await req.json(); inputs.push(b.input[0].content); return new Response(${JSON.stringify(ok)}, { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `await reflectIfNeeded(${JSON.stringify(rulesPath)}, 100, ${JSON.stringify(objectiveFolder)}, undefined, 'run-1', 30);`,
      `console.log('R=' + JSON.stringify(inputs));`,
      `server.stop(true);`,
    ].join('\n');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: {
        ...process.env,
        REFLECTOR_TIMEOUT_MS: '5000',
        REFLECTOR_CHUNK_MAX_CHARS: String(CHUNK),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(/R=(.*)/.exec(out)![1]!);
  }

  it('splits a 69 KB single-section file at ### headings: groups fit, calls bounded, file shrinks', async () => {
    const sections = Array.from({ length: 34 }, (_, i) =>
      `### Reflection ${i}\n` + Array.from({ length: 12 }, (_, j) => `- rule ${i}.${j} ${'z'.repeat(150)}`).join('\n'));
    const original = formatSessionReflectionsRule(`# Session Reflections\n\n${sections.join('\n\n')}\n`);
    expect(original.length).toBeGreaterThan(60000);
    expect(original.split('\n').some((l) => l.startsWith('## '))).toBe(false);
    await writeFile(rulesPath, original, 'utf-8');

    const inputs = await run();
    expect(inputs.length).toBeGreaterThan(1);
    expect(inputs.length).toBeLessThanOrEqual(4);
    for (const input of inputs) expect(input.split('\n\n## Output budget')[0]!.length).toBeLessThanOrEqual(CHUNK + H1_PREFIX.length);
    expect((await readFile(rulesPath, 'utf-8')).length).toBeLessThan(original.length);
  });

  it('splits an oversized section without ### at line boundaries and loses no line', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `- rule ${i} ${'q'.repeat(150)}`);
    await writeFile(rulesPath, `# Session Reflections\n\n## Big\n${lines.join('\n')}\n`, 'utf-8');

    const inputs = await run();
    expect(inputs.length).toBeGreaterThan(1);
    for (const input of inputs) expect(input.split('\n\n## Output budget')[0]!.length).toBeLessThanOrEqual(CHUNK + H1_PREFIX.length);
    const seen = inputs.flatMap((i) => i.slice(H1_PREFIX.length).split('\n'));
    for (const line of lines) expect(seen).toContain(line);
    expect(seen.filter((l) => l.startsWith('- rule ')).length).toBeGreaterThanOrEqual(lines.length);
  });
});

describe('reflector — byte budget and second pass', () => {
  const objectiveFolder = join(TEST_DIR, 'objective');
  const rulesPath = join(objectiveFolder, '.agent', 'rules', 'session-reflections.md');

  beforeEach(async () => {
    await mkdir(join(objectiveFolder, '.agent', 'rules'), { recursive: true });
    await mkdir(join(objectiveFolder, '.agent', 'reflections'), { recursive: true });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  /** Runs one condensation; the fake LLM answers via `reply` (a JS expression of `n`, `t`). */
  async function run(original: string, env: Record<string, string>, reply: string): Promise<{ inputs: string[]; systems: string[]; stderr: string }> {
    await writeFile(rulesPath, original, 'utf-8');
    const script = [
      `const inputs = []; const systems = [];`,
      `const server = Bun.serve({ port: 0, async fetch(req) { const b = await req.json(); const t = b.input[0].content; inputs.push(t); systems.push(b.instructions); const n = inputs.length; const text = ${reply};`,
      `  const ev = [{ type: 'response.output_text.delta', delta: text }, { type: 'response.completed', response: {} }].map((e) => 'data: ' + JSON.stringify(e) + '\\n\\n').join('');`,
      `  return new Response(ev, { headers: { 'Content-Type': 'text/event-stream' } }); } });`,
      boardRuntimeStub(`'http://127.0.0.1:' + server.port`, 'responses'),
      `const { reflectIfNeeded } = await import(${JSON.stringify(REFLECTOR_PATH)});`,
      `await reflectIfNeeded(${JSON.stringify(rulesPath)}, 2, ${JSON.stringify(objectiveFolder)}, undefined, 'run-1', 1);`,
      `console.log('R=' + JSON.stringify({ inputs, systems }));`,
      `server.stop(true);`,
    ].join('\n');
    const proc = Bun.spawn(['bun', '-e', script], {
      env: {
        ...process.env,
        REFLECTOR_TIMEOUT_MS: '5000',
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    await proc.exited;
    const parsed = JSON.parse(/R=(.*)/.exec(out)![1]!);
    return { inputs: parsed.inputs, systems: parsed.systems, stderr: out + stderr };
  }

  const bigRules = (): string => {
    const sections = Array.from({ length: 6 }, (_, i) =>
      `## Reflection — run-${i} (2026-01-01T00:00:00Z)\n### Cat ${i}\n` + Array.from({ length: 4 }, (_, j) => `- rule ${i}.${j} ${'z'.repeat(60)}`).join('\n'));
    return `# Session Reflections\n\n${sections.join('\n\n')}\n`;
  };

  it('single call: input carries the output budget and every ### heading', async () => {
    const original = `# Session Reflections\n\n## A\n### Cat One\n${'- r '.repeat(40)}\n### Cat Two\n${'- s '.repeat(40)}\n`;
    const { inputs, systems } = await run(original, { REFLECTOR_TARGET_BYTES: '777' }, `'# Session Reflections\\n## A\\n- x'`);
    expect(inputs).toHaveLength(1);
    expect(systems[0]).toContain('## Output budget');
    expect(systems[0]).toContain('At most 777 bytes.');
    expect(systems[0]).toContain('### Cat One; ### Cat Two');
    expect(systems[0]).not.toContain('{{');
    expect(inputs[0]).not.toContain('Output budget');
  });

  it('template without placeholders and no ### headings: nothing injected / (none)', async () => {
    await mkdir(join(objectiveFolder, '.agent', 'prompts'), { recursive: true });
    await writeFile(join(objectiveFolder, '.agent', 'prompts', 'reflector.md'), 'Custom reflector prompt', 'utf-8');
    const { systems } = await run(`# Session Reflections\n\n## A\n- r\n### Cat One\n${'- r '.repeat(40)}\n`, { REFLECTOR_TARGET_BYTES: '777' }, `'# Session Reflections\\n## A\\n- x'`);
    expect(systems[0]).toBe('Custom reflector prompt');
    await writeFile(join(objectiveFolder, '.agent', 'prompts', 'reflector.md'), 'Budget {{budgetBytes}} / {{existingHeadings}}', 'utf-8');
    const none = await run(`# Session Reflections\n\n## A\n- r\n`, { REFLECTOR_TARGET_BYTES: '55' }, `'# Session Reflections\\n## A\\n- x'`);
    expect(none.systems[0]).toBe('Budget 55 / (none)');
  });

  it('chunked: chunk calls carry budget + headings, second pass sees every chunk output, stepIds are distinct', async () => {
    // chunk calls return a unique marker; the second pass (input holds all markers) returns something shorter
    const reply = `t.includes('MARK1') && t.includes('MARK2') ? '# Session Reflections\\n## Merged\\n- ok' : '# Session Reflections\\n## C' + n + '\\n- MARK' + n + ' ' + 'p'.repeat(200)`;
    const { inputs, systems } = await run(bigRules(), { REFLECTOR_CHUNK_MAX_CHARS: '1000', REFLECTOR_TARGET_BYTES: '300', REFLECTOR_FOLD_INTERVAL_MS: '0' }, reply);
    expect(inputs.length).toBeGreaterThan(2);
    for (const sys of systems) {
      expect(sys).toContain('## Output budget');
      expect(sys).toContain('### Cat 0');
      expect(sys).toContain('### Cat 5');
    }
    const second = inputs[inputs.length - 1]!;
    for (let i = 1; i < inputs.length; i++) expect(second).toContain(`MARK${i}`);
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules).toContain('## Merged');
    expect(rules.length).toBeLessThanOrEqual(300);
    const steps = (await readFile(join(objectiveFolder, 'llm-steps.jsonl'), 'utf-8')).trim().split('\n').map((l) => JSON.parse(l).stepId);
    expect(new Set(steps).size).toBe(steps.length);
    expect(steps).toContain('run-1:reflector:2');
  });

  it('second pass runs when chunk output is above CHUNK_MAX but within 2x', async () => {
    const reply = `t.includes('MARK1') && t.includes('MARK2') ? '# Session Reflections\\n## Merged\\n- ok' : '# Session Reflections\\n## C' + n + '\\n- MARK' + n + ' ' + 'p'.repeat(400)`;
    const { inputs } = await run(bigRules(), { REFLECTOR_CHUNK_MAX_CHARS: '1000', REFLECTOR_TARGET_BYTES: '300', REFLECTOR_FOLD_INTERVAL_MS: '0' }, reply);
    const last = inputs[inputs.length - 1]!;
    for (let i = 1; i < inputs.length; i++) expect(last).toContain(`MARK${i}`);
    expect(await readFile(rulesPath, 'utf-8')).toContain('## Merged');
  });

  it('merges duplicate ### categories across chunks without LLM help', async () => {
    // second pass returns text without headers -> rejected; merge result must be kept
    const reply = `t.includes('BULLET1') && t.includes('BULLET2') ? 'no headers here' : '# Session Reflections\\n### Cat X\\n- BULLET' + n + ' ' + 'p'.repeat(60)`;
    await run(bigRules(), { REFLECTOR_CHUNK_MAX_CHARS: '1000', REFLECTOR_TARGET_BYTES: '300', REFLECTOR_FOLD_INTERVAL_MS: '0' }, reply);
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules.split('### Cat X').length - 1).toBe(1);
    for (let i = 1; i <= 2; i++) expect(rules).toContain(`BULLET${i}`);
  });

  it('over budget: keeps the shorter result and warns', async () => {
    const reply = `'# Session Reflections\\n## C' + n + '\\n- ' + 'p'.repeat(100)`;
    const { stderr } = await run(bigRules(), { REFLECTOR_CHUNK_MAX_CHARS: '1000', REFLECTOR_TARGET_BYTES: '100', LOG_LEVEL: 'warn' }, reply);
    const rules = await readFile(rulesPath, 'utf-8');
    expect(rules.length).toBeLessThan(bigRules().length);
    expect(rules.length).toBeGreaterThan(100);
    expect(stderr).toContain("Reflector output over byte budget");
  });

  describe('covered rules context', () => {
    const rulesDir = join(objectiveFolder, '.agent', 'rules');
    const original = `# Session Reflections\n\n## A\n- TARGET-BULLET ${'t'.repeat(300)}\n`;
    const shorter = JSON.stringify('# Session Reflections\n## A\n- x');

    it('appends other rule files after the delimiter to the input; no other files leaves it unchanged', async () => {
      const alone = await run(original, {}, shorter);
      expect(alone.inputs).toEqual([original]);

      await writeFile(join(rulesDir, 'other.md'), '---\ntrigger: always_on\n---\n\nOTHER-RULE-BODY\n', 'utf-8');
      const withOther = await run(original, {}, shorter);
      expect(withOther.inputs).toHaveLength(1);
      const input = withOther.inputs[0]!;
      expect(input.startsWith(original)).toBe(true);
      expect(input).toContain(`\n\n${COVERED_DELIMITER}\n`);
      expect(input).toContain('## objective/other.md\nOTHER-RULE-BODY');
      expect(input).not.toContain('trigger: always_on');
      expect(input.split('TARGET-BULLET')).toHaveLength(2);
      expect(withOther.stderr).toContain('Reflector covered rules loaded');
      expect(withOther.stderr.split('R=')[0]).not.toContain('OTHER-RULE-BODY');
    });

    it('leaves files beyond the byte cap out whole and logs the count; 0 restores the plain input', async () => {
      await writeFile(join(rulesDir, 'a.md'), 'FIRST-' + 'a'.repeat(200), 'utf-8');
      await writeFile(join(rulesDir, 'b.md'), 'SECOND-' + 'b'.repeat(200), 'utf-8');
      const capped = await run(original, { REFLECTOR_COVERED_RULES_MAX_BYTES: '300' }, shorter);
      expect(capped.inputs[0]).toContain('FIRST-');
      expect(capped.inputs[0]).not.toContain('SECOND-');
      expect(capped.stderr).toMatch(/coveredFiles\S*: 1\b/);
      expect(capped.stderr).toMatch(/coveredSkipped\S*: 1\b/);

      const off = await run(original, { REFLECTOR_COVERED_RULES_MAX_BYTES: '0' }, shorter);
      expect(off.inputs).toEqual([original]);
    });

    it('rejects output that echoes the delimiter; the rules file stays unchanged', async () => {
      await writeFile(join(rulesDir, 'other.md'), 'OTHER-RULE-BODY', 'utf-8');
      await run(original, {}, JSON.stringify(`# Session Reflections\n## A\n- x\n${COVERED_DELIMITER}`));
      expect(await readFile(rulesPath, 'utf-8')).toBe(original);
    });

    it('compares length and budget against the rules text only, not the covered block', async () => {
      const big = `# Session Reflections\n\n## A\n${Array.from({ length: 100 }, (_, i) => `- rule ${i} ${'r'.repeat(90)}`).join('\n')}\n`;
      expect(big.length).toBeGreaterThan(10_000);
      for (const name of ['x', 'y', 'z']) await writeFile(join(rulesDir, `${name}.md`), `${name.toUpperCase()}-` + 'c'.repeat(10_000), 'utf-8');
      const out = `# Session Reflections\n## A\n- ${'k'.repeat(8_000)}`;
      const { inputs } = await run(big, { REFLECTOR_COVERED_RULES_MAX_BYTES: '40000' }, JSON.stringify(out));
      expect(inputs[0]!.length).toBeGreaterThan(big.length + 30_000);
      expect(await readFile(rulesPath, 'utf-8')).toContain('k'.repeat(8_000));
    });
  });

  it('rejects output that is not shorter than the input even within budget', async () => {
    const original = `# Session Reflections\n\n## A\n- tiny\n`;
    const { inputs } = await run(original, { REFLECTOR_TARGET_BYTES: '20000' }, `'# Session Reflections\\n## A\\n- ' + 'q'.repeat(500)`);
    expect(inputs).toHaveLength(1);
    expect(await readFile(rulesPath, 'utf-8')).toBe(original);
  });
});

describe('mergeDuplicateCategories', () => {
  it('merges same-named ### sections per ## parent, keeps order, unchanged without duplicates', async () => {
        const { mergeDuplicateCategories } = await import('./reflector.js');
    const input = ['# Session Reflections', '', '## P1', '### A', '- a1', '### B', '- b1', '### A', '- a2', '', '## P2', '### A', '- a3'].join('\n');
    const out = mergeDuplicateCategories(input).split('\n');
    expect(out.filter((l) => l === '### A')).toHaveLength(2);
    const p1 = out.slice(out.indexOf('## P1'), out.indexOf('## P2'));
    expect(p1.filter((l) => l.startsWith('- '))).toEqual(['- a1', '- a2', '- b1']);
    expect(p1.indexOf('### A')).toBeLessThan(p1.indexOf('### B'));
    expect(out.slice(out.indexOf('## P2'))).toContain('- a3');
    const clean = '# Session Reflections\n\n## P\n### A\n- x\n### B\n- y';
    expect(mergeDuplicateCategories(clean)).toBe(clean);
  });
});

describe('mergeDuplicateCategories blank lines', () => {
  it('keeps merged bullets contiguous and one blank line before the next heading', async () => {
        const { mergeDuplicateCategories } = await import('./reflector.js');
    const input = ['# Session Reflections', '', '## A', '', '### X', '- a1', '- a2', '', '### Y', '- y1', '', '### X', '- a3', '', '## B', '- b'].join('\n');
    const expected = ['# Session Reflections', '', '## A', '', '### X', '- a1', '- a2', '- a3', '', '### Y', '- y1', '', '## B', '- b'].join('\n');
    expect(mergeDuplicateCategories(input)).toBe(expected);
  });
});
