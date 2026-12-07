import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { authMiddleware, eventsAuthMiddleware, webhookProjectOf, webhookRouteGuard } from './auth';
import type { EventHandler } from './event-handler';
import { isReady, type PriorityQueue } from './queue';
import type { Processor } from './processor';
import { loadState } from './processor';
import type { BrainEvent, EventType } from './types';
import { logger } from './logger';
import { initObjectiveFolder } from './init-objective';
import { clearPromptCache } from './prompt-loader';
import { readFile, access } from 'fs/promises';
import { join } from 'path';
import { config } from './config';
import { ensureDashboard, getObjectiveProjectId } from './dashboard-manager';
import { PROCESS_STARTED_AT } from './process-start';
import { readAppVersion } from './app-version';
import { handleMcpRequest } from './mcp/server';


// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const EVENT_TYPES: [EventType, ...EventType[]] = [
  'task_completed',
  'task_failed',
  'task_question',
  'agent_answer',
  'objective_message',
  'objective_created',
  'objective_updated',
  'objective_event',
  'agent_invoked',
  'webhook_received',
  'self_reminder',
  'shared_knowledge',
  'deploy_ready',
  'board_started',
  'box_started',
];

const eventSchema = z.object({
  type: z.enum(EVENT_TYPES),
  timestamp: z.string().datetime().optional(),
  payload: z.record(z.string(), z.unknown()),
});

const drainSchema = z.object({
  ttlMs: z.number().int().min(1_000).max(600_000).default(120_000),
});

/** Sender keys that select the target objective, the prompt or the agent runtime; a webhook sender may set none of them. */
const WEBHOOK_SENDER_FORBIDDEN_KEYS = [
  'context',
  'objective_id',
  'agent_cmd',
  'agent_model',
  'agent_executable',
  'agent_env',
  'reasoning_effort',
  'tier',
  'skip_eval',
];

