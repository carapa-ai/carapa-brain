/**
 * Dependency-free so dashboard templates (imported by objective scripts) stay
 * usable without Brain configuration or the logger.
 */

/** Fields of an eval entry that decide whether a run produced observable output. */
export interface RunOutputFields {
  stateChanged: boolean;
  rulesUpdated: boolean;
  dashboardUpdated: boolean;
  tasksCreated: number;
  messagesOut: number;
}

/** True when a run changed no state, rules, dashboard, tasks or messages. */
export function hasNoObservableOutput(r: RunOutputFields): boolean {
  return !r.stateChanged && !r.rulesUpdated && !r.dashboardUpdated && r.tasksCreated === 0 && r.messagesOut === 0;
}

/** state.json metrics keys written by the brain's own bookkeeping, not by the agent. */
export const BRAIN_OWNED_STATE_METRIC_KEYS: readonly string[] = [
  'autonomousCostUsd',
  'autonomousCostUsd7d',
  'runCount7d',
  'cacheReadTokens7d',
  'cacheCreationTokens7d',
  'cacheHitRatio7d',
  'totalCostUsd',
  'costedRunCount',
  'costUpdatedAt',
  'supportSteps7d',
  'lastError',
  'lastErrorAt',
  'consecutiveFailures',
];

/** Cost bookkeeping keys that older brains wrote to state.metrics. */
export const LEGACY_COST_METRIC_KEYS: readonly string[] = [
  'conversationCostUsd',
  'taskCostUsd',
  'historicalConversationCostUsd',
  'historicalConversationRuns',
  'costedConversationTurns',
  'costUnresolvedRunCount',
];
