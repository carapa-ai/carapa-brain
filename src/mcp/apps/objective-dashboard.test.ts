import { describe, expect, it } from 'bun:test';
import { OBJECTIVE_DASHBOARD_HTML } from './objective-dashboard';

const scripts = [...OBJECTIVE_DASHBOARD_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = scripts[0]?.[1] ?? '';

describe('objective dashboard view source', () => {
  it('is one inline script under a CSP that keeps network, frames and forms shut, with no external resources', () => {
    expect(OBJECTIVE_DASHBOARD_HTML.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(scripts).toHaveLength(1);
    const csp = OBJECTIVE_DASHBOARD_HTML.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1];
    expect(csp).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(OBJECTIVE_DASHBOARD_HTML).not.toMatch(/https?:\/\//);
    for (const permission of ['allow-same-origin', 'allow-popups', 'allow-forms', 'allow-top-navigation', 'allow-modals', 'contentDocument']) {
      expect(OBJECTIVE_DASHBOARD_HTML).not.toContain(permission);
    }
  });

  it('turns data into markup only through srcdoc, after the sandbox is set', () => {
    for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
      expect(OBJECTIVE_DASHBOARD_HTML).not.toContain(sink);
    }
    expect(OBJECTIVE_DASHBOARD_HTML).not.toMatch(/\son[a-z]+\s*=/i);
    expect(script.match(/\.srcdoc\b/g)).toHaveLength(1);
    const sandbox = script.indexOf("setAttribute('sandbox', SANDBOX)");
    const referrer = script.indexOf("setAttribute('referrerpolicy', 'no-referrer')");
    const srcdoc = script.indexOf('.srcdoc');
    const insert = script.indexOf('root.appendChild(next)');
    expect(sandbox).toBeGreaterThan(-1);
    expect(referrer).toBeGreaterThan(-1);
    expect(sandbox).toBeLessThan(srcdoc);
    expect(referrer).toBeLessThan(srcdoc);
    expect(srcdoc).toBeLessThan(insert);
    expect(script.match(/'sandbox'/g)).toHaveLength(1);
    // The sandbox is one constant: allow-scripts and nothing else.
    expect(script).toContain("var SANDBOX = 'allow-scripts';");
    expect(script.match(/allow-scripts/g)).toHaveLength(1);
  });

  it('accepts the height message only from the current frame and never reads its document', () => {
    expect(script).toContain('frame && event.source === frame.contentWindow');
    expect(script).toContain('reported.carapaDashboardHeight');
    expect(script).not.toContain('contentDocument');
    expect(script).not.toContain('frameScripts');
  });

  it('speaks only the handshake and size messages and ignores other windows', () => {
    for (const forbidden of ['tools/call', 'resources/read', 'ui/message', 'ui/update-model-context', 'ui/open-link', 'ui/request-display-mode']) {
      expect(script).not.toContain(forbidden);
    }
    for (const required of [
      'ui/initialize',
      'appCapabilities',
      'protocolVersion',
      'appInfo',
      'ui/notifications/initialized',
      'ui/notifications/tool-result',
      'ui/notifications/size-changed',
      'event.source !== window.parent',
      'Dashboard unavailable.',
    ]) {
      expect(script).toContain(required);
    }
    const methods = [...script.matchAll(/method: '([^']+)'/g)].map((m) => m[1]);
    expect(methods.sort()).toEqual(['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/size-changed']);
    expect(script).toContain('MIN_FRAME_HEIGHT = 200');
    expect(script).toContain('DASHBOARD_VIEW_MAX_HEIGHT = 600');
    expect(script.match(/Math\.min\(cap,/g)).toHaveLength(1); // the one height rule
    expect(script).toContain('ui/notifications/host-context-changed');
    expect(script).toContain('containerDimensions');
    expect(OBJECTIVE_DASHBOARD_HTML).toContain('html,body{margin:0;padding:0;background:none;overflow:hidden}'); // the view never scrolls, only the frame
  });

  it('sizes the frame from the host container: fixed height filled, maxHeight respected, 600 default', () => {
    const start = script.indexOf('function isPositive');
    const end = script.indexOf('function layoutFrame');
    const compute = new Function(
      `var MIN_FRAME_HEIGHT = 200; var DASHBOARD_VIEW_MAX_HEIGHT = 600; ${script.slice(start, end)}; return computeFrameHeight;`,
    )() as (dimensions: unknown, content: unknown) => number | null;
    expect(compute({ height: 900 }, 1000)).toBe(900);
    expect(compute({ height: 900 }, null)).toBe(900); // fixed ignores the content height
    expect(compute({ height: 100 }, 1000)).toBe(200);
    expect(compute({ maxHeight: 400 }, 1000)).toBe(400);
    expect(compute({ maxHeight: 400 }, 300)).toBe(300);
    expect(compute({ maxHeight: 100 }, 1000)).toBe(200);
    expect(compute(null, 1000)).toBe(600);
    expect(compute({}, 100)).toBe(200);
    expect(compute(null, null)).toBeNull();
    // Invalid dimensions fall back to the next rule.
    expect(compute({ height: Number.NaN, maxHeight: 400 }, 1000)).toBe(400);
    expect(compute({ height: '900', maxHeight: -1 }, 1000)).toBe(600);
  });
});
