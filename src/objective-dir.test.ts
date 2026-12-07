import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveObjectiveDir } from './objective-dir';

const TMP = '/tmp/carapa-brain-objective-dir-test';

describe('resolveObjectiveDir', async () => {
  beforeEach(() => { rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }); });
  afterEach(() => rmSync(TMP, { recursive: true, force: true }));

  it('prefers the registry folder', async () => {
    mkdirSync(join(TMP, 'objectives', 'o1'), { recursive: true });
    expect(await resolveObjectiveDir(TMP, 'o1', 'p', '/reg/o1')).toBe('/reg/o1');
  });

  it('prefers the flat dir when it exists, even if project-segmented also exists', async () => {
    mkdirSync(join(TMP, 'objectives', 'o1'), { recursive: true });
    mkdirSync(join(TMP, 'p', 'objectives', 'o1'), { recursive: true });
    expect(await resolveObjectiveDir(TMP, 'o1', 'p')).toBe(join(TMP, 'objectives', 'o1'));
  });

  it('uses the project-segmented dir only when it exists', async () => {
    mkdirSync(join(TMP, 'p', 'objectives', 'o1'), { recursive: true });
    expect(await resolveObjectiveDir(TMP, 'o1', 'p')).toBe(join(TMP, 'p', 'objectives', 'o1'));
  });

  it('falls back to flat and never creates a project-segmented dir', async () => {
    expect(await resolveObjectiveDir(TMP, 'o1', 'p')).toBe(join(TMP, 'objectives', 'o1'));
    expect(existsSync(join(TMP, 'p'))).toBe(false);
  });
});
