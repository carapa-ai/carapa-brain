import { describe, it, expect, afterEach } from 'bun:test';
import { config } from './config';
import { BoardClient } from './board-client';
import { logger } from './logger';

const origUrl = config.BOARD_URL;
const servers: Array<{ stop: (force?: boolean) => unknown }> = [];
afterEach(() => {
  config.BOARD_URL = origUrl;
  while (servers.length) servers.pop()!.stop(true);
});

const TASK = { status: 'done', title: 'T', merge_commit: 'abc', completed_at: '2026-01-01', custom_values: { quality_score: 9 } };

interface Fake {
  paths: string[];
  methods: string[];
  callIds: Array<number | undefined>;
  calls: Array<{ name: string; arguments: Record<string, unknown> }>;
  initCount: () => number;
  /** Headers and `params._meta` of every request received without `initialize` (modern era), in order. */
  seen: Array<{ method: string; headers: Record<string, string>; meta: unknown }>;
}

const MODERN = '2026-07-28';

/**
 * Fake board serving ONLY POST /mcp/carapa-board. By default a 2025 sessionful board like today's: a
 * request without a session id other than `initialize` gets HTTP 400, as the SDK v1 transport answers it.
 * `era: 'modern'` is a 2026-07-28 stateless board: it answers `server/discover`, requires the standard
 * headers and `_meta` envelope on every request, refuses `initialize` and adds `resultType` to results.
 */
function fakeBoard(opts: {
  era?: 'modern';
  /** Answer `server/discover` with this JSON-RPC error code (HTTP 200), then behave sessionful. */
  discoverError?: number;
  /** Answer `server/discover` with this HTTP status. */
  discoverStatus?: number;
  sse?: boolean;
  toolResult?: unknown;
  rpcError?: boolean;
  isError?: boolean;
  errorText?: string;
  /** Number of tools/call requests to answer 404 before succeeding. */
  stale404?: number;
} = {}): Fake {
  const paths: string[] = [];
  const methods: string[] = [];
  const callIds: Array<number | undefined> = [];
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const seen: Fake['seen'] = [];
  let inits = 0;
  let sessions = 0;
  let stale = opts.stale404 ?? 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      paths.push(url.pathname);
      if (req.method !== 'POST' || url.pathname !== '/mcp/carapa-board') return new Response('Cannot POST', { status: 404 });
      const body = (await req.json()) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown>; _meta?: Record<string, unknown> } };
      methods.push(body.method);
      const rpcError = (status: number, code: number, message: string, data?: unknown) =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message, data } }), { status, headers: { 'content-type': 'application/json' } });
      const sessionId = req.headers.get('mcp-session-id');
      if (body.method === 'server/discover') {
        if (opts.discoverStatus) return new Response('nope', { status: opts.discoverStatus });
        if (opts.discoverError) return rpcError(200, opts.discoverError, 'Unsupported protocol version', { supported: ['2025-03-26'], requested: MODERN });
        if (opts.era !== 'modern' && !sessionId) return rpcError(400, -32000, 'Bad Request: Mcp-Session-Id header is required');
      }
      if (opts.era === 'modern') {
        const headers = { 'MCP-Protocol-Version': req.headers.get('mcp-protocol-version') ?? '', 'Mcp-Method': req.headers.get('mcp-method') ?? '', 'Mcp-Name': req.headers.get('mcp-name') ?? '' };
        const meta = body.params?._meta;
        seen.push({ method: body.method, headers, meta });
        if (body.method === 'initialize' || sessionId) return rpcError(400, -32600, 'Stateless board: no initialize, no session');
        const m = (meta ?? {}) as Record<string, unknown>;
        if (headers['MCP-Protocol-Version'] !== MODERN || headers['Mcp-Method'] !== body.method || m['io.modelcontextprotocol/protocolVersion'] !== MODERN
          || typeof m['io.modelcontextprotocol/clientCapabilities'] !== 'object' || (body.method === 'tools/call' && headers['Mcp-Name'] !== body.params?.name)) {
          return rpcError(400, -32020, 'Header mismatch');
        }
        if (body.method === 'server/discover') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', supportedVersions: [MODERN], capabilities: {}, serverInfo: { name: 'board', version: '1' } } }), { headers: { 'content-type': 'application/json' } });
        }
      } else if (body.method !== 'initialize' && !sessionId) {
        return rpcError(400, -32000, 'Bad Request: Mcp-Session-Id header is required');
      }
      if (body.method === 'tools/call') { callIds.push(body.id); if (body.params) calls.push(body.params); }
      if (body.method === 'initialize') {
        inits++;
        await Bun.sleep(20);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }), {
          headers: { 'content-type': 'application/json', 'mcp-session-id': `s${++sessions}` },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (stale > 0) { stale--; return new Response('unknown session', { status: 404 }); }
      const payload = opts.rpcError
        ? { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'boom' } }
        : opts.isError
        ? { jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: opts.errorText ?? 'Task not found' }] } }
        : { jsonrpc: '2.0', id: body.id, result: { ...(opts.era === 'modern' ? { resultType: 'complete' } : {}), content: [{ type: 'text', text: JSON.stringify(opts.toolResult ?? { task: TASK }) }] } };
      if (opts.sse) {
        return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
    },
  });
  servers.push(server);
  config.BOARD_URL = `http://localhost:${server.port}`;
  return { paths, methods, callIds, calls, initCount: () => inits, seen };
}

