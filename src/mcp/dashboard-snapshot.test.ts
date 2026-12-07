import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDashboardSnapshot,
  MAX_CSS_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_TOTAL_BYTES,
  MAX_INDEX_BYTES,
  MAX_SNAPSHOT_BYTES,
} from './dashboard-snapshot';
import { appPageLoaderFor } from './dashboard-app-page';

let root: string;
let objective: string;
let dashboard: string;

const write = (name: string, content: string | Buffer, dir = dashboard) => writeFileSync(join(dir, name), content);

const REPORTER = /<script>\(function\(\)\{var d=document\.documentElement;[^]*?<\/script>/g;

async function build(index: string) {
  write('index.html', index);
  const result = await buildDashboardSnapshot(objective);
  if ('error' in result) throw new Error(`unexpected ${result.error}`);
  return result.snapshot;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'brain-snapshot-'));
  objective = join(root, 'objective');
  dashboard = join(objective, 'dashboard');
  mkdirSync(dashboard, { recursive: true });
  write('SECRET.txt', 'OUTSIDE-SECRET', root);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('buildDashboardSnapshot', () => {
  it('inlines local CSS and images and keeps a style end tag in the CSS from closing the element', async () => {
    write('styles.css', 'body{color:red}/* </style><script>alert(1)</script> */');
    write('pic.png', Buffer.from('PNGDATA'));
    const snap = await build(
      '<head><LINK REL="Stylesheet" href="styles.css"></head><body><img alt="x" src="pic.png"><link rel="icon" href="x.ico"></body>',
    );
    expect(snap.html).toContain('<style>body{color:red}/* <\\/style><script>alert(1)<\\/script> */</style>');
    expect(snap.html).not.toContain('<link REL');
    expect(snap.html).toContain(`<img alt="x" src="data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}">`);
    expect(snap.html).toContain('<link rel="icon" href="x.ico">'); // not a stylesheet: untouched, not counted
    expect(snap.inlinedAssets).toBe(2);
    expect(snap.skippedAssets).toBe(0);
    expect(Number.isNaN(Date.parse(snap.generatedAt))).toBe(false);
  });

  it('skips and counts references outside the dashboard folder without reading them', async () => {
    write('SECRET.css', 'OUTSIDE-CSS-SECRET', root);
    write('SECRET.png', Buffer.from('OUTSIDE-IMG-SECRET'), root);
    symlinkSync(join(root, 'SECRET.css'), join(dashboard, 'link.css'));
    symlinkSync(join(root, 'SECRET.png'), join(dashboard, 'link.png'));
    symlinkSync(root, join(dashboard, 'dir'));
    const links = [
      '../SECRET.css',
      '../../SECRET.css',
      '/etc/passwd.css',
      'http://example.com/x.css',
      '//example.com/x.css',
      'link.css',
      'dir/SECRET.css',
      'a.css?x=1',
      'a.css#frag',
      'missing.css',
      'notcss.txt',
    ].map((href) => `<link rel="stylesheet" href="${href}">`);
    const imgs = ['../SECRET.png', 'link.png', 'https://example.com/a.png', 'data/a.bmp', '/x.png'].map((src) => `<img src="${src}">`);
    write('notcss.txt', 'TXT-SECRET');
    const snap = await build([...links, ...imgs, '<link rel=stylesheet href=unquoted.css>', '<img src=unquoted.png>'].join('\n'));
    expect(snap.inlinedAssets).toBe(0);
    expect(snap.skippedAssets).toBe(links.length + imgs.length + 2);
    for (const secret of ['OUTSIDE-CSS-SECRET', 'TXT-SECRET', Buffer.from('OUTSIDE-IMG-SECRET').toString('base64')]) {
      expect(snap.html).not.toContain(secret);
    }
    expect(snap.html).not.toContain('<style>');
    expect(snap.html).not.toContain('data:image');
  });

  it('enforces the per-file and total caps', async () => {
    write('big.css', 'a'.repeat(MAX_CSS_BYTES + 1));
    write('ok.css', 'a'.repeat(MAX_CSS_BYTES));
    write('big.png', Buffer.alloc(MAX_IMAGE_BYTES + 1));
    write('i1.png', Buffer.alloc(MAX_IMAGE_BYTES));
    const snap = await build(
      [
        '<link rel="stylesheet" href="big.css">',
        '<link rel="stylesheet" href="ok.css">',
        '<img src="big.png">',
        ...Array.from({ length: 5 }, () => '<img src="i1.png">'),
      ].join(''),
    );
    // 4 x 512 KB fit the 2 MB image budget, the 5th does not.
    expect(MAX_IMAGES_TOTAL_BYTES).toBe(4 * MAX_IMAGE_BYTES);
    expect(snap.inlinedAssets).toBe(1 + 4);
    expect(snap.skippedAssets).toBe(1 + 1 + 1);
  });

  it('rejects an oversized source page and an oversized snapshot', async () => {
    write('index.html', 'x'.repeat(MAX_INDEX_BYTES + 1));
    expect(await buildDashboardSnapshot(objective)).toEqual({ error: 'too_large' });

    // Source under 1 MB, but 16 inlined CSS files push the snapshot over 3 MB.
    const css = 'a'.repeat(MAX_CSS_BYTES);
    for (let i = 0; i < 16; i++) write(`s${i}.css`, css);
    write('index.html', Array.from({ length: 16 }, (_, i) => `<link rel="stylesheet" href="s${i}.css">`).join(''));
    expect(16 * MAX_CSS_BYTES).toBeGreaterThan(MAX_SNAPSHOT_BYTES);
    expect(await buildDashboardSnapshot(objective)).toEqual({ error: 'too_large' });
  });

  it('reports not generated for a missing page, a missing dashboard folder and a page outside the folder', async () => {
    expect(await buildDashboardSnapshot(objective)).toEqual({ error: 'not_generated' });
    expect(await buildDashboardSnapshot(join(root, 'nope'))).toEqual({ error: 'not_generated' });
    symlinkSync(join(root, 'SECRET.txt'), join(dashboard, 'index.html'));
    expect(await buildDashboardSnapshot(objective)).toEqual({ error: 'not_generated' });
  });

  it('leaves comments alone and stops at an unterminated tag', async () => {
    write('a.css', 'A');
    const snap = await build('<!-- <link rel="stylesheet" href="a.css"> --><link rel="stylesheet" href="a.css"><img alt="');
    expect(snap.html.replace(REPORTER, '')).toBe('<!-- <link rel="stylesheet" href="a.css"> --><style>A</style><img alt="');
    expect(snap.inlinedAssets).toBe(1);
  });

  it('keeps page scripts byte for byte and adds exactly one height reporter before the last </body>', async () => {
    const page = '<head><script>var a = "</body>";</script></head><body><script>run(1 < 2)</script></BODY ><p>x</p></body>';
    const snap = await build(page);
    expect(snap.html).not.toContain("script-src 'none'");
    const reporter = snap.html.match(REPORTER);
    expect(reporter).toHaveLength(1);
    expect(reporter![0]).toContain("parent.postMessage({carapaDashboardHeight:d.scrollHeight},'*')");
    expect(snap.html).toBe(page.replace(/<\/body>$/, `${reporter![0]}</body>`));
    expect((await build('<p>no body</p>')).html).toBe(`<p>no body</p>${reporter![0]}`);
  });
});

describe('live app page source', () => {
  const appPage = (html: string) => async () => ({ html, fetchedAt: new Date('2026-11-29T10:00:00.000Z') });
  const failed = async () => null;

  it('snapshots the app page with local assets from dashboard/, source app and the fetch time', async () => {
    write('styles.css', 'h1{color:red}');
    write('index.html', 'STALE-INDEX');
    const result = await buildDashboardSnapshot(objective, appPage('<link rel="stylesheet" href="styles.css"><h1>LIVE</h1>'));
    if ('error' in result) throw new Error(result.error);
    expect(result.snapshot.html).toStartWith('<style>h1{color:red}</style><h1>LIVE</h1><script>');
    expect(result.snapshot.html).not.toContain('STALE-INDEX');
    expect(result.snapshot).toMatchObject({ source: 'app', generatedAt: '2026-11-29T10:00:00.000Z', inlinedAssets: 1 });
  });

  it('falls back to index.html (source file) or not_generated when the app page cannot be loaded', async () => {
    expect(await buildDashboardSnapshot(objective, failed)).toEqual({ error: 'not_generated' });
    write('index.html', '<h1>FILE</h1>');
    const result = await buildDashboardSnapshot(objective, failed);
    if ('error' in result) throw new Error(result.error);
    expect(result.snapshot.html).toStartWith('<h1>FILE</h1>');
    expect(result.snapshot.source).toBe('file');
  });

  describe('appPageLoaderFor', () => {
    let servers: Array<ReturnType<typeof Bun.serve>> = [];
    afterEach(() => {
      for (const server of servers) server.stop(true);
      servers = [];
    });

    /** Objective folder at `<groupDir>/objectives/o1` with an app.ts, and a loader whose fake ensureDashboard points at `handler`. */
    async function loaderFor(handler: (req: Request) => Response | Promise<Response>, timeoutMs?: number) {
      const server = Bun.serve({ port: 0, fetch: handler });
      servers.push(server);
      mkdirSync(join(root, 'objectives'), { recursive: true });
      if (!existsSync(join(root, 'objectives', 'o1'))) symlinkSync(objective, join(root, 'objectives', 'o1'));
      write('app.ts', '');
      const calls: string[][] = [];
      const loader = await appPageLoaderFor(objective, 'o1', 'proj', {
        groupDir: root,
        timeoutMs,
        ensure: async (id, project) => {
          calls.push([id, project]);
          return server.port as number;
        },
      });
      return { loader, calls };
    }

    it('returns the HTML of the app, started with the objective and project', async () => {
      const seen: Array<{ path: string; authorization: string | null; cookie: string | null }> = [];
      const { loader, calls } = await loaderFor((req) => {
        seen.push({ path: new URL(req.url).pathname, authorization: req.headers.get('authorization'), cookie: req.headers.get('cookie') });
        return new Response('<h1>APP</h1>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      });
      const page = await loader?.();
      expect(page?.html).toBe('<h1>APP</h1>');
      expect(calls).toEqual([['o1', 'proj']]);
      expect(seen).toEqual([{ path: '/', authorization: null, cookie: null }]);
    });

    it('is null without app.ts or for a folder other than <groupDir>/objectives/<id>', async () => {
      expect(await appPageLoaderFor(objective, 'o1', 'proj', { groupDir: root })).toBeNull();
      write('app.ts', '');
      expect(await appPageLoaderFor(objective, 'o1', 'proj', { groupDir: root })).toBeNull(); // no objectives/o1
      mkdirSync(join(root, 'objectives', 'o1'), { recursive: true });
      expect(await appPageLoaderFor(objective, 'o1', 'proj', { groupDir: root })).toBeNull(); // another folder
    });

    it('refuses an oversized body while reading, and a redirect, a wrong type, an error status and a hang', async () => {
      const html = { 'content-type': 'text/html' };
      const big = await loaderFor(() => new Response('x'.repeat(MAX_INDEX_BYTES + 1), { headers: html }));
      expect(await big.loader?.()).toBeNull();
      // Chunked body without content-length: the limit is enforced on the stream.
      const chunked = await loaderFor(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(256 * 1024));
              },
            }),
            { headers: html },
          ),
      );
      expect(await chunked.loader?.()).toBeNull();
      const redirect = await loaderFor(() => new Response(null, { status: 302, headers: { location: '/x', ...html } }));
      expect(await redirect.loader?.()).toBeNull();
      const wrongType = await loaderFor(() => new Response('{}', { headers: { 'content-type': 'application/json' } }));
      expect(await wrongType.loader?.()).toBeNull();
      const status = await loaderFor(() => new Response('<h1>x</h1>', { status: 500, headers: html }));
      expect(await status.loader?.()).toBeNull();
      const hang = await loaderFor(() => new Promise<Response>(() => {}), 200);
      expect(await hang.loader?.()).toBeNull();
    });
  });
});
