#!/usr/bin/env bun
/**
 * CLI entry point: regenerate the static HTML dashboard for an objective folder.
 *
 * Usage:
 *   bun src/gen-dashboard.ts [objectivePath]
 *
 * When objectivePath is omitted, the current working directory is used.
 * projectId and objectiveId are read from state.json in the objective folder.
 */

import path from 'path';
import { readFile } from 'fs/promises';
import { generateDashboard } from './dashboard.ts';

const objectivePath = path.resolve(process.argv[2] ?? process.cwd());

let projectId = 'unknown';
let objectiveId = path.basename(objectivePath);

try {
  const raw = await readFile(path.join(objectivePath, 'state.json'), 'utf-8');
  const state = JSON.parse(raw) as Record<string, unknown>;
  if (typeof state['projectId'] === 'string' && state['projectId']) {
    projectId = state['projectId'];
  }
  if (typeof state['objectiveId'] === 'string' && state['objectiveId']) {
    objectiveId = state['objectiveId'];
  }
} catch {
  // Fall through with defaults derived from the folder name
}

await generateDashboard({ objectivePath, projectId, objectiveId });
console.log('Dashboard written to', path.join(objectivePath, 'dashboard', 'index.html'));
