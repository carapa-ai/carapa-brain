# CarapaBrain

Event-driven SMART objectives engine for CarapaBoard. A persistent service that tracks, assesses, and reports on goals across projects.

## What It Does

CarapaBrain adds a goal-tracking layer above CarapaBoard's kanban tasks. It:

- Receives events from CarapaBoard (task completed, user message, webhook, etc.)
- Maintains a priority queue of objectives to process
- Runs LLM-powered assessments on objectives when triggered
- Generates static HTML dashboard pages per objective
- Emits cross-objective events (one objective's progress can trigger another)
- **Actively creates and manages kanban tasks** in CarapaBoard via MCP tools

CarapaBrain operates at the goal/objective level — one abstraction above individual tasks. When an assessment reveals an objective is behind schedule the brain creates corrective tasks; when milestones are reached it can update or close related tasks.

## Architecture

```
CarapaBoard ──POST /events──▶ CarapaBrain (persistent process)
                                  │
                                  ├─ Event handler → subscription matching
                                  ├─ Priority queue (in-memory, disk-persisted)
                                  ├─ Processing loop (dequeue → assess → report)
                                  └─ Dashboard generator (static HTML)
                                  │
                                  ▼
                            Shared filesystem
               {groupDir}/objectives/{objectiveId}/
```

### Processing Flow

1. Events arrive (from CarapaBoard, cron triggers, or cross-objective emissions)
2. Subscription engine matches events to objectives
3. Matched objectives are enqueued with priority
4. Processing loop dequeues and launches the main assessment CLI through `run-agent.sh`, with the objective folder as its CWD
5. Before each assessment the **Brain curator** makes a direct OpenAI-compatible LLM call to synthesise a context brief
6. Assessments produce reports, update `state.json`, generate dashboards
7. Assessments may emit events that trigger other objectives (back to step 2)
8. After each run the **Brain session reflector** uses a direct LLM call to condense `session-reflections.md`

### Runtime and storage boundaries

Runtime, persistent scope, and repository workspace are independent. The
canonical cross-system model lives in
`carapa-board/docs/RUNTIMES-AND-WORKSPACES.md`.

- The objective folder is the assessment's persistent scope and the main CLI
  assessment's CWD. It holds state, reports, rules, events, dashboards, and
  session reflections; it is not automatically the owning project's code
  repository.
- The main assessment is a full CLI agent launched through `run-agent.sh`. It
  writes objective-local artifacts and may manage project tasks through Board
  MCP tools.
- The Brain curator and Brain session reflector are lightweight support calls
  made directly by the CarapaBrain service. They have no implicit repository
  CWD. The Brain curator prepares input for an assessment; the Brain session
  reflector only condenses the objective's `session-reflections.md`.
- The Brain session reflector is separate from the Board memory reflector,
  which reconciles conversation-derived observations into
  group-scoped structured memory.

### Key Subsystems

| Subsystem | Description |
|-----------|-------------|
| **Event handler** | Ingests events, runs LLM relevance gate for unlinked task events, routes to subscription engine |
| **Subscription engine** | Matches events to objective triggers; manages cron scheduling via a worker thread |
| **Cron worker** | Worker thread (`src/cron-worker.ts`) that fires `cron_triggered` events on schedule |
| **Priority queue** | In-memory queue with JSON disk persistence; survives restarts. An item that was in flight at a shutdown is re-enqueued at most 3 times (`interruptedCount`); the fourth time it is dropped to `GROUP_DIR/dead-letter.jsonl` (`{ item, deadLetteredAt }` per line), the user is notified and its task events are acked `failed` (replay is manual). Cron occurrences missed while the brain was down are caught up once on restart (`cron-state.json`, see Cron catch-up) |
| **Brain curator pipeline** | Direct LLM support step that synthesises a context brief (recent events, task counts, metrics) before the main assessment agent is invoked |
| **Processor** | Dequeues items, invokes the agent CLI, writes reports, updates `state.json`, generates dashboards |
| **Evals system** | Records per-run metrics in `evals.jsonl`: task churn, message count, waste detection; the dashboard shows no-op runs per trigger type; also feeds the no-card streak line in the cron Run context |
| **Session tracker** | Logs every agent run to a shared `session-log.jsonl`; triggers Brain session reflection when idle |
| **Brain session reflector** | Direct LLM support step that condenses objective-local `session-reflections.md` when the file exceeds `REFLECTOR_MAX_LINES`, showing the LLM the objective's other rule files, the group rules and `REFLECTOR_COVERED_RULE_DIRS` as read-only context so it drops bullets they already state (`REFLECTOR_COVERED_RULES_MAX_BYTES`); after a not-shorter or invalid result it retries only after 20 more lines (state in `.agent/reflections/reflector-state.json`) |
| **Board client** | Connects to CarapaBoard as an MCP client and negotiates the board's protocol era once per instance (a `server/discover` probe: MCP 2026-07-28 stateless requests, else the 2025 session handshake, including re-initialize after a stale session); exposes `create_task`, `update_task`, `send_message`, etc.; objective progress/status sync (`update_objective`) and dashboard refresh notification (`refresh_dashboard`) go through MCP too, since the board's REST `/api` objective routes require a fresh human signature |
| **LLM client** | Provider-agnostic OpenAI-compatible client used by the Brain curator and Brain session reflector; the main assessment uses `run-agent.sh` instead |
| **`brain-decision` CLI** | `bin/brain-decision` — appends decision/update/verdict/action lines to the objective's `decisions.jsonl` and renders `decisions/open.md` (waiting on user, open actions, in flight, re-measure due, recently rejected). The processor refreshes `decisions/open.md` at the end of every run; `brain-decision open [--write]` prints/refreshes it. Open actions show age, 'mine', and live/merged status of referenced decisions/tasks; actions whose referenced decision changed state after the action was written are flagged `stale?`. `brain-decision action add --waiting-on user` requires `--ask "<one imperative step>"`; the "waiting on user" section of `decisions/open.md` starts each line with `You: <ask>`. `brain-decision show <id>...` and `brain-decision list [--status S] [--project P] [--limit N]` query the folded ledger state (use them instead of folding `decisions.jsonl` by hand). `brain-decision verified <id> --note T [--level tests|live]` records how the behaviour was checked (default `live`; `tests` = unit/test level only, not exercised in the running build), `list --verified-level tests|live` filters on it (absent counts as live), and `open.md` shows one count line for tests-level-only decisions. `brain-decision due [--live-before ISO] [--project P] [--exclude-title REGEX] [--limit N] [--all]` lists live decisions without a verdict or behaviour check; those named (text, `decisionId` or linked task, resolved like the open view) by an open action with no `due` or a `due` still in the future are folded into one `parked under A-n (no due|due ISO): D-…` line per action after the rows (an action whose `due` has passed or does not parse parks nothing), `--limit` applies to the rows only, and `--all` prints every due decision as a row. Never written under `.agent/rules/`. |
| **`brain-emit` CLI** | `bin/brain-emit` — agent-accessible script that POSTs events to the brain for self-scheduling |

## Setup

### Prerequisites

- [Bun](https://bun.sh) ≥ 1.0
- Docker + Docker Compose (for containerised deployment)

### Local Development

```bash
# Install dependencies
bun install

# Copy and edit environment config
cp .env.example .env
# Required: set CARAPA_BRAIN_AUTH_TOKEN_SHA256 and BOARD_URL. The Board token
# comes from CarapaBox (see CARAPA_BOARD_API_TOKEN below); outside CarapaBox
# there is no documented token source

# Start with hot-reload
bun run dev

# Type-check
bun run typecheck

# Run tests
bun test

# Lint
bun run lint
```

### Docker

The root `docker-compose.yml` is a minimal template for API, queue and dashboard work. It mounts only the group volume and `./prompts`: without the harness volume (`/opt/carapa-harness`), agent home (`/home/ubuntu`) and IPC (`/workspace/ipc`) mounts, the container starts but every objective run fails, because the processor execs `/usr/local/ai-cli-bin/run-agent.sh`, whose harness commands live in the harness volume. The supported deployment is the CarapaBox stack in [stack/README.md](stack/README.md).

#### Prerequisites

`docker-compose.yml` references external resources that must exist before `docker compose up`:

```bash
# External network and volume
docker network create carapabox
docker volume create carapa-group

# Env file (PORT is the host-published port; the container always listens on 3100)
cp .env.example .env
```

```bash
# Build and start
docker compose up -d

# View logs
docker compose logs -f carapa-brain
```

The curator and reflection models are not configured here: Brain reads them from Board (`board_agents.jsonc` `defaults.curator` / `defaults.reflector`, falling back to `defaults.chat`). Without `BOARD_URL` and a Board token those steps fail and are reported instead of using another model.

### Connect to CarapaBoard

Objectives are created from the board, not from Brain:

1. Set `ENABLE_OBJECTIVES=true` on CarapaBoard.
2. In the board project's settings, enter the Brain container (or URL) and the Brain auth token (the plain token whose SHA-256 digest is in `CARAPA_BRAIN_AUTH_TOKEN_SHA256`). This mirrors step 5 of [stack/README.md](stack/README.md).
3. Create your first objective from the board. The board stores the objective record and then calls Brain's `POST /init-objective`, which writes the objective folder (see [Objective Folder Structure](#objective-folder-structure)).

## API Endpoints

All endpoints except `/health` and `/version` require `Authorization: Bearer <token>`, except `POST /events` from loopback (used by `brain-emit` inside the container).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Health check — returns `{ status: "ok" }` |
| `GET` | `/version` | Version info — returns `{ commit, service, buildTime, startedAt }` |
| `GET` | `/status` | Queue depth, processor state, recent activity; `queue.persistFailures` (consecutive failed queue writes, 0 when healthy) and `queue.lastPersistError` (message, `null` when healthy). Three or more consecutive failures send one user alert per episode. `queue.loadFailure` is `null` when `queue.json` loaded or was absent; otherwise `{ error, quarantinedTo, at }`: an unreadable or invalid `queue.json` was moved to `queue.json.corrupt-<UTC timestamp>` (`quarantinedTo`) and the brain started with an empty queue, with one user alert. If the rename fails (`quarantinedTo: null`) the original stays in place, persists are refused (counted as failures with `lastPersistError` "queue.json could not be loaded or quarantined; not overwriting") until the file is gone. `queue.readyCount` counts items that can run now; each `queue.items[]` entry also has `notBefore` (ISO or `null`), `ready`, `triggerType`, `pendingEventCount` and `interruptedCount`, so a delayed item (`brain-emit --at/--in`, retry backoff) is told apart from a stuck one. No payload contents are listed |
| `POST` | `/events` | Ingest a brain event from CarapaBoard |
| `POST` | `/init-objective` | Initialise an objective folder (called by CarapaBoard after creating an objective record) |
| `POST` | `/prompts/reload` | Clear the in-memory prompt cache (picks up edited prompt files) |
| `POST` | `/projects/:projectId/objectives/:objectiveId/sync` | Sync objective `state.json` to the CarapaBoard database |
| `POST` | `/mcp` | MCP server (Streamable HTTP, stateless, JSON responses; serves MCP 2026-07-28 clients and 2025 stateless clients; GET/DELETE answer 405). Bearer token required, no loopback exemption, webhook tokens get 403. Read-only tools: `list_objectives`, `get_objective_overview` and `show_objective_dashboard` (the objective's own dashboard main page as a snapshot in an MCP Apps view: the live app's `/` page when the objective has a `dashboard/app.ts`, else `dashboard/index.html`), plus the diagnostic `probe_mcp_apps_host` / `report_host_probe` (see below) |

### POST /mcp

Read-only MCP server `carapa-brain` (tools carry `readOnlyHint: true`; nothing writes files, emits events or calls the board). `/mcp` serves two protocol eras on the same URL, built on `@modelcontextprotocol/server` v2: MCP 2026-07-28 clients (no `initialize`, `server/discover`, per-request `_meta` envelope, results carry `resultType`) and 2025 stateless clients (`initialize` handshake, no session id), both answered with plain JSON, never SSE:

- `list_objectives` (optional `project_id`): `{ objectives: [{ objectiveId, projectId, title, status, dashboardStatus, progress, deadline, lastAssessedAt }], total, skipped }`, sorted by project then objective ID, at most 200 entries (`total` counts all). Objectives whose `state.json` is missing or unparsable are not listed and counted in `skipped`.
- `get_objective_overview` (`objective_id`, optional `project_id`): the fields above plus `metrics` (scalar values only, at most 30 keys, strings cut to 200 chars, `metricsOmitted` = keys left out), `recentEvents` (10 newest, `type` and `timestamp` only, read from the last 256 KB of `events.jsonl`, so fewer may come back) and `latestReport` (`{ filename, timestamp }`, no content). An unknown objective or an unreadable `state.json` returns `isError` with a fixed message. `get_objective_overview` has a read-only MCP Apps view (`ui://carapa-brain/objective-overview`) for hosts that support it; other hosts ignore it and keep the JSON text. The result has a second `content` text item after the JSON, telling the model the user already sees an interactive overview and not to repeat it as a table; the stateless `/mcp` cannot tell MCP Apps hosts from other clients, so every client gets it.
- `show_objective_dashboard` (`objective_id`, optional `project_id`; `readOnlyHint: true`): shows the objective's own generated dashboard page, not the generic overview, in the MCP Apps view `ui://carapa-brain/objective-dashboard`. Same lookup and error messages as `get_objective_overview`; no usable source (no live app page and no `dashboard/index.html`) → `isError` "Dashboard not generated yet", a snapshot over 3 MB → "Dashboard too large to show". `content` is one JSON object (`objectiveId`, `projectId`, `title`, `status`, `progress`, `dashboardGeneratedAt` = `generatedAt`, see below) plus a second text item telling the model the user already sees the dashboard, that it cannot see it, and should not call it missing, save the HTML to a file, or open, serve or recreate it itself (sent to every client, as with the overview hint). `structuredContent` is `{ html, generatedAt, source, inlinedAssets, skippedAssets }` (the snapshot is not part of `content`, so it is not added to the model context by hosts that follow the MCP Apps spec; an MCP client without MCP Apps support may still pass `structuredContent`, the whole snapshot, to its model). Source (`src/mcp/dashboard-app-page.ts`): when `<objective folder>/dashboard/app.ts` exists and the folder is by realpath `<GROUP_DIR>/objectives/<objectiveId>` (the folder the dashboard manager spawns from), the tool calls `ensureDashboard` (same as the board's dashboard proxy, so the idle timeout still applies) and fetches `http://localhost:<port>/` with `redirect: 'manual'` and no `authorization` or `cookie` header, within one 10 s timeout that covers starting and fetching. The page is used when the status is 200, the `content-type` starts with `text/html` and the body is at most 1 MB (reading stops once exceeded). Otherwise the result is exactly the `index.html` snapshot below (including "Dashboard not generated yet" and "Dashboard too large to show"), and one `warn` "Dashboard app page unusable, falling back to index.html" is logged with `objectiveId` and a `reason`: `app_start_failed`, `app_timeout`, `app_status` (non-200 or redirect), `app_type`, `app_too_large` or `app_fetch_failed`; the response body, port and stderr are never logged or returned. `source` is `"app"` or `"file"`; `generatedAt` is the time of the fetch (ISO) for `app` and the mtime of `index.html` for `file`. Only the app's `/` page is shown (no sub-pages, no query routes such as `?brief=`); assets are never fetched from the app. Snapshot rules (`src/mcp/dashboard-snapshot.ts`, main page only, never any other folder; the same for both sources): for `source: "file"`, `dashboard/index.html` must be a regular file whose realpath lies inside the objective's `dashboard/` directory, at most 1 MB. Each `<link rel="stylesheet" href="…">` (quoted `href`) with a relative reference (no scheme, no leading `/`, no `..` segment, no `?` or `#`) that resolves by realpath inside `dashboard/` to a regular `.css` file of at most 256 KB becomes a `<style>` element (`</` in the CSS is written `<\/`). Each `<img src="…">` with the same path rules becomes a `data:` URI (png, jpg/jpeg, gif, webp, svg; at most 512 KB per image, 2 MB in total). Everything else (other tags, unquoted attributes, other files, symlinks pointing outside, external URLs and sub-pages) stays unchanged, does not load in the host and counts in `skippedAssets`. Tags are matched by a linear scanner, not an HTML parser, so unusual markup is skipped. The view renders the snapshot in a nested iframe with `referrerpolicy="no-referrer"`, both it and the sandbox set before `srcdoc`. The frame uses `sandbox="allow-scripts"` only (never `allow-same-origin`, `allow-popups`, `allow-forms`, `allow-top-navigation` or `allow-modals`), so the dashboard's scripts always run in an opaque-origin frame and cannot reach the view; the view's CSP has `script-src 'unsafe-inline'` and everything else closed (`default-src 'none'`, `connect-src 'none'`, `frame-src 'none'`, `img-src data:`). The snapshot keeps the page's scripts unchanged and adds one fixed reporter before the last `</body>` posts `{ carapaDashboardHeight }` to the view, which accepts it only from its own frame (the view never reads `contentDocument`; without a message the frame stays 200 px). Height rule: the frame height follows the host's `containerDimensions` (from `ui/initialize`, then each `ui/notifications/host-context-changed` from the host window, merged): a fixed `height` is filled exactly (at least 200 px; the dashboard scrolls inside the frame, content height ignored), a `maxHeight` caps the content height (at least 200 px), and with neither the content height is capped at 600 px (chat hosts, e.g. Claude Desktop); there is still one scrollbar, the frame's own. Accepted risks: a dashboard script can post messages to the host page (`window.parent.parent`), and whether a host acts on them depends on the host (the probe saw no answer in Claude Desktop); scripts have no network access (`connect-src 'none'` plus the host's CSP), so scripts that fetch data from `dashboard/app.ts` or a CDN still fail (an app page filled in by client-side `fetch` stays empty); only scripts inside the snapshot run (inline, or a `data:` `src`). The view sizes the iframe to the content (200-600 px; taller dashboards scroll inside the frame), shows a fixed "Dashboard unavailable." message for an error or unusable tool result, makes no `tools/call` and ignores messages from any window but the host (and its own frame's height message). Nested `srcdoc` frames are verified only in the Claude Code desktop app.
- `probe_mcp_apps_host` (no input) and `report_host_probe` (app-only): a diagnostic for which MCP Apps features a client supports. `probe_mcp_apps_host` returns one text item plus `structuredContent.probeId` (random UUID) and logs `info` "MCP Apps host probe requested" with that `probeId`; it opens the view `ui://carapa-brain/host-probe`, which runs eleven checks inside the host (3 s timeout each) and shows them as a pass/fail table: `initialize` (host info, capabilities, theme, display modes, platform, style variable count), `tool_input_result` (both notifications, input first), `inline_style`, `data_image`, `nested_srcdoc_static`, `nested_srcdoc_script` (a hash-pinned script in a `sandbox="allow-scripts"` srcdoc iframe runs), `nested_reaches_host` (pass = the host ignores messages from nested frames), `nested_frame_src_none` (a second-level srcdoc iframe renders under `frame-src 'none'`), `local_storage` (report only), `report_tool` and `model_context`. The view then calls `report_host_probe` exactly once (`_meta.ui.visibility: ["app"]`: hidden from the model by hosts that implement visibility; strict input `probeId`, `host`, at most 40 `checks`, details cut to 200 chars), which writes one `info` log line "MCP Apps host probe result" with `probeId`, `host` and `checks`, and nothing else (no file, no event, no other service). The view's CSP deliberately has no `default-src` and no `frame-src`, so nested frames are limited only by the host. After the report call settles, whatever its outcome, the view sends the first ten rows (`id: result - detail`, detail cut to 200 chars, headed `MCP Apps host probe <probeId>`) to the model with one `ui/update-model-context` request and records `model_context` (`pass` sent, `fail` on an error or no answer within 3 s); it records `skip` and sends nothing when the host's `hostCapabilities` lack `updateModelContext`. The model cannot see the view, so the tool text tells it that the user sees a results table it cannot see, that it must not say no view was shown and must not open, read, serve or recreate the view, and that the results reach its context when the host allows it, else it should ask the user. The text goes to every client because the stateless `/mcp` cannot tell hosts apart (as with the overview hint). A host can render the view yet refuse `tools/call` (seen in the Claude Code desktop app: "IPC not available for MCP tool call"); the log then shows "requested" without a result, while the model context still gets the rows. A text-only client never renders the view: the log then shows "requested" without a result.

### POST /events

```json
{
  "type": "task_completed",
  "timestamp": "2025-01-01T12:00:00.000Z",
  "payload": {
    "project_id": "my-project",
    "task_id": "task-123",
    "title": "Deploy API v2",
    "output": "Deployed successfully"
  }
}
```

#### Webhook tokens

External senders (for example a mail service announcing new mail) use a
project-bound webhook token instead of a normal token. Configure it with
`CARAPA_BRAIN_WEBHOOK_TOKENS=project_id:<sha256 hex>[,...]` (hash with
`printf '%s' "$TOKEN" | sha256sum`; a malformed entry fails startup). Such a
token is accepted only on `POST /events` with `type: "webhook_received"`; any
other event type or route returns `403`. The brain overwrites `payload.project_id`
with the token's project and drops the sender keys `context`, `objective_id`,
`agent_cmd`, `agent_model`, `tier` and `skip_eval` before the event is stored or
matched, so only objectives of that project can match it.

```json
{
  "type": "webhook_received",
  "payload": {
    "source": "carapa-mail",
    "event": "new_mail",
    "account": "support",
    "subject": "Invoice 42"
  }
}
```

`webhook_received` matches only subscriptions of the event's `project_id`; an
event without a string `project_id` matches nothing. The response is the sender
contract (any token type; the body never names objectives or counts):

| Status | Meaning | Sender |
|--------|---------|--------|
| `202` + `delivery.status: "enqueued"` | Queued for at least one active objective | Treat as delivered |
| `409` + `delivery.status: "unmatched"` | No active objective subscribes (wrong project, no matching trigger, draft/paused objective, no `project_id`); nothing queued, one warning logged | Decide whether to retry later and keep the event |
| `503` + `delivery.status: "failed"` | Subscription lookup failed (transient) | Retry |

The run prompt ends with the payload (without `context` and `project_id`, at most 4000
characters) in a section marked as untrusted external data.

#### Objective-agent runtime payload

For objective events produced by CarapaBoard, `payload.reasoning_effort` controls
the launched objective agent's provider-facing effort. A non-empty string (such
as `"none"`, `"high"`, or `"xhigh"`) is passed unchanged to the shared runner
as `reasoningEffort` and takes precedence over the project's support-runtime
default. `null` explicitly suppresses that argument. When the property is
omitted, Brain uses the project default for compatibility with older Board
versions. Empty strings and values other than strings or `null` are ignored and
also use that fallback. Brain does not validate or remap this value, and it does
not apply to curator or reflector LLM calls.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3100` | HTTP server port |
| `CARAPA_BRAIN_AUTH_TOKEN_SHA256` | — | **Required.** Comma-separated SHA-256 hex digests of the accepted inbound bearer tokens, each optionally prefixed with a `label:` (one per caller). Generate with `openssl rand -hex 32`, then `printf '%s' "$TOKEN" \| sha256sum` |
| `CARAPA_BRAIN_WEBHOOK_TOKENS` | — | Comma-separated `<project_id>:<sha256 hex>` entries (one per sender). A bearer matching one is a webhook token bound to that project: it may only `POST /events` with `type: "webhook_received"` (anything else → 403), and the brain stamps the token's project on the event. Startup fails on a malformed entry |
| `GROUP_DIR` | `/workspace/group` | Path to the shared group directory |
| `LOG_LEVEL` | `info` | Pino log level (`trace` / `debug` / `info` / `warn` / `error` / `fatal`) |
| `TZ` | `UTC` | The user's IANA time zone (e.g. `Europe/Paris`). The run prompt's usage-pacing line counts 23:00-07:00 in this zone as night |
| `BRAIN_LOG_FILE` | `${GROUP_DIR}/logs/brain.log` | File the server process also writes its JSON log lines to (rotated at 10 MB, 3 old files kept), so agents in the same sandbox can read them. `''` disables it. Server process only (CLIs and tests never write it); fail-open: if the file cannot be opened or written, the brain logs one warning and continues with stdout only |
| `CARAPA_TELEMETRY_LOCAL` | `on` | `off` disables the local telemetry file (one content-free `objective_run` line per run); see [docs/TELEMETRY.md](docs/TELEMETRY.md) |
| `CARAPA_TELEMETRY_LOCAL_PATH` | `${GROUP_DIR}/logs/telemetry/recall-metrics.jsonl` | Local telemetry file (rotated at 10 MB, one `.1` kept); the export `install-id` file lives in the same directory |
| `CARAPA_TELEMETRY_EXPORT` | — | `otlp` enables OTLP metrics export (off by default; also needs an endpoint). Standard `OTEL_*` variables alone never start an export |
| `CARAPA_TELEMETRY_OTLP_ENDPOINT` | — | OTLP base URL (`/v1/metrics` appended). Falls back to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` (as given), then `OTEL_EXPORTER_OTLP_ENDPOINT`; `OTEL_EXPORTER_OTLP_HEADERS` is honoured |
| `IPC_RUNS_DIR` | `/workspace/ipc/runs` | Board-initiated run directories (checked before graceful restart) |
| `BRAIN_RUN_DIR` | `/workspace/ipc/brain-runs` | Brain assessment run directories (kept separate from board runs) |
| `INIT_AGENT_SRC` | `/app/init_agent` | Template directory `POST /init-objective` copies into a new objective's folder |
| `PROMPTS_DIR` | `<repo>/prompts` | Directory of prompt templates (`prompts/{name}.md`); cached in memory until `POST /prompts/reload` or restart |
| `BRAIN_APP_DIR` | `/app` | Directory whose `VERSION` file is reported by `GET /version` (`unknown` when absent) |
| `AGENT_CMD` | `claude` | Agent CLI command used for assessments |
| `AGENT_MODEL` | `""` | Model passed to the agent (empty = agent default) |
| `BOARD_URL` | relay default | CarapaBoard base URL for MCP tool calls (e.g. `http://localhost:3000`). Unset in a CarapaBox relay sandbox (`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` starts with `http://api-relay:8080/`) it defaults to `http://api-relay:8080/board-api` and, when no board token is set, `BOARD_TOKEN` gets the placeholder `relay-injected` (api-relay injects the real token). An explicit non-empty value always wins; an empty or whitespace value counts as unset. Outside relay sandboxes there is no default |
| `BOARD_RELAY_DEFAULT` | `on` | `off` disables the relay `BOARD_URL`/token default above |
| `CARAPA_BOARD_API_TOKEN` | — | Per-project agent token for CarapaBoard. In a CarapaBox sandbox CarapaBoard issues a short-lived token through the api-relay, which injects it as `BOARD_TOKEN`; Brain uses that when this is unset, so nothing needs setting. Outside CarapaBox no other token source is documented. Without a token and with `BOARD_URL` set, a startup warning is logged and board support runtimes (curator/reflector steps), curator board task counts and memory recall are disabled |
| `MEMORY_PROJECT` | — | Group folder for memory API calls (required for group-level objectives). Last-resort project override for support steps (curator/reflector): the project normally comes from the objective's run or `state.json` |
| `RUN_MEMORY_RECALL_LIMIT` | `8` | Max memories fetched for the run prompt's auto-recalled section (all trigger types). The section uses the board's MCP `recall`, so memories of child projects the token may read (parent grant) are included, marked `[type, group]`; the board's privacy scope applies. The `## Recent decisions` block is own-project only |
| `RUN_MEMORY_RECALL_VERIFY_LIMIT` | `2` | Max auto-recalled memory lines for verify runs (`task_completed`, `board_started`, `box_started`); `0` skips the section for those runs |
| `RUN_MEMORY_RECALL_TASK_EVENT_LIMIT` | `4` | Max auto-recalled keyword memory lines for `task_question` and `task_failed` runs |
| `RUN_MEMORY_RECENT_LIMIT` | `2` | Max newest `decision`/`preference` memories appended to the auto-recalled section of non-verify runs, whatever the query (separate `## Recent decisions` block, 800-char budget); `0` disables |
| `RUN_MEMORY_RECENT_HOURS` | `36` | Look-back window (hours) for the recent decisions block |
| `MAX_CONTEXT_EVENTS` | `50` | Maximum number of recent events included in assessment context |
| `CURATOR_TIMEOUT_MS` | `60000` | Max time (ms) to wait for the curator before running the agent without a brief |
| `REFLECTION_TIMEOUT_MS` | `120000` | Max time (ms) for the post-session reflection LLM call |
| `CURATOR_EVENTS_MAX_CHARS` | `16000` | Character budget for the Recent Events section of the curator input (each line capped at 800 chars) |
| `ASSESSMENT_TIMEOUT_MS` | `600000` | Maximum time (ms) to wait for an agent assessment |
| `ASSESSMENT_TIMEOUT_GRACE_MS` | `120000` | Extra time (ms) to keep polling for `exit_code` after the timeout fires; a run finishing inside the window is handled as success (`0` = no grace) |
| `STARTUP_COOLDOWN_MINUTES` | `10` | Skip startup re-enqueue if last assessment was within this many minutes |
| `CURATOR_SKIP_TRIGGER_TYPES` | `task_completed,self_reminder` | Comma-separated trigger types whose runs skip the curator and run without a brief (empty = skip nothing) |
| `CURATOR_ENABLED` | `false` | Run the Brain curator context-synthesis step before each agent invocation |
| `HANDOFF_MAX_CHARS` | `8000` | Max characters of the handoff section; longer views are cut at the last full line with a truncation note |
| `CONSECUTIVE_FAILURE_ALERT_THRESHOLD` | `3` | Number of consecutive agent failures before an alert is sent to objective chat |
| `HARNESS_ERROR_ALERT_INTERVAL_MS` | `21600000` | Minimum time (ms) between harness-error alerts for the same objective |
| `SESSION_LOG_PATH` | `${GROUP_DIR}/session-log.jsonl` | Path to the shared session log file |
| `REFLECTOR_MAX_LINES` | `100` | Maximum lines in `session-reflections.md` before the Brain session reflector runs |
| `REFLECTOR_MIN_GROWTH_LINES` | `30` | Minimum lines the file must grow since the last successful condensation before it is condensed again. Also the minimum size of `.agent/reflections/pending-rules.md` before it is folded into the rules file |
| `LLM_STEPS_RETENTION_DAYS` | `30` | Days of `llm-steps.jsonl` (curator/reflection/reflector steps) kept per objective. Older rows move to `llm-steps.archive.jsonl` (never read by Brain); checked after a run's stats, at most once per 24 h per objective and only when the file exceeds 256 KB. `0` disables pruning; an invalid value falls back to `30` with a warning. The board's run view shows no support steps for runs older than the window |
| `REFLECTOR_CHUNK_MAX_CHARS` | `30000` | Max input characters per reflector LLM call. Larger rules files are condensed in `## ` section chunks (at most 4 calls per fold, oldest first; failed chunks stay verbatim). After 3 consecutive truncated condensations, full-file retries back off for 24h |
| `REFLECTOR_TARGET_BYTES` | `20000` | Absolute byte budget for the condensed rules file. Sent to the reflector LLM as an output budget; chunked results over budget get one whole-file second pass, and still-over results are kept (if shorter) with a warning |
| `REFLECTOR_COVERED_RULES_MAX_BYTES` | `40000` | Byte cap for the other rule files (objective `.agent/rules`, the project group's `.agent/rules`, then `REFLECTOR_COVERED_RULE_DIRS`) the reflector appends to every LLM call as read-only "already covered elsewhere" context, so it can drop bullets those files state. Whole files only: the rest is left out and counted in the `Reflector covered rules loaded` log line. `0` disables |
| `REFLECTOR_COVERED_RULE_DIRS` | empty | Comma-separated absolute directories whose `.md` files are added to the reflector's covered-rules context after the objective and group rules (e.g. a harness home rules directory; not discovered automatically) |
| `REFLECTOR_FOLD_INTERVAL_MS` | `21600000` | Minimum time (ms) between folds of `pending-rules.md` into `session-reflections.md` (new rules are staged outside `.agent/rules/` to keep the prompt-cache prefix stable) |
| `REFLECTION_SKIP_TRIGGER_TYPES` | `task_completed,*_started,startup` | Comma-separated trigger types whose brain-run sessions skip reflection (empty = skip nothing). A trailing `*` matches by prefix, a leading `*` by suffix, anything else exactly (`startup` is listed explicitly). `task_failed` and `task_question` runs are reflected by default. Card runs and sessions without an objective are never reflected, whatever this value |
| `BOARD_OBSERVATION_RUN_TYPES` | empty | Comma-separated run types whose transcripts are forwarded to the board's extract-observations. Empty by default: brain-run transcripts have no human turn and the brain reflects them itself, and the board reflects chat turns itself. Opt in with `brain-run` and/or `board-run` |
| `SESSION_POLL_INTERVAL_MS` | `10000` | Poll interval (ms) for watching run directories for completed runs |
| `CURATOR_LLM_MAX_TOKENS` | `4096` | Maximum tokens for Brain curator completions when Board's runtime sets none |
| `REFLECTION_LLM_MAX_TOKENS` | `4096` | Maximum tokens for Brain session-reflection completions when Board's runtime sets none |

## Objective Folder Structure

Each objective lives in one of two locations:

- **Default:** `{groupDir}/objectives/{objectiveId}/` (the brain's `GROUP_DIR` is the project folder)
- **Legacy project-segmented:** `{groupDir}/{projectId}/objectives/{objectiveId}/` — used only if that directory already exists
- **Group-level:** `{groupDir}/objectives/{objectiveId}/` (no `projectId` — used for cross-project objectives)

```
{objectiveId}/
├── .agent/rules/
│   └── objective-context.md      ← written by Brain's init from the board's objective record
├── .agent/triggers.json          ← event subscription config
├── .claude/rules/                ← symlink → .agent/rules (auto-loads context in agent sessions)
├── reports/                      ← timestamped assessment reports
├── assets/                       ← user/agent uploaded files
├── dashboard/
│   ├── index.html                ← brain-generated static dashboard
│   └── styles.css                ← shared styles (symlinked); also styles the dashboard's own scrollbars (the board's CSS does not reach the iframe)
├── events.jsonl                  ← append-only event log
├── llm-steps.jsonl               ← curator/reflection/reflector step metrics (pruned to `LLM_STEPS_RETENTION_DAYS`; older rows → `llm-steps.archive.jsonl`)
├── decisions.jsonl               ← decision/action ledger (use `brain-decision`)
├── .agent/decisions.json         ← optional ledger config: `{ "liveRequiredProjects": [...] }` (explicit `liveAt` required)
├── decisions/open.md             ← generated open-items view
└── state.json                    ← current status, progress, metrics (seeded by init with status `draft`)
```

The board creates the objective record and then calls `POST /init-objective`; Brain writes this folder (nothing is created by hand).

## Trigger Configuration

Objectives subscribe to events via `.agent/triggers.json`:

```json
{
  "triggers": [
    { "type": "cron", "expression": "0 9 * * 1", "priority": 5 },
    { "type": "task_event", "event": "task_completed", "filter": { "project_id": "my-project" }, "priority": 3 },
    { "type": "task_event", "event": "task_question", "filter": { "project_id": "my-project" }, "priority": 2, "context": "Investigate why the task needs attention and take the next safe action." },
    { "type": "task_event", "event": "webhook_received", "filter": { "source": "carapa-mail", "account": "support" }, "priority": 2, "context": "Handle the new mail described in the webhook payload." },
    { "type": "objective_event", "source_objective_id": "obj-xxx", "event": "progress_updated", "priority": 2 },
    { "type": "startup", "priority": 4 },
    { "type": "manual", "priority": 1 }
  ]
}
```

Lower `priority` number = higher priority in the queue.

Runtime precedence for a run (the first match wins; each run logs the winning
`runtimeSource`, tier, executable and model):

1. `tier` from the trigger, when the board's `GET /api/projects/:pid/objectives/:oid/runtime-tiers` response contains it: that contract is used wholesale and the payload's `agent_*`, and `state.json` `agentCmd`/`agentModel` are ignored (`tier`)
2. `agent_cmd`/`agent_model` in the event payload (trigger overrides or values the board attached) (`payload`)
3. `agentCmd`/`agentModel` in the objective's `state.json` (`state`)
4. The board's `effective` contract for the objective (`objective-effective`)
5. `AGENT_CMD` / `AGENT_MODEL` (`config`)

When a trigger's `tier` is requested but unavailable, steps 2-5 still apply in
order, but harness, model, reasoning effort and env come from the single
highest layer that names a harness (a model from a lower layer is never paired
with it; a layer naming only a model is skipped). The run log keeps
`requestedTier` next to the winning `runtimeSource`.

All trigger types support these optional fields:

| Field | Description |
|-------|-------------|
| `context` | Per-trigger execution prompt; passed verbatim when no Brain curator brief exists, or retained under `## Trigger Prompt` after the brief |
| `agent_cmd` | Override the agent CLI command for this trigger |
| `agent_model` | Override the model for this trigger |
| `tier` | `fast`, `balanced` or `frontier`. The board resolves it to one complete launch contract (harness, model, reasoning effort, env) for the objective, so harness and model can never be mismatched. **Mutually exclusive with `agent_cmd`/`agent_model`** (`brain-triggers check` rejects the combination). If the tier is unavailable, or the `runtime-tiers` lookup fails (any non-403 error: HTTP 404/5xx, network error, timeout), the run logs one warning and continues with the chain above; if the board refuses the runtime (HTTP 403, privacy mode) the run fails without launching |
| `skip_eval` | Skip eval recording and waste detection for runs from this trigger |
| `auto_verify_clean` | `task_event` + `task_completed` only, default off. A clean merge (`merge_commit` set, `review_score` >= 8, `rejection_count` 0, `testing_failure_total` 0/absent, task linked from a decision in `decisions.jsonl`) appends a `VERIFY (auto)` line to `decisions/log.md` and enqueues no run; anything else enqueues as usual |
| `disabled` | Ignore this trigger entirely (useful for temporarily disabling without deleting) |
| `catch_up` | `cron` only, boolean, default `true`. `false` opts out of the catch-up after downtime (see below) |
| `timezone` | `cron` only, IANA zone name (e.g. `Europe/Helsinki`). The expression is evaluated in this zone, so `5 7 * * *` stays 07:05 local across daylight-saving changes. Default: UTC, as before. An unknown or empty value rejects the entry (`brain-triggers check` reports an error; it never runs as UTC). A local time that does not exist (spring forward) runs once, shifted forward; one that happens twice (clocks back) runs once. `brain-triggers check` prints `next (<zone>)` in local time |
| `max_lateness_minutes` | `cron` only, integer 1-10080. How late a missed occurrence may still be caught up; overrides the default window of min(6 h, half the interval around the occurrence). `brain-triggers check` rejects `0`, non-integers and values above 10080 |

**Cron catch-up after downtime.** The brain records the last fired occurrence
of every cron trigger in `GROUP_DIR/cron-state.json` (keyed by objective,
expression and a short hash of `context`, so two triggers with the same
expression and different `context` stay separate). When the brain was stopped
or asleep across an occurrence, it fires the latest missed occurrence once
(never more, however many were missed) as long as it is within the window
above. The run's `cron_triggered` event carries `late: true`, `scheduled_for`
(ISO) and `late_minutes`, the run prompt adds a line telling the agent it is a
late run, and the brain logs `Cron catch-up fired`. A trigger with no record yet
is only recorded and does not fire, so a first deploy or a new trigger causes no
catch-up. Cron is UTC unless the trigger sets `timezone` (which is part of the
state key, so triggers with the same expression in different zones stay separate).

Available `task_event.event` values are `task_completed`, `task_failed`,
`task_question`, `objective_message`, `objective_created`,
`objective_updated`, `webhook_received`, `self_reminder`, and `agent_answer`.

`agent_answer` is sent by the board when another project's agent answered an
`ask_project_agent` request of the objective. It is routed only to
`payload.objective_id` (untagged events are dropped; deduplicated on `ask_id` +
timestamp). Payload: `project_id`, `objective_id`, `ask_id`, `target_project_id`,
`conversation_id`, `status` (`answered`, `needs_input`, `failed`), `answer`
(untrusted text from another agent, bounded) and `url`.

`task_question` is emitted when an objective-owned task transitions into the
Question/attention-required stage through an agent update, manual or bulk UI
move, review no-progress pause, or unresolved merge conflict. Its payload is:

```json
{
  "project_id": "my-project",
  "task_id": "task-...",
  "objective_id": "obj-...",
  "status": "question",
  "title": "Task title",
  "source": "agent_update",
  "reason": "Optional redacted explanation"
}
```

The event is routed to the persisted `objective_id`; untagged tasks do not wake
an objective. Repeated writes while already in Question are suppressed.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Runtime | [Bun](https://bun.sh) (TypeScript, no build step) |
| HTTP | [Hono](https://hono.dev) |
| Validation | [Zod](https://zod.dev) |
| Logging | [Pino](https://getpino.io) |
| Scheduling | [cron-parser](https://github.com/harrisiirak/cron-parser) |
| Linting | [Biome](https://biomejs.dev) |
| Storage | In-memory priority queue + JSON file persistence (no database) |
| Deployment | Docker container managed by CarapaBox |

## Standalone image build

First build the public `carapa-bot:<version>` runtime and install its harnesses
from the [CarapaBox repository](https://github.com/carapa-ai/carapa-box). In
that checkout (or your copy of the stack in your CarapaBox stacks directory):

```sh
cd stacks/carapa-bot
cp .env.example .env
./build.sh
python3 harness.py install codex
```

Then run `./build.sh` from your CarapaBrain checkout. Both builds must use the
same Docker daemon so Brain can find the local base image; set
`CARAPA_BOT_IMAGE` when the runtime uses another tag. The repositories can be
checked out anywhere; no particular sibling-directory layout is required.

Brain uses ordinary `docker build` and optionally scans the result;
`--no-cache` and `--no-scan` are supported. The image contains no harness
packages: as a sandbox it mounts the harness volume selected for the sibling
`carapa-bot` stack. [stack/](stack/) is the CarapaBox stack definition; see
[stack/README.md](stack/README.md).

## Published image

Instead of building, you can pull the released image from Docker Hub (amd64
only). Each release comes in two variants, built on the CarapaBot runtime of the
same distribution (0.1.0 uses CarapaBot 0.2.0):

| Tag | Base |
| --- | --- |
| `carapaai/carapa-brain:0.1.0` | `carapa-bot:0.2.0` (Debian) |
| `carapaai/carapa-brain:0.1.0-alpine` | `carapa-bot:0.2.0-alpine` (Alpine, musl) |

```sh
docker pull carapaai/carapa-brain:0.1.0
```

Set `CARAPA_BRAIN_IMAGE=carapaai/carapa-brain:0.1.0` in the stack's `.env`, or
tag the image as `carapa-brain:latest`. The `carapa-bot` stack, with at least one
harness installed, is still needed: Brain mounts its harness volume. The Alpine
variant needs Alpine (musl) harnesses in that volume; Debian harnesses do not run
on it (see CarapaBot's `ALPINE.md`).

## License

PolyForm Noncommercial License 1.0.0 for personal and non-commercial use.
Commercial licensing available — contact the project maintainers.
