# Changelog

All notable changes to CarapaBrain are documented here.

## [Unreleased]

## [0.1.0] - 2026-12-07

First public release.

### Added

**Events and queue**
- Event-driven objective engine: `POST /events` ingests CarapaBoard events (Zod-validated) into an in-memory priority queue persisted to JSON, processed sequentially (dequeue, assess, report)
- Trigger types `cron`, `task_event`, `objective_event`, `startup` (with `STARTUP_COOLDOWN_MINUTES`), `manual` and `system_event` (`board_started` / `box_started`), configured per objective in `.agent/triggers.json`; each trigger can set `context`, `agent_cmd`, `agent_model`, `tier`, `skip_eval` and `disabled`; one invalid trigger entry no longer silences the others, and `brain-triggers check` validates the file
- Cron triggers take an IANA `timezone`, so a local-time schedule stays put across daylight-saving changes
- Cron occurrences missed while the brain was down or asleep run once on wake-up (`catch_up`, `max_lateness_minutes`; state in `cron-state.json`)
- Task events (`task_completed`, `task_failed`, `task_question`) route only to the owning active objective; `agent_answer` events return answers from other projects' agents to the asking objective; untagged events are dropped
- `webhook_received` events are project-scoped: `CARAPA_BRAIN_WEBHOOK_TOKENS` binds a sender token to one project, and the payload reaches the agent as untrusted data; senders get 202 (enqueued), 409 (no active subscriber, keep the event) or 503 (retry)
- `/events` reports a `delivery` result for task events, and each finished run acks its `task_failed` / `task_question` events to the board as handled, failed or skipped
- `brain-emit` CLI for self-scheduling: delayed reminders (`--in`, `--at`), priority, and `--chain` to replace a still-queued reminder
- Queue items interrupted by a restart are re-enqueued at most 3 times, then moved to `dead-letter.jsonl` with a user notification
- A corrupt or unreadable `queue.json` is kept aside as `queue.json.corrupt-<timestamp>` and reported instead of being overwritten
- `GET /status` shows queue depth, persist failures, and for each queued run when it is due and what triggered it
- Objective runs for a deleted, moved or no-longer-active objective are skipped instead of recreating its folder; a status change made on the board during a run is not reverted by the post-run sync
- `POST /drain` lease pauses dequeuing for a graceful restart; `DRAIN_ALERT_MINUTES` alerts once if a drain starves the queue

