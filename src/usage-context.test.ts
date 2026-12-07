import { describe, it, expect } from 'bun:test';
import { computeUsageTier, formatUsageLine, WEEKLY_THROTTLE_PCT } from './usage-context';

const TZ = 'Europe/Helsinki';
const NIGHT = new Date('2026-10-18T22:00:00Z'); // 01h in Europe/Helsinki
const DAY = new Date('2026-10-18T09:00:00Z'); // 12h in Europe/Helsinki
const resets = (now: Date) => new Date(now.getTime() + 3.5 * 86_400_000); // 50.0% elapsed
const WEEK_MS = 7 * 86_400_000;
/** Reset instant that puts `now` at exactly `elapsedPct` of the week. */
const resetsAtElapsed = (now: Date, elapsedPct: number) => new Date(now.getTime() + (1 - elapsedPct / 100) * WEEK_MS);

describe('computeUsageTier', () => {
  it('covers the four tiers', () => {
    expect(computeUsageTier(95, resets(DAY), 0, DAY, TZ).tier).toStartWith('throttle');
    expect(computeUsageTier(61, resets(DAY), 0, DAY, TZ).tier).toStartWith('normal');
    expect(computeUsageTier(39, resets(DAY), 0, DAY, TZ).tier).toStartWith('full');
    expect(computeUsageTier(50, resets(NIGHT), 90, NIGHT, TZ).tier).toStartWith('full');
    expect(computeUsageTier(50, resets(DAY), 70, DAY, TZ).tier).toBe('day>=70: task events only');
    expect(computeUsageTier(50, resets(DAY), 69, DAY, TZ).tier).toStartWith('normal');
    expect(computeUsageTier(50, resets(DAY), null, DAY, TZ).tier).toStartWith('full');
  });

  it('treats exactly elapsed+10 as on pace and clamps elapsed', () => {
    // Before half the week the ±10 margin alone decides the pace.
    const t = computeUsageTier(50, resetsAtElapsed(DAY, 40), null, DAY, TZ);
    expect(t.elapsedPct).toBe(40);
    expect(t.pace).toBe('on');
    // Exactly elapsed+10 is on pace; just above it is the descriptive 'over' label, never a throttle.
    expect(computeUsageTier(60, resets(DAY), null, DAY, TZ).pace).toBe('on');
    expect(computeUsageTier(60.1, resets(DAY), null, DAY, TZ).pace).toBe('over');
    expect(computeUsageTier(61, resets(DAY), null, DAY, TZ).tier).toStartWith('full');
    expect(computeUsageTier(0, new Date(DAY.getTime() + 30 * 86_400_000), null, DAY, TZ).elapsedPct).toBe(0);
    expect(computeUsageTier(0, new Date(DAY.getTime() - 86_400_000), null, DAY, TZ).elapsedPct).toBe(100);
  });

  it('uses local time in the given zone across DST', () => {
    const r = new Date('2026-12-01T00:00:00Z');
    expect(computeUsageTier(0, r, null, new Date('2026-10-24T20:30:00Z'), TZ)).toMatchObject({ localHour: 23, night: true });
    expect(computeUsageTier(0, r, null, new Date('2026-10-26T21:30:00Z'), TZ)).toMatchObject({ localHour: 23, night: true });
    expect(computeUsageTier(0, r, null, new Date('2026-10-26T20:30:00Z'), TZ)).toMatchObject({ localHour: 22, night: false });
  });

  it('throttles only at weekly >= 95%, at any hour', () => {
    expect(WEEKLY_THROTTLE_PCT).toBe(95);
    for (const now of [DAY, NIGHT]) {
      expect(computeUsageTier(94, resets(now), 90, now, TZ).tier).not.toStartWith('throttle');
      expect(computeUsageTier(95, resets(now), 90, now, TZ).tier).toBe('throttle (weekly usage >= 95%: alert the user)');
    }
    // Late-week overrun that would have projected past 100% no longer throttles.
    expect(computeUsageTier(86, resetsAtElapsed(DAY, 77.9), null, DAY, TZ).tier).toStartWith('full');
  });
});

