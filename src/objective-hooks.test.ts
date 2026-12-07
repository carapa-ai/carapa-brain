import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'path';
import { mkdir, writeFile, readFile, rm } from 'fs/promises';
import { PriorityQueue } from './queue';
import { Processor, TransientAPIError } from './processor';
import { runObjectiveScript } from './objective-scripts';
import { config } from './config';
import type { QueueItem, BrainEvent, ObjectiveState } from './types';
import type { EventHandler } from './event-handler';

// Hermetic: never talk to the sandbox's real board.
for (const k of ['BOARD_URL', 'CARAPA_BOARD_API_TOKEN', 'MEMORY_PROJECT'] as const) {
  (config as unknown as Record<string, unknown>)[k] = undefined;
}

const GROUPS_DIR = '/tmp/carapa-brain-test-objective-hooks';
const OBJ = 'obj-hooks';
const PROJ = 'proj-hooks';
const FOLDER = join(GROUPS_DIR, 'objectives', OBJ);
const SCRIPTS = join(FOLDER, '.agent', 'scripts');

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: crypto.randomUUID(),
    objectiveId: OBJ,
    projectId: PROJ,
    priority: 5,
    enqueuedAt: new Date().toISOString(),
    attempts: 0,
    triggerEvent: {
      type: 'objective_event',
      timestamp: new Date().toISOString(),
      payload: { event: 'progress_updated' },
    },
    ...overrides,
  };
}

async function scaffold(): Promise<void> {
  await mkdir(SCRIPTS, { recursive: true });
  const now = new Date().toISOString();
  const state: ObjectiveState = {
    objectiveId: OBJ,
    projectId: PROJ,
    status: 'active',
    lastAssessed: null,
    lastAssessedSummary: null,
    progress: 0,
    metrics: {},
    createdAt: now,
    updatedAt: now,
  };
  await writeFile(join(FOLDER, 'state.json'), JSON.stringify(state), 'utf-8');
}

function script(name: string, body: string): Promise<void> {
  return writeFile(join(SCRIPTS, name), body, 'utf-8');
}

function setup() {
  const queue = new PriorityQueue();
  queue.persist = async () => {};
  const handler = {
    handle: async () => undefined,
    reloadObjectiveTriggers: async () => 0,
  } as unknown as EventHandler;
  const proc = new Processor(queue, handler, GROUPS_DIR);
  const run = { prompt: null as string | null, launched: 0 };
  (proc as unknown as Record<string, unknown>)['runAgent'] = async (
    _folder: string,
    _state: unknown,
    prompt: string,
  ) => {
    run.launched++;
    run.prompt = prompt;
    return { sessionId: 'fake-session', exitCode: 0, tasksCreated: 0, messagesOut: 0 };
  };
  const process = (item: QueueItem) =>
    (proc as unknown as { processObjective: (i: QueueItem) => Promise<void> }).processObjective(item);
  return { queue, run, process, proc };
}

async function evals(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(FOLDER, 'evals.jsonl'), 'utf-8');
  return raw.trim().split('\n').map((l) => JSON.parse(l));
}

