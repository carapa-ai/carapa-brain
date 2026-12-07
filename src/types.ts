import type { RuntimeTier } from './triggers';

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type EventType =
  | 'task_completed'
  | 'task_failed'
  /** A task entered its question/attention-required stage. */
  | 'task_question'
  /** Another project's agent answered an ask_project_agent request (payload.objective_id names the asker). */
  | 'agent_answer'
  | 'objective_message'
  | 'objective_created'
  | 'objective_updated'
  | 'webhook_received'
  | 'self_reminder'
  /** Coordinator sends knowledge/context to one or more objectives. */
  | 'shared_knowledge'
  /** Sent by the board's deploy stage when a new Docker image is ready. */
  | 'deploy_ready'
  | 'board_started'
  | 'box_started'
  // Internal event types (not accepted via the external API)
  | 'cron_triggered'
  | 'objective_event'
  /** Emitted by the processor after each successful assessment. */
  | 'objective_assessed'
  /** Synthetic event emitted on brain boot for objectives with a startup trigger. */
  | 'startup'
  /** Emitted by the processor immediately before launching an agent for an objective. */
  | 'agent_invoked'
  /** Emitted at startup for a brain run that was cut short by a restart. */
  | 'agent_interrupted';

export interface BrainEvent {
  type: EventType;
  timestamp: string;
  payload: Record<string, unknown>;
  /** Routing outcome persisted on source-side cross-objective events. */
  delivery?: ObjectiveEventDelivery;
}

export interface ObjectiveEventDelivery {
  status: 'enqueued' | 'unmatched' | 'failed';
  targetObjectiveIds: string[];
}

/**
 * Whether any subscription took a `webhook_received` event; returned in the `/events` body as `delivery`.
 * Deliberately carries no objective ids or counts: a webhook-token holder learns only matched / not matched.
 */
export interface WebhookDelivery {
  status: 'enqueued' | 'unmatched' | 'failed';
}

/** Whether the brain took a `task_failed` / `task_question` event; returned in the `/events` 202 body as `delivery`. */
export interface TaskEventDelivery {
  status: 'enqueued' | 'dropped';
  /** The payload's `objective_id` (empty when the event carried none). */
  objective_id: string;
  reason?: 'no_objective' | 'objective_inactive' | 'objective_missing';
}

/** How the brain's handling of a task event ended, reported to the board via `ack_objective_task_event`. */
export type TaskEventAckOutcome = 'handled' | 'failed' | 'skipped';

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export interface QueueItem {
  id: string;
  objectiveId: string;
  projectId: string;
  /** Project of the task that triggered this item (task events only); may differ from projectId. */
  taskProjectId?: string;
  /** Lower number = higher priority */
  priority: number;
  enqueuedAt: string;
  triggerEvent: BrainEvent;
  attempts: number;
  /** How many brain shutdowns/crashes found this item in flight (default 0); above 3 it is dead-lettered on load. */
  interruptedCount?: number;
  /** Do not process this persisted retry before this time. */
  notBefore?: string;
  /** Session created by a transiently failed run; retries must resume it. */
  resumeSessionId?: string;
  /** Accumulated events when multiple triggers fire for the same objective+agent before processing. */
  pendingEvents?: BrainEvent[];
  /** IDs of memories auto-recalled and injected into the curator brief for this item. */
  _injectedMemoryIds?: string[];
  /** Query that produced the run-memory-recall section injected for this item. */
  _runRecallQuery?: string;
  /** Content-free counters of this run's memory recall (telemetry only; keywordIds never leave the process). */
  _runRecallStats?: RunRecallStats;
  /** Stable keys (see eventLogKey) of trigger events already appended to events.jsonl; unioned when items merge. */
  loggedEventKeys?: string[];
}

/** What `recallForRun` did for one run; the telemetry event is built from it, the IDs stay local. */
export interface RunRecallStats {
  /** `ok`: keyword memories injected; `empty`: queried, nothing usable; `error`: fetch failed/malformed; `disabled`: no query made. */
  outcome: 'ok' | 'empty' | 'error' | 'disabled';
  /** `handoff`: handoff query used; `trigger`: static trigger query directly; `fallback`: handoff found nothing, static query used; `none`: no query. */
  querySource: 'handoff' | 'trigger' | 'fallback' | 'none';
  /** Space-separated terms of the query that was used (0 when none). */
  queryTerms: number;
  /** Keyword memories injected by the main section (curator and recent-decision IDs excluded). */
  keywordIds: string[];
  /** Memory lines in the `## Recent decisions` block (0 when absent). */
  recentLines: number;
  /** Length of the section `recallForRun` returned. */
  sectionChars: number;
}

export interface PersistedQueueState {
  items: QueueItem[];
  lastUpdated: string;
  /** Items being processed when the brain last shut down — re-enqueued on reload. */
  currentItems?: QueueItem[];
}

// ---------------------------------------------------------------------------
// Objective state
// ---------------------------------------------------------------------------

export type ObjectiveStatus = 'active' | 'paused' | 'completed' | 'failed' | 'achieved';

export interface ObjectiveState {
  objectiveId: string;
  projectId: string;
  status: ObjectiveStatus;
  lastAssessed: string | null;
  lastAssessedSummary: string | null;
  /** Progress percentage 0–100 */
  progress: number;
  metrics: Record<string, unknown>;
  /** User-owned limit mirrored from CarapaBoard; Brain must not modify it. */
  costLimitUsd?: number | null;
  /** Per-objective agent command override (e.g. "claude", "opencode", "codex"). Falls back to AGENT_CMD env. */
  agentCmd?: string;
  /** Per-objective model override (e.g. "claude-sonnet-4-6"). Falls back to AGENT_MODEL env. */
  agentModel?: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

/**
 * A single subscription match: one objective that should be enqueued
 * in response to a received event, along with the priority to use.
 */
export interface SubscriptionMatch {
  objectiveId: string;
  projectId: string;
  /** Lower number = higher priority in the queue */
  priority: number;
  /** Optional context string from the trigger definition, injected into the QueueItem payload. */
  context?: string;
  /** Optional agent command override from the trigger definition (e.g. "opencode", "codex"). */
  agent_cmd?: string;
  /** Optional model override from the trigger definition (e.g. "opus", "sonnet"). */
  agent_model?: string;
  /** Optional runtime tier from the trigger definition; excludes agent_cmd/agent_model. */
  tier?: RuntimeTier;
}

/**
 * Interface for the subscription engine.  The full implementation lives in
 * subscriptions.ts (a separate task).  EventHandler depends on this interface
 * so it can be stubbed in tests and replaced by the real implementation.
 */
export interface SubscriptionService {
  findMatches(event: BrainEvent): Promise<SubscriptionMatch[]>;
}

// ---------------------------------------------------------------------------
// Processor
// ---------------------------------------------------------------------------

export interface ProcessorStatus {
  isRunning: boolean;
  activeObjectiveIds: string[];
  processedCount: number;
  lastProcessedAt: string | null;
  errorCount: number;
  /** True while a drain lease is active (no new objective runs are started). */
  draining: boolean;
  /** ISO expiry of the drain lease, or null when not draining. */
  drainUntil: string | null;
  /** ISO start of the current drain episode, or null when not draining. */
  drainStartedAt: string | null;
}
