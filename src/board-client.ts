import { config } from './config';
import { isRecord } from './guards';
import { logger } from './logger';
import type { TaskEventAckOutcome } from './types';

const BOARD_REQUEST_TIMEOUT_MS = 10_000;

/** MCP revision of the stateless era (no `initialize`, per-request `_meta` envelope). */
const MODERN_PROTOCOL_VERSION = '2026-07-28';
/** JSON-RPC error code `UnsupportedProtocolVersion` (2026-07-28). */
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const CLIENT_INFO = { name: 'carapa-brain', version: '1' };
type Era = 'modern' | 'legacy';

/** Per-request envelope of the 2026-07-28 era. */
const modernMeta = () => ({
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
});

/** Standard request headers of the 2026-07-28 era; `Mcp-Name` mirrors `params.name` for `tools/call`. */
const modernHeaders = (method: string, name?: string): Record<string, string> => ({
  'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
  'Mcp-Method': method,
  ...(name ? { 'Mcp-Name': name } : {}),
});

/**
 * BoardClient connects to CarapaBoard as an MCP client and executes task
 * management operations on behalf of the brain.
 *
 * Speaks streamable-HTTP MCP (JSON-RPC) to `{BOARD_URL}/mcp/carapa-board`,
 * authenticating with the board token. It negotiates the protocol era once per instance with a
 * `server/discover` probe: a 2026-07-28 board is called statelessly (per-request `_meta` envelope and
 * `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` headers, no `initialize`, no session id); any other
 * answer (`-32022`, a refusal from a 2025 sessionful board) falls back to the 2025 path, which
 * initializes a session lazily.
 *
 * When BOARD_URL is not configured the client operates in dry-run mode:
 * actions are logged but not executed.  This allows the processor to run
 * in isolation during development/testing.
 */
export class BoardClient {
  private readonly baseUrl: string | undefined;
  private readonly token: string | undefined;

  constructor() {
    this.baseUrl = config.BOARD_URL;
    this.token = config.CARAPA_BOARD_API_TOKEN;

    if (!this.baseUrl) {
      logger.warn('BOARD_URL not configured — BoardClient running in dry-run mode');
    }
  }

  /**
   * Fetch a task from the board and return its current state fields.
   * Returns null if the board is not configured or the task cannot be found.
   */
  async getTask(params: {
    task_id: string;
  }): Promise<{
    stage: string;
    status: string;
    project_id: string | null;
    title: string;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
    error: string | null;
    merge_commit: string | null;
    /** Forked A/B parent of a variant card (abParentTaskId); null for non-A/B cards. */
    ab_parent_task_id: string | null;
    quality_score: number | null;
    rejection_count: number | null;
    testing_failure_count: number | null;
    testing_failure_total: number | null;
    nit_round_count: number | null;
    reviewRounds: ReviewRound[];
    /** Board queued a host build for this card and has not finished it (custom_values.deploy_host_build). */
    host_build_pending: boolean;
    /** Card is archived (the board's list_tasks hides these unless include_archived is set). */
    archived: boolean;
  } | null> {
    if (!this.baseUrl) {
      logger.info({ params }, '[dry-run] BoardClient.getTask — no BOARD_URL configured');
      return null;
    }

    let result: Record<string, unknown>;
    try {
      result = (await this.callTool('get_task', { task_id: params.task_id })) as Record<string, unknown>;
    } catch (err) {
      logger.warn({ err, ...params }, 'BoardClient.getTask failed');
      return null;
    }

    // Board returns the task directly or nested under a `task` key
    const task = ((result?.task as Record<string, unknown>) ?? result) as Record<string, unknown>;
    if (!task) return null;

    const cv = task.custom_values && typeof task.custom_values === 'object'
      ? task.custom_values as Record<string, unknown>
      : undefined;
    const numOrNull = (raw: unknown): number | null => {
      const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
      return typeof n === 'number' && Number.isFinite(n) ? n : null;
    };
    const cvNum = (key: string): number | null =>
      numOrNull(cv?.[key]);
    const rawTotal = cvNum('testing_failure_total') ?? numOrNull(task.testing_failure_total);
    const testingFailureTotal = rawTotal !== null && rawTotal >= 0 ? rawTotal : null;
    const strOrNull = (raw: unknown): string | null => (typeof raw === 'string' && raw ? raw : null);

    return {
      stage: String(task.stage ?? task.status ?? ''),
      status: String(task.status ?? task.stage ?? ''),
      project_id: strOrNull(task.project_id ?? task.projectId),
      title: String(task.title ?? ''),
      created_at: String(task.created_at ?? task.createdAt ?? ''),
      updated_at: String(task.updated_at ?? task.updatedAt ?? ''),
      completed_at: strOrNull(task.completed_at ?? task.completedAt),
      error: strOrNull(task.error),
      merge_commit: strOrNull(task.merge_commit),
      ab_parent_task_id: strOrNull(task.abParentTaskId ?? task.ab_parent_task_id),
      quality_score: cvNum('quality_score'),
      rejection_count: cvNum('rejection_count'),
      testing_failure_count: cvNum('testing_failure_count'),
      testing_failure_total: testingFailureTotal,
      nit_round_count: cvNum('nit_round_count'),
      reviewRounds: parseReviewHistory(cv?.review_history),
      host_build_pending: !!cv?.deploy_host_build,
      archived: !!task.archived,
    };
  }

