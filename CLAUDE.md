# CarapaBrain

Event-driven SMART objectives engine for CarapaBoard. A persistent service that tracks, assesses, and reports on goals across projects.

## What This Is

CarapaBrain is a standalone service that adds a goal-tracking layer above CarapaBoard's kanban tasks. It:
- Receives events from CarapaBoard (task completed, user message, webhook, etc.)
- Maintains a priority queue of objectives to process
- Runs LLM-powered assessments on objectives when triggered
- Generates static HTML dashboard pages per objective
- Emits cross-objective events (one objective's progress can trigger another)

CarapaBrain operates at the goal/objective level, one abstraction above tasks — but it actively manages tasks in CarapaBoard as one of its core responsibilities. When an assessment reveals an objective is behind schedule, the brain creates new tasks. When milestones are reached, it can update or close related tasks. The brain is an active participant in the kanban workflow, not just an observer.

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
                     group/{projectId}/objectives/{objectiveId}/
```

### Communication

- **Inbound:** REST API with bearer token auth. CarapaBoard POSTs events to `/events`.
- **Outbound to board (MCP tools):** Brain connects to CarapaBoard as an MCP client (`BoardClient` negotiates the board's protocol era once per instance: 2026-07-28 stateless, else the 2025 session handshake) and uses the same tools agents use (`create_task`, `update_task`, `list_tasks`, `update_values`, `send_message`, etc.) to actively manage tasks, send messages, and coordinate work.
- **Outbound to filesystem:** Writes to objective folders (reports, dashboards, state).
- **No direct Docker/container access.** CarapaBrain runs in a CarapaBox-managed container.

### Brain as an Active Agent

A core responsibility of CarapaBrain is **creating and managing kanban tasks** via CarapaBoard's MCP tools. Examples:

- Objective falling behind → create corrective tasks in the relevant project
- Milestone reached → close related tasks, create next-phase tasks
- Objective setup → create initial tasks linked to the objective
- Periodic review → reprioritize existing tasks based on objective progress
- Objective achieved → clean up remaining tasks, create celebration/documentation tasks
- Cross-project coordination → create tasks in child projects based on parent objective needs

### Objective Folder Structure

Each objective lives in one of two locations:

- **Project-scoped:** `{groupDir}/{projectId}/objectives/{objectiveId}/` — for objectives that belong to a single project
- **Group-level:** `{groupDir}/objectives/{objectiveId}/` — for cross-project objectives where `projectId` is not applicable

Example project-scoped path:

```
├── .agent/rules/           ← SMART definition, assessment prompts, trigger config
│   ├── objective-definition.md   ← full SMART breakdown
│   ├── assessment-prompt.md      ← instructions for LLM assessment
├── .agent/triggers.json          ← event subscription config
├── .agent/decisions.json         ← optional decision-ledger config (`liveRequiredProjects`)
├── .agent/scripts/         ← optional objective-owned hooks (run with `bun`)
│   ├── gen-dashboard.ts          ← custom dashboard generator (falls back to built-in)
│   ├── pre-run.ts                ← before each run: context text or skip
│   └── post-run.ts               ← after each run: side effects
├── .claude/rules/          ← symlink target (.agent/rules → .claude/rules)
├── reports/                ← timestamped assessment reports
├── assets/                 ← user/agent uploaded files
├── dashboard/
│   ├── index.html          ← brain-generated static dashboard
│   └── styles.css          ← shared styles (symlinked); also styles the dashboard's own scrollbars (the board's CSS does not reach the iframe)
├── events.jsonl            ← append-only event log
├── llm-steps.jsonl         ← curator/reflection/reflector step metrics (pruned to `LLM_STEPS_RETENTION_DAYS`; older rows → `llm-steps.archive.jsonl`)
└── state.json              ← current status, progress, metrics
```

The `.agent/rules → .claude/rules` symlink ensures that when an agent executes in an objective's folder, all objective context is automatically loaded as rules.

## Tech Stack

- **Runtime:** Bun (TypeScript, runs directly — no build step)
- **HTTP:** Hono (lightweight REST API)
- **Validation:** Zod (runtime schema validation)
- **Logging:** Pino (structured logging)
- **Scheduling:** cron-parser (cron expression parsing)
- **Linting:** Biome (`@biomejs/biome`)
- **Storage:** In-memory priority queue with JSON file persistence. No database.
- **Deployment:** Docker container managed by CarapaBox

## System Mental Model

CarapaBrain is a **reactive event processor**, not a request-response service. The flow is:

1. Events arrive (from CarapaBoard, cron triggers, or cross-objective emissions)
2. Subscription engine matches events to objectives
3. Matched objectives are enqueued with priority
4. Processing loop dequeues and runs LLM assessments
5. Assessments produce reports, update state, generate dashboards
6. Assessments may emit events that trigger other objectives (step 2 again)

### Key Concepts

- **Objective:** A SMART goal with defined metrics, triggers, and assessment prompts
- **Event:** Something that happened (task completed, user check-in, cron fired, etc.)
- **Trigger:** A subscription rule that maps events to objectives
- **Assessment:** An LLM-powered evaluation of objective progress
- **Dashboard:** A static HTML page summarizing objective status

## Code Map

```
src/
├── index.ts              ← entry point: start HTTP server + processing loop
├── api.ts                ← REST API routes (/events, /health, /status, /init-objective, etc.)
├── auth.ts               ← bearer token authentication middleware
├── queue.ts              ← in-memory priority queue with disk persistence
├── event-handler.ts      ← event ingestion → LLM relevance gate → subscription matching → enqueue
├── subscriptions.ts      ← trigger registry, cron scheduling, event matching
├── triggers.ts           ← trigger type definitions and filter logic
├── processor.ts          ← main processing loop (dequeue → assess → report)
├── dashboard.ts          ← static HTML dashboard generator
├── board-client.ts       ← BoardClient: MCP tool invocations to CarapaBoard
├── cron-worker.ts        ← worker thread for cron trigger evaluation (look-ahead + catch-up)
├── cron-state.ts         ← cron-state.json load/save (last fired occurrence per cron trigger)
├── evals.ts              ← evaluation framework (scoring, waste detection)
├── gen-dashboard.ts      ← CLI: regenerate dashboards on demand
├── init-objective.ts     ← objective folder initialisation
├── llm-client.ts         ← provider-agnostic LLM client (OpenAI-compatible)
├── logger.ts             ← pino logger instance
├── prompt-loader.ts      ← per-objective prompt caching
├── reflector.ts          ← LLM condensation of session-reflections.md
├── run-v1.ts             ← Run V1 event reader (output.v1.jsonl)
├── session-tracker.ts    ← session logging and reflection triggers
├── transcript-parser.ts  ← Run V1 transcript condenser for reflection
├── telemetry/            ← content-free `objective_run` events: closed schema, local JSONL, opt-in OTLP (docs/TELEMETRY.md)
├── config.ts             ← environment config (port, auth token, paths)
├── types.ts              ← TypeScript interfaces
└── templates/            ← HTML section templates for dashboard
```

## Event Types

Events received from CarapaBoard via `POST /events`:

| Type | Trigger | Payload |
|------|---------|---------|
| `task_completed` | A kanban task finished successfully | `{ project_id, task_id, title, output }` |
| `task_failed` | A kanban task failed | `{ project_id, task_id, title, error }` |
| `task_question` | An objective-owned task entered its Question/attention-required stage | `{ project_id, task_id, objective_id, status, title, source, reason? }` |
| `objective_message` | User sent a message in objective chat | `{ project_id, objective_id, content }` |
| `objective_created` | New objective was created | `{ project_id, objective_id, title }` |
| `objective_updated` | Objective metadata changed | `{ project_id, objective_id, changes }` |
| `webhook_received` | External webhook, project-scoped | Top-level payload: `project_id` (set from the webhook token), `source`, `event`, sender fields. Only objectives of that project can match; a payload without a string `project_id` matches nothing. Sender contract: 2xx (`delivery.status: "enqueued"`) = queued for at least one active objective; 409 (`unmatched`) = no active subscriber, nothing queued, the sender decides whether to retry and keep the event; 503 (`failed`) = transient lookup failure, retry. Bodies never name objectives or counts. The run prompt appends the payload (without `context`/`project_id`, max 4000 chars) as untrusted data |
| `self_reminder` | Agent-scheduled reminder via `brain-emit` | `{ objective_id, project_id, message }` |
| `shared_knowledge` | Coordinator sends context to one or more objectives | `{ target_objective_id?, target_project_id?, content }` |
| `deploy_ready` | Board deploy stage: a new Docker image is ready; the graceful restart waits only for running objectives and active IPC runs | `{ project_id, image, tag }` |
| `board_started` / `box_started` | Board process started / CarapaBox `/health` startedAt changed | `{ service, version, buildTime, startedAt, previousVersion?, previousStartedAt? }` |
| `objective_event` | Cross-objective coordination event | `{ source_objective_id, event, payload }` |
| `agent_invoked` | Emitted by the processor immediately before launching an agent | `{ objective_id, project_id, agent_cmd }` |

## Trigger Configuration

Objectives define triggers in `.agent/triggers.json`:

```json
{
  "triggers": [
    { "type": "cron", "expression": "0 9 * * 1", "priority": 5 },
    { "type": "task_event", "event": "task_completed", "filter": { "project_id": "carapa-board" }, "priority": 3 },
    { "type": "task_event", "event": "task_question", "filter": { "project_id": "carapa-board" }, "priority": 2, "context": "Inspect why the task needs attention, resolve safe blockers autonomously, and ask the user only for a genuinely external action." },
    { "type": "objective_event", "source_objective_id": "obj-xxx", "event": "progress_updated", "priority": 2 },
    { "type": "startup", "priority": 4 },
    { "type": "manual", "priority": 1 }
  ]
}
```

Lower priority number = higher priority in the queue.

**Trigger types:**

| Type | Description |
|------|-------------|
| `cron` | Fires on a 5-field cron schedule (UTC unless the trigger sets `timezone`, an IANA name such as `Europe/Helsinki`; evaluated in a worker thread). After downtime it catches up the latest missed occurrence once (see below) |
| `task_event` | Fires when a matching CarapaBoard task event is received; supports payload `filter` |
| `objective_event` | Fires when the named `source_objective_id` emits the specified event |
| `startup` | Fires once on brain boot; subject to `STARTUP_COOLDOWN_MINUTES` |
| `system_event` | Fires on `board_started` / `box_started` (`event` field); no startup cooldown; per-objective queue dedup applies. |
| `manual` | Only fires when explicitly enqueued via the API |

**Cron catch-up:** the last fired occurrence per cron trigger is persisted in `GROUP_DIR/cron-state.json` (key: objective + expression + hash of `context`, plus the zone when `timezone` is set, so a trigger without one keeps its record; written by the main thread after the fire is enqueued and the queue persisted; `src/cron-state.ts`). When the latest past occurrence `prev` is newer than the record, not older than the window (default min(6 h, half the interval around `prev`); `max_lateness_minutes` 1-10080 overrides it) and the trigger does not set `catch_up: false`, it fires once (never more than one occurrence) with payload `late: true`, `scheduled_for` (ISO), `late_minutes`; the cron system prompt adds a late-run line and the brain logs `Cron catch-up fired`. A trigger without a record is only seeded with `prev` and does not fire. The look-ahead fire is recorded too, so a restart right after it does not fire it again.

**Cron time zone:** `timezone` (IANA name, cron only; schema-validated, so an unknown or empty zone rejects the entry and `brain-triggers check` reports an error instead of running it as UTC) evaluates the expression in that zone, so a local-time job does not drift at daylight-saving changes. Without it the expression is UTC, exactly as before. The zone rule lives in `cronParseOptions` (`src/triggers.ts`) and is used by the worker, `brain-triggers check` (prints `next (<zone>)` in local time) and the dashboard's next check-in; never pass `utc: true` together with `tz` (cron-parser lets `utc` win). A local time that does not exist (spring forward) runs once, shifted forward; one that happens twice (clocks back) runs once, at the first pass: the worker skips an occurrence with the same local wall-clock minute as the recorded one, and finds the latest past occurrence by walking `next()` because cron-parser's `prev()` misses the shifted one. Consequence: an hourly `0 * * * *` in a zone loses the repeated hour's second run. Catch-up and `max_lateness_minutes` work on the zoned occurrences (23 h and 25 h days included). A one-shot removal matches expression and zone.

**Optional fields supported on all trigger types:**

| Field | Description |
|-------|-------------|
| `context` | Per-trigger execution prompt. It becomes the run's user prompt; when a curator brief exists, that brief is prepended and `context` is retained under `## Trigger Prompt` |
| `agent_cmd` | Override the agent CLI command (e.g. `"gemini-cli"`) |
| `agent_model` | Override the model (e.g. `"claude-opus-4-5"`) |
| `tier` | `fast`/`balanced`/`frontier`; the board resolves it (`GET /api/projects/:pid/objectives/:oid/runtime-tiers`) to one complete contract (harness, model, reasoning, env). Mutually exclusive with `agent_cmd`/`agent_model` (schema error). Precedence per run: tier contract > payload `agent_*` > `state.json` > board `effective` > `AGENT_CMD`/`AGENT_MODEL`. Unavailable tier or any non-403 `runtime-tiers` failure (HTTP 404/5xx, network error, timeout): warn and use the payload > state > effective > env chain, taking harness, model, reasoning and env from the single highest layer that names a harness (no mixing); the run log keeps `requestedTier`; HTTP 403 (privacy mode): the run fails without launching |
| `skip_eval` | Skip eval recording and waste detection for this trigger |
| `disabled` | Ignore this trigger entirely without removing it |

