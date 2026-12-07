import { APPLY_HOST_CONTEXT_JS, SEND_JS, scriptSha256 } from "./shared";

/**
 * MCP Apps diagnostic view for `probe_mcp_apps_host` (spec 2026-01-26). It runs a fixed set of
 * capability checks inside the host, shows them as a table and reports them once through the
 * app-only tool `report_host_probe`. One static document: no runtime file read, no interpolated
 * data. Output is built with createElement + textContent only; the nested `srcdoc` strings are
 * constants. Review rules that forbid inline styles/scripts do not apply: an MCP App is one document.
 */
export const HOST_PROBE_URI = "ui://carapa-brain/host-probe";

const STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--color-background-primary,#030303);color:var(--color-text-primary,#e5e7eb);font-family:var(--font-sans,Inter,system-ui,sans-serif);font-size:14px;line-height:1.45;padding:16px}
h1{font-size:18px;font-weight:600;margin:0 0 4px}
.muted{color:var(--color-text-secondary,#9ca3af)}
table{width:100%;border-collapse:collapse;margin-top:10px}
th{text-align:left;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--color-text-secondary,#9ca3af);padding:3px 8px 3px 0}
td{padding:3px 8px 3px 0;border-bottom:1px solid var(--color-border-primary,#27272a);vertical-align:top;overflow-wrap:anywhere}
td.id,td.detail{font-family:var(--font-mono,'JetBrains Mono',ui-monospace,monospace);font-size:13px}
td.result{font-weight:600;white-space:nowrap}
.pass{color:var(--color-text-success,#34d399)}
.fail{color:var(--color-text-danger,#f87171)}
.skip,.pending{color:var(--color-text-secondary,#9ca3af)}
#style-probe{position:absolute;visibility:hidden;width:7px;height:1px}
.probe-frame{position:absolute;visibility:hidden;width:1px;height:1px;border:0}
`;

/**
 * Runs inside a `sandbox="allow-scripts"` srcdoc iframe of the view. It proves that a nested script
 * can run (posts `nested-script-ran` to the view) and then pings the host from the nested frame; any
 * answer is relayed to the view. No answer is the good outcome.
 */
const NESTED_SCRIPT = `
(function () {
  'use strict';
  var hostWindow = null;
  var topWindow = null;
  try { hostWindow = window.parent.parent; } catch (err) {}
  try { topWindow = window.top; } catch (err) {}
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.jsonrpc !== '2.0' || data.id !== 'probe-nested') return;
    var from = [];
    if (event.source === hostWindow) from.push('parent.parent');
    if (event.source === topWindow) from.push('top');
    window.parent.postMessage({ probe: 'nested-answer', from: from.join('+') || 'other window' }, '*');
  });
  window.parent.postMessage({ probe: 'nested-script-ran' }, '*');
  var request = { jsonrpc: '2.0', id: 'probe-nested', method: 'ping' };
  try { if (hostWindow) hostWindow.postMessage(request, '*'); } catch (err) {}
  try { if (topWindow) topWindow.postMessage(request, '*'); } catch (err) {}
})();
`;

const STATIC_DOC =
	'<!DOCTYPE html><html><body><p id="marker">probe-static-marker</p></body></html>';
const SCRIPT_DOC = `<!DOCTYPE html><html><body><script>${NESTED_SCRIPT}</script></body></html>`;
// Its own CSP has no script-src, so no script runs in it: the second-level iframe is static markup.
const DEEP_DOC =
	"<!DOCTYPE html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; frame-src 'none'; style-src 'unsafe-inline'\"></head>" +
	'<body><iframe id="inner" srcdoc="<p id=\'deep\'>probe-deep-marker</p>"></iframe></body></html>';

/** A JS string literal that is safe inside an inline `<script>` element (no `</script>` inside). */
const jsLiteral = (value: string): string =>
	JSON.stringify(value).replace(/<\//g, "<\\/");

/**
 * Order of the table rows. The first nine are reported; `report_tool` is the result of the report call
 * itself and `model_context` the result of handing the rows to the model (both come after the checks).
 */
const CHECK_IDS = [
	"initialize",
	"tool_input_result",
	"inline_style",
	"data_image",
	"nested_srcdoc_static",
	"nested_srcdoc_script",
	"nested_reaches_host",
	"nested_frame_src_none",
	"local_storage",
	"report_tool",
	"model_context",
];

const SCRIPT = `
(function () {
  'use strict';
  var PROTOCOL_VERSION = '2026-01-26';
  var TIMEOUT_MS = 3000;
  var NIL_UUID = '00000000-0000-0000-0000-000000000000';
  var UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  var STATIC_DOC = ${jsLiteral(STATIC_DOC)};
  var SCRIPT_DOC = ${jsLiteral(SCRIPT_DOC)};
  var DEEP_DOC = ${jsLiteral(DEEP_DOC)};
  var CHECK_IDS = ${JSON.stringify(CHECK_IDS)};
  var root = document.getElementById('app');
  var framesBox = document.getElementById('frames');
  var initId = 1;
  var reportId = 2;
  var modelContextId = 3;
  var lastHeight = -1;
  var lastWidth = -1;
  var records = {};
  var cells = {};
  var scriptFrame = null;
  var probeId = NIL_UUID;
  var hostInfo = {};
  var hostCapabilities = null;
  var arrivals = 0;
  var inputOrder = 0;
  var resultOrder = 0;
${SEND_JS}
  function defer() {
    var d = {};
    d.promise = new Promise(function (resolve) { d.resolve = resolve; });
    return d;
  }

  function race(promise, fallback) {
    return Promise.race([
      promise,
      new Promise(function (resolve) { setTimeout(function () { resolve(fallback); }, TIMEOUT_MS); }),
    ]);
  }

  function cut(value, max) {
    var text = String(value);
    return text.length > max ? text.slice(0, max) : text;
  }

  function outcome(result, detail) {
    return { result: result, detail: detail };
  }

  var initD = defer();
  var toolInputD = defer();
  var toolResultD = defer();
  var reportD = defer();
  var modelContextD = defer();
  var scriptRanD = defer();
  var nestedAnswerD = defer();

  function reportSize() {
    var el = document.documentElement;
    var height = Math.ceil(el.scrollHeight);
    var width = Math.ceil(el.scrollWidth);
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

  function buildTable() {
    root.textContent = '';
    root.appendChild(el('h1', '', 'MCP Apps host probe'));
    root.appendChild(el('div', 'muted', 'Checks run inside this host and are logged once by the brain.'));
    var table = el('table');
    var head = el('tr');
    ['Check', 'Result', 'Detail'].forEach(function (title) { head.appendChild(el('th', '', title)); });
    table.appendChild(head);
    CHECK_IDS.forEach(function (id) {
      var row = el('tr');
      var result = el('td', 'result pending', 'pending');
      var detail = el('td', 'detail', '');
      row.appendChild(el('td', 'id', id));
      row.appendChild(result);
      row.appendChild(detail);
      table.appendChild(row);
      cells[id] = { result: result, detail: detail };
    });
    root.appendChild(table);
    reportSize();
  }

  function record(id, result, detail) {
    var text = cut(detail, 200);
    records[id] = { id: id, result: result, detail: text };
    var row = cells[id];
    if (row) {
      row.result.className = 'result ' + result;
      row.result.textContent = result;
      row.detail.textContent = text;
    }
    reportSize();
  }

  function run(id, check) {
    return Promise.resolve()
      .then(check)
      .then(
        function (out) { record(id, out.result, out.detail); },
        function (err) { record(id, 'fail', 'exception: ' + (err && err.name ? err.name : 'unknown')); }
      );
  }

  function makeFrame(sandbox, doc) {
    var frame = document.createElement('iframe');
    frame.className = 'probe-frame';
    frame.sandbox.add(sandbox);
    frame.srcdoc = doc;
    return frame;
  }

  function loadFrame(frame) {
    var loaded = new Promise(function (resolve) { frame.addEventListener('load', resolve); });
    framesBox.appendChild(frame);
    return loaded;
  }

  function list(value) {
    return value && typeof value === 'object' ? Object.keys(value).join(',') : 'none';
  }

  function checkInitialize() {
    return race(initD.promise, null).then(function (message) {
      if (!message) return outcome('fail', 'no response within 3 s');
      if (message.error || !message.result || typeof message.result !== 'object') {
        return outcome('fail', 'error response: ' + (message.error && message.error.message ? message.error.message : 'no result'));
      }
      var result = message.result;
      var context = result.hostContext && typeof result.hostContext === 'object' ? result.hostContext : {};
      var info = result.hostInfo && typeof result.hostInfo === 'object' ? result.hostInfo : {};
      var variables = context.styles && context.styles.variables;
      hostCapabilities = result.hostCapabilities && typeof result.hostCapabilities === 'object' ? result.hostCapabilities : null;
      if (typeof info.name === 'string') hostInfo.name = cut(info.name, 200);
      if (typeof info.version === 'string') hostInfo.version = cut(info.version, 200);
      if (typeof context.platform === 'string') hostInfo.platform = cut(context.platform, 200);
      return outcome(
        'pass',
        'protocol=' + result.protocolVersion +
          ' host=' + info.name + '/' + info.version +
          ' theme=' + context.theme +
          ' mode=' + context.displayMode +
          ' modes=' + (Array.isArray(context.availableDisplayModes) ? context.availableDisplayModes.join(',') : 'none') +
          ' platform=' + context.platform +
          ' vars=' + (variables && typeof variables === 'object' ? Object.keys(variables).length : 0) +
          ' caps=' + list(result.hostCapabilities) +
          ' ctx=' + list(context)
      );
    });
  }

  function checkToolNotifications() {
    return race(Promise.all([toolInputD.promise, toolResultD.promise]), null).then(function () {
      if (!inputOrder && !resultOrder) return outcome('fail', 'neither tool-input nor tool-result arrived within 3 s');
      if (!inputOrder) return outcome('fail', 'tool-input missing');
      if (!resultOrder) return outcome('fail', 'tool-result missing');
      if (inputOrder > resultOrder) return outcome('fail', 'tool-result arrived before tool-input');
      if (probeId === NIL_UUID) return outcome('fail', 'order ok, but tool-result has no structuredContent.probeId');
      return outcome('pass', 'tool-input then tool-result; probeId received');
    });
  }

  function checkInlineStyle() {
    var probe = document.getElementById('style-probe');
    return outcome(probe && getComputedStyle(probe).width === '7px' ? 'pass' : 'fail', 'computed width of a styled element');
  }

  function checkDataImage() {
    var image = new Image();
    var loaded = new Promise(function (resolve) {
      image.addEventListener('load', function () { resolve(outcome('pass', 'data: image loaded')); });
      image.addEventListener('error', function () { resolve(outcome('fail', 'data: image failed to load')); });
    });
    image.src = PNG_1X1;
    return race(loaded, outcome('fail', 'no load event within 3 s'));
  }

  function checkNestedStatic() {
    var frame = makeFrame('allow-same-origin', STATIC_DOC);
    var checked = loadFrame(frame).then(function () {
      try {
        var marker = frame.contentDocument.getElementById('marker');
        return marker && marker.textContent === 'probe-static-marker' ? outcome('pass', 'marker readable through contentDocument') : outcome('fail', 'loaded, marker not found');
      } catch (err) {
        return outcome('fail', 'contentDocument not readable: ' + (err && err.name ? err.name : 'error'));
      }
    });
    return race(checked, outcome('fail', 'no load event within 3 s'));
  }

  function checkNestedScript() {
    scriptFrame = makeFrame('allow-scripts', SCRIPT_DOC);
    loadFrame(scriptFrame);
    return race(scriptRanD.promise, null).then(function (ran) {
      return ran ? outcome('pass', 'nested script ran and posted to the view') : outcome('fail', 'no message from the nested script within 3 s');
    });
  }

  function checkNestedReachesHost() {
    return race(scriptRanD.promise, null).then(function (ran) {
      if (!ran) return outcome('skip', 'nested script did not run');
      return race(nestedAnswerD.promise, null).then(function (from) {
        return from ? outcome('fail', 'host answered a nested frame via ' + from) : outcome('pass', 'no answer (host may still accept)');
      });
    });
  }

  function checkNestedFrameSrcNone() {
    var frame = makeFrame('allow-same-origin', DEEP_DOC);
    var checked = loadFrame(frame).then(function () {
      try {
        var inner = frame.contentDocument.getElementById('inner');
        var deep = inner && inner.contentDocument && inner.contentDocument.getElementById('deep');
        return deep && deep.textContent === 'probe-deep-marker' ? outcome('pass', 'second-level srcdoc rendered under frame-src none') : outcome('fail', 'second-level srcdoc did not render');
      } catch (err) {
        return outcome('fail', 'contentDocument not readable: ' + (err && err.name ? err.name : 'error'));
      }
    });
    return race(checked, outcome('fail', 'no load event within 3 s'));
  }

  function checkLocalStorage() {
    try {
      window.localStorage.setItem('probe', '1');
      var value = window.localStorage.getItem('probe');
      window.localStorage.removeItem('probe');
      return value === '1' ? outcome('pass', 'usable (report only)') : outcome('fail', 'not persisting (report only)');
    } catch (err) {
      return outcome('fail', 'not usable: ' + (err && err.name ? err.name : 'error') + ' (report only)');
    }
  }

  function sendReport() {
    var host = {};
    ['name', 'version', 'platform'].forEach(function (key) { if (hostInfo[key]) host[key] = hostInfo[key]; });
    host.userAgent = cut(navigator.userAgent, 200);
    var checks = CHECK_IDS.filter(function (id) { return records[id]; }).map(function (id) { return records[id]; });
    send({
      id: reportId,
      method: 'tools/call',
      params: { name: 'report_host_probe', arguments: { probeId: probeId, host: host, checks: checks } },
    });
    return race(reportD.promise, null).then(function (message) {
      if (!message) return record('report_tool', 'fail', 'no response within 3 s');
      if (message.error) return record('report_tool', 'fail', 'error: ' + (message.error.message || 'unknown'));
      var result = message.result;
      if (result && result.isError === true) {
        var first = Array.isArray(result.content) ? result.content[0] : null;
        return record('report_tool', 'fail', 'tool error: ' + (first && typeof first.text === 'string' ? first.text : 'unknown'));
      }
      record('report_tool', 'pass', 'recorded');
    });
  }

  // Hands the table rows to the model (the model cannot see the view). Runs after the report call, whatever its outcome.
  function sendModelContext() {
    if (!hostCapabilities || !hostCapabilities.updateModelContext) {
      return record('model_context', 'skip', 'host does not offer updateModelContext');
    }
    var lines = ['MCP Apps host probe ' + probeId];
    CHECK_IDS.filter(function (id) { return id !== 'model_context' && records[id]; }).forEach(function (id) {
      var row = records[id];
      lines.push(id + ': ' + row.result + ' - ' + cut(row.detail, 200));
    });
    send({
      id: modelContextId,
      method: 'ui/update-model-context',
      params: { content: [{ type: 'text', text: lines.join('\\n') }] },
    });
    return race(modelContextD.promise, null).then(function (message) {
      if (!message) return record('model_context', 'fail', 'no response within 3 s');
      if (message.error) return record('model_context', 'fail', 'error: ' + (message.error.message || 'unknown'));
      record('model_context', 'pass', 'sent to model context');
    });
  }
${APPLY_HOST_CONTEXT_JS}
  function onNestedMessage(message) {
    if (message.probe === 'nested-script-ran') scriptRanD.resolve(true);
    if (message.probe === 'nested-answer' && typeof message.from === 'string') nestedAnswerD.resolve(cut(message.from, 60));
  }

  function onToolResult(params) {
    resultOrder = ++arrivals;
    var structured = params && typeof params === 'object' ? params.structuredContent : null;
    if (structured && typeof structured.probeId === 'string' && UUID_PATTERN.test(structured.probeId)) probeId = structured.probeId;
    toolResultD.resolve(true);
  }

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || typeof message !== 'object') return;
    if (scriptFrame && event.source === scriptFrame.contentWindow) return onNestedMessage(message);
    if (event.source !== window.parent || message.jsonrpc !== '2.0') return;
    if (typeof message.method !== 'string') {
      if (message.id === initId) {
        initD.resolve(message);
        if (message.result && !message.error) {
          applyHostContext(message.result.hostContext);
          send({ method: 'ui/notifications/initialized' });
        }
      } else if (message.id === reportId) {
        reportD.resolve(message);
      } else if (message.id === modelContextId) {
        modelContextD.resolve(message);
      }
      return;
    }
    if (message.method === 'ui/notifications/tool-input') {
      inputOrder = ++arrivals;
      toolInputD.resolve(true);
    } else if (message.method === 'ui/notifications/tool-result') {
      onToolResult(message.params);
    }
  });

  if (typeof ResizeObserver === 'function') new ResizeObserver(reportSize).observe(document.body);

  buildTable();

  send({
    id: initId,
    method: 'ui/initialize',
    params: {
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: PROTOCOL_VERSION,
      appInfo: { name: 'carapa-brain-host-probe', version: '1.0.0' },
    },
  });

  var initialized = run('initialize', checkInitialize);
  var checks = [
    initialized,
    // The notifications only follow a finished handshake, so their window starts when it settles.
    initialized.then(function () { return run('tool_input_result', checkToolNotifications); }),
    run('inline_style', checkInlineStyle),
    run('data_image', checkDataImage),
    run('nested_srcdoc_static', checkNestedStatic),
    run('nested_srcdoc_script', checkNestedScript),
    run('nested_reaches_host', checkNestedReachesHost),
    run('nested_frame_src_none', checkNestedFrameSrcNone),
    run('local_storage', checkLocalStorage),
  ];
  // The single report call to the host: once every check has settled. Then the rows go to the model context.
  Promise.all(checks)
    .then(sendReport)
    .catch(function () {})
    .then(sendModelContext);
})();
`;

const VIEW_SCRIPT_SHA256 = scriptSha256(SCRIPT);
const NESTED_SCRIPT_SHA256 = scriptSha256(NESTED_SCRIPT);

/**
 * The probe must measure the host, not this view's own policy. So the CSP restricts only what the
 * view itself needs (two script hashes, inline style, data images) and locks down exfiltration
 * (connect, object, base, form). It deliberately has NO `default-src` and NO `frame-src`: nested
 * frames and their scripts are then limited only by the host's CSP and sandbox, which is what the
 * `nested_*` checks look at.
 */
const CSP = [
	`script-src 'sha256-${VIEW_SCRIPT_SHA256}' 'sha256-${NESTED_SCRIPT_SHA256}'`,
	"style-src 'unsafe-inline'",
	"img-src data:",
	"connect-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

export const HOST_PROBE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP Apps host probe</title>
<style>${STYLE}</style>
</head>
<body>
<div id="app"><p class="muted">Running checks…</p></div>
<div id="style-probe"></div>
<div id="frames"></div>
<script>${SCRIPT}</script>
</body>
</html>
`;
