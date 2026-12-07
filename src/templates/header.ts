import { esc, formatRelative } from './utils.ts';

export interface HeaderData {
  objectiveId: string;
  projectId: string;
  /** Human-readable objective title. */
  title: string;
  /** One of: active | at-risk | achieved | failed | paused */
  status: string;
  /** ISO timestamp of last assessment, or null. */
  lastAssessed: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  'at-risk': 'At Risk',
  achieved: 'Achieved',
  failed: 'Failed',
  paused: 'Paused',
};

const STATUS_CLASSES: Record<string, string> = {
  active: 'badge-active',
  'at-risk': 'badge-at-risk',
  achieved: 'badge-achieved',
  failed: 'badge-failed',
  paused: 'badge-paused',
};

export function renderHeader({ objectiveId, projectId, title, status, lastAssessed }: HeaderData): string {
  const badgeClass = STATUS_CLASSES[status] ?? 'badge-paused';
  const badgeLabel = STATUS_LABELS[status] ?? esc(status);

  const assessedHtml = lastAssessed
    ? `<span class="header-assessed">· Last assessed ${esc(formatRelative(lastAssessed))}</span>`
    : '';

  return `<div class="glass-card dashboard-header">
  <div class="header-left">
    <h1 class="objective-title">${esc(title)}</h1>
    <div class="header-meta">
      <span class="objective-id">${esc(objectiveId)}</span>
      ${assessedHtml}
    </div>
  </div>
  <div class="header-right">
    <span class="project-tag">${esc(projectId)}</span>
    <span class="badge ${badgeClass}">${badgeLabel}</span>
  </div>
</div>`;
}
