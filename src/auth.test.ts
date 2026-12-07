import { describe, it, expect, afterAll } from 'bun:test';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';


const { parseTokenHashes } = await import('./config');
const { authMiddleware, eventsAuthMiddleware, tokenMatches } = await import('./auth');

const hex = (value: string) => createHash('sha256').update(value).digest('hex');

describe('inbound token digests', () => {
  it('accepts only tokens whose SHA-256 is configured, with or without a label', () => {
    const digests = parseTokenHashes([`board:${hex('board-secret')}`, hex('other-app')]);
    if (typeof digests === 'string') throw new Error(digests);
    expect(tokenMatches('board-secret', digests)).toBe(true);
    expect(tokenMatches('other-app', digests)).toBe(true);
    expect(tokenMatches(hex('board-secret'), digests)).toBe(false);
    expect(tokenMatches('wrong', digests)).toBe(false);
  });

  it('rejects entries that are not SHA-256 hex digests', () => {
    expect(typeof parseTokenHashes(['board:not-a-hash'])).toBe('string');
  });
});

describe('tokenless events over loopback', () => {
  const app = new Hono()
    .use('/events', eventsAuthMiddleware)
    .post('/events', (c) => c.text('ok'))
    .use('/status', authMiddleware)
    .get('/status', (c) => c.text('ok'));
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
  afterAll(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;

  it('accepts POST /events from loopback without a token', async () => {
    expect((await fetch(`${base}/events`, { method: 'POST' })).status).toBe(200);
  });

  it('still requires a token for other routes from loopback', async () => {
    expect((await fetch(`${base}/status`)).status).toBe(401);
  });

  it('requires a valid token for POST /events from any other address, whatever the headers claim', async () => {
    const remote = { requestIP: () => ({ address: '172.18.0.5', family: 'IPv4', port: 40000 }) };
    const post = (headers: Record<string, string>) => app.request('/events', { method: 'POST', headers }, remote);
    expect((await post({})).status).toBe(401);
    expect((await post({ 'X-Forwarded-For': '127.0.0.1' })).status).toBe(401);
    expect((await post({ Authorization: 'Bearer wrong' })).status).toBe(403);
  });
});