## Dashboard Styling

Generated dashboards must match CarapaBoard's visual identity:
- Background: `#030303`
- Accent: `#22d3ee` (cyan)
- Fonts: Space Grotesk (headings), Inter (body), JetBrains Mono (code/metrics)
- Components: glass cards, progress bars, status badges, event timeline
- Fully self-contained (no external dependencies — works in iframe)
- Use shared `styles.css` (pre-minified, symlinked into each dashboard folder)

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3100` | HTTP server port |
| `CARAPA_BRAIN_AUTH_TOKEN_SHA256` | — | **Required.** Comma-separated SHA-256 hex digests of the accepted inbound bearer tokens, each optionally prefixed with a `label:` (one per caller). Generate with `openssl rand -hex 32`, then `printf '%s' "$TOKEN" \| sha256sum` |
| `CARAPA_BRAIN_WEBHOOK_TOKENS` | — | Comma-separated `<project_id>:<sha256 hex>` entries (one per sender). A bearer matching one is a webhook token bound to that project: it may only `POST /events` with `type: "webhook_received"` (anything else → 403), and the brain stamps the token's project on the event. Startup fails on a malformed entry |
| `GROUP_DIR` | `/workspace/group` | Path to the shared group directory |
| `LOG_LEVEL` | `info` | Pino log level (`trace` / `debug` / `info` / `warn` / `error` / `fatal`) |
| `TZ` | `UTC` | The user's IANA time zone (e.g. `Europe/Paris`). The run prompt's usage-pacing line counts 23:00-07:00 in this zone as night |
| `BRAIN_LOG_FILE` | `${GROUP_DIR}/logs/brain.log` | File the server process also writes its JSON log lines to (rotated at 10 MB, 3 old files kept). `''` disables it. Server process only; fail-open (one warning, stdout only) |
| `CARAPA_TELEMETRY_LOCAL` | `on` | `off` disables the local telemetry file (one content-free `objective_run` line per run); see [docs/TELEMETRY.md](docs/TELEMETRY.md) |
| `CARAPA_TELEMETRY_LOCAL_PATH` | `${GROUP_DIR}/logs/telemetry/recall-metrics.jsonl` | Local telemetry file (rotated at 10 MB, one `.1` kept); the export `install-id` file lives in the same directory |
| `CARAPA_TELEMETRY_EXPORT` | — | `otlp` enables OTLP metrics export (off by default; also needs an endpoint). Standard `OTEL_*` variables alone never start an export |
| `CARAPA_TELEMETRY_OTLP_ENDPOINT` | — | OTLP base URL (`/v1/metrics` appended). Falls back to `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` (as given), then `OTEL_EXPORTER_OTLP_ENDPOINT`; `OTEL_EXPORTER_OTLP_HEADERS` is honoured |
| `IPC_RUNS_DIR` | `/workspace/ipc/runs` | Board-initiated run directories (checked before graceful restart) |
| `BRAIN_RUN_DIR` | `/workspace/ipc/brain-runs` | Brain assessment run directories (kept separate from board runs) |
| `DRAIN_ALERT_MINUTES` | `45` | Minutes a drain lease (pending restart-when-idle) may hold ready queued runs before the user is notified once per drain episode (`0` disables) |
| `AGENT_CMD` | `claude` | Agent CLI command used for assessments |
| `AGENT_MODEL` | `""` | Model passed to the agent (empty = agent default) |
| `BOARD_URL` | relay default | CarapaBoard base URL for MCP tool calls (e.g. `http://localhost:3000`). Unset in a CarapaBox relay sandbox (`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` starts with `http://api-relay:8080/`) it defaults to `http://api-relay:8080/board-api` and, when no board token is set, `BOARD_TOKEN` gets the placeholder `relay-injected` (api-relay injects the real token). An explicit non-empty value always wins; an empty or whitespace value counts as unset. Outside relay sandboxes there is no default |
| `BOARD_RELAY_DEFAULT` | `on` | `off` disables the relay `BOARD_URL`/token default above |
| `CARAPA_BOARD_API_TOKEN` | — | Per-project agent token CarapaBoard issues to Brain's sandbox; falls back to `BOARD_TOKEN` from the api-relay |
| `MEMORY_PROJECT` | — | Group folder for memory API calls (required for group-level objectives) |
| `MEMORY_STATUS_SYNC` | `on` | `off` disables superseding board memories whose pending status ("not yet live", "due …") the decision ledger has resolved |
| `RUN_MEMORY_RECALL_LIMIT` | `8` | Max memories fetched for the run prompt's auto-recalled section (all trigger types). The section uses the board's MCP `recall` (`src/run-memory-recall.ts`, shared `BoardClient`), so memories of child projects the token may read (parent grant) are included, marked `[type, group]`; the board's privacy scope applies. The `## Recent decisions` block is own-project only |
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
| `CURATOR_ENABLED` | `false` | Run the curator context-synthesis step before each agent invocation |
| `HANDOFF_MAX_CHARS` | `8000` | Max characters of the handoff section; longer views are cut at the last full line with a truncation note |
| `CONSECUTIVE_FAILURE_ALERT_THRESHOLD` | `3` | Consecutive agent failures before an alert is sent to objective chat |
| `HARNESS_ERROR_ALERT_INTERVAL_MS` | `21600000` | Minimum time (ms) between harness-error alerts for the same objective |
| `SESSION_LOG_PATH` | `${GROUP_DIR}/session-log.jsonl` | Path to the shared session log file |
| `REFLECTOR_MAX_LINES` | `100` | Maximum lines in `session-reflections.md` before condensation is triggered |
| `REFLECTOR_MIN_GROWTH_LINES` | `30` | Minimum lines the file must grow since the last successful condensation before it is condensed again |
| `LLM_STEPS_RETENTION_DAYS` | `30` | Days of `llm-steps.jsonl` (curator/reflection/reflector steps) kept per objective. Older rows move to `llm-steps.archive.jsonl` (never read by Brain); checked after a run's stats, at most once per 24 h per objective and only when the file exceeds 256 KB. `0` disables pruning; an invalid value falls back to `30` with a warning. The board's run view shows no support steps for runs older than the window |
| `REFLECTOR_CHUNK_MAX_CHARS` | `30000` | Max input characters per reflector LLM call. Larger rules files are condensed in `## ` section chunks (at most 4 calls per fold, oldest first; failed chunks stay verbatim). After 3 consecutive truncated condensations, full-file retries back off for 24h |
| `REFLECTOR_TARGET_BYTES` | `20000` | Absolute byte budget for the condensed rules file. Sent to the reflector LLM as an output budget; chunked results over budget get one whole-file second pass, and still-over results are kept (if shorter) with a warning |
| `REFLECTOR_COVERED_RULES_MAX_BYTES` | `40000` | Byte cap for the other rule files (objective `.agent/rules`, the project group's `.agent/rules`, then `REFLECTOR_COVERED_RULE_DIRS`) the reflector appends to every LLM call as read-only "already covered elsewhere" context, so it can drop bullets those files state. Whole files only: the rest is left out and counted in the `Reflector covered rules loaded` log line. `0` disables |
| `REFLECTOR_COVERED_RULE_DIRS` | empty | Comma-separated absolute directories whose `.md` files are added to the reflector's covered-rules context after the objective and group rules (e.g. a harness home rules directory; not discovered automatically) |
| `REFLECTION_SKIP_TRIGGER_TYPES` | `task_completed,*_started,startup` | Comma-separated trigger types whose brain-run sessions skip reflection (empty = skip nothing). A trailing `*` matches by prefix, a leading `*` by suffix, anything else exactly (`startup` is listed explicitly). `task_failed` and `task_question` runs are reflected by default. Card runs and sessions without an objective are never reflected, whatever this value |
| `BOARD_OBSERVATION_RUN_TYPES` | empty | Comma-separated run types whose transcripts are forwarded to the board's extract-observations. Empty by default: brain-run transcripts have no human turn and the brain reflects them itself, and the board reflects chat turns itself. Opt in with `brain-run` and/or `board-run` |
| `SESSION_POLL_INTERVAL_MS` | `10000` | Poll interval (ms) for watching run directories |
| `CURATOR_LLM_BASE_URL` | `http://api-relay:8080/codex` | Curator LLM endpoint |
| `CURATOR_LLM_MODEL` | `gpt-6-luna` | Model used by the curator |
| `CURATOR_LLM_WIRE_API` | `responses` | Wire API (`responses` or `chat_completions`) |
| `CURATOR_LLM_REASONING_EFFORT` | `low` | Reasoning effort |
| `CURATOR_LLM_API_KEY` | — | API key for the curator LLM (or Docker secret `curator_llm_api_key`) |
| `CURATOR_LLM_MAX_TOKENS` | `4096` | Maximum tokens for curator completions |
| `REFLECTION_LLM_BASE_URL` | `http://api-relay:8080/codex` | Reflection LLM endpoint |
| `REFLECTION_LLM_MODEL` | `gpt-6-luna` | Model used by the reflector |
| `REFLECTION_LLM_WIRE_API` | `responses` | Wire API (`responses` or `chat_completions`) |
| `REFLECTION_LLM_REASONING_EFFORT` | `low` | Reasoning effort |
| `REFLECTION_LLM_API_KEY` | — | API key for the reflection LLM (or Docker secret `reflection_llm_api_key`) |
| `REFLECTION_LLM_MAX_TOKENS` | `4096` | Maximum tokens for reflection completions |
| `SECRETS_DIR` | `/run/secrets` | Directory where Docker file-based secrets are mounted |

### Decision ledger (`decisions.jsonl`)

The ledger is generic: a decision is live from `liveAt` (set with `brain-decision live`), or, by default, from its merge time. An objective can opt projects into explicit-liveAt semantics with `<objectiveFolder>/.agent/decisions.json`:

```json
{ "liveRequiredProjects": ["some-project"] }
```

A missing file means none; an unreadable file, invalid JSON or a missing/mistyped `liveRequiredProjects` key also means none and is logged once. A decision whose `project` (split on `+`, trimmed) is listed counts as live only with an explicit `liveAt` (no merge-time fallback), is not auto-stamped live when recorded `applied` with a merge commit, and appears under "Awaiting deploy" in `decisions/open.md` while shipped, unverdicted and not live. The brain itself stamps no `liveAt`; the objective's own hooks or agents do.

## Verification Commands

```bash
bun run typecheck    # or: bunx tsc --noEmit
bun test             # run tests
bun run lint         # Biome lint
```

## Safety Rules

- Always manage kanban tasks through CarapaBoard's MCP tools — never modify the board's database directly
- Never access Docker or container management tools
- Keep processing sequential (one objective at a time) for v1
- Always persist queue state before and after processing
- Handle LLM failures gracefully — log error, update state, move to next objective
- Never block the event ingestion endpoint on processing
- Validate all incoming events with Zod schemas

## Relationship to CarapaBoard

CarapaBrain depends on CarapaBoard for:
- Objective CRUD (SQLite table lives in board)
- Event publishing (board sends events to brain)
- MCP tools (create_task, update_task, list_tasks, send_message, etc.)
- Agent execution (if assessments need sandbox execution, done via board)
- UI rendering (board serves/iframes brain-generated dashboards)
- Objective chat (board manages chat transcripts, forwards messages as events)

CarapaBoard depends on CarapaBrain for:
- Objective processing and assessment
- Dashboard HTML generation
- SMART objective setup skill
- Event-driven goal tracking loop
- Task creation/management driven by objective progress

## API Endpoints

All endpoints except `/health` and `/version` require `Authorization: Bearer <token>`, except `POST /events` from loopback (used by `brain-emit` inside the container).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | No | Health probe — returns `{ status: "ok" }` |
| `GET` | `/version` | No | Returns `{ commit, service, buildTime, startedAt }` (`buildTime` from `/app/BUILD_TIME` or null; dir overridable via `BRAIN_APP_DIR`) |
| `GET` | `/status` | Yes | Queue depth and processor state; `queue.persistFailures` (consecutive failed queue writes, 0 when healthy) and `queue.lastPersistError` (`null` when healthy). `tick()` sends one user alert per episode of 3+ consecutive failures |
| `POST` | `/events` | Yes | Ingest a brain event from CarapaBoard |
| `POST` | `/init-objective` | Yes | Initialise objective folder structure (called by CarapaBoard after creating the objective record) |
| `POST` | `/prompts/reload` | Yes | Clear the in-memory prompt cache |
| `POST` | `/projects/:projectId/objectives/:objectiveId/sync` | Yes | Sync objective `state.json` to the CarapaBoard database |
| `POST` | `/mcp` | Yes (bearer only; no loopback exemption, webhook tokens → 403) | Read-only MCP server `carapa-brain` (Streamable HTTP on `@modelcontextprotocol/server` v2, stateless, JSON responses; serves MCP 2026-07-28 clients and 2025 stateless clients on the same URL; GET/DELETE → 405; `src/mcp/`). Tools, all `readOnlyHint: true`: `list_objectives` (optional `project_id`; sorted by project then ID, max 200 entries, `total` counts all, `skipped` counts objectives with a missing/unparsable `state.json`) and `get_objective_overview` (`objective_id`, optional `project_id`; scalar `metrics` max 30 keys / strings 200 chars with `metricsOmitted`, 10 newest events as `type`+`timestamp` only from a 256 KB tail of `events.jsonl`, latest report filename+timestamp without content; unknown objective or unreadable state → `isError`, fixed message; has a read-only MCP Apps view `ui://carapa-brain/objective-overview` for hosts that support it, `src/mcp/apps/`; the result carries a second `content` text item after the JSON, a hint that the user already sees the overview and the model should not repeat it as a table, sent to every client because the stateless `/mcp` cannot tell MCP Apps hosts apart); `show_objective_dashboard` (`objective_id`, optional `project_id`; same lookup and errors as the overview; source: with a `dashboard/app.ts` (folder = `<GROUP_DIR>/objectives/<id>` by realpath) the live app's `GET /` page via `ensureDashboard` + `fetch(redirect: 'manual', no authorization/cookie)`, one 10 s timeout, 200 + `text/html` + ≤ 1 MB, `src/mcp/dashboard-app-page.ts`; otherwise or on any failure (one `warn` with `objectiveId` and `reason` `app_start_failed|app_timeout|app_status|app_type|app_too_large|app_fetch_failed`) `dashboard/index.html`; no usable source → `isError` "Dashboard not generated yet"; `content` = one JSON object `{ objectiveId, projectId, title, status, progress, dashboardGeneratedAt }` (= `generatedAt`: fetch time for `source: 'app'`, mtime of `index.html` for `'file'`) plus a second text hint that the user already sees the dashboard and the model cannot, and that it must not save the HTML to a file or open, serve or recreate it itself; `structuredContent` = `{ html, generatedAt, source, inlinedAssets, skippedAssets }`, so an MCP client without MCP Apps support may pass the whole snapshot to its model; snapshot of the app page or `dashboard/index.html` (regular file inside `dashboard/`, max 1 MB, `src/mcp/dashboard-snapshot.ts`): relative `<link rel="stylesheet">` (≤ 256 KB `.css`) inlined as `<style>`, relative `<img src>` as `data:` URIs (≤ 512 KB each, 2 MB total), no scheme/leading `/`/`..`/`?`/`#`, realpath must stay inside `dashboard/`, everything else unchanged and counted in `skippedAssets`, snapshot max 3 MB else "Dashboard too large to show", main page only; view `ui://carapa-brain/objective-dashboard` renders it in a nested iframe with `sandbox="allow-scripts"` only (never `allow-same-origin`, `allow-popups`, `allow-forms`, `allow-top-navigation` or `allow-modals`) set before `srcdoc`; the dashboard's scripts always run, in an opaque-origin frame with no network access; the page's scripts stay unchanged, one fixed reporter before the last `</body>` posts `{ carapaDashboardHeight }` to the view, which accepts it only from its own frame (never reads `contentDocument`, frame stays 200 px without a message; height rule: the frame height follows the host's `containerDimensions` (from `ui/initialize`, then each `ui/notifications/host-context-changed` from the host window, merged): a fixed `height` is filled exactly (at least 200 px; the dashboard scrolls inside the frame, content height ignored), a `maxHeight` caps the content height (at least 200 px), and with neither the content height is capped at 600 px (chat hosts, e.g. Claude Desktop); there is still one scrollbar, the frame's own); the view CSP has `script-src 'unsafe-inline'` with everything else closed; the view makes no calls beyond the handshake and size reports. Accepted risks: a dashboard script can post messages to the host page (`window.parent.parent`), and whether a host acts on them depends on the host (the probe saw no answer in Claude Desktop); scripts have no network access (`connect-src 'none'` plus the host's CSP), so scripts that fetch data from `dashboard/app.ts` or a CDN still fail; only scripts inside the snapshot run (inline, or `data:` `src`), external or local `src` scripts are not inlined); diagnostic `probe_mcp_apps_host` (no input; returns `structuredContent.probeId`, logs `info` "MCP Apps host probe requested" with it; returns one text item for every client (stateless `/mcp` cannot tell hosts apart): the user sees a results table the model cannot see, so do not say no view was shown, do not open/read/serve/recreate it, results reach the model context or ask the user; opens view `ui://carapa-brain/host-probe`, which runs ten host capability checks incl. nested srcdoc/script/frame-src and whether the host answers nested frames, shows a pass/fail table, and as 11th row `model_context` sends the first ten rows to the model once via `ui/update-model-context` after `report_host_probe` settles, `skip` without host capability `updateModelContext`; a host can render the view yet refuse `tools/call` (Claude Code desktop app: "IPC not available for MCP tool call"): the log then shows "requested" without a result while the model context still gets the rows) and app-only `report_host_probe` (`_meta.ui.visibility: ["app"]`, called once by the view; strict zod input: UUID `probeId`, `host`, max 40 `checks`; logs one `info` "MCP Apps host probe result" with `probeId`/`host`/`checks`, writes no file, emits no event) |