describe('BoardClient.getTask over MCP JSON-RPC', () => {
  it('maps merge_commit and quality_score from an SSE response', async () => {
    fakeBoard({ sse: true });
    const t = await new BoardClient().getTask({ task_id: 'task-1-a' });
    expect(t).toMatchObject({ status: 'done', merge_commit: 'abc', quality_score: 9, completed_at: '2026-01-01' });
  });

  it('maps fields from a plain JSON response', async () => {
    fakeBoard({ sse: false, toolResult: TASK });
    const t = await new BoardClient().getTask({ task_id: 'x' });
    expect(t).toMatchObject({ status: 'done', merge_commit: 'abc', quality_score: 9 });
  });

  it('maps rejection and testing failure counts', async () => {
    fakeBoard({ toolResult: { status: 'done', custom_values: { rejection_count: '1' } } });
    const t = await new BoardClient().getTask({ task_id: 'x' });
    expect(t).toMatchObject({ rejection_count: 1, testing_failure_count: null });
  });

  it('parses testing_failure_total, null when missing/NaN/negative', async () => {
    fakeBoard({ toolResult: { status: 'done', custom_values: { testing_failure_total: '3' } } });
    expect(await new BoardClient().getTask({ task_id: 'x' })).toMatchObject({ testing_failure_total: 3 });
    for (const v of [undefined, 'abc', -1]) {
      fakeBoard({ toolResult: { status: 'done', custom_values: { testing_failure_total: v } } });
      expect(await new BoardClient().getTask({ task_id: 'x' })).toMatchObject({ testing_failure_total: null });
    }
  });

  it('parses nit_round_count, null when missing', async () => {
    fakeBoard({ toolResult: { status: 'done', custom_values: { nit_round_count: '1' } } });
    expect(await new BoardClient().getTask({ task_id: 'x' })).toMatchObject({ nit_round_count: 1 });
    fakeBoard({ toolResult: { status: 'done', custom_values: {} } });
    expect(await new BoardClient().getTask({ task_id: 'x' })).toMatchObject({ nit_round_count: null });
  });

  it('tolerates missing or non-numeric values', async () => {
    fakeBoard({ toolResult: { status: 'in_progress', merge_commit: null, custom_values: { quality_score: 'n/a' } } });
    const t = await new BoardClient().getTask({ task_id: 'x' });
    expect(t).toMatchObject({ merge_commit: null, quality_score: null, completed_at: null });
  });

  it('initializes only once for concurrent calls', async () => {
    const fake = fakeBoard();
    const c = new BoardClient();
    const [a, b] = await Promise.all([c.getTask({ task_id: 'a' }), c.getTask({ task_id: 'b' })]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(fake.initCount()).toBe(1);
    expect(fake.callIds.length).toBe(2);
    expect(new Set(fake.callIds).size).toBe(2);
  });

  it('re-initializes once on a stale session, then throws on a second 404', async () => {
    const fake = fakeBoard({ stale404: 1 });
    const c = new BoardClient();
    expect(await c.getTask({ task_id: 'x' })).toMatchObject({ status: 'done' });
    expect(fake.initCount()).toBe(2);

    const fake2 = fakeBoard({ stale404: 2 });
    const c2 = new BoardClient();
    expect(await c2.getTask({ task_id: 'x' })).toBeNull();
    expect(fake2.initCount()).toBe(2);
    expect(fake2.methods.filter((m) => m === 'tools/call').length).toBe(2);
  });

  for (const mode of ['rpcError', 'isError'] as const) {
    it(`returns null and warns on ${mode}`, async () => {
      fakeBoard({ [mode]: true });
      const warns: unknown[] = [];
      const origWarn = logger.warn;
      logger.warn = ((...a: unknown[]) => { warns.push(a); }) as typeof logger.warn;
      try {
        expect(await new BoardClient().getTask({ task_id: 'x' })).toBeNull();
      } finally {
        logger.warn = origWarn;
      }
      expect(warns.length).toBeGreaterThan(0);
    });
  }

  it('never requests /mcp/tools', async () => {
    const fake = fakeBoard();
    const c = new BoardClient();
    await c.getTask({ task_id: 'x' });
    expect(fake.paths.length).toBeGreaterThan(0);
    expect(fake.paths.every((p) => p === '/mcp/carapa-board')).toBe(true);
  });
});

describe('BoardClient.notifyUser', () => {
  it('returns true on success', async () => {
    const fake = fakeBoard({ toolResult: { ok: true } });
    const ok = await new BoardClient().notifyUser({ summary: 's', text: 't' });
    expect(ok).toBe(true);
    expect(fake.methods).toContain('tools/call');
  });

  it('sends action_path only when given', async () => {
    const fake = fakeBoard({ toolResult: { ok: true } });
    await new BoardClient().notifyUser({ summary: 's', text: 't', actionPath: '/objective/p/o' });
    await new BoardClient().notifyUser({ summary: 's', text: 't' });
    const sent = fake.calls.filter((c) => c.name === 'notify_user').map((c) => c.arguments['action_path']);
    expect(sent).toEqual(['/objective/p/o', undefined]);
  });

  it('returns false when the board reports delivered_count 0', async () => {
    fakeBoard({ toolResult: { payload_ids: [], delivered_count: 0, note: 'no recipients' } });
    expect(await new BoardClient().notifyUser({ summary: 's', text: 't' })).toBe(false);
  });

  it('returns false on a JSON-RPC error', async () => {
    fakeBoard({ rpcError: true });
    expect(await new BoardClient().notifyUser({ summary: 's', text: 't' })).toBe(false);
  });

  it('returns false when the tool result has isError', async () => {
    fakeBoard({ isError: true });
    expect(await new BoardClient().notifyUser({ summary: 's', text: 't' })).toBe(false);
  });

  it('returns false in dry-run mode without BOARD_URL', async () => {
    config.BOARD_URL = '';
    expect(await new BoardClient().notifyUser({ summary: 's', text: 't' })).toBe(false);
  });
});

describe('BoardClient deploy helpers', () => {
  it('listTasks sends list_tasks and returns the cards', async () => {
    const fake = fakeBoard({ toolResult: [{ id: 'a', title: 'A', status: 'completed' }] });
    const r = await new BoardClient().listTasks('carapa-brain', 'completed', 50);
    expect(r).toEqual([{ id: 'a', title: 'A', status: 'completed' }]);
    expect(fake.calls[0]).toEqual({ name: 'list_tasks', arguments: { project_id: 'carapa-brain', stage: 'completed', limit: 50 } });
  });

  it('listTasks sends include_archived only when asked; restoreTask sends restore_task and throws on error', async () => {
    const fake = fakeBoard({ toolResult: [] });
    await new BoardClient().listTasks('carapa-brain', 'done', 10, true);
    await new BoardClient().listTasks('carapa-brain', 'done', 10, false);
    expect(fake.calls[0].arguments).toEqual({ project_id: 'carapa-brain', stage: 'done', limit: 10, include_archived: true });
    expect(fake.calls[1].arguments).toEqual({ project_id: 'carapa-brain', stage: 'done', limit: 10 });
    const f2 = fakeBoard({ toolResult: { ok: true } });
    await new BoardClient().restoreTask('a');
    expect(f2.calls[0]).toEqual({ name: 'restore_task', arguments: { task_id: 'a' } });
    fakeBoard({ isError: true });
    await expect(new BoardClient().restoreTask('a')).rejects.toThrow();
  });

  it('moveTask sends update_task and throws on a board error', async () => {
    const fake = fakeBoard({ toolResult: { ok: true } });
    await new BoardClient().moveTask('a', 'done');
    expect(fake.calls[0]).toEqual({ name: 'update_task', arguments: { task_id: 'a', status: 'done' } });
    fakeBoard({ isError: true });
    await expect(new BoardClient().moveTask('a', 'done')).rejects.toThrow();
  });

  it('restartStatus only sends action status', async () => {
    const fake = fakeBoard({ toolResult: { pending: false } });
    expect(await new BoardClient().restartStatus()).toEqual({ pending: false });
    expect(fake.calls[0]).toEqual({ name: 'sandbox_restart_when_idle', arguments: { action: 'status' } });
  });

  it('throws "board not configured" in dry-run', async () => {
    config.BOARD_URL = '';
    await expect(new BoardClient().listTasks('p', 'done', 1)).rejects.toThrow('board not configured');
  });

  it('getTask maps archived', async () => {
    fakeBoard({ toolResult: { status: 'done', archived: 1 } });
    expect((await new BoardClient().getTask({ task_id: 'x' }))?.archived).toBe(true);
    fakeBoard({ toolResult: { status: 'done' } });
    expect((await new BoardClient().getTask({ task_id: 'x' }))?.archived).toBe(false);
  });

  it('getTask maps error', async () => {
    fakeBoard({ toolResult: { status: 'done', error: 'Deploy failed: x' } });
    expect((await new BoardClient().getTask({ task_id: 'x' }))?.error).toBe('Deploy failed: x');
  });
});

describe('BoardClient.getProviderUsage', () => {
  it('returns null without BOARD_URL (dry-run)', async () => {
    config.BOARD_URL = '';
    expect(await new BoardClient().getProviderUsage()).toBeNull();
  });

  it('returns the tool object and null on tool error', async () => {
    const fake = fakeBoard({ toolResult: { accounts: [] } });
    expect(await new BoardClient().getProviderUsage()).toEqual({ accounts: [] });
    expect(fake.calls[0]?.name).toBe('get_provider_usage');
    fakeBoard({ rpcError: true });
    expect(await new BoardClient().getProviderUsage()).toBeNull();
  });
});

describe('BoardClient memory status methods', () => {
  it('recallMemories sends recall with query/objective_id and returns memories', async () => {
    const memories = [{ id: 'm1', type: 'fact', content: 'c', group: 'g', objective_id: null, updated: 'v' }];
    const f = fakeBoard({ toolResult: { memories } });
    const r = await new BoardClient().recallMemories({ query: 'D-1', objectiveId: 'o', limit: 10 });
    expect(r).toEqual(memories);
    expect(f.calls.at(-1)).toEqual({ name: 'recall', arguments: { query: 'D-1', objective_id: 'o', limit: 10 } });
  });

  it('recallMemories throws on tool error and on a body without memories', async () => {
    fakeBoard({ isError: true });
    await expect(new BoardClient().recallMemories({ query: 'x', limit: 1 })).rejects.toThrow();
    fakeBoard({ toolResult: { nope: 1 } });
    await expect(new BoardClient().recallMemories({ query: 'x', limit: 1 })).rejects.toThrow(/memories/);
  });

  it('supersedeMemory sends memorize supersede and maps version conflict', async () => {
    const f = fakeBoard({ toolResult: { ok: true } });
    const args = { memoryId: 'm1', expectedVersion: 'v1', content: 'c', memoryType: 'fact' };
    expect(await new BoardClient().supersedeMemory(args)).toBe('ok');
    expect(f.calls.at(-1)).toMatchObject({
      name: 'memorize',
      arguments: { operation: 'supersede', memory_id: 'm1', expected_version: 'v1', content: 'c', memory_type: 'fact' },
    });
    fakeBoard({ isError: true, errorText: 'Version conflict: memory changed' });
    expect(await new BoardClient().supersedeMemory(args)).toBe('conflict');
    fakeBoard({ isError: true });
    await expect(new BoardClient().supersedeMemory(args)).rejects.toThrow();
  });
});

describe('BoardClient.ackObjectiveTaskEvent', () => {
  const params = {
    group_folder: 'proj',
    objective_id: 'obj',
    task_id: 'task-1',
    event_type: 'task_failed' as const,
    event_timestamp: '2026-11-11T10:00:00.000Z',
    outcome: 'handled' as const,
  };

  it('calls ack_objective_task_event with the event identity and outcome', async () => {
    const f = fakeBoard({ toolResult: { ok: true } });
    await new BoardClient().ackObjectiveTaskEvent(params);
    expect(f.calls.at(-1)).toEqual({ name: 'ack_objective_task_event', arguments: params });
  });

  it('throws when the board lacks the tool (older board)', async () => {
    fakeBoard({ isError: true, errorText: 'Unknown tool' });
    await expect(new BoardClient().ackObjectiveTaskEvent(params)).rejects.toThrow();
  });
});

describe('BoardClient protocol era', () => {
  const taskArgs = {
    group_folder: 'proj', objective_id: 'obj', task_id: 'task-1', event_type: 'task_failed' as const,
    event_timestamp: '2026-11-11T10:00:00.000Z', outcome: 'handled' as const,
  };

  it('talks to a 2026-07-28 stateless board without initialize or a session id', async () => {
    const fake = fakeBoard({ era: 'modern' });
    const c = new BoardClient();
    expect(await c.getTask({ task_id: 'x' })).toMatchObject({ status: 'done', merge_commit: 'abc', quality_score: 9 });
    await c.getTask({ task_id: 'y' });

    expect(fake.initCount()).toBe(0);
    expect(fake.methods).toEqual(['server/discover', 'tools/call', 'tools/call']); // one probe per instance
    const call = fake.seen.find((r) => r.method === 'tools/call')!;
    expect(call.headers).toEqual({ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'get_task' });
    expect(call.meta).toEqual({
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'carapa-brain', version: '1' },
    });
    expect(fake.seen[0]!.headers['Mcp-Method']).toBe('server/discover');
  });

  it('probes once for concurrent calls', async () => {
    const fake = fakeBoard({ era: 'modern' });
    const c = new BoardClient();
    await Promise.all([c.getTask({ task_id: 'a' }), c.getTask({ task_id: 'b' })]);
    expect(fake.methods.filter((m) => m === 'server/discover')).toHaveLength(1);
    expect(fake.callIds).toHaveLength(2);
  });

  it('returns the same parsed results from both eras for the five board tools', async () => {
    const memories = [{ id: 'm1', type: 'fact', content: 'c', group: 'g', objective_id: null, updated: 'v' }];
    const results: unknown[][] = [];
    for (const era of [undefined, 'modern'] as const) {
      const out: unknown[] = [];
      fakeBoard({ era, toolResult: { ok: true, delivered_count: 1, memories, task: TASK } });
      const c = new BoardClient();
      out.push(await c.getTask({ task_id: 'x' }));
      out.push(await c.notifyUser({ summary: 's', text: 't' }));
      out.push(await c.recallMemories({ query: 'q', limit: 3 }));
      out.push(await c.supersedeMemory({ memoryId: 'm1', expectedVersion: 'v1', content: 'c', memoryType: 'fact' }));
      out.push(await c.ackObjectiveTaskEvent(taskArgs));
      results.push(out);
    }
    expect(results[1]).toEqual(results[0]!);
    expect(results[0]![1]).toBe(true);
    expect(results[0]![2]).toEqual(memories);
  });

  it('keeps tool errors on the modern era', async () => {
    fakeBoard({ era: 'modern', isError: true });
    await expect(new BoardClient().recallMemories({ query: 'x', limit: 1 })).rejects.toThrow(/Task not found/);
    fakeBoard({ era: 'modern', rpcError: true });
    await expect(new BoardClient().recallMemories({ query: 'x', limit: 1 })).rejects.toThrow(/boom/);
  });

  it('falls back to the 2025 path once when the board answers -32022', async () => {
    const fake = fakeBoard({ discoverError: -32022 });
    const c = new BoardClient();
    expect(await c.getTask({ task_id: 'x' })).toMatchObject({ status: 'done' });
    await c.getTask({ task_id: 'y' });
    expect(fake.methods.filter((m) => m === 'server/discover')).toHaveLength(1);
    expect(fake.initCount()).toBe(1);
  });

  it('falls back to the 2025 path when a sessionful board refuses the probe, and still re-initializes after a 404', async () => {
    const fake = fakeBoard({ stale404: 1 });
    const c = new BoardClient();
    expect(await c.getTask({ task_id: 'x' })).toMatchObject({ status: 'done' });
    expect(fake.methods.filter((m) => m === 'server/discover')).toHaveLength(1);
    expect(fake.initCount()).toBe(2);
  });

  it('does not pick an era after a 5xx probe, and probes again on the next call', async () => {
    const fake = fakeBoard({ era: 'modern', discoverStatus: 503 });
    const c = new BoardClient();
    expect(await c.getTask({ task_id: 'x' })).toBeNull(); // getTask swallows the error
    expect(fake.initCount()).toBe(0);
    expect(fake.methods).toEqual(['server/discover']);
    await c.getTask({ task_id: 'x' });
    expect(fake.methods).toEqual(['server/discover', 'server/discover']);
  });
});
