#!/usr/bin/env bun
/**
 * Per-objective dashboard generator.
 *
 * Default implementation:
 *  1. Calls the built-in generateDashboard() to regenerate dashboard/index.html.
 *  2. Writes dashboard/app.ts (a self-contained Hono server) on first run only,
 *     so agents can customise routes without having them overwritten.
 *
 * The built-in templates are importable from /app/src/:
 *   import { renderHeader } from '/app/src/templates/header.ts';
 *   import { renderEvents } from '/app/src/templates/events.ts';
 *   etc.
 *
 * Usage: bun .agent/scripts/gen-dashboard.ts [objectivePath]
 */

import path from 'path';
import { readFile, writeFile, mkdir, access } from 'fs/promises';
import { generateDashboard } from '/app/src/dashboard.ts';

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

// ── Step 1: regenerate static dashboard/index.html ──────────────────────────
await generateDashboard({ objectivePath, projectId, objectiveId });

// ── Step 2: write dashboard/app.ts only if it doesn't exist yet ─────────────
// This preserves agent customisations while bootstrapping on first run.
const dashboardDir = path.join(objectivePath, 'dashboard');
const appTsPath = path.join(dashboardDir, 'app.ts');

let appTsExists = false;
try {
  await access(appTsPath);
  appTsExists = true;
} catch {
  // File does not exist — we will create it
}

if (!appTsExists) {
  await mkdir(dashboardDir, { recursive: true });

  const appTsContent = `#!/usr/bin/env bun
/**
 * Per-objective Hono dashboard server.
 *
 * Started on-demand by carapa-brain's dashboard-manager when the board
 * requests the dashboard port for this objective.
 *
 * Customise this file to add objective-specific routes or views.
 * Run: bun run dashboard/app.ts  (env: PORT, OBJECTIVE_DIR)
 */
import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const app = new Hono();
const OBJ_DIR = process.env.OBJECTIVE_DIR!;
const port = parseInt(process.env.PORT ?? '3200', 10);

// ── Main dashboard page ──────────────────────────────────────────────────────
// Reads dashboard/index.html on every request so the page is always fresh
// after a regeneration, without needing a server restart.
app.get('/', async (c) => {
  try {
    const html = await readFile(join(OBJ_DIR, 'dashboard', 'index.html'), 'utf-8');
    return c.html(html);
  } catch {
    return c.text('Dashboard not yet generated', 503);
  }
});

// ── Events log ───────────────────────────────────────────────────────────────
app.get('/logs', async (c) => {
  try {
    const raw = await readFile(join(OBJ_DIR, 'events.jsonl'), 'utf-8');
    const events = raw
      .trim()
      .split('\\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return c.json(events);
  } catch {
    return c.json([]);
  }
});

// ── Run stats ────────────────────────────────────────────────────────────────
app.get('/runs', async (c) => {
  try {
    const raw = await readFile(join(OBJ_DIR, 'run-stats.jsonl'), 'utf-8');
    const runs = raw
      .trim()
      .split('\\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return c.json(runs);
  } catch {
    return c.json([]);
  }
});

// ── Transcript by run ID ─────────────────────────────────────────────────────
app.get('/transcripts/:runId', async (c) => {
  const { runId } = c.req.param();
  // Prevent path traversal
  if (runId.includes('..') || runId.includes('/')) {
    return c.json({ error: 'Invalid run ID' }, 400);
  }
  try {
    const content = await readFile(join(OBJ_DIR, 'reports', \`\${runId}.json\`), 'utf-8');
    return c.json(JSON.parse(content));
  } catch {
    return c.json({ error: 'Not found' }, 404);
  }
});

// ── Static assets ────────────────────────────────────────────────────────────
app.get('/assets/*', async (c) => {
  const filePath = c.req.path.slice('/assets/'.length);
  if (filePath.includes('..')) return c.text('Not found', 404);
  try {
    const data = await readFile(join(OBJ_DIR, 'assets', filePath));
    return new Response(data);
  } catch {
    return c.text('Not found', 404);
  }
});

// ── Static dashboard files (styles.css, etc.) ───────────────────────────────
app.get('/:file{.+\\.(?:css|js|json|svg|png|jpg|ico)}', async (c) => {
  const file = c.req.param('file');
  if (file.includes('..') || file.includes('/')) return c.text('Not found', 404);
  try {
    const data = await readFile(join(OBJ_DIR, 'dashboard', file));
    const ext = file.split('.').pop();
    const mime: Record<string, string> = {
      css: 'text/css',
      js: 'application/javascript',
      json: 'application/json',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      ico: 'image/x-icon',
    };
    return new Response(data, {
      headers: { 'Content-Type': mime[ext ?? ''] ?? 'application/octet-stream' },
    });
  } catch {
    return c.text('Not found', 404);
  }
});

Bun.serve({ port, fetch: app.fetch });
`;

  await writeFile(appTsPath, appTsContent, 'utf-8');
  console.log(`[gen-dashboard] Created dashboard/app.ts for ${objectiveId}`);
}
