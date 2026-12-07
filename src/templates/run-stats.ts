import { esc, formatRelative, formatMetricValue } from './utils.ts';

export interface RunStatEntry {
  runId: string;
  timestamp: string;
  triggerType: string;
  durationMs: number | null;
  numTurns: number | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  sessionId: string | null;
  exitCode: number;
}

export interface RunStatsData {
  entries: RunStatEntry[];
  /** state.metrics; the brain's cost bookkeeping keys feed the cost summary line. */
  metrics?: Record<string, unknown>;
}

function finiteMetric(metrics: Record<string, unknown> | undefined, key: string): number | null {
  const v = metrics?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Compact "total · 7d autonomous · cache hit" line; empty when none of the values is usable. */
function renderCostSummary(metrics: Record<string, unknown> | undefined): string {
  const total = finiteMetric(metrics, 'totalCostUsd');
  const autonomous7d = finiteMetric(metrics, 'autonomousCostUsd7d');
  const cacheHit = finiteMetric(metrics, 'cacheHitRatio7d');
  const parts: string[] = [];
  if (total != null) parts.push(`total ${formatMetricValue('costUsd', total)}`);
  if (autonomous7d != null) parts.push(`7d autonomous ${formatMetricValue('costUsd', autonomous7d)}`);
  if (cacheHit != null) parts.push(`7d cache hit ${formatMetricValue('ratio', cacheHit)}`);
  return parts.length > 0 ? `<div class="progress-subtitle cost-summary">${parts.join(' · ')}</div>` : '';
}

/** Render the run stats card — cost, tokens, and per-run summary. */
export function renderRunStats({ entries, metrics }: RunStatsData): string {
  const costSummaryHtml = renderCostSummary(metrics);
  if (entries.length === 0) {
    return `<div class="glass-card">
  <div class="section-label">Run Stats</div>
  ${costSummaryHtml}
  <div class="empty-state">
    <span class="empty-icon">📊</span>
    No run stats recorded yet
  </div>
</div>`;
  }

  // Summarise up to the last 10 entries
  const window = entries.slice(-10);
  const totalCost = window.reduce((s, e) => s + (e.costUsd ?? 0), 0);
  const totalTokens = window.reduce(
    (s, e) => s + (e.inputTokens ?? 0) + (e.outputTokens ?? 0),
    0,
  );
  const avgTurns =
    window.length > 0
      ? window.reduce((s, e) => s + (e.numTurns ?? 0), 0) / window.length
      : 0;

  // Last 5 runs as a compact event-style list
  const last5 = entries.slice(-5).reverse();
  const rowsHtml = last5
    .map((e) => {
      const cost = e.costUsd != null ? `$${e.costUsd.toFixed(4)}` : '—';
      const turns = e.numTurns != null ? `${e.numTurns}t` : '';
      const timeAgo = formatRelative(e.timestamp);
      const exitOk = e.exitCode === 0;
      const icon = exitOk ? '✅' : '❌';
      const detail = [esc(e.triggerType), turns, esc(cost)].filter(Boolean).join(' · ');
      const failStyle = exitOk ? '' : ' style="color:#ef4444"';
      return `  <div class="event-item">
    <span class="event-icon">${icon}</span>
    <div class="event-body">
      <div class="event-type"${failStyle}>${detail}</div>
    </div>
    <span class="event-time">${esc(timeAgo)}</span>
  </div>`;
    })
    .join('\n');

  return `<div class="glass-card">
  <div class="section-label">Run Stats (last ${window.length})</div>
  <div class="metrics-grid">
    <div class="metric-item">
      <div class="metric-value">$${totalCost.toFixed(4)}</div>
      <div class="metric-label">total cost</div>
    </div>
    <div class="metric-item">
      <div class="metric-value">${avgTurns.toFixed(1)}</div>
      <div class="metric-label">avg turns</div>
    </div>
    <div class="metric-item">
      <div class="metric-value">${totalTokens.toLocaleString()}</div>
      <div class="metric-label">total tokens</div>
    </div>
  </div>
  ${costSummaryHtml}
  <div class="event-list" style="margin-top:1rem">
${rowsHtml}
  </div>
</div>`;
}
