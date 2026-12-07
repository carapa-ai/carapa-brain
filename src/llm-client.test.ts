import { describe, expect, it } from 'bun:test';
import { buildLLMRequest, parseLLMResponse, parseResponsesStream } from './llm-client.js';

describe('LLM wire contract', () => {
  it('builds the Codex relay Responses request with low reasoning', () => {
    const request = buildLLMRequest({
      baseUrl: 'http://api-relay:8080/codex',
      model: 'gpt-5.6-luna',
      wireApi: 'responses',
      reasoningEffort: 'low',
      maxTokens: 512,
    }, 'system', 'user');

    expect(request.url).toBe('http://api-relay:8080/codex/responses');
    expect(request.body).toEqual({
      model: 'gpt-5.6-luna',
      instructions: 'system',
      input: [{ role: 'user', content: 'user' }],
      stream: true,
      store: false,
      reasoning: { effort: 'low' },
    });
  });

  it('parses Responses output and usage', () => {
    expect(parseLLMResponse({
      output: [{ content: [{ type: 'output_text', text: ' result ' }] }],
      usage: { input_tokens: 7, output_tokens: 11, total_tokens: 18 },
    }, 'responses')).toEqual({
      content: 'result',
      usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 },
    });
  });

  it('parses streamed Responses output and usage', () => {
    const stream = [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}',
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2,"total_tokens":9}}}',
      'data: [DONE]',
    ].join('\n\n');
    expect(parseResponsesStream(stream)).toEqual({
      content: 'Hello world',
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    });
  });

  it('surfaces streamed Responses failures', () => {
    expect(() => parseResponsesStream(
      'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"message":"overloaded"}}}\n\n',
    )).toThrow('Responses API stream ended unsuccessfully: overloaded');
  });

  it('returns partial text when the stream is incomplete at max_output_tokens', () => {
    const stream = [
      'data: {"type":"response.output_text.delta","delta":"partial"}',
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}',
    ].join('\n\n');
    expect(parseResponsesStream(stream, 512).content).toBe('partial');
  });

  it('names the budget when max_output_tokens leaves no visible text', () => {
    const stream = 'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}\n\n';
    expect(() => parseResponsesStream(stream, 512)).toThrow('max_output_tokens (budget 512) exhausted');
  });

  it('retains the configurable Chat Completions transport', () => {
    const request = buildLLMRequest({
      baseUrl: 'http://llama-proxy:11434/v1',
      model: 'qwen3.5:64k',
      wireApi: 'chat_completions',
      reasoningEffort: 'low',
      maxTokens: 1024,
    }, 'system', 'user');

    expect(request.url).toBe('http://llama-proxy:11434/v1/chat/completions');
    expect(request.body).toMatchObject({
      model: 'qwen3.5:64k',
      max_tokens: 1024,
      reasoning_effort: 'low',
    });
  });
});

describe('LLM cache usage normalisation', () => {
  it('reads chat-completions prompt_tokens_details.cached_tokens', () => {
    const r = parseLLMResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005, prompt_tokens_details: { cached_tokens: 900 } },
    }, 'chat_completions');
    expect(r.usage?.cached_input_tokens).toBe(900);
    expect(r.usage?.prompt_tokens).toBe(1000);
  });

  it('reads responses input_tokens_details.cached_tokens (also via stream)', () => {
    const usage = { input_tokens: 800, output_tokens: 5, total_tokens: 805, input_tokens_details: { cached_tokens: 500 } };
    expect(parseLLMResponse({ output_text: 'ok', usage }, 'responses').usage?.cached_input_tokens).toBe(500);
    const raw = `data: ${JSON.stringify({ type: 'response.completed', response: { output_text: 'ok', usage } })}\n\n`;
    expect(parseResponsesStream(raw).usage?.cached_input_tokens).toBe(500);
  });

  it('reads anthropic-style cache read/write tokens', () => {
    const r = parseLLMResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, cache_read_input_tokens: 300, cache_creation_input_tokens: 70 },
    }, 'chat_completions');
    expect(r.usage?.cached_input_tokens).toBe(300);
    expect(r.usage?.cache_write_tokens).toBe(70);
  });

  it('leaves cache fields undefined without details', () => {
    const r = parseLLMResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }, 'chat_completions');
    expect(r.usage?.cached_input_tokens).toBeUndefined();
    expect(r.usage?.cache_write_tokens).toBeUndefined();
  });
});

