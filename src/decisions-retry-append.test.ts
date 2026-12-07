import { describe, it, expect } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('decisions: appended retry task after a failed task', () => {
  for (const replace of [false, true]) {
    it(`decision flips to merged when the retry card merges (replace=${replace})`, async () => {
      const { runDecisionCli } = await import('./decision-cli');
      const { recordTaskResult } = await import('./outcomes');
      const { readLedger } = await import('./decisions');
      const dir = await mkdtemp(join(tmpdir(), 'aud-'));
      const add = await runDecisionCli(['add', 'D-1', '--project', 'carapa-brain', '--title', 't', '--hypothesis', 'h', '--metric-name', 'm', '--status', 'tasked', '--task', 'task-1'], dir);
      expect(add.code).toBe(0);
      await recordTaskResult(dir, 'task_failed', { task_id: 'task-1', error: 'x' });
      const up = await runDecisionCli(['update', 'D-1', '--task', 'task-2', ...(replace ? ['--replace-tasks'] : [])], dir);
      expect(up.code).toBe(0);
      await recordTaskResult(dir, 'task_completed', { task_id: 'task-2', merge_commit: 'abc1234' });
      const d = (await readLedger(dir)).decisions.find((x) => x.id === 'D-1')!;
      expect(d.status).toBe('merged');
    });
  }
});
