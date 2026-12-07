import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { logger } from './logger';
import { applyBoardRelayDefault, applyBoardTokenAlias, config } from './config.js';
import {
  mergeBoardRuntime,
  projectIdFromObjectiveFolder,
  resolveSupportLLMConfig,
  warnIfBoardTokenMissing,
  RuntimeRefusedError,
  clearRuntimeTiersCache,
  resolveAgentLaunchRuntime,
  resolveObjectiveRuntimeTiers,
} from './support-runtime.js';

describe('support runtime resolution', () => {
  it('maps the resolved Board runtime while using the Board limit as authoritative', () => {
    expect(mergeBoardRuntime({
      baseUrl: 'http://llama-proxy:11434/v1',
      model: 'gemma4-12B-256k',
      wireApi: 'chat_completions',
      reasoningEffort: null,
      maxTokens: 32768,
    }, 512)).toEqual({
      baseUrl: 'http://llama-proxy:11434/v1',
      model: 'gemma4-12B-256k',
      wireApi: 'chat_completions',
      reasoningEffort: undefined,
      maxTokens: 32768,
    });
  });

  it('falls back to the env budget when the Board leaves maxTokens null', () => {
    const runtime = {
      baseUrl: 'http://llama-proxy:8881/v1',
      model: 'default',
      wireApi: 'responses' as const,
      reasoningEffort: null,
    };
    expect(mergeBoardRuntime({ ...runtime, maxTokens: null }, 4096).maxTokens).toBe(4096);
    expect(mergeBoardRuntime({ ...runtime, maxTokens: 8000 }, 4096).maxTokens).toBe(8000);
  });

  it('fails instead of using a non-Board model when the Board lookup fails', async () => {
    const mutableConfig = config as unknown as Record<string, unknown>;
    const originalBoardUrl = config.BOARD_URL;
    const originalBoardToken = config.CARAPA_BOARD_API_TOKEN;
    const originalFetch = globalThis.fetch;
    mutableConfig.BOARD_URL = 'http://board.test';
    mutableConfig.CARAPA_BOARD_API_TOKEN = 'test-token';
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch;

    try {
      await expect(resolveSupportLLMConfig('reflector', 'board-down-project'))
        .rejects.toThrow('No reflector runtime: Board lookup for project board-down-project failed: Board returned HTTP 503');
      mutableConfig.CARAPA_BOARD_API_TOKEN = '';
      await expect(resolveSupportLLMConfig('curator', 'board-down-project'))
        .rejects.toThrow('No curator runtime: Board token not set');
    } finally {
      mutableConfig.BOARD_URL = originalBoardUrl;
      mutableConfig.CARAPA_BOARD_API_TOKEN = originalBoardToken;
      globalThis.fetch = originalFetch;
    }
  });

  it('extracts the project from an objective folder', () => {
    expect(projectIdFromObjectiveFolder(
      '/workspace/group/acme/objectives/obj-123',
    )).toBe('acme');
  });
});

