import { createHash } from "node:crypto";

/** Pieces shared by the MCP Apps views (spec 2026-01-26): MIME type, CSP hash and the view-side handshake helpers. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/** Base64 sha256 of an inline script's exact text, as used in a CSP `'sha256-…'` source. */
export function scriptSha256(script: string): string {
	return createHash("sha256").update(script, "utf8").digest("base64");
}

/** Sends a JSON-RPC message to the host (the parent window). Needs no other helper. */
export const SEND_JS = `
  function send(message) {
    message.jsonrpc = '2.0';
    window.parent.postMessage(message, '*');
  }
`;

/** Applies the host's style variables and theme from a `hostContext`. Needs no other helper. */
export const APPLY_HOST_CONTEXT_JS = `
  function applyHostContext(context) {
    if (!context || typeof context !== 'object') return;
    var variables = context.styles && context.styles.variables;
    if (variables && typeof variables === 'object') {
      Object.keys(variables).forEach(function (name) {
        var value = variables[name];
        if (name.indexOf('--') === 0 && typeof value === 'string') document.documentElement.style.setProperty(name, value);
      });
    }
    if (context.theme === 'light' || context.theme === 'dark') document.documentElement.style.colorScheme = context.theme;
  }
`;
