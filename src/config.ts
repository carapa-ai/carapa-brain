import { z } from 'zod';
import { join } from 'node:path';

// api-relay sandboxes provide the board credential as BOARD_TOKEN. Use it only
// when CARAPA_BOARD_API_TOKEN is not set.
export function applyBoardTokenAlias(env: NodeJS.ProcessEnv): void {
  if (!env.CARAPA_BOARD_API_TOKEN && env.BOARD_TOKEN) {
    env.CARAPA_BOARD_API_TOKEN = env.BOARD_TOKEN;
  }
}

const BOARD_RELAY_URL = 'http://api-relay:8080/board-api';
const RELAY_BASE_PREFIX = 'http://api-relay:8080/';
// api-relay overwrites the Authorization header with the container's board token;
// this non-secret value only satisfies the brain's own "token present" guards.
const RELAY_TOKEN_PLACEHOLDER = 'relay-injected';

/**
 * In a CarapaBox relay sandbox (ANTHROPIC_BASE_URL / OPENAI_BASE_URL point at api-relay)
 * default BOARD_URL to the relay's board route and supply a placeholder token. An explicit
 * non-blank BOARD_URL always wins (it gets the placeholder too when it is the relay route);
 * `BOARD_RELAY_DEFAULT=off` disables. Returns true when BOARD_URL was set here.
 */
export function applyBoardRelayDefault(env: NodeJS.ProcessEnv): boolean {
  if (env.BOARD_RELAY_DEFAULT === 'off') return false;
  const explicitUrl = env.BOARD_URL?.trim();
  if (explicitUrl) {
    // An explicit relay BOARD_URL still gets the placeholder: api-relay injects the real token.
    if (explicitUrl === BOARD_RELAY_URL && !env.CARAPA_BOARD_API_TOKEN && !env.BOARD_TOKEN) {
      env.BOARD_TOKEN = RELAY_TOKEN_PLACEHOLDER;
    }
    return false;
  }
  const inRelay = [env.ANTHROPIC_BASE_URL, env.OPENAI_BASE_URL].some((u) => u?.startsWith(RELAY_BASE_PREFIX));
  if (!inRelay) return false;
  env.BOARD_URL = BOARD_RELAY_URL;
  if (!env.CARAPA_BOARD_API_TOKEN && !env.BOARD_TOKEN) env.BOARD_TOKEN = RELAY_TOKEN_PLACEHOLDER;
  return true;
}
/** True when this process's BOARD_URL came from the relay default (logged once at startup). */
export const boardRelayDefaulted = applyBoardRelayDefault(process.env);
applyBoardTokenAlias(process.env);

const csvList = (def: string) =>
  z.string().default(def).transform((v) => v.split(',').map((t) => t.trim()).filter(Boolean));

/** Parse `[label:]<sha256 hex>` entries; the optional label only names the caller for operators. */
export function parseTokenHashes(entries: string[]): Buffer[] | string {
  const digests: Buffer[] = [];
  for (const entry of entries) {
    const hex = entry.slice(entry.lastIndexOf(':') + 1).trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) return `"${entry}" is not a SHA-256 hex digest`;
    digests.push(Buffer.from(hex, 'hex'));
  }
  return digests;
}

export interface WebhookToken {
  projectId: string;
  digest: Buffer;
}

/** Parse `<project_id>:<sha256 hex>` entries; each token is bound to exactly one project. */
export function parseWebhookTokens(entries: string[]): WebhookToken[] | string {
  const tokens: WebhookToken[] = [];
  for (const entry of entries) {
    const sep = entry.lastIndexOf(':');
    const projectId = entry.slice(0, sep).trim();
    const hex = entry.slice(sep + 1).trim();
    if (sep < 0 || projectId === '') return `"${entry}" must be <project_id>:<sha256 hex>`;
    if (!/^[0-9a-f]{64}$/i.test(hex)) return `"${entry}" does not end in a SHA-256 hex digest`;
    tokens.push({ projectId, digest: Buffer.from(hex, 'hex') });
  }
  return tokens;
}

/** Comma-separated env list run through `parse`; a string result becomes a config validation issue. */
const tokenList = <T>(parse: (entries: string[]) => T | string) =>
  csvList('').transform((entries, ctx) => {
    const parsed = parse(entries);
    if (typeof parsed === 'string') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed });
      return z.NEVER;
    }
    return parsed;
  });