## state.json Schema

Each objective's current state is stored in `state.json` (typed as `ObjectiveState` in `src/types.ts`):

| Field | Type | Description |
|-------|------|-------------|
| `objectiveId` | `string` | Unique objective identifier |
| `projectId` | `string` | Owning project identifier |
| `status` | `"active" \| "paused" \| "completed" \| "failed" \| "achieved"` | Current objective status |
| `lastAssessed` | `string \| null` | ISO timestamp of the last successful assessment |
| `lastAssessedSummary` | `string \| null` | One-sentence summary from the last assessment |
| `progress` | `number` | Progress percentage 0–100 |
| `metrics` | `Record<string, unknown>` | Objective-specific metrics |
| `agentCmd` | `string?` | Per-objective agent command override |
| `agentModel` | `string?` | Per-objective model override |
| `createdAt` | `string` | ISO timestamp when the state file was created |
| `updatedAt` | `string` | ISO timestamp of the last state write |

**Status changes during a run.** A status change made on the board (`objective_updated` with `changes.status`) while a run is in progress wins over a status the run writes. The event handler records it in memory per objective (`getBoardStatusChangeSince`); the processor, if one arrived after the run started, writes that status back into `state.json` before the post-run trigger reload, inside the post-run state writes (`updateStateSafely`) and again right before the cross-objective events and the board sync, and uses it as the final status. The post-run board sync pushes `status` only when the run changed it (final status differs from the status at run start, e.g. the agent set `achieved` or the cost limit paused the objective) and no board change was received; otherwise it sends progress only. `POST .../sync` still sends both.