describe('objective pre-run / post-run hooks', () => {
  beforeEach(scaffold);
  afterEach(() => rm(GROUPS_DIR, { recursive: true, force: true }));

  it('pre-run exit 0 stdout lands in the run context with the trigger env, capped at 8 KB', async () => {
    await script('pre-run.ts', `
      console.log('ENV ' + [process.env.OBJECTIVE_ID, process.env.PROJECT_ID, process.env.TRIGGER_TYPE, process.env.TRIGGER_EVENT, process.env.TRIGGER_PAYLOAD, process.env.TRIGGER_PAYLOAD_TRUNCATED ?? 'none'].join('|'));
      console.log('x'.repeat(9000));
    `);
    const { run, process } = setup();
    await process(makeItem());

    expect(run.launched).toBe(1);
    expect(run.prompt).toContain('## Pre-run hook output');
    expect(run.prompt).toContain(`ENV ${OBJ}|${PROJ}|objective_event|progress_updated|{"event":"progress_updated"}|none`);
    expect(run.prompt).toContain('[pre-run output truncated]');
    expect(run.prompt).not.toContain('x'.repeat(8 * 1024));
  });

  it('oversized trigger payload is replaced by {} with TRIGGER_PAYLOAD_TRUNCATED=1', async () => {
    await script('pre-run.ts', `
      console.log('ENV ' + process.env.TRIGGER_PAYLOAD + '|' + process.env.TRIGGER_PAYLOAD_TRUNCATED);
    `);
    const { run, process } = setup();
    const event: BrainEvent = {
      type: 'objective_event',
      timestamp: new Date().toISOString(),
      payload: { event: 'progress_updated', blob: 'y'.repeat(17 * 1024) },
    };
    await process(makeItem({ triggerEvent: event }));

    expect(run.prompt).toContain('ENV {}|1');
  });

  it('pre-run exit 10 skips the run: skipped eval, no agent, no re-enqueue', async () => {
    await script('pre-run.ts', 'process.exit(10);');
    const { queue, run, process } = setup();
    await process(makeItem());

    expect(run.launched).toBe(0);
    expect(queue.size()).toBe(0);
    const [evalRow] = await evals();
    expect(evalRow).toMatchObject({ skipped: true, score: 0, rationale: 'Skipped — pre-run hook', triggerType: 'objective_event' });
  });

  it('pre-run exit 10 writes no eval when the trigger has skip_eval', async () => {
    await script('pre-run.ts', 'process.exit(10);');
    const { run, process } = setup();
    const event: BrainEvent = { type: 'objective_event', timestamp: new Date().toISOString(), payload: { skip_eval: true } };
    await process(makeItem({ triggerEvent: event }));

    expect(run.launched).toBe(0);
    await expect(readFile(join(FOLDER, 'evals.jsonl'), 'utf-8')).rejects.toThrow();
  });

  it('caps pre-run output at 8 KB of UTF-8 bytes, not characters', async () => {
    await script('pre-run.ts', `console.log('é'.repeat(5000));`); // 10,000 bytes, 5,000 chars
    const { run, process } = setup();
    await process(makeItem());

    expect(run.prompt).toContain('[pre-run output truncated]');
    const block = run.prompt!.split('## Pre-run hook output\n\n')[1]!.split('\n[pre-run output truncated]')[0]!;
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    expect(block).not.toContain('\uFFFD');
  });

  it('trims before capping: long surrounding whitespace neither hides context nor forces the marker', async () => {
    await script('pre-run.ts', `
      process.stdout.write(' \\n'.repeat(60_000) + 'useful context' + '\\n \\t'.repeat(60_000));
    `);
    const { run, process } = setup();
    await process(makeItem());

    expect(run.prompt).toContain('## Pre-run hook output\n\nuseful context');
    expect(run.prompt).not.toContain('[pre-run output truncated]');
  });

  it('a failing pre-run hook fails open and adds nothing to the prompt', async () => {
    await script('pre-run.ts', `console.log('should not appear'); process.exit(3);`);
    const { run, process } = setup();
    await process(makeItem());

    expect(run.launched).toBe(1);
    expect(run.prompt).not.toContain('Pre-run hook output');
    expect(run.prompt).not.toContain('should not appear');
  });

  it('post-run runs once with RUN_ID/RUN_STATUS, before the dashboard script', async () => {
    const order = join(FOLDER, 'order.log');
    const append = `import { appendFileSync } from 'fs';`;
    await script('post-run.ts', `${append}
      appendFileSync(${JSON.stringify(order)}, 'post-run ' + process.env.RUN_STATUS + ' ' + (process.env.RUN_ID ?? '').slice(0, 4) + '\\n');
      process.exit(1); // failures must not affect the run or the dashboard
    `);
    await script('gen-dashboard.ts', `${append}
      appendFileSync(${JSON.stringify(order)}, 'dashboard\\n');
    `);
    const { run, process } = setup();
    await process(makeItem());

    expect(run.launched).toBe(1);
    expect((await readFile(order, 'utf-8')).trim().split('\n')).toEqual(['post-run success run-', 'dashboard']);
  });

  it('runs post-run with RUN_STATUS=failed after the outcome ledger update when the agent run throws', async () => {
    const marker = join(FOLDER, 'post.log');
    // Records the status and whether state.json already carries the refreshed ledger metrics.
    await script('post-run.ts', `import { appendFileSync, readFileSync } from 'fs';
      const st = JSON.parse(readFileSync(${JSON.stringify(join(FOLDER, 'state.json'))}, 'utf8'));
      appendFileSync(${JSON.stringify(marker)}, process.env.RUN_STATUS + ' ledger=' + (st.metrics?.outcomes !== undefined) + '\\n');`);
    const { proc, process } = setup();
    // A non-transient agent crash is rethrown by processObjective.
    (proc as unknown as Record<string, unknown>)['runAgent'] = async () => { throw new Error('agent crashed'); };
    await expect(process(makeItem())).rejects.toThrow('agent crashed');

    expect((await readFile(marker, 'utf-8')).trim().split('\n')).toEqual(['failed ledger=true']);
  });
});

describe('agent failure without a post-run hook', () => {
  beforeEach(scaffold);
  afterEach(() => rm(GROUPS_DIR, { recursive: true, force: true }));

  it('a transient API error leaves state.json untouched (no ledger refresh) as before', async () => {
    const before = await readFile(join(FOLDER, 'state.json'), 'utf-8');
    const { proc, process } = setup();
    (proc as unknown as Record<string, unknown>)['runAgent'] = async () => { throw new TransientAPIError('overloaded'); };
    await process(makeItem());

    expect(await readFile(join(FOLDER, 'state.json'), 'utf-8')).toBe(before);
  });
});

describe('runObjectiveScript', () => {
  beforeEach(scaffold);
  afterEach(() => rm(GROUPS_DIR, { recursive: true, force: true }));

  it('stops waiting at the timeout even when a child keeps the output pipes open', async () => {
    await script('hang.ts', `Bun.spawn(['sleep', '3'], { stdout: 'inherit', stderr: 'inherit' }); await Bun.sleep(5000);`);
    const started = Date.now();
    const result = await runObjectiveScript(FOLDER, 'hang.ts', { timeoutMs: 200, stdoutCapBytes: 1024 });
    expect(result?.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('returns null for a missing script', async () => {
    expect(await runObjectiveScript(FOLDER, 'nope.ts')).toBeNull();
  });
});
