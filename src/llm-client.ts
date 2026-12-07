/**
 * Provider-agnostic LLM client.
 * Uses OpenAI-compatible /v1/chat/completions endpoint.
 * Works with: Ollama, llama-proxy, api-relay, LiteLLM, vLLM, OpenAI, etc.
 */

import { logger } from './logger.js';

const LLM_REQUEST_TIMEOUT_MS = 30_000;

export interface LLMEndpointConfig {
  baseUrl: string;
  model: string;
  wireApi?: 'chat_completions' | 'responses';
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  apiKey?: string;
  maxTokens: number;
}

export interface LLMResponse {
  content: string;
  /** True when the provider cut the output off at the token limit; content is partial. */
  truncated?: boolean;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** Input tokens served from the provider's prompt cache (normalised). */
    cached_input_tokens?: number;
    /** Input tokens written to the provider's prompt cache (normalised). */
    cache_write_tokens?: number;
    /** Output tokens spent on reasoning (normalised; absent when the provider omits it). */
    reasoning_tokens?: number;
  };
}

type LLMWireUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  input_tokens_details?: { cached_tokens?: number };
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens_details?: { reasoning_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
};

type LLMWireResponse = {
  choices?: Array<{ finish_reason?: string; message?: { content?: string; reasoning_content?: string } }>;
  output_text?: string;
  output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
  usage?: LLMWireUsage;
};

function numOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normaliseCacheUsage(usage: LLMWireUsage): Pick<NonNullable<LLMResponse['usage']>, 'cached_input_tokens' | 'cache_write_tokens'> {
  return {
    cached_input_tokens:
      numOrUndefined(usage.prompt_tokens_details?.cached_tokens)
      ?? numOrUndefined(usage.input_tokens_details?.cached_tokens)
      ?? numOrUndefined(usage.cache_read_input_tokens),
    cache_write_tokens: numOrUndefined(usage.cache_creation_input_tokens),
  };
}

type ResponsesStreamEvent = {
  type?: string;
  delta?: string;
  message?: string;
  code?: string;
  response?: LLMWireResponse & {
    error?: { message?: string; code?: string };
    incomplete_details?: { reason?: string };
  };
};