  /**
   * List cards in a stage ({id,title,status}); throws on board errors so callers can tell error from empty.
   * The board hides archived cards unless `includeArchived` is true (then `include_archived: true` is sent).
   */
  async listTasks(projectId: string, stage: string, limit: number, includeArchived?: boolean): Promise<Array<{ id: string; title: string; status: string }>> {
    const res = await this.callRequired('list_tasks', { project_id: projectId, stage, limit, ...(includeArchived === true ? { include_archived: true } : {}) });
    const list = Array.isArray(res) ? res : (res as { tasks?: unknown })?.tasks;
    if (!Array.isArray(list)) throw new Error('BoardClient tool=list_tasks returned an unexpected shape');
    return list.map((t: Record<string, unknown>) => ({ id: String(t.id ?? ''), title: String(t.title ?? ''), status: String(t.status ?? t.stage ?? '') }));
  }

  /** Move a card to another stage (update_task); throws on board errors. */
  async moveTask(taskId: string, status: string): Promise<void> {
    await this.callRequired('update_task', { task_id: taskId, status });
  }

  /** Restore an archived card (restore_task); throws on board errors. */
  async restoreTask(taskId: string): Promise<void> {
    await this.callRequired('restore_task', { task_id: taskId });
  }

  /** Push progress/status to the board record (update_objective); throws on board errors. */
  async updateObjective(params: { group_folder: string; objective_id: string; progress?: number; status?: string }): Promise<void> {
    await this.callRequired('update_objective', params);
  }

  /** Tell the board UI to reload an objective's dashboard iframe (refresh_dashboard); throws on board errors. */
  async refreshDashboard(params: { group_folder: string; objective_id: string }): Promise<void> {
    await this.callRequired('refresh_dashboard', params);
  }

  /**
   * Tell the board a task_failed / task_question event is done being handled (ack_objective_task_event).
   * No-op in dry-run mode; throws on board errors (an older board without the tool included).
   */
  async ackObjectiveTaskEvent(params: {
    group_folder: string;
    objective_id: string;
    task_id: string;
    event_type: 'task_failed' | 'task_question';
    event_timestamp: string;
    outcome: TaskEventAckOutcome;
  }): Promise<void> {
    if (!this.baseUrl) return;
    await this.callTool('ack_objective_task_event', params);
  }

  /** Read-only sandbox restart status. Never sends action request/cancel. */
  async restartStatus(): Promise<unknown> {
    return this.callRequired('sandbox_restart_when_idle', { action: 'status' });
  }

  private async callRequired(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.baseUrl) throw new Error('board not configured');
    return this.callTool(name, args);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private sessionId: string | undefined;
  private initPromise: Promise<string> | undefined;
  private era: Era | undefined;
  private eraPromise: Promise<Era> | undefined;
  private nextId = 0;

  /** Board/brain/box build info via `get_build_info`. Null in dry-run mode or on any error; never throws. */
  getBuildInfo(): Promise<Record<string, unknown> | null> {
    return this.callRecordTool('get_build_info', 'getBuildInfo');
  }

