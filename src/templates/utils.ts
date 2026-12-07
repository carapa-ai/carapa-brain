/** Escape HTML special characters to prevent injection. */
export function esc(value: unknown): string {
  if (value == null) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Format an ISO timestamp to a readable date (e.g. "Mar 12, 2026"). */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso;
  }
}

/** Format an ISO timestamp to a readable datetime (e.g. "Mar 12, 2026, 09:00 AM"). */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

/**
 * Format an ISO timestamp as a relative string ("2h ago", "in 3d", "just now").
 * Falls back to formatDate for timestamps older than 30 days.
 */
export function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 0) {
      // future
      const abs = Math.abs(diff);
      const days = Math.floor(abs / 86_400_000);
      const hours = Math.floor(abs / 3_600_000);
      const mins = Math.floor(abs / 60_000);
      if (days > 30) return formatDate(iso);
      if (days > 0) return `in ${days}d`;
      if (hours > 0) return `in ${hours}h`;
      return `in ${mins}m`;
    }
    const seconds = Math.floor(diff / 1_000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (days > 30) return formatDate(iso);
    if (days > 0) return `${days}d ago`;
    if (hours > 0) return `${hours}h ago`;
    if (minutes > 0) return `${minutes}m ago`;
    return 'just now';
  } catch {
    return iso ?? '—';
  }
}

/** Clamp a number between min and max (inclusive). */
export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Split a snake_case / camelCase metrics key into lowercase words ("autonomousCostUsd7d" → "autonomous cost usd 7d"). */
export function humanizeMetricKey(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z]{3})(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * Format a state.metrics value for display. Returns HTML-escaped text:
 * thousands separators, ≤2 decimals, `$` for *usd keys, percent for ratio keys in 0..1,
 * relative time for ISO date-times, yes/no for booleans.
 */
export function formatMetricValue(key: string, value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (/usd$/i.test(key)) {
      return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    if (/ratio/i.test(key) && value >= 0 && value <= 1) return `${Math.round(value * 100)}%`;
    return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'string' && ISO_DATE_TIME.test(value) && Number.isFinite(Date.parse(value))) {
    return esc(formatRelative(value));
  }
  return esc(value);
}
