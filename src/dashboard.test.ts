import { describe, it, expect } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { generateDashboard } from './dashboard.ts';

describe('generateDashboard', () => {
  it('does not recreate a missing objective root', async () => {
    const objectivePath = join(tmpdir(), `carapa-dashboard-gone-${Date.now()}`);

    await generateDashboard({ objectivePath, projectId: 'proj-gone', objectiveId: 'obj-gone' });

    expect(existsSync(objectivePath)).toBe(false);
  });
});
