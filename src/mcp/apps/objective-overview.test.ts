import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { OBJECTIVE_OVERVIEW_HTML } from './objective-overview';

const scripts = [...OBJECTIVE_OVERVIEW_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = scripts[0]?.[1] ?? '';

describe('objective overview view source', () => {
  it('is one inline script pinned by the CSP hash, with no external resources', () => {
    expect(OBJECTIVE_OVERVIEW_HTML.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(scripts).toHaveLength(1);
    expect(OBJECTIVE_OVERVIEW_HTML.match(/<style>/g)).toHaveLength(1);
    const hash = createHash('sha256').update(script, 'utf8').digest('base64');
    const csp = OBJECTIVE_OVERVIEW_HTML.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1];
    expect(csp).toBe(
      `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`,
    );
    expect(OBJECTIVE_OVERVIEW_HTML).not.toMatch(/https?:\/\//);
  });

  it('uses the host-native look and reports the wrapper size', () => {
    expect(OBJECTIVE_OVERVIEW_HTML).not.toContain('text-transform');
    expect(OBJECTIVE_OVERVIEW_HTML).not.toMatch(/font-weight:\s*[67]00/);
    expect(OBJECTIVE_OVERVIEW_HTML).not.toContain('#030303');
    expect(script).not.toContain('documentElement.scrollHeight');
    expect(script).not.toContain('scrollWidth');
    expect(script).toContain('getBoundingClientRect()');
    expect(script).toContain('observe(wrap)');
    expect(script).toContain('4000');
  });

  it('renders untrusted data without HTML or code sinks', () => {
    for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setAttribute']) {
      expect(OBJECTIVE_OVERVIEW_HTML).not.toContain(sink);
    }
    expect(OBJECTIVE_OVERVIEW_HTML).not.toMatch(/\son[a-z]+\s*=/i);
    // No href/src attributes or properties (CSP directive names like `default-src` excluded).
    const withoutCsp = OBJECTIVE_OVERVIEW_HTML.replace(/<meta http-equiv[^>]*>/, '');
    expect(withoutCsp).not.toMatch(/\b(href|src)\b/i);
    expect(script).toContain('textContent');
  });

  it('speaks only the handshake and size messages, never calls back', () => {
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
      'window.parent',
    ]) {
      expect(script).toContain(required);
    }
    // Only these methods are ever sent: every `method:` literal in the script.
    const methods = [...script.matchAll(/method: '([^']+)'/g)].map((m) => m[1]);
    expect(methods.sort()).toEqual(['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/size-changed']);
  });
});
