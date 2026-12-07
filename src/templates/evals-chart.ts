import { esc } from './utils.ts';
import { hasNoObservableOutput } from '../run-output.ts';
import type { EvalResult } from '../evals.ts';
import type { RunStatEntry } from './run-stats.ts';

export interface EvalsChartData {
  entries: EvalResult[];
  runStats?: RunStatEntry[];
}

/**
 * Card styles ship with the card: dashboards created before this card keep their own
 * styles.css, which is never overwritten.
 */
const NOOP_STYLES = `<style>
  .noop-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .noop-table th { font-weight: 500; color: var(--text-dim, #64748b); text-align: right; padding: 0 0 6px; }
  .noop-table td { color: var(--text-muted, #94a3b8); text-align: right; padding: 4px 0; border-top: 1px solid var(--border, rgba(255,255,255,0.08)); font-family: var(--font-mono, monospace); }
  .noop-table th:first-child, .noop-table td:first-child { text-align: left; }
  .noop-note { margin-top: 12px; font-size: 12px; color: var(--text-dim, #64748b); }
</style>`;

interface TriggerRow {
  runs: number;
  noOps: number;
  noOpCost: number;
  hasCost: boolean;
}

/** Render the no-op runs card — runs, no-op runs and no-op cost per trigger type. */
export function renderEvalsChart({ entries, runStats = [] }: EvalsChartData): string {
  if (entries.length === 0) {
    return `<div class="glass-card">
  <div class="section-label">No-op runs</div>
  <div class="empty-state">
    <span class="empty-icon">📈</span>
    No eval data recorded yet
  </div>
</div>`;
  }

  const costByRunId = new Map<string, number>();
  for (const s of runStats) {
    if (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd)) costByRunId.set(s.runId, s.costUsd);
  }

  const rows = new Map<string, TriggerRow>();
  for (const e of entries) {
    const row = rows.get(e.triggerType) ?? { runs: 0, noOps: 0, noOpCost: 0, hasCost: false };
    row.runs += 1;
    if (e.noOutput ?? hasNoObservableOutput(e)) {
      row.noOps += 1;
      const cost = costByRunId.get(e.runId);
      if (cost !== undefined) {
        row.noOpCost += cost;
        row.hasCost = true;
      }
    }
    rows.set(e.triggerType, row);
  }

  const rowsHtml = [...rows.entries()]
    .sort((a, b) => b[1].noOps - a[1].noOps || b[1].runs - a[1].runs || a[0].localeCompare(b[0]))
    .map(([triggerType, r]) => {
      const cost = r.hasCost ? `$${r.noOpCost.toFixed(4)}` : '–';
      return `    <tr>
      <td>${esc(triggerType)}</td>
      <td>${r.runs}</td>
      <td>${r.noOps}</td>
      <td>${cost}</td>
    </tr>`;
    })
    .join('\n');

  return `<div class="glass-card">
  ${NOOP_STYLES}
  <div class="section-label">No-op runs</div>
  <table class="noop-table">
    <thead>
      <tr>
        <th>Trigger</th>
        <th>Runs</th>
        <th>No-op</th>
        <th>No-op cost</th>
      </tr>
    </thead>
    <tbody>
${rowsHtml}
    </tbody>
  </table>
  <p class="noop-note">Runs that changed no state, rules, dashboard, tasks or messages. An activity check, not a quality score.</p>
</div>`;
}