// Cache-busting specifier: other test files mock './llm-client.js' process-wide.
const { llmComplete } = (await import(`./llm-client.ts?real` as string)) as typeof import('./llm-client.js');

describe('llmComplete timeout', () => {
  const cfg = { baseUrl: 'http://x/y', model: 'm', wireApi: 'responses' as const, maxTokens: 10 };
  const originalFetch = globalThis.fetch;

  // Fetch that never resolves but honors the abort signal.
  function hangingFetch(onSignal?: (s: AbortSignal) => void) {
    return ((_url: unknown, init: RequestInit) =>
      new Promise((_, reject) => {
        const signal = init.signal as AbortSignal;
        onSignal?.(signal);
        signal.addEventListener('abort', () => reject(signal.reason));
      })) as unknown as typeof fetch;
  }

  it('honors a passed timeoutMs', async () => {
    globalThis.fetch = hangingFetch();
    try {
      await expect(llmComplete(cfg, 's', 'u', { timeoutMs: 50 })).rejects.toThrow(/timed out after 50ms/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('defaults to 30000ms', async () => {
    const spy = AbortSignal.timeout;
    const seen: number[] = [];
    AbortSignal.timeout = ((ms: number) => { seen.push(ms); return spy.call(AbortSignal, ms); }) as typeof AbortSignal.timeout;
    globalThis.fetch = (async () => { throw new Error('stop'); }) as unknown as typeof fetch;
    try {
      await expect(llmComplete(cfg, 's', 'u')).rejects.toThrow('stop');
      expect(seen).toEqual([30_000]);
    } finally {
      AbortSignal.timeout = spy;
      globalThis.fetch = originalFetch;
    }
  });
});

describe('LLM truncation flag', () => {
  it('sets truncated when chat completions finish_reason is length', () => {
    const r = parseLLMResponse({
      choices: [{ finish_reason: 'length', message: { content: 'cut off' } }],
    }, 'chat_completions');
    expect(r.truncated).toBe(true);
    expect(r.content).toBe('cut off');
  });

  it('does not set truncated when finish_reason is stop', () => {
    const r = parseLLMResponse({
      choices: [{ finish_reason: 'stop', message: { content: 'done' } }],
    }, 'chat_completions');
    expect(r.truncated).toBeUndefined();
  });

  it('sets truncated on a Responses stream that ends at max_output_tokens', () => {
    const raw = [
      'data: {"type":"response.output_text.delta","delta":"partial te"}',
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}',
    ].join('\n\n');
    const r = parseResponsesStream(raw, 100);
    expect(r.truncated).toBe(true);
    expect(r.content).toBe('partial te');
  });

  it('does not set truncated on a completed Responses stream', () => {
    const raw = [
      'data: {"type":"response.output_text.delta","delta":"full"}',
      'data: {"type":"response.completed","response":{}}',
    ].join('\n\n');
    expect(parseResponsesStream(raw).truncated).toBeUndefined();
  });
});

describe('LLM reasoning token usage', () => {
  it('reads chat-completions completion_tokens_details.reasoning_tokens', () => {
    const r = parseLLMResponse({
      choices: [{ message: { content: 'ok' } }],
      usage: { prompt_tokens: 10, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 7 } },
    }, 'chat_completions');
    expect(r.usage?.reasoning_tokens).toBe(7);
  });

  it('reads responses output_tokens_details.reasoning_tokens on completed and truncated streams', () => {
    const usage = { input_tokens: 10, output_tokens: 9, output_tokens_details: { reasoning_tokens: 6 } };
    expect(parseLLMResponse({ output_text: 'ok', usage }, 'responses').usage?.reasoning_tokens).toBe(6);
    const done = `data: ${JSON.stringify({ type: 'response.completed', response: { output_text: 'ok', usage } })}\n\n`;
    expect(parseResponsesStream(done).usage?.reasoning_tokens).toBe(6);
    const cut = [
      'data: {"type":"response.output_text.delta","delta":"partial"}',
      `data: ${JSON.stringify({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, usage } })}`,
    ].join('\n\n');
    const r = parseResponsesStream(cut, 512);
    expect(r.truncated).toBe(true);
    expect(r.usage?.reasoning_tokens).toBe(6);
  });

  it('leaves reasoning_tokens undefined when absent', () => {
    const r = parseLLMResponse({ output_text: 'ok', usage: { input_tokens: 1, output_tokens: 2 } }, 'responses');
    expect(r.usage?.reasoning_tokens).toBeUndefined();
  });
});
