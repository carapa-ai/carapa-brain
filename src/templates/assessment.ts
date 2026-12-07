import { esc, formatDateTime, formatRelative } from './utils.ts';

export interface AssessmentData {
  /** Full text content of the most recent report. */
  content?: string;
  /** ISO timestamp embedded in the report filename. */
  timestamp?: string;
  /** Report filename (for display). */
  filename?: string;
}

/** Render the latest assessment summary card. */
export function renderAssessment({ content, timestamp, filename }: AssessmentData): string {
  if (!content) {
    return `<div class="glass-card">
  <div class="section-label">Latest Assessment</div>
  <div class="empty-state">
    <span class="empty-icon">🔍</span>
    No assessments have been run yet
  </div>
</div>`;
  }

  // Trim very long reports to keep the dashboard readable
  const MAX_CHARS = 3_000;
  const truncated = content.length > MAX_CHARS;
  const displayContent = truncated ? content.slice(0, MAX_CHARS).trimEnd() + '\n\n[... truncated ...]' : content;

  const metaHtml = [
    timestamp ? `<span class="assessment-meta-item">Date: <span>${esc(formatDateTime(timestamp))}</span></span>` : '',
    timestamp ? `<span class="assessment-meta-item"><span>${esc(formatRelative(timestamp))}</span></span>` : '',
    filename ? `<span class="assessment-meta-item">File: <span>${esc(filename)}</span></span>` : '',
  ].filter(Boolean).join('\n    ');

  return `<div class="glass-card">
  <div class="section-label">Latest Assessment</div>
  ${metaHtml ? `<div class="assessment-meta">\n    ${metaHtml}\n  </div>` : ''}
  <pre class="assessment-content">${esc(displayContent)}</pre>
</div>`;
}
