import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { initObjectiveFolder } from './init-objective';

// ---------------------------------------------------------------------------
// Mock fixmcp.sh — tests don't exercise MCP setup, only folder creation.
// Without this, each test spawns 8 claude CLI processes (~0.5–1s each).
// ---------------------------------------------------------------------------

const originalSpawnSync = Bun.spawnSync.bind(Bun);
spyOn(Bun, 'spawnSync').mockImplementation((...args: any[]) => {
  const cmd = args[0];
  if (Array.isArray(cmd) && cmd.some((c: unknown) => typeof c === 'string' && c.includes('fixmcp'))) {
    return { exitCode: 0, stdout: Buffer.from(''), stderr: Buffer.from(''), success: true } as any;
  }
  return originalSpawnSync.apply(null, args as Parameters<typeof Bun.spawnSync>);
});

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const TEST_DIR = '/tmp/carapa-brain-init-test';
const TEST_GROUPS = path.join(TEST_DIR, 'groups');
const TEST_INIT_AGENT = path.join(TEST_DIR, 'init_agent');

// Point init_agent source to our temp template via env (read at call time).
process.env.INIT_AGENT_SRC = TEST_INIT_AGENT;

// ---------------------------------------------------------------------------
// Template builder — mirrors real init_agent/ structure
// ---------------------------------------------------------------------------

