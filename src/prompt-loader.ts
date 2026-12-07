import { readFile } from 'fs/promises';
import { join } from 'path';
import { logger } from './logger';

const PROMPTS_DIR = process.env.PROMPTS_DIR ?? join(import.meta.dir, '..', 'prompts');

const cache = new Map<string, string>();

/**
 * Load a prompt template from prompts/{name}.md.
 * Returns the file contents, or `fallback` if the file doesn't exist.
 * Results are cached in memory — restart to pick up changes,
 * or call `clearPromptCache()` to force a re-read.
 */
export async function loadPrompt(name: string, fallback: string): Promise<string> {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;

  const filePath = join(PROMPTS_DIR, `${name}.md`);
  try {
    const content = (await readFile(filePath, 'utf-8')).trim();
    cache.set(name, content);
    logger.debug({ name, filePath }, 'Loaded prompt from file');
    return content;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      logger.debug({ name, filePath }, 'Prompt file not found — using hardcoded fallback');
      cache.set(name, fallback);
      return fallback;
    }
    logger.warn({ err, name, filePath }, 'Failed to read prompt file — using hardcoded fallback (not cached)');
    return fallback;
  }
}

export function clearPromptCache(): void {
  cache.clear();
}

/**
 * Load a prompt with optional per-objective override.
 *
 * Resolution order:
 * 1. `{objectiveFolder}/.agent/prompts/{name}.md` — per-objective, writable
 * 2. `{PROMPTS_DIR}/{name}.md` — global, in repo
 * 3. `fallback` — hardcoded string
 */
export async function loadPromptWithOverride(
  name: string,
  fallback: string,
  objectiveFolder?: string,
): Promise<string> {
  if (objectiveFolder) {
    const objPath = join(objectiveFolder, '.agent', 'prompts', `${name}.md`);
    try {
      const content = (await readFile(objPath, 'utf-8')).trim();
      if (content) {
        logger.debug({ name, objPath }, 'Loaded prompt from objective folder');
        return content;
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        logger.warn({ err, name, objPath }, 'Failed to read objective prompt — falling through to global');
      }
      /* fall through */
    }
  }
  return loadPrompt(name, fallback);
}

/**
 * Substitute `{{name}}` placeholders in a prompt template.
 * A `null` value drops the whole `## ` section containing the placeholder.
 * Placeholders missing from the template are ignored (nothing is injected).
 */
export function renderPromptTemplate(template: string, values: Record<string, string | null>): string {
  let out = template;
  for (const [name, value] of Object.entries(values)) {
    const token = `{{${name}}}`;
    if (value !== null) {
      out = out.split(token).join(value);
      continue;
    }
    for (let at = out.indexOf(token); at !== -1; at = out.indexOf(token)) {
      const start = Math.max(out.lastIndexOf('\n## ', at) + 1, 0);
      const next = out.indexOf('\n## ', at);
      out = `${out.slice(0, start).trimEnd()}${next === -1 ? '' : `\n${out.slice(next)}`}`;
    }
  }
  return out.trim();
}

/** Names whose `{{name}}` token is absent from the template. */
export function missingPlaceholders(template: string, names: string[]): string[] {
  return names.filter((name) => !template.includes(`{{${name}}}`));
}

const warnedMissing = new Set<string>();

/** Warn (once per prompt name + objective folder per process) when a template lacks rendered placeholders. */
export function warnMissingPlaceholders(prompt: string, objectiveFolder: string | undefined, template: string, names: string[]): void {
  const missing = missingPlaceholders(template, names);
  if (!missing.length) return;
  const key = `${prompt}\0${objectiveFolder ?? ''}`;
  if (warnedMissing.has(key)) return;
  warnedMissing.add(key);
  logger.warn({ prompt, objectiveFolder, missing }, 'Prompt override is missing placeholders; values will not be injected');
}
