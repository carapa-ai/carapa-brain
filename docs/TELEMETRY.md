# Telemetry

Brain records one content-free event per objective run so the effect of its automatic memory recall can be measured. The data stays on the machine by default; sending it anywhere is opt-in.

## Event `objective_run`

Recorded once per eval entry appended after a processed objective run, at the same point. No event when the trigger sets `skip_eval`.

| Attribute | Type | Range / values |
|-----------|------|----------------|
| `trigger_type` | enum | the brain event types (`task_completed`, `task_failed`, `task_question`, `agent_answer`, `objective_message`, `objective_created`, `objective_updated`, `webhook_received`, `self_reminder`, `shared_knowledge`, `deploy_ready`, `board_started`, `box_started`, `cron_triggered`, `objective_event`, `objective_assessed`, `startup`, `agent_invoked`, `agent_interrupted`) or `other` |
| `recall_outcome` | enum | `ok` (keyword memories injected), `empty` (queried, nothing usable), `error` (fetch failed or malformed response), `disabled` (no query made: config missing, verify cap 0 or empty query) |
| `recall_query_source` | enum | `handoff` (handoff query produced the section), `trigger` (static trigger query used directly), `fallback` (handoff found nothing, static query used), `none` |
| `recall_query_terms` | integer | 0–100; space-separated terms of the query that was used |
| `recall_injected` | integer | 0–100; keyword memories injected by the recall (curator memories not counted) |
| `recall_cited` | integer | 0–100; how many of those appear in a tool-call input of the run |
| `recent_lines` | integer | 0–20; memory lines in the `## Recent decisions` block |
| `recall_chars` | integer | 0–100000, rounded to the nearest 100; length of the recall section |
| `curator_injected` | integer | 0–100; memories the curator injected |
| `curator_brief` | boolean | a curator brief was injected |
| `recall_calls` | integer | 0–1000; recall tool calls the agent made |
| `score` | number | 0–10, one decimal; the run's activity score |
| `no_output` | boolean | the run produced no observable output |

One closed schema (`src/telemetry/schema.ts`) owns every name and type. Before any sink, an attribute is dropped when its key is unknown, its type is wrong, its value is out of range, or it is a free string. Ranges and integer-ness are checked on the original value, before rounding or bucketing (`score: 10.04` and `recall_chars: 100049` are dropped). Each dropped key increments the counter `carapa.telemetry.dropped_attributes`.

## What is never collected

Query text, memory IDs or content, objective or project names and IDs, task data, prompts, file paths, host names, user data. Only the attributes above leave the code that records them, and the local IDs and query text that already sit in `evals.jsonl` are not part of the event.

## Local file (on by default)

`${GROUP_DIR}/logs/telemetry/recall-metrics.jsonl`, one JSON line per event: `event`, ISO `timestamp`, brain `version` and the allowed `attributes`. No install ID. The file rotates at 10 MB and keeps one rotated file (`.1`). Nothing is sent over the network.

## OTLP export (off by default)

Export starts only when `CARAPA_TELEMETRY_EXPORT=otlp` is set **and** an endpoint is configured. Standard `OTEL_*` variables alone never start it, and CLI-oriented values such as `OTEL_METRICS_EXPORTER=console` have no effect on brain. The endpoint comes from, in order: `CARAPA_TELEMETRY_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` (used as given), `OTEL_EXPORTER_OTLP_ENDPOINT`. The two base-URL variables get `/v1/metrics` appended. `OTEL_EXPORTER_OTLP_HEADERS` is honoured.

- Counter `carapa.telemetry.objective_run`: one per event; enum and boolean attributes are its attributes.
- Histograms `carapa.telemetry.objective_run.<attribute>` for each numeric attribute.
- Counter `carapa.telemetry.dropped_attributes`.
- Resource attributes: `service.name=carapa-brain`, `service.version`, `service.instance.id` (the install ID), plus what the OpenTelemetry SDK adds about itself.

The OpenTelemetry packages are loaded only when export starts. Events recorded while they load are replayed into OTLP only; the local file never gets a duplicate line. Metrics are exported every 60 s and on graceful shutdown.

## Install ID

A random UUIDv4 stored as `install-id` next to the local JSONL. It is created only when export starts, reused across restarts, and sent only as `service.instance.id`. It is never derived from host data. To reset it, delete the file; a new ID is created on the next export start. If the file cannot be read or written, an in-memory ID is used and one warning is logged.

## Failures

A sink or exporter failure never fails or delays a run. At most one warning is logged per failure kind and process, and export errors at most once per minute.

## Variables

| Variable | Default | Effect |
|----------|---------|--------|
| `CARAPA_TELEMETRY_LOCAL` | on | `off` disables the local file |
| `CARAPA_TELEMETRY_LOCAL_PATH` | `${GROUP_DIR}/logs/telemetry/recall-metrics.jsonl` | Local file; `install-id` is stored in the same directory |
| `CARAPA_TELEMETRY_EXPORT` | unset | `otlp` enables OTLP export (needs an endpoint) |
| `CARAPA_TELEMETRY_OTLP_ENDPOINT` | unset | OTLP base URL |

## Collectors

A collector receiving this data should not store sender IP addresses (disable address logging and enrichment, or drop them at the proxy).

## Agent CLI telemetry is separate

`CLAUDE_CODE_ENABLE_TELEMETRY` and the other `OTEL_*` settings in `.env.example` configure the agent CLIs that brain launches. They are independent of this module.
