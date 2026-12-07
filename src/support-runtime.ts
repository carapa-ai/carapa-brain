import { config } from './config';
import { isRecord } from './guards';
import type { LLMEndpointConfig } from './llm-client.js';
import { logger } from './logger';
import { RUNTIME_TIERS, type RuntimeTier } from './triggers';

type SupportRole = 'curator' | 'reflector';
export type ModelPricingConfig = {
  version: 1;
  currency: string;
  models: Record<string, {
    aliases?: string[];
    input: number;
    cachedInput: number;
    cacheWrite?: number;
    output: number;
  }>;
};
type BoardRuntime = {
  baseUrl: string;
  model: string;
  wireApi: 'chat_completions' | 'responses';
  reasoningEffort: LLMEndpointConfig['reasoningEffort'] | null;
  maxTokens: number | null;
};
type BoardRuntimes = Record<SupportRole, BoardRuntime>;

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { expiresAt: number; runtimes: BoardRuntimes }>();

/** GET a board REST path with the agent token; 500ms race on top of a 2s abort. */
async function boardGet(path: string, what: string): Promise<Response> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`Board ${what} lookup timed out`)), 500);
  });
  try {
    return await Promise.race([
      fetch(`${config.BOARD_URL}${path}`, {
        headers: { Authorization: `Bearer ${config.CARAPA_BOARD_API_TOKEN}` },
        signal: AbortSignal.timeout(2_000),
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Warn once at startup when board-backed features cannot authenticate. */
export function warnIfBoardTokenMissing(): boolean {
  if (!config.BOARD_URL || config.CARAPA_BOARD_API_TOKEN) return false;
  logger.warn(
    { boardUrl: config.BOARD_URL },
    'BOARD_URL is set but no board token resolved (CARAPA_BOARD_API_TOKEN or BOARD_TOKEN) — disabled: board support runtimes (curator/reflector steps fail, objective agent uses env fallback), curator board task counts and memory recall',
  );
  return true;
}

export function projectIdFromObjectiveFolder(objectiveFolder?: string): string | null {
  return objectiveFolder?.match(/\/group\/([^/]+)\/objectives\//)?.[1] ?? null;
}

export function mergeBoardRuntime(
  runtime: BoardRuntime,
  fallbackMaxTokens: number,
): LLMEndpointConfig {
  return {
    baseUrl: runtime.baseUrl,
    model: runtime.model,
    wireApi: runtime.wireApi,
    reasoningEffort: runtime.reasoningEffort ?? undefined,
    // The Board/operator budget is authoritative; the env default applies
    // only when the Board leaves it unset.
    maxTokens: runtime.maxTokens ?? fallbackMaxTokens,
  };
}

/** Fetch (or reuse cached) Board runtimes for a project; throws when Board cannot answer. */
async function loadBoardRuntimes(project: string): Promise<BoardRuntimes> {
  const cached = cache.get(project);
  if (cached && cached.expiresAt > Date.now()) return cached.runtimes;

  const res = await boardGet(`/api/projects/${encodeURIComponent(project)}/support-runtimes`, 'support-runtime');
  if (!res.ok) throw new Error(`Board returned HTTP ${res.status}`);
  const runtimes = await res.json() as BoardRuntimes;
  if (!runtimes.curator?.baseUrl || !runtimes.curator?.model
    || !runtimes.reflector?.baseUrl || !runtimes.reflector?.model) {
    throw new Error('Board returned incomplete support runtimes');
  }
  cache.set(project, { expiresAt: Date.now() + CACHE_TTL_MS, runtimes });
  return runtimes;
}

/**
 * The curator/reflector model comes only from Board (board_agents.jsonc
 * `defaults.curator`/`defaults.reflector`, else `defaults.chat`). There is no
 * Brain-side model fallback: when Board cannot answer, this throws and the
 * step fails visibly instead of spending another provider's quota.
 */
export async function resolveSupportLLMConfig(
  role: SupportRole,
  projectId?: string | null,
): Promise<LLMEndpointConfig> {
  const fallbackMaxTokens = role === 'curator'
    ? config.CURATOR_LLM_MAX_TOKENS
    : config.REFLECTION_LLM_MAX_TOKENS;
  const project = projectId || config.MEMORY_PROJECT;
  if (!config.BOARD_URL || !config.CARAPA_BOARD_API_TOKEN || !project) {
    const missing = !config.BOARD_URL ? 'BOARD_URL' : !config.CARAPA_BOARD_API_TOKEN ? 'Board token' : 'project id';
    throw new Error(`No ${role} runtime: ${missing} not set, so Board's model settings cannot be read`);
  }
  try {
    return mergeBoardRuntime((await loadBoardRuntimes(project))[role], fallbackMaxTokens);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`No ${role} runtime: Board lookup for project ${project} failed: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Runtime tiers (board `runtime-tiers` endpoint)
// ---------------------------------------------------------------------------

/** One complete launch contract as the board serializes it (harness, model, reasoning, env). */
export type RuntimeContract = {
  /** `agent_cmd` reference, e.g. "codex:gpt-6.1-sol". */
  agentCmd: string;
  /** Executable of the harness (`agent_executable`); null = derive from the reference. */
  agentExecutable: string | null;
  model: string;
  reasoningEffort: string | null;
  agentEnv: Record<string, string>;
  fallbackModel: string | null;
  fallbackReasoningEffort: string | null;
};

export type ObjectiveRuntimeTiers = {
  effective: RuntimeContract | null;
  tiers: Partial<Record<RuntimeTier, RuntimeContract>>;
  /** Board-reported reason per tier that could not be resolved. */
  unavailableTiers: Partial<Record<RuntimeTier, string>>;
  pricing: ModelPricingConfig | null;
};

export type RuntimeTiersLookup = {
  data: ObjectiveRuntimeTiers | null;
  /** Why `data` is null (endpoint missing, board down, not configured). */
  reason: string | null;
};

/** The board refused the objective's runtime (HTTP 403, privacy mode): the run must not launch. */
export class RuntimeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeRefusedError';
  }
}

export function isRuntimeTier(value: unknown): value is RuntimeTier {
  return typeof value === 'string' && (RUNTIME_TIERS as readonly string[]).includes(value);
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/** Parse one contract; null when it lacks a harness reference or model (never launch half a contract). */
function parseRuntimeContract(raw: unknown): RuntimeContract | null {
  if (!isRecord(raw)) return null;
  const agentCmd = nonEmptyString(raw['agent_cmd']);
  const model = nonEmptyString(raw['agent_model']);
  if (!agentCmd || !model) return null;
  return {
    agentCmd,
    agentExecutable: nonEmptyString(raw['agent_executable']),
    model,
    reasoningEffort: nonEmptyString(raw['reasoning_effort']),
    agentEnv: stringEnv(raw['agent_env']) ?? {},
    fallbackModel: nonEmptyString(raw['fallback_model']),
    fallbackReasoningEffort: nonEmptyString(raw['fallback_reasoning_effort']),
  };
}

function parseRuntimeTiers(raw: unknown): ObjectiveRuntimeTiers {
  if (!isRecord(raw)) throw new Error('board returned JSON that is not a runtime-tiers object');
  const body = raw;
  const tiers: ObjectiveRuntimeTiers['tiers'] = {};
  const unavailableTiers: ObjectiveRuntimeTiers['unavailableTiers'] = {};
  const rawTiers = isRecord(body['tiers']) ? body['tiers'] : {};
  for (const tier of RUNTIME_TIERS) {
    const contract = parseRuntimeContract(rawTiers[tier]);
    if (contract) tiers[tier] = contract;
  }
  if (Array.isArray(body['unavailableTiers'])) {
    for (const entry of body['unavailableTiers']) {
      if (isRecord(entry) && isRuntimeTier(entry['tier'])) {
        unavailableTiers[entry['tier']] = nonEmptyString(entry['reason']) ?? 'no reason given';
      }
    }
  }
  const pricing = isRecord(body['pricing']) && isRecord(body['pricing']['models'])
    ? body['pricing'] as unknown as ModelPricingConfig
    : null;
  return { effective: parseRuntimeContract(body['effective']), tiers, unavailableTiers, pricing };
}

const tiersCache = new Map<string, { expiresAt: number; lookup: RuntimeTiersLookup }>();

/** Drop cached runtime-tier lookups (tests). */
export function clearRuntimeTiersCache(): void {
  tiersCache.clear();
}

/**
 * Fetch the objective's effective runtime and per-tier contracts from the board.
 * Any non-403 error (404, 5xx, network error, timeout) yields `data: null` with a
 * reason so the caller continues with payload > state > env config; HTTP 403
 * (privacy mode) throws RuntimeRefusedError so the run fails closed. Results, including failures, are
 * cached per project+objective for CACHE_TTL_MS; refusals are not cached.
 */
export async function resolveObjectiveRuntimeTiers(
  projectId: string | null | undefined,
  objectiveId: string,
  /** The run asked for a tier: its unavailable-tier warning already carries the failure, so the lookup stays quiet. */
  opts: { tierRequested?: boolean } = {},
): Promise<RuntimeTiersLookup> {
  const project = projectId || config.MEMORY_PROJECT;
  if (!config.BOARD_URL || !config.CARAPA_BOARD_API_TOKEN || !project) {
    return { data: null, reason: 'board runtime lookup is not configured' };
  }
  const key = `${project}::${objectiveId}`;
  const cached = tiersCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.lookup;

  let lookup: RuntimeTiersLookup;
  try {
    const res = await boardGet(
      `/api/projects/${encodeURIComponent(project)}/objectives/${encodeURIComponent(objectiveId)}/runtime-tiers`,
      'runtime-tiers',
    );
    if (res.status === 403) {
      throw new RuntimeRefusedError(await refusalText(res));
    }
    if (!res.ok) throw new Error(`Board returned HTTP ${res.status}`);
    lookup = { data: parseRuntimeTiers(await readJsonBody(res)), reason: null };
  } catch (err) {
    if (err instanceof RuntimeRefusedError) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    if (!opts.tierRequested) {
      logger.warn({ err, project, objectiveId }, 'Could not resolve runtime tiers from Board — using the payload/state/env runtime chain');
    }
    lookup = { data: null, reason };
  }
  tiersCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, lookup });
  return lookup;
}

/** Parse a 2xx body as JSON; a non-JSON body (e.g. the board's SPA index.html) is reported by content-type, not as a raw parse error. */
async function readJsonBody(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const contentType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'unknown';
    throw new Error(`board returned non-JSON (content-type ${contentType})`);
  }
}

/** The board's own error text for a 403, falling back to a generic message. */
async function refusalText(res: Response): Promise<string> {
  const fallback = 'Board refused the objective runtime (HTTP 403)';
  try {
    const text = (await res.text()).trim();
    if (!text) return fallback;
    try {
      const body = JSON.parse(text) as unknown;
      if (isRecord(body)) return nonEmptyString(body['error']) ?? nonEmptyString(body['message']) ?? text;
    } catch { /* plain-text body */ }
    return text;
  } catch {
    return fallback;
  }
}

export type RuntimeSource = 'tier' | 'payload' | 'state' | 'objective-effective' | 'config';

export type AgentLaunchRuntime = {
  source: RuntimeSource;
  /** Tier whose contract was applied; null when the run fell back to another layer. */
  tier: RuntimeTier | null;
  /** Tier the trigger asked for (as received), even when it was unavailable and a fallback layer won. */
  requestedTier: string | null;
  /** Harness executable passed to the runner. */
  agentCmd: string;
  model: string;
  reasoningEffort: string | undefined;
  env: Record<string, string> | undefined;
  fallbackModel: string | null;
  fallbackReasoningEffort: string | null;
  pricing: ModelPricingConfig | null;
};

function executableOf(reference: string): string {
  const colon = reference.indexOf(':');
  return colon >= 0 ? reference.slice(0, colon) : reference;
}

function stringEnv(raw: unknown): Record<string, string> | undefined {
  return isRecord(raw)
    ? Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : undefined;
}

type FallbackLayer = {
  source: RuntimeSource;
  cmd: string | null;
  model: string | null;
  executable: string | null;
  reasoningEffort: string | undefined;
  env: Record<string, string> | undefined;
  fallbackModel: string | null;
  fallbackReasoningEffort: string | null;
};

/**
 * Fallback for a run whose requested tier is unavailable: keeps the
 * payload > state > effective > config precedence, but takes the
 * harness AND everything tied to it (model, reasoning, env, fallback model)
 * from the single highest layer that names a harness. A model from a lower
 * layer is never paired with that harness; a layer that only names a model
 * (no harness) cannot be validated and is skipped.
 */
function resolveSingleLayerFallback(input: {
  payload: Record<string, unknown>;
  state: { agentCmd?: string; agentModel?: string };
  effective: RuntimeContract | null;
  pricing: ModelPricingConfig | null;
  requested: string | null;
}): AgentLaunchRuntime {
  const { payload, state, effective } = input;
  const none = { executable: null, reasoningEffort: undefined, env: undefined, fallbackModel: null, fallbackReasoningEffort: null };
  const eventReasoning = payload['reasoning_effort'];
  const layers: FallbackLayer[] = [
    {
      ...none,
      source: 'payload',
      cmd: nonEmptyString(payload['agent_cmd']),
      model: nonEmptyString(payload['agent_model']),
      executable: nonEmptyString(payload['agent_executable']),
      reasoningEffort: typeof eventReasoning === 'string' && eventReasoning.length > 0 ? eventReasoning : undefined,
      env: stringEnv(payload['agent_env']),
    },
    { ...none, source: 'state', cmd: nonEmptyString(state.agentCmd), model: nonEmptyString(state.agentModel) },
    ...(effective
      ? [{
          source: 'objective-effective' as const,
          cmd: effective.agentCmd,
          model: effective.model,
          executable: effective.agentExecutable,
          reasoningEffort: effective.reasoningEffort ?? undefined,
          env: Object.keys(effective.agentEnv).length ? effective.agentEnv : undefined,
          fallbackModel: effective.fallbackModel,
          fallbackReasoningEffort: effective.fallbackReasoningEffort,
        }]
      : []),
    { ...none, source: 'config', cmd: nonEmptyString(config.AGENT_CMD), model: nonEmptyString(config.AGENT_MODEL) },
  ];
  // config.AGENT_CMD always names a harness, so a layer is found.
  const layer = layers.find((l) => l.cmd) ?? layers[layers.length - 1]!;
  const reference = layer.cmd ?? config.AGENT_CMD;
  return {
    source: layer.source,
    tier: null,
    requestedTier: input.requested,
    agentCmd: layer.executable || executableOf(reference),
    model: layer.model ?? '',
    reasoningEffort: layer.reasoningEffort,
    env: layer.env,
    fallbackModel: layer.fallbackModel,
    fallbackReasoningEffort: layer.fallbackReasoningEffort,
    pricing: input.pricing,
  };
}

/**
 * Resolve the launch contract for a run. Precedence:
 *  (a) payload `tier` present in the board response -> that contract wholesale;
 *  (b) payload `agent_*`, then `state.json` agentCmd/agentModel;
 *  (c) the board's `effective` contract;
 *  (d) env config (`AGENT_CMD`/`AGENT_MODEL`).
 * A requested tier that cannot be resolved is logged once and never mixes in a
 * model from another contract: the run continues with (b)-(d).
 */
export function resolveAgentLaunchRuntime(input: {
  payload: Record<string, unknown>;
  state: { agentCmd?: string; agentModel?: string };
  tiers: RuntimeTiersLookup;
  context: { objectiveId: string; runId: string };
}): AgentLaunchRuntime {
  const { payload, state, tiers } = input;
  const { data } = tiers;
  const requestedTier = payload['tier'];

  let tierUnavailable = false;
  if (requestedTier !== undefined && requestedTier !== null) {
    const contract = isRuntimeTier(requestedTier) ? data?.tiers[requestedTier] : undefined;
    if (isRuntimeTier(requestedTier) && contract) {
      return {
        source: 'tier',
        tier: requestedTier,
        requestedTier,
        agentCmd: contract.agentExecutable ?? executableOf(contract.agentCmd),
        model: contract.model,
        reasoningEffort: contract.reasoningEffort ?? undefined,
        env: Object.keys(contract.agentEnv).length ? contract.agentEnv : undefined,
        fallbackModel: contract.fallbackModel,
        fallbackReasoningEffort: contract.fallbackReasoningEffort,
        pricing: data?.pricing ?? null,
      };
    }
    const reason = !isRuntimeTier(requestedTier)
      ? 'unknown tier'
      : data?.unavailableTiers[requestedTier]
        ?? (data ? 'tier not offered by the board' : tiers.reason ?? 'runtime-tiers unavailable');
    logger.warn(
      { ...input.context, tier: requestedTier, reason },
      'Requested runtime tier unavailable — continuing with the payload/state/effective/env runtime chain',
    );
    tierUnavailable = true;
  }

  const effective = data?.effective ?? null;
  const pricing = data?.pricing ?? null;

  const requested = typeof requestedTier === 'string' ? requestedTier : null;
  if (tierUnavailable) {
    return resolveSingleLayerFallback({ payload, state, effective, pricing, requested });
  }

  const payloadCmd = nonEmptyString(payload['agent_cmd']);
  const payloadModel = nonEmptyString(payload['agent_model']);
  const reference = payloadCmd || state.agentCmd || effective?.agentCmd || config.AGENT_CMD;
  // The winning layer is the highest-precedence one that overrides the command OR the model.
  const source: RuntimeSource = payloadCmd || payloadModel ? 'payload'
    : state.agentCmd || state.agentModel ? 'state'
    : effective?.agentCmd || effective?.model ? 'objective-effective'
    : 'config';
  // Executable and env of the effective contract belong with its own reference only.
  const fromEffective = !payloadCmd && !state.agentCmd && !!effective?.agentCmd;
  const agentCmd = nonEmptyString(payload['agent_executable'])
    || (fromEffective ? effective.agentExecutable : null)
    || executableOf(reference);
  const model = payloadModel || state.agentModel || effective?.model || config.AGENT_MODEL;

  // Board serializes reasoning as an already provider-mapped non-empty string,
  // null, or omits it. Null intentionally suppresses a project default;
  // malformed values retain the compatibility fallback.
  const eventReasoning = payload['reasoning_effort'];
  const reasoningEffort = Object.prototype.hasOwnProperty.call(payload, 'reasoning_effort')
    ? typeof eventReasoning === 'string' && eventReasoning.length > 0
      ? eventReasoning
      : eventReasoning === null
        ? undefined
        : effective?.reasoningEffort ?? undefined
    : effective?.reasoningEffort ?? undefined;

  const payloadEnv = stringEnv(payload['agent_env']);
  const env = payloadEnv ?? (fromEffective && Object.keys(effective.agentEnv).length ? effective.agentEnv : undefined);

  return {
    source,
    tier: null,
    requestedTier: requested,
    agentCmd,
    model,
    reasoningEffort,
    env,
    fallbackModel: effective?.fallbackModel ?? null,
    fallbackReasoningEffort: effective?.fallbackReasoningEffort ?? null,
    pricing,
  };
}
