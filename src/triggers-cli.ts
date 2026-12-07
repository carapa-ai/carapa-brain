import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseExpression } from 'cron-parser';
import { ONE_SHOT_THRESHOLD_MS, cronParseOptions, parseTriggersFile, wallClockMinute, type TriggerConfig } from './triggers.js';

/** `brain-triggers` CLI core. Pure in/out so tests can run it in-process. */

export interface CliResult { code: number; stdout: string; stderr: string }

export function usage(): string {
  return [
    'Usage: brain-triggers check [--dir DIR]',
    '  Checks DIR/.agent/triggers.json (DIR defaults to the current objective folder) the way CarapaBrain loads it.',
    '  Exit 1 when the file or an entry is invalid; warnings and notes alone exit 0.',
  ].join('\n');
}

/** Short identity of one entry, as the report prints it. */
function label(t: TriggerConfig): string {
  switch (t.type) {
    case 'cron': return `cron "${t.expression}"${t.timezone ? ` ${t.timezone}` : ''}`;
    case 'task_event': return `task_event ${t.event}${t.filter ? ` ${JSON.stringify(t.filter)}` : ''}`;
    case 'objective_event': return `objective_event ${t.source_objective_id}:${t.event}`;
    case 'system_event': return `system_event ${t.event}`;
    default: return t.type;
  }
}

/** Problems with an entry Brain accepts. `error` lines fail the check; `warn` and `note` lines do not. */
function review(t: TriggerConfig, now: Date): string[] {
  const out: string[] = [];
  if (t.disabled) return ['note: disabled, Brain ignores it'];
  if (t.type === 'manual') return ['note: no effect, runs started from Board or chat need no trigger; keep it only as a "runs only on request" marker'];
  if (t.type === 'task_event' && t.event === 'self_reminder') {
    out.push('warn: no effect, brain-emit reminders reach this objective without a trigger and take their priority from -p; remove it');
    return out;
  }
  if (t.type === 'cron') {
    try {
      const it = parseExpression(t.expression, { currentDate: now, ...cronParseOptions(t) });
      const runs = [it.next().toDate(), it.next().toDate(), it.next().toDate()];
      const zone = t.timezone;
      const show = (d: Date): string => (zone ? wallClockMinute(d.getTime(), zone) : d.toISOString().slice(0, 16).replace('T', ' '));
      out.push(`next (${zone ?? 'UTC'}): ${runs.map(show).join(', ')}`);
      if (runs[1]!.getTime() - now.getTime() > ONE_SHOT_THRESHOLD_MS) {
        out.push('warn: repeats less than once a year, so Brain deletes it from triggers.json after it fires');
      }
    } catch (err) {
      return [`error: invalid cron expression (${(err as Error).message})`];
    }
  }
  if (t.type === 'task_event' && t.auto_verify_clean && t.event !== 'task_completed') {
    out.push('warn: auto_verify_clean applies only to task_completed and is ignored here');
  }
  if (!t.context) out.push('warn: no context, so the run gets no instructions specific to this trigger');
  return out;
}

export async function runTriggersCli(argv: string[], cwd: string, now: Date = new Date()): Promise<CliResult> {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') return { code: 0, stdout: `${usage()}\n`, stderr: '' };
  if (cmd !== 'check') return { code: 2, stdout: '', stderr: `${usage()}\n` };
  let dir = cwd;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dir' && rest[i + 1] !== undefined) dir = resolve(cwd, rest[++i] as string);
    else return { code: 2, stdout: '', stderr: `Unknown argument: ${rest[i]}\n${usage()}\n` };
  }

  const path = join(dir, '.agent', 'triggers.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf-8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    return { code: 1, stdout: '', stderr: `${path}: ${missing ? 'not found' : `not valid JSON (${(err as Error).message})`}\n` };
  }
  const parsed = parseTriggersFile(raw);
  if (parsed.fileError) return { code: 1, stdout: '', stderr: `${path}: ${parsed.fileError}; Brain loads no triggers\n` };

  const rejected = new Map(parsed.rejected.map((r) => [r.index, r.issue]));
  const entries = (raw as { triggers: unknown[] }).triggers;
  const lines: string[] = [path];
  let errors = rejected.size;
  let warnings = 0;
  let accepted = 0;
  entries.forEach((entry, index) => {
    const issue = rejected.get(index);
    if (issue !== undefined) {
      const type = (entry as { type?: unknown } | null)?.type;
      lines.push(`#${index} ${typeof type === 'string' ? type : '?'}`, `  error: Brain skips this entry (${issue})`);
      return;
    }
    const t = parsed.triggers[accepted++] as TriggerConfig;
    const notes = review(t, now);
    if (notes.some((n) => n.startsWith('error:'))) errors++;
    warnings += notes.filter((n) => n.startsWith('warn:')).length;
    lines.push(`#${index} ${label(t)} (priority ${t.priority})`, ...notes.map((n) => `  ${n}`));
  });
  lines.push(`${entries.length} triggers: ${errors} error(s), ${warnings} warning(s)`);
  return { code: errors > 0 ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

if (import.meta.main) {
  const r = await runTriggersCli(process.argv.slice(2), process.cwd());
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.code);
}