export function buildLLMRequest(
  config: LLMEndpointConfig,
  systemPrompt: string,
  userMessage: string,
): { url: string; body: Record<string, unknown>; wireApi: 'chat_completions' | 'responses' } {
  const wireApi = config.wireApi ?? 'chat_completions';
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/${wireApi === 'responses' ? 'responses' : 'chat/completions'}`;
  if (wireApi === 'responses') {
    const isCodexRelay = /\/codex$/i.test(baseUrl);
    return {
      url,
      wireApi,
      body: {
        model: config.model,
        instructions: systemPrompt,
        // The Codex relay validates `input` as a Responses API item list.
        // Although OpenAI also accepts a string shorthand, the relay does not.
        input: [{ role: 'user', content: userMessage }],
        stream: true,
        store: false,
        ...(config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
        ...(!isCodexRelay ? { max_output_tokens: config.maxTokens, temperature: 0.3 } : {}),
      },
    };
  }
  return {
    url,
    wireApi,
    body: {
      model: config.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      max_tokens: config.maxTokens,
      temperature: 0.3,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    },
  };
}

export function parseLLMResponse(data: LLMWireResponse, wireApi: 'chat_completions' | 'responses'): LLMResponse {
  const responseOutput = data.output
    ?.flatMap((item) => item.content ?? [])
    .filter((item) => item.type === 'output_text' || item.type === 'text')
    .map((item) => item.text ?? '')
    .join('');
  const message = data.choices?.[0]?.message;
  const content = wireApi === 'responses'
    ? (data.output_text?.trim() || responseOutput?.trim() || '')
    : (message?.content?.trim() || message?.reasoning_content?.trim() || '');
  const usage: LLMResponse['usage'] = data.usage
    ? {
        prompt_tokens: wireApi === 'responses' ? data.usage.input_tokens : data.usage.prompt_tokens,
        completion_tokens: wireApi === 'responses' ? data.usage.output_tokens : data.usage.completion_tokens,
        total_tokens: data.usage.total_tokens,
        ...normaliseCacheUsage(data.usage),
        reasoning_tokens: wireApi === 'responses'
          ? numOrUndefined(data.usage.output_tokens_details?.reasoning_tokens)
          : numOrUndefined(data.usage.completion_tokens_details?.reasoning_tokens),
      }
    : undefined;
  const truncated = data.choices?.[0]?.finish_reason === 'length';
  return truncated ? { content, usage, truncated } : { content, usage };
}

export function parseResponsesStream(raw: string, maxTokens?: number): LLMResponse {
  let content = '';
  let completedResponse: LLMWireResponse | undefined;

  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') continue;

    let event: ResponsesStreamEvent;
    try {
      event = JSON.parse(data) as ResponsesStreamEvent;
    } catch {
      continue;
    }

    if ((event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') && event.delta) {
      content += event.delta;
    } else if (event.type === 'response.completed' && event.response) {
      completedResponse = event.response;
    } else if (event.type === 'response.incomplete' && event.response?.incomplete_details?.reason === 'max_output_tokens') {
      const truncated = parseLLMResponse(event.response, 'responses');
      const partial = content.trim() || truncated.content;
      if (!partial) {
        throw new Error(
          `Responses API stream ended unsuccessfully: max_output_tokens (budget ${maxTokens ?? 'unknown'}) exhausted, likely by reasoning`,
        );
      }
      logger.warn({ maxTokens, partialChars: partial.length }, 'Responses API output truncated at max_output_tokens; returning partial text');
      return { content: partial, usage: truncated.usage, truncated: true };
    } else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      const detail = event.response?.error?.message
        || event.response?.incomplete_details?.reason
        || event.message
        || event.code
        || event.type;
      throw new Error(`Responses API stream ended unsuccessfully: ${detail}`);
    }
  }

  const completed = completedResponse
    ? parseLLMResponse(completedResponse, 'responses')
    : undefined;
  return {
    content: content.trim() || completed?.content || '',
    usage: completed?.usage,
  };
}

const REASONING_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'];

/**
 * Parse a backend 400 saying the configured reasoning_effort is not supported.
 * The body is usually JSON ({"error":{"message":"..."}}), whose quotes are escaped, so
 * `error.message` is tried first and the raw text second.
 */
export function parseReasoningEffortRejection(text: string): { level: string; supported: string[] } | null {
  const candidates: string[] = [];
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error?.message;
    if (typeof message === 'string') candidates.push(message);
  } catch {
    // not JSON: fall through to the raw text
  }
  candidates.push(text);
  for (const candidate of candidates) {
    const match = /reasoning[_ ]effort\s+"([^"]+)"\s+is not supported[\s\S]*?supported\s+levels?\s*:\s*([a-z0-9_,\s-]+)/i.exec(candidate);
    if (!match) continue;
    const level = match[1].trim().toLowerCase();
    const supported = match[2]
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => /^[a-z0-9_-]+$/.test(entry));
    if (level && supported.length > 0) return { level, supported };
  }
  return null;
}

/** Next higher supported level, else the highest lower one; null when nothing is ranked. */
export function pickNearestReasoningEffort(configured: string, supported: string[]): string | null {
  const target = REASONING_EFFORT_ORDER.indexOf(configured.toLowerCase());
  if (target < 0) return null;
  const ranked = supported
    .map((level) => ({ level, rank: REASONING_EFFORT_ORDER.indexOf(level.toLowerCase()) }))
    .filter((entry) => entry.rank >= 0);
  const higher = ranked.filter((entry) => entry.rank > target).sort((a, b) => a.rank - b.rank)[0];
  if (higher) return higher.level;
  const lower = ranked.filter((entry) => entry.rank < target).sort((a, b) => b.rank - a.rank)[0];
  return lower?.level ?? null;
}

function reasoningEffortFallback(
  configured: NonNullable<LLMEndpointConfig['reasoningEffort']>,
  errText: string,
): NonNullable<LLMEndpointConfig['reasoningEffort']> | null {
  const rejection = parseReasoningEffortRejection(errText);
  if (!rejection || rejection.level !== configured.toLowerCase()) return null;
  const nearest = pickNearestReasoningEffort(configured, rejection.supported);
  if (!nearest || nearest === configured.toLowerCase()) return null;
  return nearest as NonNullable<LLMEndpointConfig['reasoningEffort']>;
}

/**
 * Send a chat completion request to any OpenAI-compatible endpoint.
 * Returns the assistant's response text.
 */
export async function llmComplete(
  config: LLMEndpointConfig,
  systemPrompt: string,
  userMessage: string,
  options: { timeoutMs?: number } = {},
): Promise<LLMResponse> {
  const timeoutMs = options.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS;
  const { url, body, wireApi } = buildLLMRequest(config, systemPrompt, userMessage);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  const startMs = Date.now();
  const send = async (reqBody: Record<string, unknown>, budgetMs: number): Promise<Response> => {
    try {
      return await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(budgetMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new Error(
          `LLM request timed out after ${timeoutMs}ms (model=${config.model}, url=${url})`,
        );
      }
      throw err;
    }
  };

  let res = await send(body, timeoutMs);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const fallback = res.status === 400 && config.reasoningEffort
      ? reasoningEffortFallback(config.reasoningEffort, errText)
      : null;
    if (!fallback) {
      throw new Error(`LLM request failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    logger.warn(
      { model: config.model, from: config.reasoningEffort, to: fallback },
      'LLM reasoning_effort rejected by backend; retrying with nearest supported level',
    );
    const retry = buildLLMRequest({ ...config, reasoningEffort: fallback }, systemPrompt, userMessage);
    res = await send(retry.body, Math.max(1, timeoutMs - (Date.now() - startMs)));
    if (!res.ok) {
      const retryText = await res.text().catch(() => '');
      throw new Error(`LLM request failed (${res.status}): ${retryText.slice(0, 200)}`);
    }
  }

  const parsed = wireApi === 'responses'
    ? parseResponsesStream(await res.text(), config.maxTokens)
    : parseLLMResponse(await res.json() as LLMWireResponse, wireApi);
  const content = parsed.content;
  if (!content) {
    logger.warn(
      { model: config.model, wireApi },
      'LLM returned empty content — possible malformed response',
    );
  }
  const durationMs = Date.now() - startMs;

  logger.debug(
    {
      model: config.model,
      durationMs,
      promptTokens: parsed.usage?.prompt_tokens,
      completionTokens: parsed.usage?.completion_tokens,
    },
    'LLM completion',
  );

  return parsed;
}