## Template Rules and Skills (linked, not copied)

The **carapa-agent-kit** repository (`brain/objective/{rules,skills}` and `brain/group/{rules,skills}`) is the source for the shared objective-template and group-template layers; it installs them into `~/.agent/scopes/{objective,group}`. This repo no longer holds them. Each container with CarapaBrain installed links them live at start (plain CarapaBot containers get neither); objectives and groups keep only their own additions as real files. Agents never edit shared content or backfill: the `propose-promotions` skill (in carapa-agent-kit) finds shadowing copies and generally useful local additions and submits them in one `propose_changes` call for the user to approve in chat.

## Interactive Objective Setup

CarapaBrain includes a setup skill at `brain/objective/skills/objective-setup/SKILL.md` in carapa-agent-kit that guides users through creating SMART objectives:
1. User starts the setup flow in CarapaBoard chat
2. The setup skill runs an interactive SMART walkthrough (Specific, Measurable, Achievable, Relevant, Time-bound)
3. **CarapaBoard** creates the objective record in its database
4. **CarapaBoard** calls brain's `POST /init-objective` API
5. Brain initialises the objective folder (empty `.agent/rules` and `.agent/skills`, `state.json`, dashboard) and registers trigger subscriptions. Template rules and skills are **not copied**: Board runs the container refresh after init, which symlinks them from `/opt/carapa/agent-home/.agent/scopes/objective/` into the objective's `.agent/{rules,skills}`. Group-template content is linked into the container's `~/.agent` the same way, so there is no group seeding at brain start

