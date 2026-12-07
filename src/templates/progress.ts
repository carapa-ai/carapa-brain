import { esc, clamp, formatMetricValue, humanizeMetricKey } from './utils.ts';
import { BRAIN_OWNED_STATE_METRIC_KEYS, LEGACY_COST_METRIC_KEYS } from '../run-output.ts';

export interface ProgressData {
  /** Progress percentage 0–100. */
  progress: number;
  /** Extra named metrics from state.metrics. */
  metrics: Record<string, unknown>;
  /** Derived trend direction. */
  trend: 'improving' | 'declining' | 'stable';
  /** Dashboard status (drives accent colour selection). */
  status: string;
}

const TREND_ICONS: Record<string, string> = {
  improving: '↑',
  declining: '↓',
  stable: '→',
};

const TREND_LABELS: Record<string, string> = {
  improving: 'Improving',
  declining: 'Declining',
  stable: 'Stable',
};

/**
 * Card-local styles: dashboards created earlier keep their own styles.css, which is never
 * overwritten, so the overflow guard ships with the card.
 */
const PROGRESS_STYLES = `<style>
  .progress-card .metric-value, .progress-card .metric-label { overflow-wrap: anywhere; }
</style>`;

/** Brain bookkeeping keys (shown in the Run Stats cost line instead) plus internal ones. */
const HIDDEN_METRIC_KEYS: ReadonlySet<string> = new Set([
  'previousProgress',
  'trend',
  'atRisk',
  'progressHistory',
  ...BRAIN_OWNED_STATE_METRIC_KEYS,
  ...LEGACY_COST_METRIC_KEYS,
]);

/** Render the progress card including the progress bar and trend pill. */
export function renderProgress({ progress, metrics, trend }: ProgressData): string {
  const pct = clamp(Math.round(progress), 0, 100);
  const trendIcon = TREND_ICONS[trend] ?? '→';
  const trendLabel = TREND_LABELS[trend] ?? trend;

  // Collect displayable custom metrics (skip internal/complex values)
  const customMetrics = Object.entries(metrics).filter(([key, val]) => {
    if (HIDDEN_METRIC_KEYS.has(key)) return false;
    if (typeof val === 'object' && val !== null) return false;
    return true;
  });

  const metricsHtml = customMetrics.length > 0
    ? `<div class="metrics-grid">
${customMetrics.map(([key, val]) => `      <div class="metric-item">
        <div class="metric-value">${formatMetricValue(key, val)}</div>
        <div class="metric-label">${esc(humanizeMetricKey(key))}</div>
      </div>`).join('\n')}
    </div>`
    : '';

  return `<div class="glass-card progress-card">
  ${PROGRESS_STYLES}
  <div class="section-label">Progress</div>
  <div class="progress-number">${pct}<span class="unit">%</span></div>
  <div class="progress-subtitle">Overall completion</div>
  <div class="progress-bar-wrap">
    <div class="progress-bar" style="width:${pct}%"></div>
  </div>
  <div class="progress-range">
    <span>0%</span>
    <span>100%</span>
  </div>
  <span class="trend-pill trend-${esc(trend)}">${trendIcon} ${trendLabel}</span>
  ${metricsHtml}
</div>`;
}