  /** Provider subscription usage via `get_provider_usage`. Null in dry-run mode or on any error; never throws. */
  getProviderUsage(): Promise<Record<string, unknown> | null> {
    return this.callRecordTool('get_provider_usage', 'getProviderUsage');
  }

  private async callRecordTool(tool: string, label: string): Promise<Record<string, unknown> | null> {
    if (!this.baseUrl) return null;
    try {
      const r = await this.callTool(tool, {});
      return isRecord(r) ? r : null;
    } catch (err) {
      logger.warn({ err }, `BoardClient.${label} failed`);
      return null;
    }
  }

  /**
   * Push a plain-text notification via the board's `notify_user` tool.
   * Returns true only when the tool call succeeded and did not report delivered_count 0; false in dry-run mode or on any error. Never throws.
   */
  async notifyUser(params: { summary: string; text: string; actionPath?: string }): Promise<boolean> {
    if (!this.baseUrl) {
      logger.info({ summary: params.summary }, '[dry-run] BoardClient.notifyUser — no BOARD_URL configured');
      return false;
    }
    try {
      // Brain tokens have no task/conversation context: without action_path the alert has no Open link (Dismiss only).
      const res = await this.callTool('notify_user', {
        kind: 'text', summary: params.summary.slice(0, 120), content: params.text,
        ...(params.actionPath ? { action_path: params.actionPath } : {}),
      });
      // The board answers success with delivered_count 0 when no recipient was reachable: nobody got it.
      const delivered = (res as { delivered_count?: unknown } | null)?.delivered_count;
      if (delivered === 0) {
        logger.warn({ res }, 'BoardClient.notifyUser: board delivered to 0 recipients');
        return false;
      }
      return true;
    } catch (err) {
      logger.warn({ err }, 'BoardClient.notifyUser failed');
      return false;
    }
  }

  /**
   * Recall board memories via the `recall` tool. Fail-closed: throws on transport/tool error and on a
   * response without a `memories` array. The tool recalls from the token's own project.
   * Dry-run (no BOARD_URL) returns [].
   */
  async recallMemories(args: { query: string; objectiveId?: string; limit: number }): Promise<RecalledMemory[]> {
    if (!this.baseUrl) {
      logger.debug({ query: args.query }, '[dry-run] BoardClient.recallMemories — no BOARD_URL configured');
      return [];
    }
    const res = await this.callTool('recall', { query: args.query, objective_id: args.objectiveId, limit: args.limit });
    const memories = (res as { memories?: unknown } | null)?.memories;
    if (!Array.isArray(memories)) throw new Error('BoardClient recall response missing memories array');
    return memories as RecalledMemory[];
  }

  /**
   * Supersede a memory (history preserved) via `memorize` operation 'supersede'.
   * Returns 'conflict' when the board reports a version conflict; throws on any other error.
   */
  async supersedeMemory(args: { memoryId: string; expectedVersion: string; content: string; memoryType: string; tags?: string[]; importance?: number }): Promise<'ok' | 'conflict'> {
    if (!this.baseUrl) {
      logger.debug({ memoryId: args.memoryId }, '[dry-run] BoardClient.supersedeMemory — no BOARD_URL configured');
      return 'ok';
    }
    try {
      await this.callTool('memorize', {
        operation: 'supersede',
        memory_id: args.memoryId,
        expected_version: args.expectedVersion,
        content: args.content,
        memory_type: args.memoryType,
        tags: args.tags,
        ...(typeof args.importance === 'number' && Number.isFinite(args.importance) && args.importance >= 0 && args.importance <= 1
          ? { importance: args.importance } : {}),
      });
      return 'ok';
    } catch (err) {
      if (/version|conflict/i.test(err instanceof Error ? err.message : String(err))) return 'conflict';
      throw err;
    }
  }

  private async callTool(name: string, args: Record<string, unknown>, canRetry = true): Promise<unknown> {
    return (await this.resolveEra()) === 'modern'
      ? this.callToolModern(name, args)
      : this.callToolSessionful(name, args, canRetry);
  }