## Key Subsystems

### Evals system (`src/evals.ts`)

After every agent assessment run, the evals system records a structured metric entry to `{objectiveDir}/evals.jsonl`. Tracked metrics include: tasks created and closed, messages sent, tool call counts, state change detection, and the scoring-ceiling flag. The waste-detection logic flags runs where the agent consumed tokens without producing any observable state change. Use `skip_eval: true` on a trigger to opt out of eval recording for that trigger. The 0–10 `score` is an internal activity heuristic (waste/ceiling detection) and is not shown as a KPI; the dashboard instead shows no-op runs (`noOutput`) per trigger type.

The Progress card lists `state.metrics` with formatted values and word-split labels, but hides the brain's cost/run bookkeeping keys (`BRAIN_OWNED_STATE_METRIC_KEYS` plus legacy cost keys); the Run Stats card shows the cost summary (total cost, 7-day autonomous cost, 7-day cache hit ratio) instead.

### Queue: interrupted items and dead letter (`src/queue.ts`)

`load()` re-enqueues the items that were in flight at shutdown (`currentItems`) and increments `QueueItem.interruptedCount` on each (the enqueue merge keeps the max; a malformed stored value counts as 0). A fourth interruption is not re-enqueued: one line `{ item, deadLetteredAt }` is appended to `GROUP_DIR/dead-letter.jsonl`, `Dead-lettered queue item` is logged at `error` (objectiveId, trigger type), and `index.ts` hands the item to `Processor.handleDeadLettered` (via `queue.takeDeadLettered()`), which sends one `notifyUser` per item and acks its task events as `failed`. `load()` persists right after re-enqueuing so a crash before the first tick still counts. Replay of dead-lettered items is manual.

