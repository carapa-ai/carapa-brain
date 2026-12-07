import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from './logger';

const root = mkdtempSync(join(tmpdir(), 'brain-logger-test-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function makeStdout() {
  const lines: string[] = [];
  return { lines, destination: { write: (s: string) => void lines.push(s) } };
}

function freshDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('createLogger file sink', () => {
  test('mirrors each line byte for byte to the file, only after attaching', () => {
    const dir = freshDir('mirror');
    const file = join(dir, 'logs', 'brain.log');
    const out = makeStdout();
    const { logger, attachLogFile } = createLogger({ level: 'info', destination: out.destination });

    logger.info('before');
    expect(existsSync(join(dir, 'logs'))).toBe(false);

    expect(attachLogFile(file)).toBe(true);
    logger.info({ a: 1 }, 'hello');
    logger.debug('below level');

    expect(out.lines).toHaveLength(2);
    const fileLines = readFileSync(file, 'utf8');
    expect(fileLines).toBe(out.lines[1]);
    expect(JSON.parse(fileLines)).toMatchObject({ msg: 'hello', a: 1 });
  });

  test('rotates at maxBytes keeping maxFiles history, newest line last in the live file', () => {
    const dir = freshDir('rotate');
    const file = join(dir, 'brain.log');
    const { logger, attachLogFile } = createLogger({ level: 'info', destination: makeStdout().destination });
    expect(attachLogFile(file, { maxBytes: 1024, maxFiles: 3 })).toBe(true);

    const total = 200;
    for (let i = 0; i < total; i++) logger.info({ i }, 'x'.repeat(40));

    expect(readdirSync(dir).sort()).toEqual(['brain.log', 'brain.log.1', 'brain.log.2', 'brain.log.3']);
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(1024);
    const last = readFileSync(file, 'utf8').trim().split('\n').pop()!;
    expect(JSON.parse(last).i).toBe(total - 1);
  });

  test('fails open when the parent is a regular file: one warn, stdout keeps working', () => {
    const dir = freshDir('enotdir');
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a dir');
    const out = makeStdout();
    const { logger, attachLogFile } = createLogger({ level: 'info', destination: out.destination });

    expect(attachLogFile(join(blocker, 'logs', 'brain.log'))).toBe(false);
    const warns = out.lines.filter((l) => l.includes('Brain log file unavailable'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain(blocker);

    logger.info('still here');
    expect(out.lines.at(-1)).toContain('still here');
  });

  test('a write error after attach disables the file with a single warn', async () => {
    const dir = freshDir('late-failure');
    const file = join(dir, 'brain.log');
    const out = makeStdout();
    const { logger, attachLogFile } = createLogger({ level: 'info', destination: out.destination });
    // maxFiles 1 + a directory squatting on `brain.log.1` makes the rotation rename fail (not ENOENT)
    mkdirSync(`${file}.1`);
    mkdirSync(join(`${file}.1`, 'child'));
    expect(attachLogFile(file, { maxBytes: 64, maxFiles: 1 })).toBe(true);

    for (let i = 0; i < 5; i++) logger.info({ i }, 'x'.repeat(40));
    await Promise.resolve();

    expect(out.lines.filter((l) => l.includes('Brain log file unavailable'))).toHaveLength(1);
    const before = readFileSync(file, 'utf8');
    logger.info('after disable');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(out.lines.at(-1)).toContain('after disable');
  });
});

describe('logger module import', () => {
  test('does not create the log file', () => {
    const groupDir = mkdtempSync(join(root, 'import-'));
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      GROUP_DIR: groupDir,
      CARAPA_BRAIN_AUTH_TOKEN_SHA256: 'a'.repeat(64),
      NODE_ENV: 'production',
    };
    const loggerUrl = new URL('./logger.ts', import.meta.url).pathname;
    const proc = Bun.spawnSync({
      cmd: [process.execPath, '-e', `import { logger } from ${JSON.stringify(loggerUrl)}; logger.info('hi');`],
      env,
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain('"msg":"hi"');
    expect(existsSync(join(groupDir, 'logs', 'brain.log'))).toBe(false);
    expect(existsSync(join(groupDir, 'logs'))).toBe(false);
  });
});
