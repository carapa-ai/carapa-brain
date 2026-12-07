import { esc, formatDate, formatRelative } from './utils.ts';

export interface CheckinData {
  /** ISO datetime of the next scheduled check-in, or undefined. */
  nextCheckIn?: string;
  /** Human-readable description of the trigger type. */
  triggerType?: string;
}

/** Render the next scheduled check-in card. */
export function renderCheckin({ nextCheckIn, triggerType }: CheckinData): string {
  if (!nextCheckIn) {
    return `<div class="glass-card">
  <div class="section-label">Next Check-in</div>
  <div class="empty-state">
    <span class="empty-icon">📅</span>
    No scheduled check-ins configured
  </div>
</div>`;
  }

  const relative = formatRelative(nextCheckIn);
  const absolute = formatDate(nextCheckIn);

  return `<div class="glass-card">
  <div class="section-label">Next Check-in</div>
  <div class="checkin-date">${esc(absolute)}</div>
  <div class="checkin-relative">${esc(relative)}</div>
  ${triggerType ? `<div class="checkin-type">${esc(triggerType)}</div>` : ''}
</div>`;
}
