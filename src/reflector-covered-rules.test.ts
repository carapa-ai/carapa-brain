import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { join } from 'node:path';
import { mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { loadCoveredRules } from './reflector-covered-rules.js';

const ROOT = '/tmp/carapa-brain-covered-rules-test';
const objectiveFolder = join(ROOT, 'proj', 'objectives', 'obj-1');
const objectiveRules = join(objectiveFolder, '.agent', 'rules');
const groupRules = join(ROOT, 'proj', '.agent', 'rules');
const extraRules = join(ROOT, 'extra');
const target = join(objectiveRules, 'session-reflections.md');

describe('loadCoveredRules', () => {
  beforeEach(async () => {
    await mkdir(objectiveRules, { recursive: true });
    await writeFile(target, '# Session Reflections\n\n## A\n- TARGET-BULLET\n');
  });
  afterEach(() => rm(ROOT, { recursive: true, force: true }));

  it('orders objective, group, configured dirs, strips frontmatter and excludes the target', async () => {
    await mkdir(groupRules, { recursive: true });
    await mkdir(extraRules, { recursive: true });
    await writeFile(join(objectiveRules, 'b.md'), '---\ntrigger: always_on\n---\n\nOBJ-B\n');
    await writeFile(join(objectiveRules, 'a.md'), 'OBJ-A\n');
    await writeFile(join(objectiveRules, '.hidden.md'), 'HIDDEN');
    await writeFile(join(objectiveRules, 'notes.txt'), 'TXT');
    await writeFile(join(groupRules, 'g.md'), 'GROUP-G');
    await writeFile(join(extraRules, 'x.md'), 'EXTRA-X');

    const res = await loadCoveredRules(objectiveFolder, target, { maxBytes: 10_000, extraDirs: [extraRules, join(ROOT, 'missing')] });

    expect(res.files).toBe(4);
    expect(res.skipped).toBe(0);
    expect(res.text).toBe(
      `## objective/a.md\nOBJ-A\n\n## objective/b.md\nOBJ-B\n\n## group/g.md\nGROUP-G\n\n## ${extraRules}/x.md\nEXTRA-X`,
    );
    expect(res.bytes).toBe(Buffer.byteLength(res.text));
    expect(res.text).not.toContain('TARGET-BULLET');
    expect(res.text).not.toContain('trigger: always_on');
  });

  it('reads symlinked files through the link, skips broken links and dedupes a file reached twice', async () => {
    await mkdir(extraRules, { recursive: true });
    await writeFile(join(extraRules, 'shared.md'), 'SHARED-RULE');
    await symlink(join(extraRules, 'shared.md'), join(objectiveRules, 'shared.md'));
    await symlink(join(ROOT, 'nowhere.md'), join(objectiveRules, 'broken.md'));

    const res = await loadCoveredRules(objectiveFolder, target, { maxBytes: 10_000, extraDirs: [extraRules] });

    expect(res.files).toBe(1);
    expect(res.text).toBe('## objective/shared.md\nSHARED-RULE');
  });

  it('leaves out files beyond the cap whole and counts them; 0 disables', async () => {
    await writeFile(join(objectiveRules, 'a.md'), 'A'.repeat(100));
    await writeFile(join(objectiveRules, 'b.md'), 'B'.repeat(100));
    await writeFile(join(objectiveRules, 'c.md'), 'C'.repeat(10));

    const capped = await loadCoveredRules(objectiveFolder, target, { maxBytes: 150, extraDirs: [] });
    expect(capped.files).toBe(1);
    expect(capped.skipped).toBe(2);
    expect(capped.text).toContain('A'.repeat(100));
    expect(capped.text).not.toContain('B');
    expect(capped.text).not.toContain('C'.repeat(10));
    expect(capped.bytes).toBeLessThanOrEqual(150);

    const off = await loadCoveredRules(objectiveFolder, target, { maxBytes: 0, extraDirs: [] });
    expect(off).toEqual({ text: '', files: 0, bytes: 0, skipped: 0 });
  });

  it('returns nothing when there are no other rule files', async () => {
    const res = await loadCoveredRules(objectiveFolder, target, { maxBytes: 10_000, extraDirs: [] });
    expect(res).toEqual({ text: '', files: 0, bytes: 0, skipped: 0 });
  });
});
