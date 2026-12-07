import { afterEach, describe, expect, it } from 'bun:test';

// Cache-busting specifier: other test files mock './llm-client.js' process-wide.
const { llmComplete, parseReasoningEffortRejection, pickNearestReasoningEffort } =
  (await import(`./llm-client.ts?reasoning-effort` as string)) as typeof import('./llm-client.js');

const REJECTION_MESSAGE =
  'reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh';
const REJECTION_BODY = JSON.stringify({
  error: { code: 400, message: REJECTION_MESSAGE, type: 'invalid_request_error' },
});

const chatCfg = {
  baseUrl: 'http://x/y',
  model: 'm',
  reasoningEffort: 'medium' as const,
  maxTokens: 10,
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function chatOk(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
}

/** Replace fetch with a scripted sequence of responses; returns the parsed request bodies. */
function scriptFetch(responses: Response[]): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const next = responses[bodies.length - 1];
    if (!next) throw new Error('unexpected extra fetch');
    return next;
  }) as unknown as typeof fetch;
  return bodies;
}

describe('reasoning_effort rejection parsing', () => {
  it('parses the JSON-escaped error body and the raw message', () => {
    const expected = { level: 'medium', supported: ['low', 'high', 'xhigh'] };
    expect(parseReasoningEffortRejection(REJECTION_BODY)).toEqual(expected);
    expect(parseReasoningEffortRejection(REJECTION_MESSAGE)).toEqual(expected);
    expect(parseReasoningEffortRejection('{"error":{"message":"boom"}}')).toBeNull();
  });

  it('picks the next higher level, else the highest lower one, else null', () => {
    expect(pickNearestReasoningEffort('medium', ['low', 'high', 'xhigh'])).toBe('high');
    expect(pickNearestReasoningEffort('high', ['minimal', 'low'])).toBe('low');
    expect(pickNearestReasoningEffort('medium', ['custom'])).toBeNull();
    expect(pickNearestReasoningEffort('max', ['low', 'high'])).toBeNull();
  });
});

describe('llmComplete reasoning_effort fallback', () => {
  it('retries once with the nearest supported level and returns the second response', async () => {
    const bodies = scriptFetch([new Response(REJECTION_BODY, { status: 400 }), chatOk('done')]);
    const res = await llmComplete(chatCfg, 's', 'u');
    expect(res.content).toBe('done');
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['medium', 'high']);
  });

  it('falls back to a lower level when the list holds only lower ones', async () => {
    const body = JSON.stringify({
      error: { message: 'reasoning_effort "high" is not supported by the chat template, supported levels: minimal, low' },
    });
    const bodies = scriptFetch([new Response(body, { status: 400 }), chatOk('ok')]);
    await llmComplete({ ...chatCfg, reasoningEffort: 'high' }, 's', 'u');
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(['high', 'low']);
  });

  it('does not retry an unrelated 400', async () => {
    const bodies = scriptFetch([new Response('{"error":{"message":"bad request"}}', { status: 400 })]);
    await expect(llmComplete(chatCfg, 's', 'u')).rejects.toThrow('LLM request failed (400)');
    expect(bodies).toHaveLength(1);
  });

  it('throws after a rejected retry without a third request', async () => {
    const bodies = scriptFetch([
      new Response(REJECTION_BODY, { status: 400 }),
      new Response(REJECTION_BODY, { status: 400 }),
    ]);
    await expect(llmComplete(chatCfg, 's', 'u')).rejects.toThrow('LLM request failed (400)');
    expect(bodies).toHaveLength(2);
  });

  it('does not retry when no reasoning effort is configured', async () => {
    const bodies = scriptFetch([new Response(REJECTION_BODY, { status: 400 })]);
    await expect(llmComplete({ ...chatCfg, reasoningEffort: undefined }, 's', 'u')).rejects.toThrow(
      'LLM request failed (400)',
    );
    expect(bodies).toHaveLength(1);
  });

  it('puts the new level in the Responses API field', async () => {
    const sse = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}\n\n`;
    const bodies = scriptFetch([new Response(REJECTION_BODY, { status: 400 }), new Response(sse, { status: 200 })]);
    const res = await llmComplete({ ...chatCfg, wireApi: 'responses' }, 's', 'u');
    expect(res.content).toBe('hi');
    expect(bodies.map((b) => b.reasoning)).toEqual([{ effort: 'medium' }, { effort: 'high' }]);
  });

  it('gives the retry only the time left of the caller budget', async () => {
    const spy = AbortSignal.timeout;
    const seen: number[] = [];
    AbortSignal.timeout = ((ms: number) => {
      seen.push(ms);
      return spy.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout;
    scriptFetch([new Response(REJECTION_BODY, { status: 400 }), chatOk('ok')]);
    try {
      await llmComplete(chatCfg, 's', 'u', { timeoutMs: 5_000 });
    } finally {
      AbortSignal.timeout = spy;
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(5_000);
    expect(seen[1]).toBeGreaterThanOrEqual(1);
    expect(seen[1]).toBeLessThanOrEqual(5_000);
  });
});
