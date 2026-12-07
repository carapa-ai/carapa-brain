/**
 * Covered rules — read-only context for the reflector.
 *
 * The reflector condenses one rules file, but the agent loads many more. This module collects the other
 * rule files (objective, project group, operator-configured directories) so the LLM can drop bullets that
 * those files already state.
 */

import { readdir, readFile, realpath } from 'fs/promises';
import { join, resolve } from 'path';
import { config } from './config.js';
import { logger } from './logger.js';
import { FRONTMATTER_PATTERN } from './session-reflections-rule.js';

/** Delimiter line that opens the covered block; output containing it is rejected. */
export const COVERED_DELIMITER = '===== ALREADY COVERED ELSEWHERE (read-only context, never output) =====';

const COVERED_INSTRUCTIONS =
  'The files below are loaded in the same agent context. Drop every bullet from the rules above whose instruction one of these files already states. ' +
  'Keep a bullet that adds a concrete detail they lack (a path, command, number or exception), reduced to that detail. ' +
  'Never copy text from these files into your output.';

export interface CoveredRules {
  /** Rendered files, empty when nothing is covered. */
  text: string;
  /** Number of files included. */
  files: number;
  /** UTF-8 bytes of `text`. */
  bytes: number;
  /** Files left out whole because the byte cap was reached. */
  skipped: number;
}

export interface CoveredRulesOptions {
  /** Byte cap for `text`; `0` disables the feature. */
  maxBytes?: number;
  /** Extra directories read after the objective and group rules. */
  extraDirs?: readonly string[];
}

const SEPARATOR = '\n\n';
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf-8');

/** Real path, or the resolved path when it cannot be resolved (e.g. the target does not exist yet). */
async function realOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** `.md` file names of `dir` (hidden files excluded), sorted by name; a missing directory yields none. */
async function listRuleFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.md') && !name.startsWith('.')).sort();
  } catch (err) {
    logger.debug({ err, dir }, 'Covered rules directory not readable, skipping');
    return [];
  }
}

/** Wrap the covered rules as the block appended to every reflector LLM input; empty when nothing is covered. */
export function buildCoveredBlock(coveredText: string): string {
  return coveredText ? `\n\n${COVERED_DELIMITER}\n${COVERED_INSTRUCTIONS}\n${coveredText}` : '';
}

/**
 * Load the other rule files the agent sees next to `targetFilePath`: the objective's `.agent/rules`, the
 * project group's `.agent/rules` (`<objectiveFolder>/../../.agent/rules`), then each configured directory.
 * Symlinks are read through; a missing directory, broken link or unreadable file is skipped.
 */
export async function loadCoveredRules(
  objectiveFolder: string,
  targetFilePath: string,
  options: CoveredRulesOptions = {},
): Promise<CoveredRules> {
  const maxBytes = options.maxBytes ?? config.REFLECTOR_COVERED_RULES_MAX_BYTES;
  const result: CoveredRules = { text: '', files: 0, bytes: 0, skipped: 0 };
  if (!(maxBytes > 0)) return result;

  const sources: Array<{ label: string; dir: string }> = [
    { label: 'objective', dir: join(objectiveFolder, '.agent', 'rules') },
    { label: 'group', dir: resolve(objectiveFolder, '..', '..', '.agent', 'rules') },
    ...(options.extraDirs ?? config.REFLECTOR_COVERED_RULE_DIRS).map((dir) => ({ label: dir, dir })),
  ];

  const seen = new Set<string>([await realOrResolved(targetFilePath)]);
  const candidates: Array<{ label: string; name: string; path: string }> = [];
  for (const { label, dir } of sources) {
    for (const name of await listRuleFiles(dir)) {
      const path = join(dir, name);
      let real: string;
      try {
        real = await realpath(path);
      } catch (err) {
        logger.debug({ err, path }, 'Covered rule file unresolvable (broken symlink?), skipping');
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      candidates.push({ label, name, path });
    }
  }

  const sections: string[] = [];
  let bytes = 0;
  for (const [index, { label, name, path }] of candidates.entries()) {
    let body: string;
    try {
      body = (await readFile(path, 'utf-8')).replaceAll('\r\n', '\n').replace(FRONTMATTER_PATTERN, '').trim();
    } catch (err) {
      logger.debug({ err, path }, 'Covered rule file unreadable, skipping');
      continue;
    }
    if (!body) continue;
    const section = `## ${label}/${name}\n${body}`;
    const next = bytes + byteLength(section) + (sections.length ? SEPARATOR.length : 0);
    if (next > maxBytes) {
      result.skipped = candidates.length - index;
      break;
    }
    sections.push(section);
    bytes = next;
  }

  result.text = sections.join(SEPARATOR);
  result.files = sections.length;
  result.bytes = bytes;
  return result;
}
