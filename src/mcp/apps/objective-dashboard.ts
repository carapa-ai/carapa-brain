import {
	APPLY_HOST_CONTEXT_JS,
	MCP_APP_MIME_TYPE,
	SEND_JS,
} from "./shared";

/**
 * MCP Apps view for `show_objective_dashboard` (spec 2026-01-26). One static, self-contained HTML
 * document: no runtime file read, no interpolated data, no external resources. Review rules that
 * forbid inline styles/scripts do not apply here: an MCP App must be a single HTML document.
 *
 * The tool result carries a snapshot of the objective's generated dashboard page. The view shows it
 * in a nested iframe with `sandbox="allow-scripts"` (set before `srcdoc`) and never `allow-same-origin`,
 * so the dashboard's scripts run in an opaque origin and cannot reach the view. The view never reads
 * `contentDocument`; the snapshot's fixed reporter posts the height.
 * The `srcdoc` document inherits this view's CSP (`script-src 'unsafe-inline'`: a hash would stop inline
 * dashboard scripts; no network, frames, forms or external resources). `srcdoc` is the only place where
 * data becomes markup. The view makes no calls to the host besides the handshake and size reports.
 *
 * Frame height follows the host's `containerDimensions` (initialize result, then `host-context-changed`):
 * a fixed `height` is filled (the dashboard scrolls inside the frame), a `maxHeight` caps the content
 * height, and with neither the content height is capped at 600 px (chat hosts).
 */
export const OBJECTIVE_DASHBOARD_URI = "ui://carapa-brain/objective-dashboard";
export { MCP_APP_MIME_TYPE };