### Processor: held objectives (`src/processor.ts`)

When a timed-out agent worker cannot be stopped, its objective is held (fail closed) and the user is alerted. Held objectives resume automatically: each tick releases one once the run dir has an `exit_code`, or its `pid` file names a process that no longer exists (ESRCH). A missing/unreadable pid file or EPERM keeps the hold.

### Session tracking (`src/session-tracker.ts`)

Every agent run is logged to a shared `session-log.jsonl` file (`SESSION_LOG_PATH`). Each entry records the run ID, session ID, working directory, objective context, duration, token usage, and whether reflection was triggered. Only sessions whose reflection has a destination are reflected through the LLM: objective chat turns (board-runs without `taskId`) and objective brain runs outside `REFLECTION_SKIP_TRIGGER_TYPES`. Card runs (board-runs with a `taskId`) and sessions without an objective are logged but marked reflected without an LLM call.

### Reflector (`src/reflector.ts`)

After the processor goes idle, the reflector checks whether `session-reflections.md` in the objective folder has grown beyond `REFLECTOR_MAX_LINES` lines. If so, it invokes a small LLM (configured via `REFLECTION_LLM_*` vars) to condense the file into a shorter summary, preserving key insights while keeping the context window manageable for future agent runs. Every call also carries the objective's other rule files, the group's `.agent/rules` and `REFLECTOR_COVERED_RULE_DIRS` as read-only "already covered elsewhere" context (`src/reflector-covered-rules.ts`); output echoing its delimiter is rejected as `invalid_output`, and the not-shorter check and byte budget ignore it. After a condensation that is not shorter or has invalid headers, it retries only once the file has grown by 20 more lines (an LLM/IO failure also retries after 1 h); the failure record is kept in `.agent/reflections/reflector-state.json` so it survives restarts, and a successful condensation or fold clears it.

