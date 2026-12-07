import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTriggersCli } from './triggers-cli';

let root: string;
beforeAll(async () => { root = await mkdtemp(join(tmpdir(), 'brain-triggers-')); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

const NOW = new Date('2026-10-27T12:00:00Z');

async function check(name: string, content: string) {
  const dir = join(root, name);
  await mkdir(join(dir, '.agent'), { recursive: true });
  await writeFile(join(dir, '.agent', 'triggers.json'), content);
  return runTriggersCli(['check', '--dir', dir], root, NOW);
}

describe('brain-triggers check', () => {
  it('fails on entries Brain would skip and keeps reporting the valid ones', async () => {
    const r = await check('mixed', JSON.stringify({ triggers: [
      { type: 'task_event', event: 'task_done', priority: 2, context: 'x' },
      { type: 'cron', expression: 'every hour', priority: 3, context: 'x' },
      { type: 'cron', expression: '0 9 * * 1', priority: 3, context: 'x' },
    ] }));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/#0 task_event\n {2}error: Brain skips this entry \(event:/);
    expect(r.stdout).toContain('#1 cron "every hour" (priority 3)\n  error: invalid cron expression');
    expect(r.stdout).toContain('next (UTC): 2026-11-02 09:00, 2026-11-09 09:00, 2026-11-16 09:00');
    expect(r.stdout).toContain('3 triggers: 2 error(s), 0 warning(s)');
  });

  it('passes with warnings for no-op and self-deleting entries', async () => {
    const r = await check('warn', JSON.stringify({ triggers: [
      { type: 'task_event', event: 'self_reminder', priority: 2 },
      { type: 'cron', expression: '0 9 27 10 *', priority: 3, context: 'x' },
      { type: 'manual', priority: 1 },
    ] }));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('warn: no effect, brain-emit reminders');
    expect(r.stdout).toContain('warn: repeats less than once a year');
    expect(r.stdout).toContain('3 triggers: 0 error(s), 2 warning(s)');
  });

  it('reports invalid catch-up fields as errors and accepts valid ones', async () => {
    const r = await check('catchup', JSON.stringify({ triggers: [
      { type: 'cron', expression: '0 9 * * 1', priority: 3, context: 'x', max_lateness_minutes: 0 },
      { type: 'cron', expression: '0 9 * * 1', priority: 3, context: 'x', max_lateness_minutes: 1.5 },
      { type: 'cron', expression: '0 9 * * 1', priority: 3, context: 'x', catch_up: 'no' },
      { type: 'cron', expression: '0 9 * * 1', priority: 3, context: 'x', max_lateness_minutes: 10080, catch_up: false },
    ] }));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/#0 cron\n {2}error: Brain skips this entry \(max_lateness_minutes:/);
    expect(r.stdout).toMatch(/#1 cron\n {2}error: Brain skips this entry \(max_lateness_minutes:/);
    expect(r.stdout).toMatch(/#2 cron\n {2}error: Brain skips this entry \(catch_up:/);
    expect(r.stdout).toContain('#3 cron "0 9 * * 1" (priority 3)');
    expect(r.stdout).toContain('4 triggers: 3 error(s), 0 warning(s)');
  });

  it('fails when the file is unusable as a whole', async () => {
    expect((await check('notjson', '{ triggers: [')).stderr).toContain('not valid JSON');
    const r = await check('shape', JSON.stringify({ triggers: {} }));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('`triggers` must be an array; Brain loads no triggers');
  });

  it('prints local times for a zoned cron and errors on an unknown zone', async () => {
    const r = await check('zoned', JSON.stringify({ triggers: [
      { type: 'cron', expression: '5 7 * * *', timezone: 'Europe/Helsinki', priority: 3, context: 'x' },
      { type: 'cron', expression: '5 7 * * *', timezone: 'Europe/Helsnki', priority: 3, context: 'x' },
    ] }));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('cron "5 7 * * *" Europe/Helsinki');
    expect(r.stdout).toContain('next (Europe/Helsinki): 2026-10-28 07:05, 2026-10-29 07:05, 2026-10-30 07:05');
    expect(r.stdout).toContain('#1 cron\n  error: Brain skips this entry (timezone: not a valid IANA time zone');
  });

});