/** Payload of a webhook-token event: sender control keys dropped, project forced to the token's. */
function stampWebhookPayload(payload: Record<string, unknown>, projectId: string): Record<string, unknown> {
  const stamped: Record<string, unknown> = { ...payload, project_id: projectId };
  for (const key of WEBHOOK_SENDER_FORBIDDEN_KEYS) delete stamped[key];
  return stamped;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createApi(
  eventHandler: EventHandler,
  queue: PriorityQueue,
  processor: Processor,
): Hono {
  const app = new Hono();

  // Webhook tokens are confined to POST /events before any route (public ones included) runs.
  app.use('*', webhookRouteGuard);

  // ── Health check (no auth) ─────────────────────────────────────────────
  app.get('/health', (c) => {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  // ── Version (no auth) ─────────────────────────────────────────────────
  app.get('/version', async (c) => {
    const appDir = process.env.BRAIN_APP_DIR || '/app';
    const version = await readAppVersion();
    const buildTime = await readFile(join(appDir, 'BUILD_TIME'), 'utf-8')
      .then((t) => t.trim() || null)
      .catch(() => null);
    return c.json({ commit: version, service: 'carapa-brain', buildTime, startedAt: PROCESS_STARTED_AT });
  });

  // ── Auth guard for remaining routes ───────────────────────────────────
  app.use('/events', eventsAuthMiddleware);
  app.use('/status', authMiddleware);
  app.use('/drain', authMiddleware);
  app.use('/init-objective', authMiddleware);
  app.use('/prompts/reload', authMiddleware);
  // MCP: bearer token only (no loopback exemption); webhook tokens are already refused by webhookRouteGuard.
  app.use('/mcp', authMiddleware);

  // ── MCP (read-only tools, stateless Streamable HTTP) ───────────────────
  app.post('/mcp', (c) => handleMcpRequest(c.req.raw));
  app.all('/mcp', (c) => c.json({ error: 'Method Not Allowed', message: 'Stateless MCP endpoint: POST only' }, 405, { Allow: 'POST' }));

  // ── Status ─────────────────────────────────────────────────────────────
  app.get('/status', (c) => {
    const persist = queue.getPersistHealth();
    const now = Date.now();
    return c.json({
      queue: {
        size: queue.size(),
        persistFailures: persist.consecutiveFailures,
        lastPersistError: persist.lastError,
        loadFailure: queue.getLoadFailure(),
        readyCount: queue.readyCount(now),
        items: queue.list().map((i) => ({
          id: i.id,
          objectiveId: i.objectiveId,
          projectId: i.projectId,
          priority: i.priority,
          enqueuedAt: i.enqueuedAt,
          attempts: i.attempts,
          notBefore: i.notBefore ?? null,
          ready: isReady(i, now),
          triggerType: i.triggerEvent.type,
          pendingEventCount: i.pendingEvents?.length ?? 1,
          interruptedCount: i.interruptedCount ?? 0,
        })),
      },
      processor: processor.getStatus(),
      timestamp: new Date().toISOString(),
    });
  });

  // ── Drain lease ────────────────────────────────────────────────────────
  app.post('/drain', async (c) => {
    let body: unknown = {};
    const raw = await c.req.text();
    if (raw.trim() !== '') {
      try {
        body = JSON.parse(raw);
      } catch {
        return c.json({ error: 'Bad Request', message: 'Invalid JSON body' }, 400);
      }
    }
    const parsed = drainSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Bad Request', message: 'Invalid drain schema', details: parsed.error.format() },
        400,
      );
    }
    processor.setDrain(parsed.data.ttlMs);
    const status = processor.getStatus();
    return c.json({
      draining: true,
      drainUntil: status.drainUntil,
      activeObjectiveIds: status.activeObjectiveIds,
      queueSize: queue.size(),
    });
  });

  app.delete('/drain', (c) => {
    processor.clearDrain();
    return c.json({ draining: false });
  });

  // ── Events ─────────────────────────────────────────────────────────────
  app.post('/events', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Bad Request', message: 'Invalid JSON body' }, 400);
    }

    const parsed = eventSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Bad Request', message: 'Invalid event schema', details: parsed.error.format() },
        400,
      );
    }

    // A webhook token is bound to one project and may only wake objectives of it.
    const webhookProject = webhookProjectOf(c);
    let payload = parsed.data.payload;
    if (webhookProject !== null) {
      if (parsed.data.type !== 'webhook_received') {
        return c.json({ error: 'Forbidden', message: 'Webhook tokens may only POST webhook_received' }, 403);
      }
      payload = stampWebhookPayload(payload, webhookProject);
    }

    const event: BrainEvent = {
      type: parsed.data.type,
      timestamp: parsed.data.timestamp ?? new Date().toISOString(),
      payload,
    };

    const handleStartedAt = performance.now();
    try {
      const result = await eventHandler.handle(event);
      // The /events ack must stay sub-second — all heavy work (curator, agent,
      // dashboard) runs later in the background processor loop, never here. A slow
      // handle() therefore means the single-threaded event loop was starved (e.g.
      // synchronous fs/JSON work during concurrent objective processing), which is
      // what makes a board-side publish time out at REQUEST_TIMEOUT_MS. Log it
      // loudly so the latency can be attributed to brain contention vs. network.
      const handleMs = Math.round(performance.now() - handleStartedAt);
      if (handleMs > 1000) {
        logger.warn(
          {
            type: event.type,
            project_id: event.payload?.['project_id'],
            objective_id: event.payload?.['objective_id'],
            handleMs,
            queue_size: queue.size(),
          },
          'Slow /events handle — event loop likely contended',
        );
      } else {
        logger.debug({ type: event.type, handleMs }, '/events handled');
      }
      if (event.type === 'webhook_received' && result && !('objective_id' in result) && !('targetObjectiveIds' in result)) {
        // Senders treat 2xx as delivered, so a webhook nobody subscribed to must not be acked.
        // The body never names objectives or counts: a webhook-token holder learns matched / not matched only.
        if (result.status === 'unmatched') {
          return c.json({
            error: 'Conflict',
            message: 'No active objective subscribes to this webhook',
            delivery: { status: 'unmatched' },
          }, 409);
        }
        if (result.status === 'failed') {
          return c.json({ error: 'Service Unavailable', delivery: { status: 'failed' } }, 503);
        }
        return c.json({
          ok: true,
          type: event.type,
          timestamp: event.timestamp,
          queue_size: queue.size(),
          delivery: { status: 'enqueued' },
        }, 202);
      }
      return c.json({
        ok: true,
        type: event.type,
        timestamp: event.timestamp,
        queue_size: queue.size(),
        ...(result && 'objective_id' in result ? { delivery: result } : {}),
      }, 202);
    } catch (err) {
      logger.error({ err, type: event.type }, 'Error handling event');
      return c.json({ error: 'Internal Server Error', message: 'Failed to handle event' }, 500);
    }
  });

  // ── Init objective folder ─────────────────────────────────────────────
  app.post('/init-objective', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Bad Request', message: 'Invalid JSON body' }, 400);
    }

    const schema = z.object({
      project_id: z.string().optional(),
      objective_id: z.string().min(1),
      objective: z.object({
        title: z.string(),
        id: z.string(),
        status: z.string(),
        progress: z.number(),
        description: z.string().optional(),
        deadline: z.string().nullable().optional(),
        metadata: z.record(z.string(), z.unknown()).nullable().optional(),
        agent_cmd: z.string().nullable().optional(),
        agent_model: z.string().nullable().optional(),
      }).optional(),
    });

    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: 'Bad Request', message: 'Invalid payload', details: parsed.error.format() },
        400,
      );
    }

    try {
      await initObjectiveFolder(parsed.data);
      return c.json({ ok: true, objective_id: parsed.data.objective_id }, 201);
    } catch (err) {
      logger.error({ err, objective_id: parsed.data.objective_id }, 'Failed to init objective folder');
      return c.json({ error: 'Internal Server Error', message: 'Failed to init objective folder' }, 500);
    }
  });

  // ── Prompt cache reload ────────────────────────────────────────────────
  app.post('/prompts/reload', (c) => {
    clearPromptCache();
    logger.info('Prompt cache cleared');
    return c.json({ ok: true });
  });

  // ── Dashboard port lookup ──────────────────────────────────────────────
  app.use('/dashboard-port/*', authMiddleware);
  app.get('/dashboard-port/:objectiveId', async (c) => {
    const { objectiveId } = c.req.param();
    const objectiveDir = join(config.GROUP_DIR, 'objectives', objectiveId);
    const appPath = join(objectiveDir, 'dashboard', 'app.ts');

    // Resolve projectId from state.json — also confirms the objective exists
    const projectId = await getObjectiveProjectId(objectiveId);
    if (projectId === null) {
      return c.json({ error: 'Not Found', message: 'Objective not found' }, 404);
    }

    // dashboard/app.ts must exist — if not, board falls back to static serving
    try {
      await access(appPath);
    } catch {
      return c.json({ error: 'Not Found', message: 'No dashboard app found for this objective' }, 404);
    }

    try {
      const port = await ensureDashboard(objectiveId, projectId);
      return c.json({ port, status: 'running' });
    } catch (err) {
      logger.error({ err, objectiveId }, 'Failed to start dashboard server');
      return c.json({ error: 'Internal Server Error', message: 'Failed to start dashboard server' }, 500);
    }
  });

  // ── Dashboard proxy ───────────────────────────────────────────────
  // The board cannot reach per-objective dashboard ports directly (they
  // are internal to this container). This route proxies dashboard
  // requests through the brain API.

  // Shared proxy helper used by both the bare-path and wildcard routes.
  const proxyDashboard = async (
    c: Context,
    subPath: string,
  ): Promise<Response> => {
    const { objectiveId } = c.req.param();

    const projectId = await getObjectiveProjectId(objectiveId);
    if (projectId === null) {
      return c.json({ error: 'Not Found', message: 'Objective not found' }, 404);
    }

    const objectiveDir = join(config.GROUP_DIR, 'objectives', objectiveId);
    const appPath = join(objectiveDir, 'dashboard', 'app.ts');
    try {
      await access(appPath);
    } catch {
      return c.json({ error: 'Not Found', message: 'No dashboard app' }, 404);
    }

    let port: number;
    try {
      port = await ensureDashboard(objectiveId, projectId);
    } catch (err) {
      logger.error({ err, objectiveId }, 'Failed to start dashboard server');
      return c.json({ error: 'Internal Server Error' }, 500);
    }

    const qs = c.req.url.includes('?') ? '?' + c.req.url.split('?').slice(1).join('?') : '';
    const targetUrl = `http://localhost:${port}/${subPath}${qs}`;

    try {
      // The dashboard app is agent-written code: never forward the board's brain bearer token or cookies.
      const upstreamHeaders = new Headers(c.req.raw.headers);
      upstreamHeaders.delete('authorization');
      upstreamHeaders.delete('cookie');
      const resp = await fetch(targetUrl, {
        method: c.req.method,
        headers: upstreamHeaders,
        body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
        signal: AbortSignal.timeout(10000),
      });

      // Forward response headers and body
      const headers = new Headers();
      resp.headers.forEach((v, k) => {
        if (k.toLowerCase() !== 'transfer-encoding') headers.set(k, v);
      });
      return new Response(resp.body, {
        status: resp.status,
        headers,
      });
    } catch (err) {
      logger.warn({ err, objectiveId, targetUrl }, 'Dashboard proxy to local app failed');
      return c.json({ error: 'Bad Gateway', message: 'Dashboard app unreachable' }, 502);
    }
  };

  // Handle bare /dashboard/:objectiveId and /dashboard/:objectiveId/ (no sub-path content).
  // Hono's wildcard `/*` requires at least one character after the slash, so these two
  // patterns must be registered separately to avoid 404s on the root dashboard URL.
  app.use('/dashboard/:objectiveId', authMiddleware);
  app.all('/dashboard/:objectiveId', async (c) => proxyDashboard(c, ''));

  app.use('/dashboard/:objectiveId/*', authMiddleware);
  app.all('/dashboard/:objectiveId/*', async (c) => {
    const { objectiveId } = c.req.param();
    // Extract the sub-path after /dashboard/:objectiveId/
    const prefix = `/dashboard/${objectiveId}/`;
    const subPath = c.req.path.slice(prefix.length).replace(/^index\.html$/, '');
    return proxyDashboard(c, subPath);
  });

  // ── Objective state sync ───────────────────────────────────────────────
  // Called by the board when rendering an objective page to ensure its DB
  // record reflects the brain's state.json (important for paused objectives
  // that never trigger a full assessment run).
  app.use('/projects/:projectId/objectives/:objectiveId/sync', authMiddleware);
  app.post('/projects/:projectId/objectives/:objectiveId/sync', async (c) => {
    const { projectId, objectiveId } = c.req.param();
    const objectiveFolder = join(config.GROUP_DIR, 'objectives', objectiveId);

    let state;
    try {
      state = await loadState(objectiveFolder, {
        id: '',
        objectiveId,
        projectId,
        priority: 0,
        enqueuedAt: new Date().toISOString(),
        attempts: 0,
        triggerEvent: { type: 'self_reminder', timestamp: new Date().toISOString(), payload: {} },
      });
    } catch (err) {
      logger.error({ err, objectiveId }, 'Failed to load state.json for sync');
      return c.json({ error: 'Internal Server Error', message: 'Failed to load objective state' }, 500);
    }

    // Fire-and-forget sync back to board
    processor.syncObjectiveToBoard(objectiveId, projectId, state).catch((err) => {
      logger.warn({ err, objectiveId }, 'Board sync failed during state sync endpoint');
    });

    return c.json({ ok: true, progress: state.progress, status: state.status });
  });

  return app;
}