describe('formatUsageLine', () => {
  const acct = (windows: unknown) => ({ provider: 'anthropic', windows });
  const good = [
    { label: '5-hour', usedPercent: 10 },
    { label: 'Weekly', usedPercent: 42.4, resetsAt: resets(DAY).toISOString() },
  ];

  it('falls back to unknown for unusable input', () => {
    for (const r of [
      null,
      { error: 'Provider usage unavailable' },
      { accounts: [{ provider: 'openai', windows: good }] },
      { accounts: [acct([{ label: '5-hour', usedPercent: 1 }])] },
      { accounts: [acct([{ label: 'Weekly', usedPercent: NaN, resetsAt: resets(DAY).toISOString() }])] },
      { accounts: [acct([{ label: 'Weekly', usedPercent: 1, resetsAt: 'nope' }])] },
    ]) {
      expect(formatUsageLine(r, DAY)).toStartWith('Usage tier: unknown (');
    }
  });

  it('skips accounts without windows and renders the happy path', () => {
    const line = formatUsageLine({ accounts: [acct(null), acct(good)] }, DAY, { timeZone: TZ });
    expect(line).toContain('Usage tier (as of');
    expect(line).toContain('weekly 42% used at 50.0% elapsed (on pace');
    expect(line).toContain('5h 10%');
    expect(line).toContain('local 12h Europe/Helsinki day');
    expect(line).toContain('normal (day');
  });

  it('never prints a projection or rate forecast', () => {
    const now = new Date('2026-10-21T06:55:00Z');
    const windows = [
      { label: '5-hour', usedPercent: 10 },
      { label: 'Weekly', usedPercent: 92, resetsAt: new Date(now.getTime() + 0.221 * WEEK_MS).toISOString() },
    ];
    const line = formatUsageLine({ accounts: [acct(windows)] }, now);
    expect(line).toContain('weekly 92% used at 77.9% elapsed (over pace, resets');
    expect(line).not.toContain('projected');
    expect(line).not.toContain('Rate forecast');
  });

  describe('other accounts over weekly pace', () => {
    const NOW = new Date('2026-10-30T18:25:00Z');
    const codex = {
      provider: 'codex',
      label: 'codex',
      capacity: 30,
      windows: [
        { label: '5-hour', usedPercent: 4, resetsAt: '2026-10-30T22:50:48.000Z' },
        { label: 'Weekly', usedPercent: 57, resetsAt: '2026-11-04T06:39:25.000Z' },
      ],
    };
    const grok = { provider: 'xai', label: 'grok', capacity: 3, windows: [{ label: 'Weekly', usedPercent: 99, resetsAt: '2026-11-05T00:00:00.000Z' }] };
    const cursor = { provider: 'cursor', label: 'cursor', capacity: 2, windows: [{ label: 'Monthly', usedPercent: 56.5, resetsAt: '2026-11-11T07:20:47.819Z' }] };
    const claude = {
      provider: 'anthropic',
      label: 'claude',
      capacity: 800,
      windows: [
        { label: '5-hour', usedPercent: 2, resetsAt: '2026-10-30T23:09:59.710Z' },
        { label: 'Weekly', usedPercent: 10, resetsAt: '2026-11-05T19:59:59.710Z' },
      ],
    };

    it('names the over-pace codex account and skips small-capacity and monthly accounts', () => {
      const line = formatUsageLine({ accounts: [codex, grok, cursor, claude] }, NOW);
      expect(line).toEndWith(' Other accounts over weekly pace: codex 57% at 35.6% elapsed (resets 2026-11-04T06:39:25.000Z).');
      expect(line).not.toContain('grok');
      expect(line).not.toContain('cursor');
    });

    it('leaves the line unchanged when no other account is over pace', () => {
      const base = formatUsageLine({ accounts: [claude] }, NOW);
      const underCodex = { ...codex, windows: [{ label: 'Weekly', usedPercent: 20, resetsAt: '2026-11-04T06:39:25.000Z' }] };
      expect(formatUsageLine({ accounts: [underCodex, grok, cursor, claude] }, NOW)).toBe(base);
      expect(base).not.toContain('Other accounts');
    });

    it('skips malformed other accounts silently', () => {
      const base = formatUsageLine({ accounts: [claude] }, NOW);
      const bad = [
        null,
        'codex',
        { provider: 'codex', windows: null },
        { provider: 'codex' },
        { provider: 'codex', windows: [{ label: 'Weekly', usedPercent: 'lots', resetsAt: '2026-11-04T06:39:25.000Z' }] },
        { provider: 'codex', windows: [{ label: 'Weekly', usedPercent: 57, resetsAt: 'nope' }] },
        { provider: 'codex', windows: [null, 5] },
      ];
      expect(formatUsageLine({ accounts: [...bad, claude] }, NOW)).toBe(base);
      // A valid account next to malformed ones is still reported, falling back to provider when label is missing.
      const line = formatUsageLine({ accounts: [...bad, { ...codex, label: undefined }, claude] }, NOW);
      expect(line).toContain('Other accounts over weekly pace: codex 57% at 35.6% elapsed');
    });

    it('uses a valid weekly window that follows a malformed weekly-labeled one', () => {
      const mixed = {
        ...codex,
        windows: [
          { label: 'Weekly', usedPercent: 'lots', resetsAt: '2026-11-04T06:39:25.000Z' },
          { label: 'Weekly (all models)', usedPercent: 57, resetsAt: 'nope' },
          ...codex.windows,
        ],
      };
      const line = formatUsageLine({ accounts: [mixed, claude] }, NOW);
      expect(line).toEndWith(' Other accounts over weekly pace: codex 57% at 35.6% elapsed (resets 2026-11-04T06:39:25.000Z).');
    });
  });
});

describe('formatUsageLine board reachability reason', () => {
  it('distinguishes an unconfigured board from an unreachable one', () => {
    expect(formatUsageLine(null, DAY, { boardConfigured: false })).toContain('board not configured (BOARD_URL unset)');
    expect(formatUsageLine(null, DAY, { boardConfigured: true })).toContain('board unreachable');
    expect(formatUsageLine(null, DAY)).toContain('board unreachable');
  });
});