/* Fixed messages follow the overview's host-native look (see objective-overview.ts). */
const STYLE = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:none;overflow:hidden}
body{color:var(--color-text-primary,light-dark(#1f1e1d,#faf9f5));font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;font-weight:400;line-height:1.5}
#wrap{display:flow-root}
.note{margin:0;padding:16px;color:var(--color-text-secondary,light-dark(#5f5e5a,#b4b2a9));font-size:13px;overflow-wrap:anywhere}
iframe{display:block;width:100%;height:200px;border:0;background:none}
`;

const SCRIPT = `
(function () {
  'use strict';
  var PROTOCOL_VERSION = '2026-01-26';
  var UNAVAILABLE = 'Dashboard unavailable.';
  var MIN_FRAME_HEIGHT = 200;
  var DASHBOARD_VIEW_MAX_HEIGHT = 600;
  var MAX_SIZE = 8200;
  var SANDBOX = 'allow-scripts';
  var wrap = document.getElementById('wrap');
  var root = document.getElementById('app');
  var initId = 1;
  var lastHeight = -1;
  var lastWidth = -1;
  var frame = null;
  var shownHtml = null;
  var containerDimensions = null;
  var contentHeight = null;
${SEND_JS}
  function reportSize() {
    var box = wrap.getBoundingClientRect();
    var height = Math.min(MAX_SIZE, Math.ceil(box.height));
    var width = Math.min(MAX_SIZE, Math.ceil(box.width));
    if (height === lastHeight && width === lastWidth) return;
    lastHeight = height;
    lastWidth = width;
    send({ method: 'ui/notifications/size-changed', params: { width: width, height: height } });
  }

  function show(message) {
    frame = null;
    shownHtml = null;
    contentHeight = null;
    root.textContent = '';
    var note = document.createElement('p');
    note.className = 'note';
    note.textContent = message;
    root.appendChild(note);
    reportSize();
  }

  function isPositive(value) {
    return typeof value === 'number' && isFinite(value) && value > 0;
  }

  /* Height rule (spec containerDimensions): fixed host height is filled exactly (at least MIN_FRAME_HEIGHT);
     a host maxHeight caps the content height; with neither, DASHBOARD_VIEW_MAX_HEIGHT caps it. Returns null
     while the content height is unknown and the host gives no fixed height. */
  function computeFrameHeight(dimensions, content) {
    var fixed = dimensions && isPositive(dimensions.height) ? dimensions.height : 0;
    if (fixed) return Math.max(MIN_FRAME_HEIGHT, Math.floor(fixed));
    if (!isPositive(content)) return null;
    var cap = dimensions && isPositive(dimensions.maxHeight) ? dimensions.maxHeight : DASHBOARD_VIEW_MAX_HEIGHT;
    return Math.max(MIN_FRAME_HEIGHT, Math.min(cap, Math.ceil(content)));
  }

  function layoutFrame() {
    if (frame) {
      var height = computeFrameHeight(containerDimensions, contentHeight);
      if (height !== null) {
        var css = height + 'px';
        if (frame.style.height !== css) frame.style.height = css;
      }
    }
    reportSize();
  }

  function setFrameHeight(value) {
    if (!frame || typeof value !== 'number' || !isFinite(value)) return;
    contentHeight = value;
    layoutFrame();
  }

  /* Merge a (partial) hostContext: containerDimensions is replaced as a whole when present (null clears it). */
  function mergeHostContext(partial) {
    if (!partial || typeof partial !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(partial, 'containerDimensions')) {
      var dimensions = partial.containerDimensions;
      containerDimensions = dimensions && typeof dimensions === 'object' ? dimensions : null;
    }
  }

  function showSnapshot(html) {
    if (frame && html === shownHtml) return;
    shownHtml = html;
    contentHeight = null;
    root.textContent = '';
    var next = document.createElement('iframe');
    next.setAttribute('sandbox', SANDBOX);
    next.setAttribute('referrerpolicy', 'no-referrer');
    next.title = 'Objective dashboard';
    frame = next;
    next.srcdoc = html;
    root.appendChild(next);
    layoutFrame();
  }

  function showToolResult(params) {
    if (!params || typeof params !== 'object') return show(UNAVAILABLE);
    if (params.isError === true) {
      var first = Array.isArray(params.content) ? params.content[0] : null;
      return show(first && typeof first.text === 'string' && first.text ? first.text : UNAVAILABLE);
    }
    var structured = params.structuredContent;
    if (!structured || typeof structured !== 'object' || typeof structured.html !== 'string') return show(UNAVAILABLE);
    showSnapshot(structured.html);
  }
${APPLY_HOST_CONTEXT_JS}
  window.addEventListener('message', function (event) {
    if (frame && event.source === frame.contentWindow) {
      var reported = event.data;
      if (reported && typeof reported === 'object') setFrameHeight(reported.carapaDashboardHeight);
      return;
    }
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    if (message.id === initId && typeof message.method !== 'string') {
      if (message.error || !message.result) return show(UNAVAILABLE);
      containerDimensions = null;
      mergeHostContext(message.result.hostContext);
      applyHostContext(message.result.hostContext);
      layoutFrame();
      send({ method: 'ui/notifications/initialized' });
      return;
    }
    if (message.method === 'ui/notifications/host-context-changed') {
      mergeHostContext(message.params);
      applyHostContext(message.params);
      layoutFrame();
      return;
    }
    if (message.method === 'ui/notifications/tool-result') showToolResult(message.params);
  });

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(reportSize).observe(wrap);
  }

  send({
    id: initId,
    method: 'ui/initialize',
    params: {
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: PROTOCOL_VERSION,
      appInfo: { name: 'carapa-brain-objective-dashboard', version: '1.0.0' },
    },
  });
})();
`;

/* The `srcdoc` document inherits this policy; inline scripts only run if the frame's sandbox allows them. */
const CSP = [
	"default-src 'none'",
	"script-src 'unsafe-inline'",
	"style-src 'unsafe-inline'",
	"img-src data:",
	"connect-src 'none'",
	"frame-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

export const OBJECTIVE_DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Objective dashboard</title>
<style>${STYLE}</style>
</head>
<body>
<div id="wrap"><div id="app"><p class="note">Waiting for the dashboard…</p></div></div>
<script>${SCRIPT}</script>
</body>
</html>
`;