describe('applyBoardRelayDefault', () => {
  const RELAY = 'http://api-relay:8080/board-api';
  const relayEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ANTHROPIC_BASE_URL: 'http://api-relay:8080/anthropic', ...extra });

  it('defaults BOARD_URL and a placeholder token in a relay sandbox, then the alias copies it', () => {
    const env = relayEnv();
    expect(applyBoardRelayDefault(env)).toBe(true);
    expect(env.BOARD_URL).toBe(RELAY);
    expect(env.BOARD_TOKEN).toBe('relay-injected');
    applyBoardTokenAlias(env);
    expect(env.CARAPA_BOARD_API_TOKEN).toBe('relay-injected');
  });

  it('keeps an explicit BOARD_URL', () => {
    const env = relayEnv({ BOARD_URL: 'http://localhost:3000' });
    expect(applyBoardRelayDefault(env)).toBe(false);
    expect(env.BOARD_URL).toBe('http://localhost:3000');
    expect(env.BOARD_TOKEN).toBeUndefined();
  });

  it('gives an explicit relay BOARD_URL the placeholder token', () => {
    const env: NodeJS.ProcessEnv = { BOARD_URL: RELAY };
    expect(applyBoardRelayDefault(env)).toBe(false);
    expect(env.BOARD_TOKEN).toBe('relay-injected');
  });

  it('gives non-relay environments no default', () => {
    for (const env of [
      {},
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      { ANTHROPIC_BASE_URL: 'http://api-relay.example:8080/anthropic' },
      { OPENAI_BASE_URL: 'http://api-relay:8081/codex' },
    ] as NodeJS.ProcessEnv[]) {
      expect(applyBoardRelayDefault(env)).toBe(false);
      expect(env.BOARD_URL).toBeUndefined();
      expect(env.BOARD_TOKEN).toBeUndefined();
    }
  });

  it('treats empty and whitespace BOARD_URL as unset', () => {
    for (const blank of ['', '  ']) {
      const env = relayEnv({ BOARD_URL: blank });
      expect(applyBoardRelayDefault(env)).toBe(true);
      expect(env.BOARD_URL).toBe(RELAY);
    }
  });

  it('never replaces an existing token', () => {
    const a = relayEnv({ BOARD_TOKEN: 'real' });
    applyBoardRelayDefault(a);
    expect(a.BOARD_TOKEN).toBe('real');
    const b = relayEnv({ CARAPA_BOARD_API_TOKEN: 'explicit' });
    applyBoardRelayDefault(b);
    expect(b.CARAPA_BOARD_API_TOKEN).toBe('explicit');
    expect(b.BOARD_TOKEN).toBeUndefined();
  });

  it('BOARD_RELAY_DEFAULT=off disables everything', () => {
    const env = relayEnv({ BOARD_RELAY_DEFAULT: 'off' });
    expect(applyBoardRelayDefault(env)).toBe(false);
    expect(env.BOARD_URL).toBeUndefined();
    expect(env.BOARD_TOKEN).toBeUndefined();
  });

  it('accepts OPENAI_BASE_URL alone as the relay signal', () => {
    const env: NodeJS.ProcessEnv = { OPENAI_BASE_URL: 'http://api-relay:8080/codex' };
    expect(applyBoardRelayDefault(env)).toBe(true);
    expect(env.BOARD_URL).toBe(RELAY);
  });
});

describe('BOARD_TOKEN alias', () => {
  it('falls back to BOARD_TOKEN only when no explicit token exists', () => {
    const only: NodeJS.ProcessEnv = { BOARD_TOKEN: 'relay' };
    applyBoardTokenAlias(only);
    expect(only.CARAPA_BOARD_API_TOKEN).toBe('relay');
    const both: NodeJS.ProcessEnv = { CARAPA_BOARD_API_TOKEN: 'explicit', BOARD_TOKEN: 'relay' };
    applyBoardTokenAlias(both);
    expect(both.CARAPA_BOARD_API_TOKEN).toBe('explicit');
  });

  it('resolves the board runtime using the aliased token', async () => {
    const mutableConfig = config as unknown as Record<string, unknown>;
    const orig = { url: config.BOARD_URL, token: config.CARAPA_BOARD_API_TOKEN };
    const originalFetch = globalThis.fetch;
    const env: NodeJS.ProcessEnv = { BOARD_TOKEN: 'relay-token' };
    applyBoardTokenAlias(env);
    mutableConfig.BOARD_URL = 'http://board.test';
    mutableConfig.CARAPA_BOARD_API_TOKEN = env.CARAPA_BOARD_API_TOKEN;
    let auth = '';
    let url = '';
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      url = String(u);
      auth = new Headers(init?.headers).get('Authorization') ?? '';
      return new Response(JSON.stringify({
        curator: { baseUrl: 'http://llama.test/v1', model: 'default', wireApi: 'responses', reasoningEffort: null, maxTokens: null },
        reflector: { baseUrl: 'http://llama.test/v1', model: 'default', wireApi: 'responses', reasoningEffort: null, maxTokens: null },
      }));
    }) as unknown as typeof fetch;
    try {
      const llm = await resolveSupportLLMConfig('curator', 'alias-project');
      expect(llm.baseUrl).toBe('http://llama.test/v1');
      expect(llm.model).toBe('default');
      expect(url).toBe('http://board.test/api/projects/alias-project/support-runtimes');
      expect(auth).toBe('Bearer relay-token');
    } finally {
      globalThis.fetch = originalFetch;
      mutableConfig.BOARD_URL = orig.url;
      mutableConfig.CARAPA_BOARD_API_TOKEN = orig.token;
    }
  });

  it('warns exactly when BOARD_URL is set and no token resolved', () => {
    const mutableConfig = config as unknown as Record<string, unknown>;
    const orig = { url: config.BOARD_URL, token: config.CARAPA_BOARD_API_TOKEN };
    try {
      mutableConfig.BOARD_URL = 'http://board.test';
      mutableConfig.CARAPA_BOARD_API_TOKEN = '';
      expect(warnIfBoardTokenMissing()).toBe(true);
      mutableConfig.CARAPA_BOARD_API_TOKEN = 'tok';
      expect(warnIfBoardTokenMissing()).toBe(false);
      mutableConfig.BOARD_URL = undefined;
      mutableConfig.CARAPA_BOARD_API_TOKEN = '';
      expect(warnIfBoardTokenMissing()).toBe(false);
    } finally {
      mutableConfig.BOARD_URL = orig.url;
      mutableConfig.CARAPA_BOARD_API_TOKEN = orig.token;
    }
  });
});