const configSchema = z.object({
  PORT: z.coerce.number().default(3100),
  /** Comma-separated SHA-256 digests of accepted inbound bearer tokens, each optionally prefixed with `label:`. */
  CARAPA_BRAIN_AUTH_TOKEN_SHA256: tokenList(parseTokenHashes),
  /** Comma-separated `<project_id>:<sha256 hex>` webhook tokens; each may only POST `webhook_received` for its project. */
  CARAPA_BRAIN_WEBHOOK_TOKENS: tokenList(parseWebhookTokens),
  /** Direct group mount (no projectId nesting). Used when projectId is unavailable. */
  GROUP_DIR: z.preprocess(
    // A stack .env line such as `GROUP_DIR=` yields "", which .default() keeps;
    // joined with a subfolder it would resolve against the process cwd (the repo).
    (value) => (value === '' ? undefined : value),
    z.string().default('/workspace/group'),
  ),
  LOG_LEVEL: z
    .enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
    .default('info'),
  /**
   * File the server process mirrors its log lines to (size-rotated JSON lines).
   * Unset: `${GROUP_DIR}/logs/brain.log`; empty string: disabled.
   */
  BRAIN_LOG_FILE: z.string().optional(),
  /** Directory where board-initiated runs are written — checked before graceful restart. */
  IPC_RUNS_DIR: z.string().default('/workspace/ipc/runs'),
  /**
   * Directory where brain assessment runs are written (args.json, prompt.txt, output.v1.jsonl).
   * Must be outside the board's IPC runs dir so the board's processIpcFiles never picks up brain output.
   */
  BRAIN_RUN_DIR: z.string().default('/workspace/ipc/brain-runs'),
  /** Minutes of drain with ready queued runs before the user is alerted once per episode (0 = disabled). */
  DRAIN_ALERT_MINUTES: z.coerce.number().int().nonnegative().default(45),
  /** Agent command to use for assessments. */
  AGENT_CMD: z.string().default('claude'),
  /** Model to pass to the agent (empty = use agent default). */
  AGENT_MODEL: z.string().default(''),
  /** CarapaBoard base URL for MCP tool calls (e.g. http://localhost:3000). */
  BOARD_URL: z.string().optional(),
  BOARD_RELAY_DEFAULT: z.enum(['on', 'off']).default('on'),
  /** Group folder for memory API calls. Required for parent-level objectives where projectId can't be derived from path. */
  MEMORY_PROJECT: z.string().optional(),
  /** Supersede board memories whose pending status the decision ledger has resolved ('off' disables). */
  MEMORY_STATUS_SYNC: z.enum(['on', 'off']).default('on'),
  /** Bearer token for authenticating with CarapaBoard MCP endpoint. */
  CARAPA_BOARD_API_TOKEN: z.string().optional(),
  /** Maximum number of recent events to include in assessment context. */
  MAX_CONTEXT_EVENTS: z.coerce.number().default(50),
  /** Maximum time (ms) to wait for an LLM assessment before timing out. */
  ASSESSMENT_TIMEOUT_MS: z.coerce.number().default(600_000),
  /** Extra time (ms) to keep polling for exit_code after ASSESSMENT_TIMEOUT_MS fires. 0 disables the grace window. */
  ASSESSMENT_TIMEOUT_GRACE_MS: z.coerce.number().min(0).default(120_000),
  /** Minutes since last assessment within which a startup enqueue is skipped (cooldown). */
  STARTUP_COOLDOWN_MINUTES: z.coerce.number().default(10),
  /** Max time (ms) to wait for the curator before running the agent without a brief. */
  CURATOR_TIMEOUT_MS: z.coerce.number().default(60000),
  /** Max time (ms) for the post-session reflection LLM call. */
  REFLECTION_TIMEOUT_MS: z.coerce.number().default(120000),
  /** Max time (ms) for the reflector condensation LLM call. */
  REFLECTOR_TIMEOUT_MS: z.coerce.number().default(180000),
  /** Minimum output token budget for the reflector condensation LLM call. */
  REFLECTOR_CONDENSE_MAX_TOKENS: z.coerce.number().default(16384),
  /** Max input chars per reflector LLM call; larger rules files are condensed in '## ' section chunks. */
  REFLECTOR_CHUNK_MAX_CHARS: z.coerce.number().default(30000),
  /** Absolute byte budget for the condensed rules file; the reflector asks the LLM for at most this much. */
  REFLECTOR_TARGET_BYTES: z.coerce.number().default(20000),
  /** Character budget for the Recent Events section of the curator input (each line capped at 800 chars). */
  CURATOR_EVENTS_MAX_CHARS: z.coerce.number().default(16000),
  /** Maximum characters of the handoff section injected into the run prompt. */
  HANDOFF_MAX_CHARS: z.coerce.number().default(8000),
  /** Comma-separated trigger types whose runs skip the curator and run without a brief (empty = skip nothing). */
  CURATOR_SKIP_TRIGGER_TYPES: csvList('task_completed,self_reminder'),
  RUN_MEMORY_RECALL_LIMIT: z.coerce.number().default(8),
  /** Max auto-recalled memory lines for verify runs (task_completed, board_started, box_started); 0 skips the section. */
  RUN_MEMORY_RECALL_VERIFY_LIMIT: z.coerce.number().default(2),
  /** Max auto-recalled keyword memory lines for task_question and task_failed runs. */
  RUN_MEMORY_RECALL_TASK_EVENT_LIMIT: z.coerce.number().default(4),
  /** Max newest decision/preference memories appended to non-verify run prompts regardless of the query; 0 disables. */
  RUN_MEMORY_RECENT_LIMIT: z.coerce.number().default(2),
  /** Look-back window (hours) for the recent decisions block. */
  RUN_MEMORY_RECENT_HOURS: z.coerce.number().default(36),
  /** Whether to run the curator context-synthesis step before agent invocation (default off; "true" or any value other than "false" enables). */
  CURATOR_ENABLED: z.string().default('false').transform((v) => v !== 'false'),
  /** Number of consecutive agent failures before an alert is sent to the objective's chat. */
  CONSECUTIVE_FAILURE_ALERT_THRESHOLD: z.coerce.number().default(3),
  /** Minimum time (ms) between harness-error alerts for the same objective. */
  HARNESS_ERROR_ALERT_INTERVAL_MS: z.coerce.number().default(6 * 60 * 60 * 1000),
  /** Path to the persistent session log file (default `<GROUP_DIR>/session-log.jsonl`; unset or empty = default). */
  SESSION_LOG_PATH: z.string().optional(),
  /** Maximum number of lines in session-reflections.md before condensation is triggered. */
  REFLECTOR_MAX_LINES: z.coerce.number().default(100),
  /** Minimum lines the reflections file must grow since the last successful condensation before re-condensing. */
  REFLECTOR_MIN_GROWTH_LINES: z.coerce.number().default(30),
  /** Byte cap for the other rule files shown to the reflector as read-only context (whole files only); 0 disables. */
  REFLECTOR_COVERED_RULES_MAX_BYTES: z.coerce.number().default(40000),
  /** Comma-separated absolute directories of extra `.md` rule files shown to the reflector as read-only context. */
  REFLECTOR_COVERED_RULE_DIRS: csvList(''),
  /** Minimum time (ms) between folds of .agent/reflections/pending-rules.md into session-reflections.md. */
  REFLECTOR_FOLD_INTERVAL_MS: z.coerce.number().default(6 * 60 * 60 * 1000),
  /** Comma-separated brain-run trigger types whose sessions skip reflection (empty = skip nothing). A trailing `*` matches by prefix, a leading `*` by suffix. */
  REFLECTION_SKIP_TRIGGER_TYPES: csvList('task_completed,*_started,startup'),
  /**
   * Run types whose transcripts are forwarded to board extract-observations. Empty by default:
   * brain-run transcripts have no human turn and are reflected by the brain itself, and the board
   * reflects board-run chat turns itself. Opt in with BOARD_OBSERVATION_RUN_TYPES=brain-run (and/or board-run).
   */
  BOARD_OBSERVATION_RUN_TYPES: csvList(''),
  /** Poll interval (ms) for watching run directories for completed runs. */
  SESSION_POLL_INTERVAL_MS: z.coerce.number().default(10_000),
  // Curator/reflection models come only from Board (board_agents.jsonc
  // defaults.curator/reflector, else defaults.chat). These are token budgets
  // used when the Board runtime leaves max_tokens unset.
  CURATOR_LLM_MAX_TOKENS: z.coerce.number().default(4096),
  REFLECTION_LLM_MAX_TOKENS: z.coerce.number().default(4096),
  /** Days of `llm-steps.jsonl` rows kept; older rows move to `llm-steps.archive.jsonl`. Validated in llm-step-metrics (invalid -> 30 with one warn; 0 disables). */
  LLM_STEPS_RETENTION_DAYS: z.string().optional(),
  /** Starting port for per-objective dashboard Hono servers (range: start to start+99). */
  DASHBOARD_PORT_START: z.coerce.number().default(3200),
  /** Milliseconds of inactivity before an idle dashboard server is stopped. */
  DASHBOARD_IDLE_TIMEOUT_MS: z.coerce.number().default(300_000),
}).refine((c) => c.CARAPA_BRAIN_AUTH_TOKEN_SHA256.length > 0, {
  message: 'CARAPA_BRAIN_AUTH_TOKEN_SHA256 is required',
  path: ['CARAPA_BRAIN_AUTH_TOKEN_SHA256'],
}).transform((c) => ({
  ...c,
  BRAIN_LOG_FILE: c.BRAIN_LOG_FILE ?? join(c.GROUP_DIR, 'logs', 'brain.log'),
  SESSION_LOG_PATH: c.SESSION_LOG_PATH || join(c.GROUP_DIR, 'session-log.jsonl'),
}));

const parsed = configSchema.safeParse(process.env);

if (!parsed.success) {
  // logger not available yet — logger.ts imports this file, so we use console.error here
  console.error('Invalid environment configuration:');
  console.error(JSON.stringify(parsed.error.format(), null, 2));
  process.exit(1);
}

export const config = parsed.data;