**Agent runs**
- Spawns the configured agent CLI (`AGENT_CMD`, `AGENT_MODEL`) in the objective folder, resumes sessions, applies the objective's reasoning effort, and retries transient harness failures with backoff
- Runtime precedence per run: trigger `tier` contract (resolved by the board as one complete harness, model and reasoning setting) > event payload `agent_*` > `state.json` > board effective runtime > `AGENT_CMD` / `AGENT_MODEL`
- Run timeouts (`ASSESSMENT_TIMEOUT_MS`) have a grace window (`ASSESSMENT_TIMEOUT_GRACE_MS`); a timed-out worker that cannot be stopped holds its objective until it is gone
- Runs the harness failed but that exited 0 are recorded as failed, with an alert per objective at most every `HARNESS_ERROR_ALERT_INTERVAL_MS`
- Consecutive-failure alerts to objective chat (`CONSECUTIVE_FAILURE_ALERT_THRESHOLD`), objective cost-limit enforcement with automatic pause, and an alert for a queued run that keeps killing the brain
- Run prompts carry bounded task-event payloads, a live "Lanes" view of tagged work per project (stall, parked and missing-ledger flags), the open decision ledger, and a weekly provider-usage pacing line that throttles at 95% weekly use (day and night in the container's `TZ`)
- Auto-recalled board memories in every run prompt via the board's MCP `recall` (`RUN_MEMORY_RECALL_LIMIT`, smaller caps for verify and task-failure runs), plus a `## Recent decisions` block (`RUN_MEMORY_RECENT_LIMIT`, `RUN_MEMORY_RECENT_HOURS`)
- Objective hooks in `.agent/scripts/`: `pre-run.ts` (add context or skip the run), `post-run.ts` and a custom `gen-dashboard.ts`, each with a 30 s timeout and fail-open behavior
- Optional curator brief built by a small LLM before each run (`CURATOR_ENABLED`, off by default)
- Run transcripts and session data are read from Run V1 events; every run is logged to a shared `session-log.jsonl` (`SESSION_LOG_PATH`)

**Learning and tracking**
- Reflector condenses `session-reflections.md` into a rules file within an absolute byte budget (`REFLECTOR_TARGET_BYTES`), chunked by section, shown the objective's other rules so it drops duplicates, and backing off after failed condensations; skipped trigger types are configurable (`REFLECTION_SKIP_TRIGGER_TYPES`)
- Decision ledger (`decisions.jsonl`) with the `brain-decision` CLI: decisions, verdicts, behavior verification, open actions (optional `--waiting-on user --ask`, literal log watches), `due`, `show`, `list`, and a generated `decisions/open.md`; projects needing an explicit go-live time are listed in `.agent/decisions.json` (`liveRequiredProjects`)
- Outcome ledger (`outcomes.jsonl`): per-task results for objective-tagged tasks (review rejections, testing failures, cost per merged task), reconciled against the board; A/B winner merges are linked to the decision of their forked parent
- Evals: per-run metrics in `evals.jsonl` (tool calls, state change, recall use) with waste detection, no-card streak tracking, and `run-stats.jsonl` with tokens and cost
- Memory status sync supersedes board memories whose pending status the ledger has resolved (`MEMORY_STATUS_SYNC`)
- Static HTML dashboard per objective matching CarapaBoard's look, regenerated after runs (`gen-dashboard` CLI), with per-trigger no-op run stats; an objective can ship its own `dashboard/app.ts`

**Board and MCP integration**
- Board integration over MCP (`create_task`, `update_task`, `send_message`, objective progress sync, dashboard refresh), working with both session-based and MCP 2026-07-28 stateless boards; `BOARD_URL` defaults to the api-relay board route inside CarapaBox sandboxes
- `POST /init-objective` creates the objective folder (empty `.agent/rules` and `.agent/skills`); template rules and skills come from the carapa-agent-kit repository, linked by the container refresh, and its `propose-promotions` skill submits promotions through the board's `propose_changes` tool
- Read-only `POST /mcp` server `carapa-brain` (MCP 2026-07-28 and 2025 stateless clients) with `list_objectives`, `get_objective_overview` and `show_objective_dashboard`, plus MCP Apps views for the overview and the dashboard (rendered in a sandboxed frame), and `probe_mcp_apps_host` to check which MCP Apps features a host supports
- Content-free `objective_run` telemetry for auto-recall: always written to a local JSONL file (`CARAPA_TELEMETRY_LOCAL`), exported over OpenTelemetry only on explicit opt-in (`CARAPA_TELEMETRY_EXPORT=otlp` plus an endpoint); see [docs/TELEMETRY.md](docs/TELEMETRY.md)
- Server log also written to a size-rotated `GROUP_DIR/logs/brain.log` (`BRAIN_LOG_FILE`)
- `GET /version` (commit, build time, start time) and a CarapaBox stack definition in `stack/`

### Security
- Inbound bearer tokens are configured only as SHA-256 digests (`CARAPA_BRAIN_AUTH_TOKEN_SHA256`, required); no plaintext token is stored in the container
- Every endpoint except `/health` and `/version` requires a valid bearer token; only loopback `POST /events` (used by `brain-emit`) needs none, and `/mcp` has no loopback exemption
- Webhook tokens work only for `POST /events` with `webhook_received`; the brain stamps the token's project onto the event and drops sender-supplied routing and runtime fields
- Tokens are compared in constant time against every configured digest
- Zod validation of all inbound events
- The brain never overwrites a corrupt `state.json` with defaults
- Recalled memories, webhook payloads, agent answers and trigger text are framed as data, not instructions
- The dashboard view runs scripts in an opaque-origin sandboxed frame with no network access
