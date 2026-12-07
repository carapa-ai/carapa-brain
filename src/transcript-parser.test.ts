import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseTranscript } from './transcript-parser.js';

const dir = mkdtempSync(join(tmpdir(), 'tp-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, lines: unknown[]): string {
  const p = join(dir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return p;
}
const msg = (role: 'user' | 'assistant', content: string, id = `m-${content.slice(0, 12)}`) => ({
  type: 'message',
  id,
  role,
  content,
  status: 'completed',
});
const tool = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  type: 'tool_call',
  id,
  status,
  ...extra,
});
const done = { type: 'run', status: 'completed' };

describe('parseTranscript', () => {
  test('condenses a V1 stream in order and ignores other events', async () => {
    const p = write('a.jsonl', [
      { type: 'session', id: 's1', status: 'started' },
      msg('user', '[AGENT_CONTEXT: group=x]  fix the bug'),
      { type: 'message_delta', id: 'm-a', role: 'assistant', delta: 'par' },
      { type: 'thought', id: 't', content: 'secret thinking', status: 'completed' },
      msg('assistant', 'looking'),
      tool('c1', 'started', { name: 'Read', input: { path: 'secret-input' } }),
      tool('c1', 'completed', { output: 'secret-output' }),
      tool('c2', 'started'),
      tool('c2', 'failed', { name: 'Bash', error: { message: 'Exit code 2\nboom' } }),
      { type: 'usage', scope: 'cumulative', inputTokens: 1, outputTokens: 1 },
      msg('assistant', 'all done'),
      done,
    ]);
    const r = await parseTranscript(p);
    expect(r.turnCount).toBe(3);
    expect(r.condensed.split('\n\n')).toEqual([
      '[USER] fix the bug',
      '[ASSISTANT] looking',
      '[TOOL] Read',
      '[TOOL] Bash',
      '[TOOL_ERROR] Bash: Exit code 2 boom',
      '[ASSISTANT] all done',
      '[RESULT] all done',
    ]);
    expect(r.condensed).not.toContain('secret');
  });

  test('failed tool without a name falls back to "tool"; failed run reports its error', async () => {
    const p = write('f.jsonl', [
      tool('c1', 'failed', { error: { message: 'nope' } }),
      { type: 'run', status: 'failed', error: { message: 'harness crashed' } },
    ]);
    const r = await parseTranscript(p);
    expect(r.condensed).toBe('[TOOL_ERROR] tool: nope\n\n[RESULT] failed: harness crashed');
  });

  test('run without assistant message has no result; failed run without text says so', async () => {
    const none = await parseTranscript(write('n.jsonl', [msg('user', 'hi'), done]));
    expect(none.condensed).toBe('[USER] hi');
    const bare = await parseTranscript(write('n2.jsonl', [{ type: 'run', status: 'failed' }]));
    expect(bare.condensed).toBe('[RESULT] failed: no error text');
  });

  test('malformed lines are skipped', async () => {
    const p = join(dir, 'm.jsonl');
    writeFileSync(p, `not json\n${JSON.stringify(msg('assistant', 'ok'))}\n{"type":\n`);
    const r = await parseTranscript(p);
    expect(r.turnCount).toBe(1);
    expect(r.condensed).toBe('[ASSISTANT] ok');
  });

  test('missing file returns empty result', async () => {
    expect(await parseTranscript(join(dir, 'missing.jsonl'))).toEqual({ condensed: '', length: 0, turnCount: 0 });
  });

  test('keeps turns, tools and result despite a huge final message', async () => {
    const lines: unknown[] = [];
    for (let i = 0; i < 5; i++) lines.push(msg('assistant', `assistant-${i}`));
    for (const n of ['Read', 'Edit', 'Bash']) lines.push(tool(`c-${n}`, 'started', { name: n }));
    lines.push(msg('assistant', 'r'.repeat(6000), 'big'), done);
    const r = await parseTranscript(write('big.jsonl', lines), 4000);
    expect(r.condensed).toContain('[RESULT]');
    expect(r.condensed).toContain('[TOOL] Edit');
    expect(r.condensed.length).toBeLessThanOrEqual(4000);
  });

  test('2000-message transcript keeps most recent within budget', async () => {
    const lines: unknown[] = [];
    for (let i = 0; i < 2000; i++) lines.push(msg('assistant', `msg-${i}`));
    lines.push(done);
    const r = await parseTranscript(write('b.jsonl', lines), 500);
    expect(r.condensed.length).toBeLessThanOrEqual(500);
    expect(r.condensed).toContain('msg-1999');
    expect(r.condensed).toContain('[RESULT] msg-1999');
    expect(r.condensed).not.toContain('msg-0\n');
  });

  test('early tool error survives trimming of a long transcript', async () => {
    const lines: unknown[] = [
      tool('t0', 'started', { name: 'Bash' }),
      tool('t0', 'failed', { error: { message: 'EARLY_FAILURE exit 127' } }),
    ];
    for (let i = 0; i < 500; i++) lines.push(msg('assistant', `msg-${i}`));
    lines.push(done);
    const r = await parseTranscript(write('e0.jsonl', lines), 1000);
    expect(r.condensed).toContain('[TOOL_ERROR] Bash: EARLY_FAILURE exit 127');
    expect(r.condensed).toContain('msg-499');
    expect(r.condensed.length).toBeLessThanOrEqual(1000);
  });

  test('kept errors are bounded to a quarter of the budget', async () => {
    const lines: unknown[] = [];
    for (let i = 0; i < 50; i++) {
      lines.push(tool(`t${i}`, 'failed', { name: 'Bash', error: { message: `err-${i} ${'x'.repeat(150)}` } }));
    }
    for (let i = 0; i < 200; i++) lines.push(msg('assistant', `msg-${i}`));
    const r = await parseTranscript(write('e00.jsonl', lines), 2000);
    const errChars = r.condensed.split('\n\n').filter((l) => l.startsWith('[TOOL_ERROR]')).join('\n\n').length;
    expect(errChars).toBeLessThanOrEqual(500);
    expect(r.condensed).toContain('err-49');
    expect(r.condensed).toContain('msg-199');
  });
});