describe('runtime tiers', () => {
  const mutableConfig = config as unknown as Record<string, unknown>;
  const orig = { url: config.BOARD_URL, token: config.CARAPA_BOARD_API_TOKEN };
  const originalFetch = globalThis.fetch;
  const contract = (cmd: string, model: string, extra: Record<string, unknown> = {}) => ({
    agent_cmd: cmd,
    agent_model: model,
    agent_executable: cmd.split(':')[0],
    agent_session_key: `${cmd.split(':')[0]}@relay`,
    runtime_selection: { harnessId: cmd.split(':')[0], modelId: model, reasoning: 'high' },
    reasoning_effort: 'xhigh',
    agent_env: { RELAY: '1', DROPPED: 3 },
    fallback_model: null,
    fallback_reasoning_effort: null,
    ...extra,
  });
  const body = {
    effective: contract('codex:gpt-6.1-sol', 'gpt-6.1-sol'),
    tiers: { fast: contract('opencode:small', 'small', { reasoning_effort: null }), balanced: {} },
    unavailableTiers: [{ tier: 'frontier', reason: 'no frontier model enabled' }],
    pricing: { version: 1, currency: 'USD', models: { small: { input: 1, cachedInput: 0.1, output: 2 } } },
  };
  let calls: Array<{ url: string; auth: string }>;

  const stubFetch = (respond: () => Response) => {
    globalThis.fetch = (async (u: string, init?: RequestInit) => {
      calls.push({ url: String(u), auth: new Headers(init?.headers).get('Authorization') ?? '' });
      return respond();
    }) as unknown as typeof fetch;
  };

  beforeEach(() => {
    calls = [];
    clearRuntimeTiersCache();
    mutableConfig.BOARD_URL = 'http://board.test';
    mutableConfig.CARAPA_BOARD_API_TOKEN = 'tok';
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    mutableConfig.BOARD_URL = orig.url;
    mutableConfig.CARAPA_BOARD_API_TOKEN = orig.token;
    clearRuntimeTiersCache();
  });

  const lookup = async () => {
    const result = await resolveObjectiveRuntimeTiers('proj', 'obj');
    return { result, data: result.data! };
  };
  const launch = (
    payload: Record<string, unknown>,
    tiers: Awaited<ReturnType<typeof resolveObjectiveRuntimeTiers>>,
    state: { agentCmd?: string; agentModel?: string } = {},
  ) => resolveAgentLaunchRuntime({ payload, state, tiers, context: { objectiveId: 'obj', runId: 'r' } });

  it('fetches and caches the per-objective contracts with the agent token', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const { data } = await lookup();
    await resolveObjectiveRuntimeTiers('proj', 'obj');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: 'http://board.test/api/projects/proj/objectives/obj/runtime-tiers',
      auth: 'Bearer tok',
    });
    expect(data.tiers.fast?.model).toBe('small');
    // An empty tier object is incomplete: treated as absent, never half-launched.
    expect(data.tiers.balanced).toBeUndefined();
    expect(data.unavailableTiers.frontier).toBe('no frontier model enabled');
    expect(data.effective?.agentEnv).toEqual({ RELAY: '1' });
    expect(data.pricing?.models['small']?.output).toBe(2);
  });

  it('reports a 200 HTML body as non-JSON and falls back', async () => {
    stubFetch(() => new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    const result = await resolveObjectiveRuntimeTiers('proj', 'obj', { tierRequested: true });
    expect(result).toEqual({ data: null, reason: 'board returned non-JSON (content-type text/html)' });
  });

  it('uses the tier contract wholesale, ignoring payload and state', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const runtime = launch(
      { tier: 'fast', agent_cmd: 'claude', agent_model: 'claude-opus-4-5', agent_env: { X: 'y' }, reasoning_effort: 'low' },
      await resolveObjectiveRuntimeTiers('proj', 'obj'),
      { agentCmd: 'claude', agentModel: 'claude-sonnet' },
    );
    expect(runtime).toMatchObject({
      source: 'tier',
      tier: 'fast',
      agentCmd: 'opencode',
      model: 'small',
      reasoningEffort: undefined,
      env: { RELAY: '1' },
      fallbackModel: null,
    });
    expect(runtime.pricing?.models['small']).toBeDefined();
  });

  it('keeps payload > state > effective > config when no tier is requested', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const tiers = await resolveObjectiveRuntimeTiers('proj', 'obj');
    expect(launch({ agent_cmd: 'claude', agent_model: 'm' }, tiers)).toMatchObject({ source: 'payload', agentCmd: 'claude', model: 'm' });
    expect(launch({}, tiers, { agentCmd: 'gemini' })).toMatchObject({ source: 'state', agentCmd: 'gemini', model: 'gpt-6.1-sol' });
    expect(launch({}, tiers)).toMatchObject({
      source: 'objective-effective',
      agentCmd: 'codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'xhigh',
      env: { RELAY: '1' },
    });
    const none = { data: null, reason: 'x' };
    expect(launch({}, none)).toMatchObject({ source: 'config', agentCmd: config.AGENT_CMD, model: config.AGENT_MODEL });
  });

  it('reports a model-only override as the winning layer', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const tiers = await resolveObjectiveRuntimeTiers('proj', 'obj');
    // Command from the effective contract, model from the higher layer; env/executable follow the command.
    expect(launch({ agent_model: 'm' }, tiers)).toMatchObject({ source: 'payload', agentCmd: 'codex', model: 'm', env: { RELAY: '1' } });
    expect(launch({}, tiers, { agentModel: 's' })).toMatchObject({ source: 'state', model: 's' });
    // An explicit command from a higher layer drops the effective env/executable.
    expect(launch({}, tiers, { agentCmd: 'gemini' })).toMatchObject({ agentCmd: 'gemini', env: undefined });
    expect(launch({ agent_model: 'm' }, { data: null, reason: 'x' })).toMatchObject({ source: 'payload', model: 'm' });
  });

  it('warns once for a tier run on a failed lookup, and still warns for a run without a tier', async () => {
    stubFetch(() => new Response('nope', { status: 404 }));
    const warn = spyOn(logger, 'warn');
    try {
      const tiers = await resolveObjectiveRuntimeTiers('proj', 'obj', { tierRequested: true });
      launch({ tier: 'fast' }, tiers);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls[0])).toContain('Board returned HTTP 404');
      warn.mockClear();
      clearRuntimeTiersCache();
      await resolveObjectiveRuntimeTiers('proj', 'obj');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('never mixes another contract into an unavailable tier: absent or unknown tier falls back', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const tiers = await resolveObjectiveRuntimeTiers('proj', 'obj');
    // frontier is listed unavailable; the effective contract (not a tier model) wins.
    expect(launch({ tier: 'frontier' }, tiers)).toMatchObject({ source: 'objective-effective', tier: null, model: 'gpt-6.1-sol' });
    expect(launch({ tier: 'nope' }, tiers)).toMatchObject({ source: 'objective-effective', tier: null });
    // Board without the endpoint: env config, the tier never reaches the harness args.
    expect(launch({ tier: 'fast' }, { data: null, reason: 'Board returned HTTP 404' }))
      .toMatchObject({ source: 'config', tier: null, requestedTier: 'fast', model: config.AGENT_MODEL });
  });

  it('keeps one contract when the tier is unavailable: no harness paired with another layer\'s model', async () => {
    stubFetch(() => new Response(JSON.stringify(body)));
    const tiers = await resolveObjectiveRuntimeTiers('proj', 'obj');
    // state names claude but no model; the codex effective model must not follow it.
    const stateCmd = launch({ tier: 'frontier' }, tiers, { agentCmd: 'claude' });
    expect(stateCmd).toMatchObject({
      source: 'state', tier: null, requestedTier: 'frontier', agentCmd: 'claude', model: '',
      reasoningEffort: undefined, env: undefined, fallbackModel: null,
    });
    // A model-only layer cannot be validated against a harness: skipped, the effective contract wins whole.
    expect(launch({ tier: 'frontier' }, tiers, { agentModel: 'claude-opus-4-5' })).toMatchObject({
      source: 'objective-effective', requestedTier: 'frontier', agentCmd: 'codex', model: 'gpt-6.1-sol', env: { RELAY: '1' },
    });
    expect(launch({ tier: 'frontier', agent_model: 'claude-opus-4-5' }, tiers)).toMatchObject({
      source: 'objective-effective', model: 'gpt-6.1-sol',
    });
    // A complete payload contract from the board stays whole and keeps its own reasoning only.
    expect(launch({ tier: 'frontier', agent_cmd: 'claude', agent_model: 'm', agent_executable: 'claude' }, tiers, { agentCmd: 'gemini' })).toMatchObject({
      source: 'payload', agentCmd: 'claude', model: 'm', reasoningEffort: undefined, env: undefined,
    });
    // Without any board data: config pair, never a mixed one.
    expect(launch({ tier: 'fast' }, { data: null, reason: 'x' })).toMatchObject({
      source: 'config', requestedTier: 'fast', agentCmd: config.AGENT_CMD, model: config.AGENT_MODEL,
    });
  });

  it('degrades to the payload/state/env chain on 404, 5xx and network errors', async () => {
    for (const respond of [
      () => new Response('nope', { status: 404 }),
      () => new Response('boom', { status: 503 }),
      () => { throw new Error('connect ECONNREFUSED'); },
    ]) {
      clearRuntimeTiersCache();
      stubFetch(respond);
      const result = await resolveObjectiveRuntimeTiers('proj', 'obj');
      expect(result.data).toBeNull();
      expect(result.reason).toBeTruthy();
    }
  });

  it('fails closed with the board error text on 403 and does not cache the refusal', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: 'Runtime codex is blocked by privacy mode' }), { status: 403 }));
    const err = await resolveObjectiveRuntimeTiers('proj', 'obj').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RuntimeRefusedError);
    expect((err as Error).message).toBe('Runtime codex is blocked by privacy mode');
    await resolveObjectiveRuntimeTiers('proj', 'obj').catch(() => undefined);
    expect(calls).toHaveLength(2);
  });

  it('skips the lookup when the board is not configured', async () => {
    mutableConfig.BOARD_URL = undefined;
    stubFetch(() => new Response('{}'));
    expect((await resolveObjectiveRuntimeTiers('proj', 'obj')).data).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
