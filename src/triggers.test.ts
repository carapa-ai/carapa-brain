import { describe, it, expect } from 'bun:test';
import { cronParseOptions, cronStateKey, parseTriggersFile } from './triggers';

describe('parseTriggersFile', () => {
  it('keeps valid entries and reports rejected ones with their index', () => {
    const r = parseTriggersFile({
      triggers: [{ type: 'startup', priority: 1 }, { type: 'nope' }, { type: 'cron', expression: '* * * * *', priority: 2 }],
    });
    expect(r.fileError).toBeUndefined();
    expect(r.triggers.map((t) => t.type)).toEqual(['startup', 'cron']);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]!.index).toBe(1);
    expect(r.rejected[0]!.issue.length).toBeGreaterThan(0);
  });

  it('flags a non-object file or non-array triggers as a file error', () => {
    for (const raw of [null, [], 'x', { triggers: {} }, {}]) {
      const r = parseTriggersFile(raw);
      expect(r.fileError).toBeDefined();
      expect(r.triggers).toEqual([]);
    }
  });
});

describe('trigger tier', () => {
  it('accepts a tier on every trigger type that carries agent overrides', () => {
    const r = parseTriggersFile({
      triggers: [
        { type: 'startup', priority: 1, tier: 'fast' },
        { type: 'cron', expression: '* * * * *', priority: 2, tier: 'balanced' },
        { type: 'task_event', event: 'task_completed', priority: 3, tier: 'frontier' },
        { type: 'system_event', event: 'board_started', priority: 4, tier: 'fast' },
      ],
    });
    expect(r.rejected).toEqual([]);
    expect(r.triggers.map((t) => t.tier)).toEqual(['fast', 'balanced', 'frontier', 'fast']);
  });

  it('rejects tier together with agent_cmd or agent_model, naming both fields', () => {
    const r = parseTriggersFile({
      triggers: [
        { type: 'manual', priority: 1, tier: 'fast', agent_model: 'claude-opus-4-5' },
        { type: 'manual', priority: 1, tier: 'fast', agent_cmd: 'codex' },
        { type: 'manual', priority: 1, tier: 'fast' },
      ],
    });
    expect(r.triggers).toHaveLength(1);
    expect(r.rejected.map((x) => x.index)).toEqual([0, 1]);
    expect(r.rejected[0]!.issue).toContain('tier: `tier` cannot be combined with `agent_cmd` or `agent_model`');
  });

  it('rejects an unknown tier value', () => {
    expect(parseTriggersFile({ triggers: [{ type: 'manual', priority: 1, tier: 'huge' }] }).rejected).toHaveLength(1);
  });
});

describe('cron timezone', () => {
  const cron = (extra: Record<string, unknown>) => ({ type: 'cron', expression: '5 7 * * *', priority: 3, ...extra });

  it('accepts an IANA zone and rejects unknown or empty ones with a clear issue', () => {
    const r = parseTriggersFile({ triggers: [
      cron({ timezone: 'Europe/Helsinki' }), cron({ timezone: 'Europe/Helsnki' }), cron({ timezone: '' }), cron({}),
    ] });
    expect(r.triggers).toHaveLength(2);
    expect(r.rejected.map((x) => x.index)).toEqual([1, 2]);
    expect(r.rejected[0]!.issue).toContain('timezone: not a valid IANA time zone');
  });

  it('keeps the state key of a trigger without zone and separates zones', () => {
    expect(cronStateKey('o', '5 7 * * *', 'c')).toBe(cronStateKey('o', '5 7 * * *', 'c', undefined));
    expect(cronStateKey('o', '5 7 * * *', 'c')).toMatch(/^o:5 7 \* \* \*:[0-9a-f]{8}$/);
    expect(cronStateKey('o', '5 7 * * *', 'c', 'Europe/Helsinki')).not.toBe(cronStateKey('o', '5 7 * * *', 'c'));
    expect(cronStateKey('o', '5 7 * * *', 'c', 'Europe/Helsinki')).not.toBe(cronStateKey('o', '5 7 * * *', 'c', 'Europe/Paris'));
  });

  it('cronParseOptions never combines utc with tz', () => {
    expect(cronParseOptions({})).toEqual({ utc: true });
    expect(cronParseOptions({ timezone: 'Europe/Helsinki' })).toEqual({ tz: 'Europe/Helsinki' });
  });
});