  /** 2026-07-28 era: one stateless request per call. A `-32022` answer drops this instance to the 2025 path once. */
  private async callToolModern(name: string, args: Record<string, unknown>): Promise<unknown> {
    const res = await this.post(
      {
        jsonrpc: '2.0',
        id: ++this.nextId,
        method: 'tools/call',
        params: { name, arguments: args, _meta: modernMeta() },
      },
      name,
      modernHeaders('tools/call', name),
    );
    const text = await res.text().catch(() => '');
    const msg = tryParseRpcBody(text, res.headers.get('content-type'));
    if (msg?.error?.code === UNSUPPORTED_PROTOCOL_VERSION) {
      logger.warn({ tool: name }, 'BoardClient: board rejected protocol 2026-07-28, falling back to the 2025 path');
      this.era = 'legacy';
      return this.callTool(name, args);
    }
    if (!res.ok) {
      logger.error({ tool: name, status: res.status }, 'BoardClient tool call returned HTTP error');
      throw new Error(`BoardClient tool=${name} HTTP ${res.status}: ${text}`);
    }
    return toolResult(name, msg ?? parseRpcBody(text, res.headers.get('content-type')));
  }

  /** 2025 era: lazily initialized session, re-initialized once when the board no longer knows it. */
  private async callToolSessionful(name: string, args: Record<string, unknown>, canRetry: boolean): Promise<unknown> {
    const sessionId = await this.ensureSession();
    const res = await this.post(
      { jsonrpc: '2.0', id: ++this.nextId, method: 'tools/call', params: { name, arguments: args } },
      name,
      { 'mcp-session-id': sessionId },
    );

    if (!res.ok) {
      if ((res.status === 404 || res.status === 400) && canRetry) {
        // Expired or unknown session — drop it and re-initialize once.
        if (this.sessionId === sessionId) this.sessionId = undefined;
        await res.text().catch(() => '');
        return this.callTool(name, args, false);
      }
      const text = await res.text().catch(() => '');
      logger.error({ tool: name, status: res.status }, 'BoardClient tool call returned HTTP error');
      throw new Error(`BoardClient tool=${name} HTTP ${res.status}: ${text}`);
    }

    return toolResult(name, parseRpcBody(await res.text(), res.headers.get('content-type')));
  }

  /** Era of this instance, probed once; concurrent callers share one in-flight probe. */
  private resolveEra(): Promise<Era> {
    if (this.era) return Promise.resolve(this.era);
    if (!this.eraPromise) {
      this.eraPromise = this.probeEra()
        .then((era) => (this.era ??= era))
        .finally(() => { this.eraPromise = undefined; });
    }
    return this.eraPromise;
  }

  /**
   * `server/discover` probe. Only a successful answer that offers 2026-07-28 selects the modern era.
   * Anything else a board can answer (`-32022`, another JSON-RPC error, a 2025 sessionful board refusing a
   * request without a session, any other 4xx) selects the 2025 path. A network failure, timeout, 5xx, 408
   * or 429 says nothing about the board's era: it throws and the next call probes again.
   */
  private async probeEra(): Promise<Era> {
    const res = await this.post(
      { jsonrpc: '2.0', id: ++this.nextId, method: 'server/discover', params: { _meta: modernMeta() } },
      'server/discover',
      modernHeaders('server/discover'),
    );
    const text = await res.text().catch(() => '');
    if (res.status >= 500 || res.status === 408 || res.status === 429) {
      logger.error({ tool: 'server/discover', status: res.status }, 'BoardClient era probe returned HTTP error');
      throw new Error(`BoardClient server/discover HTTP ${res.status}: ${text}`);
    }
    const result = res.ok ? tryParseRpcBody(text, res.headers.get('content-type'))?.result : undefined;
    const versions = isRecord(result) ? result.supportedVersions : undefined;
    const modern = Array.isArray(versions) && versions.includes(MODERN_PROTOCOL_VERSION);
    logger.debug({ era: modern ? 'modern' : 'legacy', status: res.status }, 'BoardClient board protocol era');
    return modern ? 'modern' : 'legacy';
  }

  /** Lazily initialize the MCP session; concurrent callers share one in-flight promise. */
  private ensureSession(): Promise<string> {
    if (this.sessionId) return Promise.resolve(this.sessionId);
    if (!this.initPromise) {
      this.initPromise = this.initialize().finally(() => { this.initPromise = undefined; });
    }
    return this.initPromise;
  }

