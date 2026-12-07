import { describe, it, expect } from 'bun:test';
import { summarizeToolCalls, citedMemoryIds, callKey } from './run-metrics';
import type { RunToolCall } from './run-metrics';

const call = (name: string, input: Record<string, unknown> = {}, id: string | null = null): RunToolCall => ({
  id,
  name,
  kind: 'tool',
  input,
});

describe('summarizeToolCalls redundancy', () => {
  it('30 different Bash commands are not redundant', () => {
    const calls = Array.from({ length: 30 }, (_, i) => call('Bash', { command: `echo ${i}` }));
    expect(summarizeToolCalls(calls).redundantCalls).toBe(0);
  });

  it('25 identical get_task calls give 24', () => {
    const calls = Array.from({ length: 25 }, () => call('get_task', { task_id: 't1' }));
    expect(summarizeToolCalls(calls).redundantCalls).toBe(24);
  });

  it('ignores input key order', () => {
    expect(summarizeToolCalls([call('X', { a: 1, b: 2 }), call('X', { b: 2, a: 1 })]).redundantCalls).toBe(1);
    expect(callKey('X', { a: { c: 1, d: 2 } })).toBe(callKey('X', { a: { d: 2, c: 1 } }));
  });

  it('counts non-consecutive repeats (A, B, A)', () => {
    expect(summarizeToolCalls([call('A'), call('B'), call('A')]).redundantCalls).toBe(1);
  });

  it('ignores the call id', () => {
    expect(summarizeToolCalls([call('A', { x: 1 }, 'id1'), call('A', { x: 1 }, 'id2')]).redundantCalls).toBe(1);
  });

  it('counts notify_user as an outgoing message', () => {
    expect(summarizeToolCalls([call('notify_user', { summary: 's' })]).messagesOut).toBe(1);
  });

  it('leaves other counters unchanged', () => {
    const calls = [
      call('create_task', { title: 'a' }),
      call('create_task', { title: 'b' }),
      call('send_message', { text: 'hi' }),
      call('memorize', { content: 'm' }),
      call('recall', { query: 'q' }),
      call('get_task', { task_id: '1' }),
      call('Read', { file_path: '/a' }),
      call('Read', { file_path: '/b' }),
    ];
    expect(summarizeToolCalls(calls)).toEqual({
      tasksCreated: 2,
      messagesOut: 1,
      memoryCalls: 2,
      recallCalls: 1,
      taskManagement: 1,
      fileReads: 2,
      totalToolCalls: 8,
      uniqueToolNames: 6,
      redundantCalls: 0,
    });
  });
});

describe('summarizeToolCalls recallCalls', () => {
  it('counts plain and MCP-prefixed recall, and nothing else', () => {
    const calls = [
      call('recall', { query: 'a' }),
      call('mcp__carapa-board__recall', { query: 'b' }),
      call('memorize', { content: 'm' }),
      call('Bash', { command: 'recall x' }),
      call('mcp__carapa-board__memorize', { content: 'm' }),
    ];
    const s = summarizeToolCalls(calls);
    expect(s.recallCalls).toBe(2);
    expect(s.memoryCalls).toBe(2); // prefixed names stay out of the unchanged memoryCalls counter
  });

  it('is 0 for no calls (metrics file missing)', () => {
    expect(summarizeToolCalls([]).recallCalls).toBe(0);
  });
});

describe('citedMemoryIds', () => {
  const ids = ['memory-aaa1', 'memory-bbb2', 'memory-ccc3'];

  it('returns [] when nothing was injected or metrics are missing', () => {
    expect(citedMemoryIds([call('Bash', { command: 'echo memory-aaa1' })], [])).toEqual([]);
    expect(citedMemoryIds([], ids)).toEqual([]);
  });

  it('counts an id used in a Bash command, in injected order and deduped', () => {
    const calls = [
      call('Bash', { command: 'echo recall-hit: memory-ccc3 >> log' }),
      call('Write', { content: 'see memory-aaa1' }),
      call('Bash', { command: 'grep memory-ccc3 x' }),
    ];
    expect(citedMemoryIds(calls, [...ids, 'memory-aaa1'])).toEqual(['memory-aaa1', 'memory-ccc3']);
  });

  it('matches only whole ids, not prefixes of longer ids', () => {
    const injected = ['memory-1', 'memory-12'];
    expect(citedMemoryIds([call('Bash', { command: 'echo memory-12' })], injected)).toEqual(['memory-12']);
    expect(citedMemoryIds([call('Bash', { command: 'echo memory-12 memory-1.' })], injected)).toEqual(['memory-1', 'memory-12']);
    expect(citedMemoryIds([call('Bash', { command: 'echo memory-12_x memory-1-b' })], injected)).toEqual([]);
  });

  it('is case-sensitive and ignores ids shorter than 8 chars', () => {
    expect(citedMemoryIds([call('Bash', { command: 'echo MEMORY-AAA1' })], ids)).toEqual([]);
    expect(citedMemoryIds([call('Bash', { command: 'echo abc1234' })], ['abc1234'])).toEqual([]);
  });

  it('skips tool calls with unserializable input without throwing', () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const calls = [
      call('Bash', circular),
      call('Bash', { big: 1n }),
      call('Bash', { command: 'echo memory-bbb2' }),
    ];
    expect(citedMemoryIds(calls, ids)).toEqual(['memory-bbb2']);
  });
});
