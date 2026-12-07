import { describe, expect, test } from 'bun:test';

function readTimeout(override?: string): number {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.REFLECTION_TIMEOUT_MS;
  if (override !== undefined) env.REFLECTION_TIMEOUT_MS = override;
  const proc = Bun.spawnSync({
    cmd: [process.execPath, '-e', `import { config } from ${JSON.stringify(new URL('./config.ts', import.meta.url).pathname)}; console.log(config.REFLECTION_TIMEOUT_MS);`],
    env,
  });
  expect(proc.exitCode).toBe(0);
  return Number(proc.stdout.toString().trim().split('\n').pop());
}

describe('REFLECTION_TIMEOUT_MS config', () => {
  test('defaults to 120000', () => {
    expect(readTimeout()).toBe(120000);
  });
  test('is overridable via env', () => {
    expect(readTimeout('90000')).toBe(90000);
  });
});

function readSkip(override?: string): string[] {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.REFLECTION_SKIP_TRIGGER_TYPES;
  if (override !== undefined) env.REFLECTION_SKIP_TRIGGER_TYPES = override;
  const proc = Bun.spawnSync({
    cmd: [process.execPath, '-e', `import { config } from ${JSON.stringify(new URL('./config.ts', import.meta.url).pathname)}; console.log(JSON.stringify(config.REFLECTION_SKIP_TRIGGER_TYPES));`],
    env,
  });
  expect(proc.exitCode).toBe(0);
  return JSON.parse(proc.stdout.toString().trim().split('\n').pop()!);
}

describe('REFLECTION_SKIP_TRIGGER_TYPES config', () => {
  test('defaults to task_completed, *_started and startup patterns', () => {
    expect(readSkip()).toEqual(['task_completed', '*_started', 'startup']);
  });
  test('empty string skips nothing', () => {
    expect(readSkip('')).toEqual([]);
  });
  test('parses trimmed comma list', () => {
    expect(readSkip('task_completed, self_reminder')).toEqual(['task_completed', 'self_reminder']);
  });
});

function readObservationTypes(override?: string): string[] {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.BOARD_OBSERVATION_RUN_TYPES;
  if (override !== undefined) env.BOARD_OBSERVATION_RUN_TYPES = override;
  const proc = Bun.spawnSync({
    cmd: [process.execPath, '-e', `import { config } from ${JSON.stringify(new URL('./config.ts', import.meta.url).pathname)}; console.log(JSON.stringify(config.BOARD_OBSERVATION_RUN_TYPES));`],
    env,
  });
  expect(proc.exitCode).toBe(0);
  return JSON.parse(proc.stdout.toString().trim().split('\n').pop()!);
}

describe('BOARD_OBSERVATION_RUN_TYPES config', () => {
  test('defaults to empty (no transcript forwarding)', () => {
    expect(readObservationTypes()).toEqual([]);
  });
  test('brain-run opts in', () => {
    expect(readObservationTypes('brain-run')).toEqual(['brain-run']);
  });
});