### Objective hooks

An objective may ship scripts in `<objectiveFolder>/.agent/scripts/`, run as `bun <script>` with cwd = the objective folder and the brain's environment plus the variables below. All share one helper (`src/objective-scripts.ts`), a 30s timeout (then killed), and a missing script means the hook is absent (behaviour identical to before).

| Script | When | Extra env | Contract |
|--------|------|-----------|----------|
| `gen-dashboard.ts` | Dashboard regeneration (takes the objective folder as `argv[2]`) | — | Exit 0 = dashboard written; otherwise a warning is logged and the built-in generator runs |
| `pre-run.ts` | Right after the brain liveness sync, before handoff render, curator and agent start | `OBJECTIVE_DIR`, `OBJECTIVE_ID`, `PROJECT_ID`, `TRIGGER_TYPE` (`item.triggerEvent.type`), `TRIGGER_EVENT` (`payload.event` when a string, else empty), `TRIGGER_PAYLOAD` (`JSON.stringify` of the queue item's event payload; `{}` when absent), `TRIGGER_PAYLOAD_TRUNCATED=1` (set only when the payload JSON exceeds 16 KB, in which case `TRIGGER_PAYLOAD` is `{}`) | Exit `0`: trimmed stdout (max 8 KB, cut with `[pre-run output truncated]`) is appended to the run context as a `## Pre-run hook output` block; empty stdout adds nothing. Exit `10`: skip the run: no re-enqueue, no curator/agent, a skipped eval (`Skipped — pre-run hook`) unless `skip_eval`. Any other exit, timeout or spawn error: warning with exit code and first 500 chars of stderr, then the run continues (fail open) |
| `post-run.ts` | Once per run (success and failure), after the outcome ledger update and before dashboard regeneration | same as `pre-run.ts` (including `TRIGGER_PAYLOAD`/`TRIGGER_PAYLOAD_TRUNCATED`) plus `RUN_ID`, `RUN_STATUS` (`success` or `failed`) | Stdout ignored; failures are logged as warnings and never affect the run or the dashboard |

Hooks are objective-level (not configured in `triggers.json`); the script decides from `TRIGGER_TYPE`/`TRIGGER_EVENT`.

### Curator pipeline

Before each agent invocation, the curator builds a structured context brief that the agent receives as part of its prompt. The brief includes: recent events from `events.jsonl` (up to `MAX_CONTEXT_EVENTS`), current queue depth, and any `context` string defined on the matching trigger. The curator uses a small LLM (configured via `CURATOR_LLM_*` vars) to synthesise this into a concise narrative. Disabled by default (the brief duplicated handoff and recall, and its memory ids suppressed run recall); set `CURATOR_ENABLED=true` to enable.

The trigger `context` field is the supported way to attach trigger-specific
instructions; there is no separate `prompt` field. Without a curator brief it
is passed verbatim as the run prompt. With a brief it remains verbatim under
`## Trigger Prompt`.

`task_completed`, `task_failed`, and `task_question` are routed directly to the
task's persisted `objective_id`. Untagged task events are dropped. A
`task_question` event is emitted only when a task actually enters Question;
same-stage updates do not emit duplicates. Its `source` identifies the path:
`agent_update`, `manual_update`, `bulk_update`, `review_no_progress`, or
`merge_conflict`.

### Objective-owned task routing (`src/event-handler.ts`)

Task lifecycle events (`task_completed`, `task_failed`, and `task_question`) must
carry `objective_id`. They route directly and exclusively to that owning active
objective. Untagged events and events whose owner is no longer active are
dropped; they are never fanned out to objectives merely because a project
filter matches.

An item queued while the objective was active is checked again when it is dequeued: once the
objective is paused, achieved or otherwise not `active`, a `task_completed`, `task_failed`,
`task_question` or `webhook_received` item is skipped (no run) and its task events are acked
`skipped`. Only `objective_message` (the user's own chat) still runs on a non-active objective.

**`delivery` in the `/events` response.** For `task_failed` and `task_question`, the 202 body adds
`"delivery": { "status": "enqueued" | "dropped", "objective_id": "<payload objective_id>", "reason"?: "no_objective" | "objective_inactive" | "objective_missing" }`
(`objective_id` is `""` when the event carried none). `enqueued` also covers a dedup duplicate of an
event already queued or running; a redelivery (also one arriving while the first is still being routed) returns the original routing result, including `dropped`.
`task_completed` and `agent_answer` return no `delivery`.
A missing objective folder (deleted or moved objective) drops the task event (`objective_missing`), drops a `self_reminder`, and makes the processor skip an already queued item (acked `skipped`) without creating the folder.

**Ack after final handling.** When a queue item's handling is final (run finished, success or
failure; transient retries exhausted; run skipped for an inactive or missing objective or by the pre-run hook),
the processor calls the board MCP tool `ack_objective_task_event` once per `task_failed` /
`task_question` event the item carried (including coalesced ones) with `group_folder` (the
objective's project), `objective_id`, `task_id`, `event_type`, `event_timestamp` (the event's
`timestamp`) and `outcome` (`handled` | `failed` | `skipped`). A retry or API-cooldown re-enqueue is
not final and sends no ack. A run whose timed-out worker could not be stopped (held objective) is
acked `failed` only once the worker is gone. Acks are dispatched without waiting, so a slow board never
delays the next run; a failure (e.g. a board without the tool) is logged at warn and never changes the
run result, and a graceful restart waits for in-flight acks. The board's own timeout covers a lost ack.

An objective folder removed while its run is in progress is not recreated: after `runAgent` returns
or throws the processor checks the folder again, logs `Objective folder removed during run`, skips
every post-run step (eval, state, ledger, post-run hook, open view, board sync, cross-objective
events, dashboard), does not re-enqueue a transient retry and returns `skipped` (task events are
acked `skipped`). As defence in depth, `writeState` (throws), `appendEvent`, the run-stats writer,
`appendEval`, the dashboard writer, the outcome ledger (`outcomes.jsonl`), LLM step metrics and the
decision ledger never create the objective root; with the root missing they skip the write with a
warning (`writeState` and the decision-ledger writers throw). Session reflection treats a missing
objective folder as having no destination and skips it.

### Cron worker (`src/cron-worker.ts`)

Cron trigger evaluation runs in a dedicated Bun worker thread to avoid blocking the main event loop. The main thread registers all `cron`-type triggers with the worker on startup and whenever triggers are reloaded. The worker fires a `CronWorkerOutMessage` back to the main thread each time a cron expression fires; the main thread converts this into a `cron_triggered` event and enqueues the matching objective.

### `brain-emit` CLI (`bin/brain-emit`)

A small executable script that agents can call from inside an objective's working directory to POST events back to the brain. This enables self-scheduling: an agent that wants to be woken up in N minutes can call `brain-emit self_reminder '{"message":"check progress"}'`. `--chain <name>` (`[A-Za-z0-9._-]{1,64}`, self_reminder only) makes a reminder replace the still-queued one of the same objective and name (opt-in; unnamed reminders never replace each other; a queued hop with a newer event timestamp is kept over an older re-enqueue). The script reads the brain's base URL and auth token from environment variables set by the processor before launching the agent.
