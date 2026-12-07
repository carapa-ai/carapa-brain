import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { appendLLMStepMetric, pruneLLMStepMetrics } from './llm-step-metrics.js';

let testDir: string | null = null;

afterEach(async () => {
  if (testDir) await rm(testDir, { recursive: true, force: true });
  testDir = null;
});

describe('LLM step metrics', () => {
  it('does not recreate a missing objective root', async () => {
    testDir = await mkdtemp(join(tmpdir(), 'carapa-llm-step-'));
    const gone = join(testDir, 'objectives', 'obj-gone');

    await appendLLMStepMetric(gone, {
      parentRunId: 'run-parent',
      kind: 'reflection',
      startedAtMs: Date.now(),
      config: { baseUrl: 'http://x', model: 'm', wireApi: 'responses', reasoningEffort: 'low', maxTokens: 1 },
      response: { content: 'x' },
    });

    expect(existsSync(gone)).toBe(false);
  });

  it('persists successful support-call telemetry linked to its parent run', async () => {
    testDir = await mkdtemp(join(tmpdir(), 'carapa-llm-step-'));
    await appendLLMStepMetric(testDir, {
      parentRunId: 'run-parent',
      kind: 'curator',
      startedAtMs: Date.now() - 25,
      config: {
        baseUrl: 'http://api-relay:8080/codex',
        model: 'gpt-5.6-luna',
        wireApi: 'responses',
        reasoningEffort: 'low',
        maxTokens: 512,
      },
      response: {
        content: 'brief',
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, cached_input_tokens: 6, reasoning_tokens: 3 },
      },
    });

    const metric = JSON.parse((await readFile(join(testDir, 'llm-steps.jsonl'), 'utf8')).trim());
    expect(metric).toMatchObject({
      stepId: 'run-parent:curator:1',
      parentRunId: 'run-parent',
      kind: 'curator',
      model: 'gpt-5.6-luna',
      wireApi: 'responses',
      reasoningEffort: 'low',
      status: 'completed',
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      cachedInputTokens: 6,
      cacheWriteTokens: null,
      reasoningTokens: 3,
      output: 'brief',
      error: null,
    });
    expect(metric.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('records reasoningTokens as null when the response carries none', async () => {
    testDir = await mkdtemp(join(tmpdir(), 'carapa-llm-step-'));
    await appendLLMStepMetric(testDir, {
      parentRunId: 'run-parent',
      kind: 'reflector',
      startedAtMs: Date.now(),
      config: { baseUrl: 'http://x', model: 'm', maxTokens: 10 },
      response: { content: 'x', usage: { prompt_tokens: 1, completion_tokens: 1 } },
    });
    const metric = JSON.parse((await readFile(join(testDir, 'llm-steps.jsonl'), 'utf8')).trim());
    expect(metric.reasoningTokens).toBeNull();
  });

  it('persists failed reflection attempts without throwing', async () => {
    testDir = await mkdtemp(join(tmpdir(), 'carapa-llm-step-'));
    await appendLLMStepMetric(testDir, {
      parentRunId: 'run-parent',
      kind: 'reflection',
      attempt: 2,
      startedAtMs: Date.now(),
      config: {
        baseUrl: 'http://api-relay:8080/codex',
        model: 'gpt-5.6-luna',
        wireApi: 'responses',
        reasoningEffort: 'low',
        maxTokens: 1024,
      },
      error: new Error('relay unavailable'),
    });

    const metric = JSON.parse((await readFile(join(testDir, 'llm-steps.jsonl'), 'utf8')).trim());
    expect(metric).toMatchObject({
      stepId: 'run-parent:reflection:2',
      status: 'failed',
      output: null,
      error: 'relay unavailable',
    });
  });

  describe('retention pruning', () => {
    const NOW = Date.parse('2026-11-27T12:00:00Z');
    const row = (id: string, timestamp: string | undefined) => JSON.stringify({ stepId: id, ...(timestamp ? { timestamp } : {}) });
    const lines = async (name: string) => (await readFile(join(testDir as string, name), 'utf8')).split('\n').filter(Boolean);

    async function seed(content: string[]): Promise<string> {
      testDir = await mkdtemp(join(tmpdir(), 'carapa-llm-step-'));
      await writeFile(join(testDir, 'llm-steps.jsonl'), `${content.join('\n')}\n`);
      return testDir;
    }

    it('moves old rows to the archive in order and keeps new rows, unparsable lines and rows without a valid timestamp', async () => {
      const dir = await seed([
        row('old-1', '2026-10-01T00:00:00Z'),
        'not json {',
        row('new-1', '2026-11-20T00:00:00Z'),
        row('no-ts', undefined),
        row('bad-ts', 'yesterday'),
        row('old-2', '2026-10-20T00:00:00Z'),
        row('new-2', '2026-11-27T00:00:00Z'),
      ]);
      await writeFile(join(dir, 'llm-steps.archive.jsonl'), `${row('archived-earlier', '2026-09-01T00:00:00Z')}\n`);

      expect(await pruneLLMStepMetrics(dir, 30, { now: NOW })).toBe(2);

      const kept = await lines('llm-steps.jsonl');
      expect(kept.map((l) => (l.startsWith('{') ? JSON.parse(l).stepId : l))).toEqual(['not json {', 'new-1', 'no-ts', 'bad-ts', 'new-2']);
      expect((await lines('llm-steps.archive.jsonl')).map((l) => JSON.parse(l).stepId)).toEqual(['archived-earlier', 'old-1', 'old-2']);
      expect((await readdir(dir)).filter((f) => f.includes('.tmp.'))).toEqual([]);
    });

    it('is a no-op when retentionDays is 0', async () => {
      const dir = await seed([row('old', '2020-01-01T00:00:00Z')]);
      expect(await pruneLLMStepMetrics(dir, 0, { now: NOW })).toBe(0);
      expect(await lines('llm-steps.jsonl')).toHaveLength(1);
      expect(await readdir(dir)).toEqual(['llm-steps.jsonl']);
    });

    it('keeps an append issued during a prune in llm-steps.jsonl', async () => {
      const dir = await seed([row('old', '2026-01-01T00:00:00Z'), row('new', '2026-11-26T00:00:00Z')]);
      const prune = pruneLLMStepMetrics(dir, 30, { now: NOW });
      const append = appendLLMStepMetric(dir, { parentRunId: 'run-during', kind: 'curator', startedAtMs: Date.now() });
      await Promise.all([prune, append]);

      const ids = (await lines('llm-steps.jsonl')).map((l) => JSON.parse(l).stepId);
      expect(ids).toEqual(['new', 'run-during:curator:1']);
      expect(await lines('llm-steps.archive.jsonl')).toHaveLength(1);
    });

    it('leaves the original file intact and removes the temp file when the rename fails', async () => {
      const content = [row('old', '2026-01-01T00:00:00Z'), row('new', '2026-11-26T00:00:00Z')];
      const dir = await seed(content);
      const failingRename = async () => {
        throw new Error('EXDEV simulated');
      };

      await expect(pruneLLMStepMetrics(dir, 30, { now: NOW, rename: failingRename })).rejects.toThrow('EXDEV simulated');

      expect(await lines('llm-steps.jsonl')).toEqual(content);
      expect((await readdir(dir)).filter((f) => f.includes('.tmp.'))).toEqual([]);
    });
  });
});
