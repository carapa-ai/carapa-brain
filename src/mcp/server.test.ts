import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Hono } from 'hono';
import { config } from '../config';
import { readRecentEvents } from '../dashboard';

const { createApi } = await import('../api');
const { Processor } = await import('../processor');
const { PriorityQueue } = await import('../queue');

// 'test-token' and the proj-a webhook token 'webhook-a-secret' come from src/test-preload.ts.
const MCP_URL = 'http://brain.test/mcp';
const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
});
const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

let groupDir: string;
let origGroupDir: string;
let app: Hono;

function writeObjective(project: string, id: string, files: Record<string, string>): void {
  const dir = join(groupDir, project, 'objectives', id);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

const state = (extra: Record<string, unknown>) =>
  JSON.stringify({
    objectiveId: 'x',
    projectId: 'x',
    status: 'active',
    lastAssessed: '2026-11-01T10:00:00.000Z',
    lastAssessedSummary: null,
    progress: 40,
    metrics: {},
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...extra,
  });

const events = (types: string[]) =>
  types.map((t, i) => JSON.stringify({ type: t, timestamp: `2026-11-01T10:00:${String(i).padStart(2, '0')}.000Z`, payload: { text: 'PAYLOAD-SECRET' } }));

beforeAll(() => {
  groupDir = mkdtempSync(join(tmpdir(), 'brain-mcp-'));
  origGroupDir = config.GROUP_DIR;
  (config as unknown as Record<string, unknown>).GROUP_DIR = groupDir;

  const metrics: Record<string, unknown> = { atRisk: false, note: 'n'.repeat(500), nested: { a: 1 }, list: [1, 2] };
  for (let i = 0; i < 40; i++) metrics[`m${i}`] = i;
  // 12 events, one malformed line before the last 10 lines, preceded by > 256 KB of filler.
  const filler = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ type: 'filler', timestamp: 't', payload: { i, pad: 'x'.repeat(120) } }));
  const e = events(Array.from({ length: 12 }, (_, i) => `e${i + 1}`));
  writeObjective('proj-b', 'obj-b1', {
    'state.json': state({ projectId: 'proj-b', progress: Number.MAX_VALUE, metrics }),
    '.agent/rules/objective-definition.md': '# Objective: Reach 1000 users\n\nDeadline: 2027-01-31\n',
    'events.jsonl': [...filler, ...e.slice(0, 2), 'not json {', ...e.slice(2)].join('\n') + '\n',
    'reports/2026-11-01T09-00-00-000Z.md': 'REPORT-BODY',
    'reports/2026-11-02T09-00-00-000Z.md': 'LATEST-REPORT-BODY',
    'dashboard/index.html': '<link rel="stylesheet" href="styles.css"><h1>DASHBOARD-BODY</h1>',
    'dashboard/styles.css': 'h1{color:red}',
  });
  // Malformed line inside the last 10 lines.
  writeObjective('proj-a', 'obj-a1', {
    'state.json': state({ projectId: 'proj-a', status: 'paused', progress: 'bad' }),
    'events.jsonl': [...e.slice(0, 8), 'not json {', ...e.slice(8)].join('\n') + '\n',
  });
  writeObjective('proj-a', 'obj-a2', { 'state.json': '{ broken' });
  writeObjective('proj-a', 'obj-a3', { 'events.jsonl': '' }); // no state.json

  const queue = new PriorityQueue();
  app = createApi({} as never, queue, new Processor(queue, {} as never, join(groupDir, 'processor-groups')));
});

afterAll(() => {
  (config as unknown as Record<string, unknown>).GROUP_DIR = origGroupDir;
  rmSync(groupDir, { recursive: true, force: true });
});

/** Default: a 2026-07-28 client (`server/discover`, no `initialize`). `legacy` is a 2025 stateless client. */
async function connect(era: 'modern' | 'legacy' = 'modern'): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: 'Bearer test-token' } },
    fetch: (input, init) => Promise.resolve(app.request(input, init)),
  });
  const client = new Client(
    { name: 'test', version: '1' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  );
  await client.connect(transport);
  expect(client.getProtocolEra()).toBe(era);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: result.isError === true, text: result.content[0]!.text };
}

describe('/mcp auth', () => {
  const post = (auth?: string) =>
    app.request(MCP_URL, { method: 'POST', headers: { ...mcpHeaders, ...(auth ? { Authorization: auth } : {}) }, body: initBody });

  it('rejects missing, invalid and webhook tokens; accepts the brain token', async () => {
    expect((await post()).status).toBe(401);
    expect((await post('Bearer nope')).status).toBe(403);
    expect((await post('Bearer webhook-a-secret')).status).toBe(403);
    expect((await post('Bearer test-token')).status).toBe(200);
  });

  it('answers 405 to GET and DELETE', async () => {
    for (const method of ['GET', 'DELETE']) {
      const res = await app.request(MCP_URL, { method, headers: { Authorization: 'Bearer test-token' } });
      expect(res.status).toBe(405);
    }
  });
});