  private async initialize(): Promise<string> {
    const res = await this.post(
      {
        jsonrpc: '2.0',
        id: ++this.nextId,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: CLIENT_INFO },
      },
      'initialize',
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.error({ tool: 'initialize', status: res.status }, 'BoardClient initialize returned HTTP error');
      throw new Error(`BoardClient initialize HTTP ${res.status}: ${text}`);
    }
    await res.text().catch(() => '');
    const sessionId = res.headers.get('mcp-session-id');
    if (!sessionId) throw new Error('BoardClient initialize response missing mcp-session-id');
    const ack = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'initialized', { 'mcp-session-id': sessionId });
    await ack.text().catch(() => '');
    if (!ack.ok) {
      logger.error({ tool: 'initialized', status: ack.status }, 'BoardClient initialized notification failed');
      throw new Error(`BoardClient initialized HTTP ${ack.status}`);
    }
    this.sessionId = sessionId;
    return sessionId;
  }

  private async post(body: unknown, tool: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
    const url = `${this.baseUrl}/mcp/carapa-board`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    Object.assign(headers, extraHeaders);
    try {
      return await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(BOARD_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      logger.error({ err, tool, url }, 'BoardClient fetch failed or timed out');
      throw err;
    }
  }
}

interface RpcMessage { result?: unknown; error?: { code?: number; message?: string } }

/** Like {@link parseRpcBody}, but null instead of throwing on a body that is not JSON-RPC (an HTTP error page). */
function tryParseRpcBody(text: string, contentType: string | null): RpcMessage | null {
  try {
    const msg = parseRpcBody(text, contentType);
    return isRecord(msg) ? msg : null;
  } catch {
    return null;
  }
}

/** Turn a `tools/call` JSON-RPC message into the tool's parsed JSON (or raw text); throws on a JSON-RPC or tool error. */
function toolResult(name: string, msg: RpcMessage): unknown {
  if (msg.error) {
    throw new Error(`BoardClient tool=${name} error: ${msg.error.message ?? JSON.stringify(msg.error)}`);
  }
  const result = (msg.result ?? {}) as { content?: Array<{ text?: string }>; isError?: boolean; resultType?: string };
  // 2026-07-28 results carry `resultType`; `input_required` asks the client for input, which the brain cannot give.
  if (result.resultType !== undefined && result.resultType !== 'complete') {
    throw new Error(`BoardClient tool=${name} returned resultType ${result.resultType}`);
  }
  const text = result.content?.[0]?.text ?? '';
  if (result.isError) throw new Error(`BoardClient tool=${name} failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Parse a JSON-RPC response delivered as plain JSON or as SSE `data:` lines. */
function parseRpcBody(text: string, contentType: string | null): RpcMessage {
  if (!contentType?.includes('text/event-stream')) {
    return JSON.parse(text);
  }
  let last: RpcMessage | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data);
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) last = parsed;
    } catch { /* ignore non-JSON data lines */ }
  }
  if (!last) throw new Error('BoardClient: no JSON-RPC message in SSE response');
  return last;
}

/** One memory as the board's `recall` tool returns it. */
export interface RecalledMemory {
  id: string; type: string; content: string; group: string; objective_id: string | null; updated: string; importance?: number;
}

export interface ReviewRound {
  timestamp?: string;
  commit?: string;
  summary: string;
  issues: string[];
}

/** Parse the board's `review_history` custom value (JSON string or array); missing/invalid gives []. */
export function parseReviewHistory(raw: unknown): ReviewRound[] {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  const rounds: ReviewRound[] = [];
  for (const r of value) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const issues = Array.isArray(o.issues)
      ? o.issues.flatMap((i) => {
          const text = typeof i === 'string' ? i : i && typeof i === 'object' ? (i as { text?: unknown }).text : undefined;
          return typeof text === 'string' ? [text] : [];
        })
      : [];
    rounds.push({
      ...(typeof o.timestamp === 'string' ? { timestamp: o.timestamp } : {}),
      ...(typeof o.commit === 'string' ? { commit: o.commit } : {}),
      summary: typeof o.summary === 'string' ? o.summary : '',
      issues,
    });
  }
  return rounds;
}
