import { createHash, timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { getConnInfo } from "hono/bun";
import { config, type WebhookToken } from "./config";

const SCHEME = "Bearer ";
const HEADER_NAME = "Authorization";
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const sha256 = (value: string) => createHash("sha256").update(value).digest();

// Only the configured digests are kept; no plaintext token is ever configured.
const acceptedDigests: Buffer[] = [...config.CARAPA_BRAIN_AUTH_TOKEN_SHA256];

/** True when the token's SHA-256 matches an accepted digest. Every digest is compared. */
export function tokenMatches(supplied: string, digests: Buffer[] = acceptedDigests): boolean {
  const digest = sha256(supplied);
  let matched = false;
  for (const accepted of digests) matched = timingSafeEqual(accepted, digest) || matched;
  return matched;
}

/** Bearer token of the request, or null when the header is absent or not a Bearer one. */
function bearerToken(c: Context): string | null {
  const header = c.req.raw.headers.get(HEADER_NAME) ?? "";
  return header.startsWith(SCHEME) ? header.slice(SCHEME.length) : null;
}

/**
 * Project a webhook token is bound to, or null when the request carries none.
 * Every configured token is compared so timing does not reveal which one matched.
 */
export function webhookProjectOf(
  c: Context,
  tokens: WebhookToken[] = config.CARAPA_BRAIN_WEBHOOK_TOKENS,
): string | null {
  const supplied = bearerToken(c);
  if (supplied === null) return null;
  const digest = sha256(supplied);
  let projectId: string | null = null;
  for (const token of tokens) {
    if (timingSafeEqual(token.digest, digest)) projectId = token.projectId;
  }
  return projectId;
}

/** True when the TCP peer is this container's loopback (never derived from headers). */
function fromLoopback(c: Context): boolean {
  try {
    return LOOPBACK_ADDRESSES.has(getConnInfo(c).remote.address ?? "");
  } catch {
    return false; // no Bun server in env (e.g. in-process requests)
  }
}

/**
 * Runs before every route: a webhook token never authorizes anything a normal token does,
 * so it is refused everywhere except POST /events (public routes included). Requests
 * without a webhook token pass untouched.
 */
export async function webhookRouteGuard(c: Context, next: Next): Promise<Response | void> {
  if (webhookProjectOf(c) !== null && !(c.req.method === "POST" && c.req.path === "/events")) {
    return c.json({ error: "Forbidden", message: "Webhook tokens may only POST webhook_received to /events" }, 403);
  }
  await next();
}

/**
 * Authentication middleware.
 * Validates the Authorization bearer token against the accepted token digests.
 */
export async function authMiddleware(c: Context, next: Next): Promise<Response | void> {
  const token = bearerToken(c);

  if (token === null) {
    return c.json(
      { error: "Unauthorized", message: "Missing or invalid Authorization header" },
      401,
    );
  }

  if (!tokenMatches(token)) {
    return c.json({ error: "Forbidden", message: "Invalid bearer token" }, 403);
  }

  await next();
}

/**
 * Auth for POST /events: a project-bound webhook token is accepted (the handler
 * confines it to webhook_received); agents in this container (brain-emit) post over
 * loopback without a token; every other caller needs a valid bearer token.
 */
export async function eventsAuthMiddleware(c: Context, next: Next): Promise<Response | void> {
  if (webhookProjectOf(c) !== null) {
    // webhookRouteGuard already limited this to POST /events; the handler stamps the project and restricts the type.
    await next();
    return;
  }
  if (c.req.method === "POST" && fromLoopback(c)) {
    await next();
    return;
  }
  return authMiddleware(c, next);
}
