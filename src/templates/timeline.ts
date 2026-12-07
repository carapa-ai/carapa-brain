import { esc, formatDate } from './utils.ts';

export interface Milestone {
  date: string;
  label: string;
  achieved: boolean;
}

export interface TimelineData {
  /** ISO date of the objective deadline, if known. */
  deadline?: string;
  milestones: Milestone[];
  /** ISO timestamp of objective creation. */
  createdAt: string;
  /** Dashboard status — used to style the deadline node. */
  status: string;
}

/**
 * Render a vertical timeline of milestones and the final deadline.
 * Returns an empty string when no timeline data is available.
 */
export function renderTimeline({ deadline, milestones, createdAt, status }: TimelineData): string {
  const now = new Date();

  // Build all items: start → milestones → deadline
  interface TlItem {
    date: string;
    label: string;
    dotClass: string;
    tag?: string;
    tagClass?: string;
  }

  const items: TlItem[] = [];

  // Start node
  items.push({
    date: createdAt,
    label: 'Objective started',
    dotClass: 'tl-dot-done',
  });

  // Milestones (sorted by date)
  const sorted = [...milestones].sort((a, b) => a.date.localeCompare(b.date));
  for (const m of sorted) {
    const isPast = new Date(m.date) < now;
    items.push({
      date: m.date,
      label: m.label,
      dotClass: m.achieved || isPast ? 'tl-dot-done' : 'tl-dot-future',
      tag: m.achieved || isPast ? 'Done' : undefined,
      tagClass: 'tl-tag-done',
    });
  }

  // Deadline node
  if (deadline) {
    const isDeadlinePast = new Date(deadline) < now;
    const deadlineAchieved = status === 'achieved';
    items.push({
      date: deadline,
      label: 'Deadline',
      dotClass: deadlineAchieved ? 'tl-dot-done' : isDeadlinePast ? 'tl-dot-future' : 'tl-dot-current',
      tag: deadlineAchieved ? 'Achieved' : isDeadlinePast ? 'Overdue' : 'Target',
      tagClass: deadlineAchieved ? 'tl-tag-done' : 'tl-tag-deadline',
    });
  }

  if (items.length <= 1 && !deadline && milestones.length === 0) return '';

  const itemsHtml = items.map((item, i) => {
    const tagHtml = item.tag
      ? `<span class="tl-tag ${esc(item.tagClass ?? '')}">${esc(item.tag)}</span>`
      : '';
    const lineHtml = i < items.length - 1 ? '<div class="tl-line"></div>' : '';
    return `  <div class="tl-item">
    <div class="tl-dot-wrap">
      <div class="tl-dot ${esc(item.dotClass)}"></div>
      ${lineHtml}
    </div>
    <div class="tl-content">
      <div class="tl-title">${esc(item.label)}${tagHtml}</div>
      <div class="tl-date">${esc(formatDate(item.date))}</div>
    </div>
  </div>`;
  }).join('\n');

  return `<div class="glass-card">
  <div class="section-label">Timeline</div>
  <div class="timeline">
${itemsHtml}
  </div>
</div>`;
}
