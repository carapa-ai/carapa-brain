import {
	APPLY_HOST_CONTEXT_JS,
	MCP_APP_MIME_TYPE,
	SEND_JS,
	scriptSha256,
} from "./shared";

/**
 * MCP Apps view for `get_objective_overview` (spec 2026-01-26). One static, self-contained HTML
 * document: no runtime file read, no interpolated data, no external resources. Review rules that
 * forbid inline styles/scripts do not apply here: an MCP App must be a single HTML document.
 * The view is read-only and makes no calls to the host besides the handshake and size reports.
 */
export const OBJECTIVE_OVERVIEW_URI = "ui://carapa-brain/objective-overview";
export { MCP_APP_MIME_TYPE };

/*
 * Styling follows the host's own widget look (flat, transparent, hairlines, sentence case, weights 400/500),
 * not the CLAUDE.md "Dashboard Styling" palette (#030303 / cyan / Space Grotesk): that palette applies to the
 * brain's static dashboards only, never to MCP Apps views. Every fallback color is a `light-dark()` pair
 * behind the MCP standardized host variables; the card border (0.5px, radius 12px) is the host's own (`prefersBorder`); `color-scheme` follows `hostContext.theme` (see applyHostContext).
 */
const STYLE = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:none}
body{color:var(--color-text-primary,light-dark(#1f1e1d,#faf9f5));font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;font-weight:400;line-height:1.5}
#wrap{display:flow-root;padding:16px}
.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.title{font-size:16px;font-weight:500;margin:0;overflow-wrap:anywhere}
h3{font-size:13px;font-weight:500;color:var(--color-text-secondary,light-dark(#5f5e5a,#b4b2a9));margin:0 0 6px}
.muted{color:var(--color-text-secondary,light-dark(#5f5e5a,#b4b2a9));font-size:13px}
.head{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:12px}
.badge{display:inline-block;padding:2px 10px;border-radius:8px;font-size:12px;font-weight:500}
.s-active{color:var(--color-text-info,light-dark(#0c447c,#b5d4f4));background:var(--color-background-info,light-dark(#e6f1fb,#0c3a63))}
.s-achieved{color:var(--color-text-success,light-dark(#27500a,#c0dd97));background:var(--color-background-success,light-dark(#eaf3de,#243d0c))}
.s-failed{color:var(--color-text-danger,light-dark(#791f1f,#f7c1c1));background:var(--color-background-danger,light-dark(#fcebeb,#501313))}
.s-at-risk{color:var(--color-text-warning,light-dark(#633806,#fac775));background:var(--color-background-warning,light-dark(#faeeda,#412402))}
.s-paused,.s-unknown{color:var(--color-text-secondary,light-dark(#444441,#d3d1c7));background:var(--color-background-secondary,light-dark(#f1efe8,#2c2c2a))}
.bar{height:8px;border-radius:8px;background:var(--color-background-secondary,light-dark(#f1efe8,#2c2c2a));overflow:hidden;margin-bottom:4px}
.fill{height:100%;border-radius:8px;background:var(--color-text-info,light-dark(#185fa5,#85b7eb))}
.section{margin-top:14px}
.meta{display:flex;flex-wrap:wrap;gap:4px 18px;margin-top:10px}
table{width:100%;border-collapse:collapse}
td{padding:4px 0;border-bottom:0.5px solid var(--color-border-primary,light-dark(#d9d7cf,#3d3d3a));vertical-align:top;overflow-wrap:anywhere;font-size:13px}
td.k{color:var(--color-text-secondary,light-dark(#5f5e5a,#b4b2a9));padding-right:12px;width:40%}
ul{list-style:none;margin:0;padding:0}
li{display:flex;justify-content:space-between;gap:12px;padding:4px 0;border-bottom:0.5px solid var(--color-border-primary,light-dark(#d9d7cf,#3d3d3a));font-size:13px}
li span:first-child{overflow-wrap:anywhere}
li span:last-child{white-space:nowrap}
`;

const SCRIPT = `
(function () {
  'use strict';
  var PROTOCOL_VERSION = '2026-01-26';
  var UNAVAILABLE = 'Objective overview unavailable.';
  var KNOWN_STATUSES = ['active', 'at-risk', 'achieved', 'failed', 'paused'];
  var MAX_SIZE = 4000;
  var wrap = document.getElementById('wrap');
  var root = document.getElementById('app');
  var initId = 1;
  var lastHeight = -1;
  var lastWidth = -1;
${SEND_JS}
  function reportSize() {
    var box = wrap.getBoundingClientRect();
    var style = window.getComputedStyle(wrap);
    var height = Math.min(MAX_SIZE, Math.ceil(box.height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0)));
    var width = Math.min(MAX_SIZE, Math.ceil(box.width + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0)));
    if (height === lastHeight && width === lastWidth) return;
    lastHeight = height;
    lastWidth = width;
    send({ method: 'ui/notifications/size-changed', params: { width: width, height: height } });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(value) {
    if (typeof value !== 'string') return '';
    var date = new Date(value);
    if (isNaN(date.getTime())) return value;
    return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }

  function formatMetric(value) {
    return typeof value === 'number' && isFinite(value) ? Math.round(value * 100) / 100 : value;
  }

  function section(title) {
    var box = el('div', 'section');
    box.appendChild(el('h3', '', title));
    root.appendChild(box);
    return box;
  }

  function show(message) {
    root.textContent = '';
    root.appendChild(el('p', 'muted', message));
    reportSize();
  }

  function render(data) {
    root.textContent = '';

    var title = typeof data.title === 'string' && data.title ? data.title : data.objectiveId;
    var status = typeof data.dashboardStatus === 'string' ? data.dashboardStatus : '';
    var known = KNOWN_STATUSES.indexOf(status) >= 0;
    var hasProgress = typeof data.progress === 'number' && isFinite(data.progress);
    var percent = hasProgress ? Math.max(0, Math.min(100, data.progress)) : 0;

    root.appendChild(el('h2', 'sr-only', title + ': ' + (status || 'unknown') + (hasProgress ? ', ' + Math.round(percent) + '%' : '')));
    var head = el('div', 'head');
    head.appendChild(el('p', 'title', title));
    head.appendChild(el('span', 'badge s-' + (known ? status : 'unknown'), status || 'unknown'));
    root.appendChild(head);

    var bar = el('div', 'bar');
    var fill = el('div', 'fill');
    fill.style.width = percent + '%';
    bar.appendChild(fill);
    root.appendChild(bar);
    root.appendChild(el('div', 'muted', hasProgress ? Math.round(percent) + '% complete' : 'no progress'));

    var meta = el('div', 'meta');
    if (typeof data.deadline === 'string' && data.deadline) meta.appendChild(el('span', 'muted', 'Deadline: ' + data.deadline));
    if (typeof data.lastAssessedAt === 'string' && data.lastAssessedAt) {
      meta.appendChild(el('span', 'muted', 'Last assessed: ' + formatTime(data.lastAssessedAt)));
    }
    if (meta.childNodes.length) root.appendChild(meta);

    var metrics = data.metrics && typeof data.metrics === 'object' ? data.metrics : {};
    var keys = Object.keys(metrics);
    var omitted = typeof data.metricsOmitted === 'number' && data.metricsOmitted > 0 ? data.metricsOmitted : 0;
    if (keys.length || omitted) {
      var metricsBox = section('Metrics');
      if (keys.length) {
        var table = el('table');
        keys.forEach(function (key) {
          var row = el('tr');
          row.appendChild(el('td', 'k', key));
          row.appendChild(el('td', 'v', formatMetric(metrics[key])));
          table.appendChild(row);
        });
        metricsBox.appendChild(table);
      }
      if (omitted) metricsBox.appendChild(el('div', 'muted', omitted + ' more metrics not shown'));
    }

    var events = Array.isArray(data.recentEvents) ? data.recentEvents : [];
    if (events.length) {
      var eventsBox = section('Recent events');
      var list = el('ul');
      events.forEach(function (event) {
        if (!event || typeof event !== 'object') return;
        var item = el('li');
        item.appendChild(el('span', '', event.type));
        item.appendChild(el('span', 'muted', formatTime(event.timestamp)));
        list.appendChild(item);
      });
      eventsBox.appendChild(list);
    }

    var report = data.latestReport;
    if (report && typeof report === 'object' && typeof report.filename === 'string') {
      var reportBox = section('Latest report');
      reportBox.appendChild(el('div', '', report.filename));
    }

    reportSize();
  }

  function showToolResult(params) {
    if (!params || params.isError === true) return show(UNAVAILABLE);
    var first = Array.isArray(params.content) ? params.content[0] : null;
    if (!first || typeof first.text !== 'string') return show(UNAVAILABLE);
    var data;
    try {
      data = JSON.parse(first.text);
    } catch (err) {
      return show(UNAVAILABLE);
    }
    if (!data || typeof data !== 'object' || typeof data.objectiveId !== 'string') return show(UNAVAILABLE);
    render(data);
  }
${APPLY_HOST_CONTEXT_JS}
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    if (message.id === initId && typeof message.method !== 'string') {
      if (message.error || !message.result) return show(UNAVAILABLE);
      applyHostContext(message.result.hostContext);
      send({ method: 'ui/notifications/initialized' });
      return;
    }
    if (message.method === 'ui/notifications/tool-result') showToolResult(message.params);
  });

  if (typeof ResizeObserver === 'function') new ResizeObserver(reportSize).observe(wrap);

  send({
    id: initId,
    method: 'ui/initialize',
    params: {
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: PROTOCOL_VERSION,
      appInfo: { name: 'carapa-brain-objective-overview', version: '1.0.0' },
    },
  });
})();
`;

const SCRIPT_SHA256 = scriptSha256(SCRIPT);

const CSP = [
	"default-src 'none'",
	`script-src 'sha256-${SCRIPT_SHA256}'`,
	"style-src 'unsafe-inline'",
	"img-src data:",
	"connect-src 'none'",
	"frame-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

export const OBJECTIVE_OVERVIEW_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Objective overview</title>
<style>${STYLE}</style>
</head>
<body>
<div id="wrap"><div id="app"><p class="muted">Waiting for objective data…</p></div></div>
<script>${SCRIPT}</script>
</body>
</html>
`;
