import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { computeNextCheckIn } from './dashboard';

describe('computeNextCheckIn — cron zone', () => {
  const NOW = new Date('2026-10-24T12:00:00Z');
  const originalTz = process.env['TZ'];
  beforeEach(() => { process.env['TZ'] = 'Asia/Tokyo'; }); // a container zone that is neither UTC nor the trigger's
  afterEach(() => {
    if (originalTz === undefined) delete process.env['TZ']; else process.env['TZ'] = originalTz;
  });

  it('evaluates a trigger without timezone in UTC, not the container zone', () => {
    expect(computeNextCheckIn([{ type: 'cron', expression: '5 7 * * *' }], NOW)?.datetime).toBe('2026-10-25T07:05:00.000Z');
  });

  it('evaluates a zoned trigger in its zone, across the autumn change', () => {
    expect(computeNextCheckIn([{ type: 'cron', expression: '5 7 * * *', timezone: 'Europe/Helsinki' }], NOW)?.datetime)
      .toBe('2026-10-25T05:05:00.000Z');
  });

  it('skips a trigger with an unknown zone instead of running it as UTC', () => {
    expect(computeNextCheckIn([{ type: 'cron', expression: '5 7 * * *', timezone: 'Europe/Helsnki' }], NOW)).toBeUndefined();
  });
});