describe('/mcp protocol eras', () => {
  const rpc = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(MCP_URL, { method: 'POST', headers: { ...mcpHeaders, Authorization: 'Bearer test-token', ...headers }, body: JSON.stringify(body) });

  it('answers server/discover without initialize, with resultType on results', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const discover = await rpc({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' });
    expect(discover.status).toBe(200);
    const body = (await discover.json()) as { result: { resultType?: string; supportedVersions?: string[]; serverInfo?: { name: string } } };
    expect(body.result.resultType).toBe('complete');
    expect(body.result.supportedVersions).toContain('2026-07-28');

    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' });
    expect(list.headers.get('content-type')).toContain('application/json');
    const listed = (await list.json()) as { result: { resultType?: string; tools: Array<{ name: string }> } };
    expect(listed.result.resultType).toBe('complete');
    expect(listed.result.tools).toHaveLength(5);
  });

  it('serves a 2025 stateless client that opens with initialize and sets no session id', async () => {
    const res = await rpc(JSON.parse(initBody));
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    const body = (await res.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe('carapa-brain');

    const client = await connect('legacy');
    const r = JSON.parse((await call(client, 'list_objectives', { project_id: 'proj-b' })).text);
    expect(r.objectives.map((o: { objectiveId: string }) => o.objectiveId)).toEqual(['obj-b1']);
  });
});

describe('/mcp tools', () => {
  it('lists exactly the read-only tools', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_objective_overview',
      'list_objectives',
      'probe_mcp_apps_host',
      'report_host_probe',
      'show_objective_dashboard',
    ]);
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(client.getServerVersion()?.name).toBe('carapa-brain');
  });

  it('links get_objective_overview (only) to the MCP Apps view and serves it as a resource', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const meta = (name: string) => tools.find((t) => t.name === name)?._meta;
    expect(meta('get_objective_overview')).toEqual({ ui: { resourceUri: 'ui://carapa-brain/objective-overview' } });
    expect(meta('list_objectives')?.ui).toBeUndefined();

    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual([
      'ui://carapa-brain/host-probe',
      'ui://carapa-brain/objective-dashboard',
      'ui://carapa-brain/objective-overview',
    ]);
    const read = await client.readResource({ uri: 'ui://carapa-brain/objective-overview' });
    expect(read.contents).toHaveLength(1);
    const [content] = read.contents as Array<{ mimeType?: string; text: string; _meta?: { ui?: { csp?: unknown; prefersBorder?: boolean } } }>;
    expect(content!.mimeType).toBe('text/html;profile=mcp-app');
    expect(content!.text.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(content!._meta?.ui?.prefersBorder).toBe(true);
    expect(content!._meta?.ui?.csp).toBeUndefined();

    // The tool's first text item stays plain overview JSON; the second one is the model hint.
    const raw = (await client.callTool({ name: 'get_objective_overview', arguments: { objective_id: 'obj-a1', project_id: 'proj-a' } })) as { content: Array<{ type: string; text: string }> };
    expect(raw.content).toHaveLength(2);
    expect(() => JSON.parse(raw.content[0]!.text)).not.toThrow();
    expect(raw.content[1]).toEqual({
      type: 'text',
      text: 'The user already sees this objective as an interactive overview above this message. Do not repeat it as a table; refer to it or answer follow-up questions instead.',
    });
    const o = JSON.parse((await call(client, 'get_objective_overview', { objective_id: 'obj-a1', project_id: 'proj-a' })).text);
    expect(Object.keys(o).sort()).toEqual(
      ['dashboardStatus', 'deadline', 'lastAssessedAt', 'latestReport', 'metrics', 'metricsOmitted', 'objectiveId', 'progress', 'projectId', 'recentEvents', 'status', 'title'],
    );
  });

  it('show_objective_dashboard sends the snapshot to its own view and only a short summary to the model', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'show_objective_dashboard')?._meta).toEqual({ ui: { resourceUri: 'ui://carapa-brain/objective-dashboard' } });

    const result = (await client.callTool({ name: 'show_objective_dashboard', arguments: { objective_id: 'obj-b1' } })) as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: { html: string; generatedAt: string; inlinedAssets: number; skippedAssets: number };
    };
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    const summary = JSON.parse(result.content[0]!.text);
    expect(Object.keys(summary).sort()).toEqual(['dashboardGeneratedAt', 'objectiveId', 'progress', 'projectId', 'status', 'title']);
    expect(summary).toMatchObject({ objectiveId: 'obj-b1', projectId: 'proj-b', title: 'Reach 1000 users', status: 'active' });
    expect(summary.dashboardGeneratedAt).toBe(result.structuredContent.generatedAt);
    expect(result.content[1]!.text).toContain('already sees this objective\'s dashboard');
    expect(result.content[1]!.text).toMatch(/do not save/i);
    expect(result.content[1]!.text).toMatch(/open, serve or recreate/i);
    for (const item of result.content) expect(item.text).not.toContain('DASHBOARD-BODY');
    expect(Object.keys(result.structuredContent).sort()).toEqual(['generatedAt', 'html', 'inlinedAssets', 'skippedAssets', 'source']);
    expect(result.structuredContent.html).toStartWith('<style>h1{color:red}</style><h1>DASHBOARD-BODY</h1><script>');
    expect(result.structuredContent.html).toContain('carapaDashboardHeight');
    expect(result.structuredContent.html).not.toContain("script-src 'none'");
    expect(result.structuredContent).toMatchObject({ inlinedAssets: 1, skippedAssets: 0, source: 'file' });

    const read = await client.readResource({ uri: 'ui://carapa-brain/objective-dashboard' });
    expect(read.contents).toHaveLength(1);
    const [content] = read.contents as Array<{ mimeType?: string; text: string; _meta?: { ui?: { csp?: unknown; prefersBorder?: boolean } } }>;
    expect(content!.mimeType).toBe('text/html;profile=mcp-app');
    expect(content!.text.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(content!._meta?.ui?.prefersBorder).toBe(true);
    expect(content!._meta?.ui?.csp).toBeUndefined();
  });

  it('show_objective_dashboard reports a missing dashboard and the shared lookup errors', async () => {
    const client = await connect();
    expect(await call(client, 'show_objective_dashboard', { objective_id: 'obj-a1', project_id: 'proj-a' })).toEqual({
      isError: true,
      text: 'Dashboard not generated yet',
    });
    expect(await call(client, 'show_objective_dashboard', { objective_id: 'nope' })).toEqual({ isError: true, text: 'Objective not found' });
    expect(await call(client, 'show_objective_dashboard', { objective_id: 'obj-a2' })).toEqual({ isError: true, text: 'Objective state is unavailable' });
  });

  it('list_objectives sorts, counts skipped and filters by project', async () => {
    const client = await connect();
    const all = JSON.parse((await call(client, 'list_objectives', {})).text);
    expect(all.objectives.map((o: { projectId: string; objectiveId: string }) => `${o.projectId}/${o.objectiveId}`)).toEqual([
      'proj-a/obj-a1',
      'proj-b/obj-b1',
    ]);
    expect(all.total).toBe(2);
    expect(all.skipped).toBe(2);
    const [a1, b1] = all.objectives;
    expect(a1).toMatchObject({ title: 'obj-a1', status: 'paused', dashboardStatus: 'paused', progress: null, deadline: null });
    expect(b1).toMatchObject({ title: 'Reach 1000 users', deadline: '2027-01-31', lastAssessedAt: '2026-11-01T10:00:00.000Z' });

    const onlyB = JSON.parse((await call(client, 'list_objectives', { project_id: 'proj-b' })).text);
    expect(onlyB.objectives.map((o: { objectiveId: string }) => o.objectiveId)).toEqual(['obj-b1']);
    expect(onlyB.skipped).toBe(0);
  });

  it('get_objective_overview filters metrics, bounds events and hides payloads and report content', async () => {
    const client = await connect();
    const { isError, text } = await call(client, 'get_objective_overview', { objective_id: 'obj-b1' });
    expect(isError).toBe(false);
    expect(text).not.toContain('PAYLOAD-SECRET');
    expect(text).not.toContain('REPORT-BODY');
    const o = JSON.parse(text);
    expect(Object.keys(o.metrics)).toHaveLength(30);
    expect(Object.keys(o.metrics).slice(0, 3)).toEqual(['atRisk', 'note', 'm0']);
    expect(o.metrics.note).toHaveLength(200);
    expect(o.metrics.nested).toBeUndefined();
    expect(o.metricsOmitted).toBe(44 - 30);
    expect(o.recentEvents.map((e: { type: string }) => e.type)).toEqual(['e12', 'e11', 'e10', 'e9', 'e8', 'e7', 'e6', 'e5', 'e4', 'e3']);
    expect(Object.keys(o.recentEvents[0]).sort()).toEqual(['timestamp', 'type']);
    expect(o.latestReport).toEqual({ filename: '2026-11-02T09-00-00-000Z.md', timestamp: '2026-11-02T09-00-00-000Z' });
    expect(o.progress).toBe(Number.MAX_VALUE);
  });

  it('skips a malformed event line and reports non-numeric progress as null', async () => {
    const client = await connect();
    const o = JSON.parse((await call(client, 'get_objective_overview', { objective_id: 'obj-a1', project_id: 'proj-a' })).text);
    expect(o.recentEvents.map((e: { type: string }) => e.type)).toEqual(['e12', 'e11', 'e10', 'e9', 'e8', 'e7', 'e6', 'e5', 'e4']);
    expect(o.progress).toBeNull();
    expect(o.latestReport).toBeNull();
  });

  it('resolves a group-level objective without an owning project when project_id is given, never over another project', async () => {
    const topLevel = (id: string, stateJson: string) => {
      mkdirSync(join(groupDir, 'objectives', id, 'dashboard'), { recursive: true });
      writeFileSync(join(groupDir, 'objectives', id, 'state.json'), stateJson);
      writeFileSync(join(groupDir, 'objectives', id, 'dashboard', 'index.html'), '<h1>TOP</h1>');
    };
    const ids = ['obj-top-empty', 'obj-top-omit', 'obj-top-other', 'obj-dup'];
    try {
      topLevel('obj-top-empty', state({ projectId: '' }));
      const { projectId: _omit, ...withoutProject } = JSON.parse(state({}));
      topLevel('obj-top-omit', JSON.stringify(withoutProject));
      topLevel('obj-top-other', state({ projectId: 'proj-other' }));
      topLevel('obj-dup', state({ projectId: '' }));
      writeObjective('proj-x', 'obj-dup', { 'state.json': state({ projectId: 'proj-x' }) });
      writeObjective('proj-other-dir', 'obj-in-dir', { 'state.json': state({ projectId: '' }) });

      const client = await connect();
      for (const id of ['obj-top-empty', 'obj-top-omit']) {
        const overview = await call(client, 'get_objective_overview', { objective_id: id, project_id: 'main' });
        expect(overview.isError).toBe(false);
        expect(JSON.parse(overview.text).objectiveId).toBe(id);
        const dash = (await client.callTool({ name: 'show_objective_dashboard', arguments: { objective_id: id, project_id: 'main' } })) as {
          isError?: boolean;
          structuredContent: { html: string };
        };
        expect(dash.isError).toBeUndefined();
        expect(dash.structuredContent.html).toContain('TOP');
      }

      // A different explicit project (state.json or project folder) is never matched.
      for (const args of [
        { objective_id: 'obj-top-other', project_id: 'main' },
        { objective_id: 'obj-in-dir', project_id: 'main' },
      ]) {
        expect(await call(client, 'get_objective_overview', args)).toEqual({ isError: true, text: 'Objective not found' });
        expect(await call(client, 'show_objective_dashboard', args)).toEqual({ isError: true, text: 'Objective not found' });
      }

      // An exact match wins over the unlabelled group-level fallback instead of being ambiguous.
      const exact = await call(client, 'get_objective_overview', { objective_id: 'obj-dup', project_id: 'proj-x' });
      expect(exact.isError).toBe(false);
      expect(JSON.parse(exact.text).projectId).toBe('proj-x');
    } finally {
      for (const id of ids) rmSync(join(groupDir, 'objectives', id), { recursive: true, force: true });
      rmSync(join(groupDir, 'proj-x'), { recursive: true, force: true });
      rmSync(join(groupDir, 'proj-other-dir'), { recursive: true, force: true });
    }
  });

  it('returns a fixed isError without paths for unknown, wrong-project and unreadable objectives', async () => {
    const client = await connect();
    for (const args of [{ objective_id: 'nope' }, { objective_id: 'obj-b1', project_id: 'proj-a' }, { objective_id: '../../etc' }]) {
      const r = await call(client, 'get_objective_overview', args);
      expect(r).toEqual({ isError: true, text: 'Objective not found' });
    }
    const broken = await call(client, 'get_objective_overview', { objective_id: 'obj-a2' });
    expect(broken).toEqual({ isError: true, text: 'Objective state is unavailable' });
    expect(broken.text).not.toContain(groupDir);
  });
});

describe('readRecentEvents tail window', () => {
  it('reads only the file tail and never returns the cut first line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'brain-tail-'));
    const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ type: `e${i}`, timestamp: 't', payload: {} }));
    writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
    const lineBytes = lines[0]!.length + 1;
    const tail = await readRecentEvents(dir, 10, lineBytes * 3 + 5); // cuts into the 4th line from the end
    expect(tail.map((e) => e.type)).toEqual(['e19', 'e18', 'e17']);
    expect((await readRecentEvents(dir, 10)).length).toBe(10); // unbounded call is unchanged
    rmSync(dir, { recursive: true, force: true });
  });
});
