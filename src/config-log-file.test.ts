import { describe, expect, test } from 'bun:test';

function readConfigKey(key: string, env: Record<string, string>): string {
  const base: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete base.BRAIN_LOG_FILE;
  delete base.SESSION_LOG_PATH;
  delete base.GROUP_DIR;
  const proc = Bun.spawnSync({
    cmd: [process.execPath, '-e', `import { config } from ${JSON.stringify(new URL('./config.ts', import.meta.url).pathname)}; console.log(JSON.stringify(config[${JSON.stringify(key)}]));`],
    env: { ...base, ...env },
  });
  expect(proc.exitCode).toBe(0);
  return JSON.parse(proc.stdout.toString().trim().split('\n').pop()!);
}
const readLogFile = (env: Record<string, string>) => readConfigKey('BRAIN_LOG_FILE', env);
const readSessionLog = (env: Record<string, string>) => readConfigKey('SESSION_LOG_PATH', env);

describe('BRAIN_LOG_FILE config', () => {
  test('defaults to <GROUP_DIR>/logs/brain.log', () => {
    expect(readLogFile({ GROUP_DIR: '/x' })).toBe('/x/logs/brain.log');
  });
  test('empty string disables it', () => {
    expect(readLogFile({ GROUP_DIR: '/x', BRAIN_LOG_FILE: '' })).toBe('');
  });
  test('explicit value is used as given', () => {
    expect(readLogFile({ GROUP_DIR: '/x', BRAIN_LOG_FILE: '/tmp/y.log' })).toBe('/tmp/y.log');
  });
});

describe('SESSION_LOG_PATH config', () => {
  test('defaults to <GROUP_DIR>/session-log.jsonl', () => {
    expect(readSessionLog({ GROUP_DIR: '/x' })).toBe('/x/session-log.jsonl');
  });
  test('empty string falls back to the default', () => {
    expect(readSessionLog({ GROUP_DIR: '/x', SESSION_LOG_PATH: '' })).toBe('/x/session-log.jsonl');
  });
  test('explicit value is used as given', () => {
    expect(readSessionLog({ GROUP_DIR: '/x', SESSION_LOG_PATH: '/tmp/s.jsonl' })).toBe('/tmp/s.jsonl');
  });
  test('GROUP_DIR unset keeps /workspace/group/session-log.jsonl', () => {
    expect(readSessionLog({})).toBe('/workspace/group/session-log.jsonl');
  });
});
