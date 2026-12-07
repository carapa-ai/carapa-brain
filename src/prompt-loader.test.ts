import { describe, it, expect, spyOn } from 'bun:test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
const { missingPlaceholders, warnMissingPlaceholders } = await import('./prompt-loader');
const { logger } = await import('./logger');

const PROMPTS = join(import.meta.dir, '..', 'init_agent', '.agent', 'prompts');

describe('missingPlaceholders', () => {
  it('returns names whose token is absent', () => {
    expect(missingPlaceholders('a {{x}}', ['x', 'y'])).toEqual(['y']);
  });
});

describe('warnMissingPlaceholders', () => {
  it('warns once per prompt/objective and never when complete', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    warnMissingPlaceholders('p', '/o1', 'no tokens', ['x']);
    warnMissingPlaceholders('p', '/o1', 'no tokens', ['x']);
    expect(warn).toHaveBeenCalledTimes(1);
    warnMissingPlaceholders('p', '/o2', 'no tokens', ['x']);
    expect(warn).toHaveBeenCalledTimes(2);
    warnMissingPlaceholders('q', '/o3', '{{x}}', ['x']);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('init_agent prompt templates', () => {
  it('reflector.md carries the budget and heading placeholders', async () => {
    const text = await readFile(join(PROMPTS, 'reflector.md'), 'utf-8');
    expect(text).toContain('{{budgetBytes}}');
    expect(text).toContain('{{existingHeadings}}');
  });
  it('reflection.md carries the existing rules placeholder', async () => {
    expect(await readFile(join(PROMPTS, 'reflection.md'), 'utf-8')).toContain('{{existingRules}}');
  });
});
