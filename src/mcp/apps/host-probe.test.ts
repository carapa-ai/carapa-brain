import { afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { Hono } from 'hono';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { logger } from '../../logger';
import { HOST_PROBE_HTML } from './host-probe';
import { scriptSha256 } from './shared';

const { createApi } = await import('../../api');
const { Processor } = await import('../../processor');
const { PriorityQueue } = await import('../../queue');

const PROBE_ID = '3f2b8c1e-5a4d-4e7f-9b6a-1c2d3e4f5a6b';
const validReport = () => ({
  probeId: PROBE_ID,
  host: { name: 'Claude Desktop', version: '1.2.3', platform: 'desktop', userAgent: 'UA' },
  checks: [
    { id: 'initialize', result: 'pass', detail: 'protocol=2026-01-26' },
    { id: 'nested_reaches_host', result: 'skip' },
  ],
});

let app: Hono;
beforeAll(() => {
  const queue = new PriorityQueue();
  app = createApi({} as never, queue, new Processor(queue, {} as never, '/tmp/brain-probe-test-unused'));
});

async function connect(): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL('http://brain.test/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer test-token' } },
    fetch: (input, init) => Promise.resolve(app.request(input, init)),
  });
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(transport);
  return client;
}

const infoSpy = () => spyOn(logger, 'info').mockImplementation(() => undefined as never);

afterEach(() => {
  infoSpy().mockRestore();
});

describe('host probe tools', () => {
  it('lists the probe tool with its view and the report tool as app-only', async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.find((t) => t.name === 'probe_mcp_apps_host')?._meta).toEqual({ ui: { resourceUri: 'ui://carapa-brain/host-probe' } });
    expect(tools.find((t) => t.name === 'report_host_probe')?._meta).toEqual({ ui: { visibility: ['app'] } });
  });

  it('returns a probeId and logs the request', async () => {
    const info = infoSpy();
    const result = (await (await connect()).callTool({ name: 'probe_mcp_apps_host', arguments: {} })) as unknown as {
      content: Array<{ text: string }>;
      structuredContent: { probeId: string };
    };
    expect(result.content).toHaveLength(1);
    const text = result.content[0]!.text;
    expect(text).toMatch(/user .*sees .*table.*you cannot see/i);
    expect(text).toMatch(/do not say that no view was shown/i);
    expect(text).toMatch(/do not open, read, serve or recreate the view/i);
    expect(text).toMatch(/results into your context.*ask the user/i);
    const { probeId } = result.structuredContent;
    expect(probeId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(info.mock.calls).toEqual([[{ probeId }, 'MCP Apps host probe requested']]);
  });

  it('logs one result line for a valid report', async () => {
    const info = infoSpy();
    const report = validReport();
    const result = (await (await connect()).callTool({ name: 'report_host_probe', arguments: report })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe('recorded');
    expect(info.mock.calls).toEqual([[report, 'MCP Apps host probe result']]);
  });

  it('refuses invalid reports and logs nothing', async () => {
    const info = infoSpy();
    const client = await connect();
    const check = { id: 'initialize', result: 'pass' };
    const invalid = [
      { ...validReport(), probeId: 'not-a-uuid' },
      { ...validReport(), checks: Array.from({ length: 41 }, () => check) },
      { ...validReport(), checks: [{ ...check, id: 'Bad-Id' }] },
      { ...validReport(), checks: [{ ...check, detail: 'x'.repeat(201) }] },
      { ...validReport(), host: { name: 'n'.repeat(201) } },
      { ...validReport(), checks: [{ ...check, result: 'maybe' }] },
      { ...validReport(), extra: 1 },
    ];
    for (const args of invalid) {
      const result = (await client.callTool({ name: 'report_host_probe', arguments: args })) as { isError?: boolean };
      expect(result.isError).toBe(true);
    }
    expect(info).not.toHaveBeenCalled();
  });

  it('serves the probe view as one MCP App document', async () => {
    const read = await (await connect()).readResource({ uri: 'ui://carapa-brain/host-probe' });
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]!.mimeType).toBe('text/html;profile=mcp-app');
    expect((read.contents[0] as { text: string }).text).toBe(HOST_PROBE_HTML);
  });
});

describe('host probe view source', () => {
  const scripts = [...HOST_PROBE_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const viewScript = scripts[0]?.[1] ?? '';
  // The nested document is a constant string literal inside the view script.
  const scriptDoc = JSON.parse(viewScript.match(/var SCRIPT_DOC = (".*");/)![1]!) as string;
  const nestedScript = scriptDoc.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const csp = HOST_PROBE_HTML.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)![1]!;

  it('pins both scripts in a CSP without default-src and frame-src', () => {
    expect(scripts).toHaveLength(1);
    expect(csp).toBe(
      `script-src 'sha256-${scriptSha256(viewScript)}' 'sha256-${scriptSha256(nestedScript)}'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`,
    );
    expect(csp).not.toContain('default-src');
    expect(csp).not.toContain('frame-src');
    expect(HOST_PROBE_HTML).not.toMatch(/https?:\/\//);
  });

  it('builds output without HTML or code sinks', () => {
    for (const code of [viewScript, nestedScript]) {
      for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
        expect(code).not.toContain(sink);
      }
    }
    expect(viewScript).toContain('textContent');
  });

  it('runs all eleven checks, reports once and hands the rows to the model context', () => {
    const ids = JSON.parse(viewScript.match(/var CHECK_IDS = (\[.*\]);/)![1]!) as string[];
    expect(ids).toEqual([
      'initialize',
      'tool_input_result',
      'inline_style',
      'data_image',
      'nested_srcdoc_static',
      'nested_srcdoc_script',
      'nested_reaches_host',
      'nested_frame_src_none',
      'local_storage',
      'report_tool',
      'model_context',
    ]);
    expect(viewScript.match(/tools\/call/g)).toHaveLength(1);
    expect(viewScript.match(/report_host_probe/g)).toHaveLength(1);
    expect(viewScript.match(/ui\/update-model-context/g)).toHaveLength(1);
    for (const forbidden of ['ui/message', 'ui/open-link', 'ui/request-display-mode', 'resources/read']) {
      expect(viewScript).not.toContain(forbidden);
    }
    // The view's own messages; the nested script's `ping` lives inside the SCRIPT_DOC literal.
    const ownCode = viewScript.replace(/var SCRIPT_DOC = ".*";/, '');
    const methods = [...ownCode.matchAll(/method: '([^']+)'/g)].map((m) => m[1]);
    expect(methods.sort()).toEqual([
      'tools/call',
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/size-changed',
      'ui/update-model-context',
    ]);
  });
});