function buildTemplate(): void {
  const rules = path.join(TEST_INIT_AGENT, '.agent', 'rules');
  const skills = path.join(TEST_INIT_AGENT, '.agent', 'skills', 'assess-progress');
  const dash = path.join(TEST_INIT_AGENT, 'dashboard');

  fs.mkdirSync(rules, { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  fs.mkdirSync(dash, { recursive: true });

  fs.mkdirSync(path.join(TEST_INIT_AGENT, '.agent', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(TEST_INIT_AGENT, '.agent', 'prompts', 'curator.md'), '# Curator\n');
  fs.writeFileSync(path.join(rules, 'identity.md'), '# Identity\n');
  fs.writeFileSync(path.join(rules, 'agent-behavior.md'), '# Behavior\n');
  fs.writeFileSync(path.join(skills, 'SKILL.md'), '# Assess Progress\n');
  fs.writeFileSync(path.join(dash, 'index.html'), '<html>welcome</html>\n');
  fs.writeFileSync(path.join(dash, 'styles.css'), 'body { color: #fff }\n');

  // .claude -> .agent symlink
  fs.symlinkSync('.agent', path.join(TEST_INIT_AGENT, '.claude'));
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_GROUPS, { recursive: true });
  buildTemplate();
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('initObjectiveFolder', () => {
  it('copies non-linked template content but leaves .agent/rules and .agent/skills empty', async () => {
    await initObjectiveFolder({ objective_id: 'obj-copy' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-copy');

    // Template rules/skills are linked by the container refresh, never copied.
    expect(fs.readdirSync(path.join(base, '.agent', 'rules'))).toEqual([]);
    expect(fs.readdirSync(path.join(base, '.agent', 'skills'))).toEqual([]);

    // Other template content is still copied
    expect(fs.readFileSync(path.join(base, '.agent', 'prompts', 'curator.md'), 'utf-8')).toBe('# Curator\n');

    // .claude symlink -> .agent
    const claudeLink = path.join(base, '.claude');
    expect(fs.lstatSync(claudeLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(claudeLink)).toBe('.agent');

    // dashboard/, state.json, events.jsonl
    expect(fs.existsSync(path.join(base, 'dashboard', 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'dashboard', 'styles.css'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(base, 'events.jsonl'))).toBe(true);
  });

  it('creates empty .agent/rules and .agent/skills even when the template has none', async () => {
    fs.rmSync(path.join(TEST_INIT_AGENT, '.agent'), { recursive: true, force: true });
    await initObjectiveFolder({ objective_id: 'obj-bare' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-bare');
    expect(fs.statSync(path.join(base, '.agent', 'rules')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(base, '.agent', 'skills')).isDirectory()).toBe(true);
  });

  it('creates state.json with correct defaults', async () => {
    await initObjectiveFolder({
      objective_id: 'obj-state',
      objective: {
        title: 'State Test',
        id: 'obj-state',
        status: 'draft',
        progress: 0,
        agent_cmd: 'gemini',
        agent_model: 'gemini-2.5-pro',
      },
    }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-state');
    const state = JSON.parse(fs.readFileSync(path.join(base, 'state.json'), 'utf-8'));

    expect(state.status).toBe('draft');
    expect(state.progress).toBe(0);
    expect(state.projectId).toBe('');
    expect(state.agentCmd).toBe('gemini');
    expect(state.agentModel).toBe('gemini-2.5-pro');
    expect(typeof state.createdAt).toBe('string');
    expect(typeof state.updatedAt).toBe('string');
    expect(new Date(state.createdAt).getTime()).not.toBeNaN();
    expect(new Date(state.updatedAt).getTime()).not.toBeNaN();
  });

  it('places objective under flat objectives dir even when project_id is provided', async () => {
    await initObjectiveFolder({
      project_id: 'my-project',
      objective_id: 'obj-proj',
      objective: {
        title: 'Project Test',
        id: 'obj-proj',
        status: 'active',
        progress: 50,
      },
    }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-proj');
    expect(fs.existsSync(path.join(base, 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(TEST_GROUPS, 'my-project'))).toBe(false);

    const state = JSON.parse(fs.readFileSync(path.join(base, 'state.json'), 'utf-8'));
    expect(state.projectId).toBe('my-project');
  });

  it('seeds events.jsonl as empty file', async () => {
    await initObjectiveFolder({ objective_id: 'obj-events' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-events');
    expect(fs.existsSync(path.join(base, 'events.jsonl'))).toBe(true);
    expect(fs.readFileSync(path.join(base, 'events.jsonl'), 'utf-8')).toBe('');
  });

  it('creates reports/ and assets/ directories', async () => {
    await initObjectiveFolder({ objective_id: 'obj-dirs' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-dirs');
    expect(fs.statSync(path.join(base, 'reports')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(base, 'assets')).isDirectory()).toBe(true);
  });

  it('writes objective-context.md with all fields', async () => {
    await initObjectiveFolder({
      objective_id: 'obj-ctx',
      objective: {
        title: 'Ship Feature X',
        id: 'obj-ctx',
        status: 'active',
        progress: 30,
        description: 'Deliver feature X by end of quarter',
        deadline: '2026-04-30',
        metadata: { team: 'backend', priority: 'high' },
      },
    }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-ctx');
    const ctx = fs.readFileSync(path.join(base, '.agent', 'rules', 'objective-context.md'), 'utf-8');

    expect(ctx).toContain('# Objective: Ship Feature X');
    expect(ctx).toContain('`obj-ctx`');
    expect(ctx).toContain('active');
    expect(ctx).toContain('30%');
    expect(ctx).toContain('Deliver feature X by end of quarter');
    expect(ctx).toContain('2026-04-30');
    expect(ctx).toContain('backend');
    expect(ctx).toContain('high');
  });

  // @ts-expect-error bun:test supports timeout option but types don't expose it
  it('is idempotent — does not overwrite existing files on second run', { timeout: 15_000 }, async () => {
    await initObjectiveFolder({
      objective_id: 'obj-idem',
      objective: { title: 'First', id: 'obj-idem', status: 'draft', progress: 0 },
    }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-idem');

    // Modify files that init would normally create
    fs.writeFileSync(path.join(base, 'state.json'), '{"custom":true}', 'utf-8');
    fs.writeFileSync(path.join(base, 'dashboard', 'index.html'), '<html>custom</html>', 'utf-8');

    // Run again
    await initObjectiveFolder({
      objective_id: 'obj-idem',
      objective: { title: 'Second', id: 'obj-idem', status: 'active', progress: 50 },
    }, TEST_GROUPS);

    // state.json should NOT be overwritten (destExists guard)
    const state = JSON.parse(fs.readFileSync(path.join(base, 'state.json'), 'utf-8'));
    expect(state.custom).toBe(true);

    // dashboard/index.html should NOT be overwritten
    expect(fs.readFileSync(path.join(base, 'dashboard', 'index.html'), 'utf-8')).toBe('<html>custom</html>');

    // objective-context.md IS re-written (dynamic content, always fresh)
    const ctx = fs.readFileSync(path.join(base, '.agent', 'rules', 'objective-context.md'), 'utf-8');
    expect(ctx).toContain('Second');
    expect(ctx).toContain('50%');
  });

  it('does not copy later template rule additions on re-init and keeps local additions', async () => {
    await initObjectiveFolder({ objective_id: 'obj-merge' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-merge');
    fs.writeFileSync(path.join(base, '.agent', 'rules', 'local-rule.md'), '# Local\n', 'utf-8');
    fs.writeFileSync(path.join(TEST_INIT_AGENT, '.agent', 'rules', 'new-rule.md'), '# New Rule\n', 'utf-8');

    await initObjectiveFolder({ objective_id: 'obj-merge' }, TEST_GROUPS);

    expect(fs.readdirSync(path.join(base, '.agent', 'rules'))).toEqual(['local-rule.md']);
  });

  it('works without objective payload (minimal init)', async () => {
    await initObjectiveFolder({ objective_id: 'obj-minimal' }, TEST_GROUPS);

    const base = path.join(TEST_GROUPS, 'objectives', 'obj-minimal');

    // Template files still copied
    expect(fs.existsSync(path.join(base, 'dashboard', 'index.html'))).toBe(true);

    // state.json created with defaults
    const state = JSON.parse(fs.readFileSync(path.join(base, 'state.json'), 'utf-8'));
    expect(state.status).toBe('draft');
    expect(state.progress).toBe(0);

    // No objective-context.md (no objective payload)
    expect(fs.existsSync(path.join(base, '.agent', 'rules', 'objective-context.md'))).toBe(false);
  });
});
