import { esc, formatRelative } from './utils.ts';

export interface EventEntry {
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface EventsData {
  events: EventEntry[];
}

const EVENT_ICONS: Record<string, string> = {
  task_completed: '✅',
  task_failed: '❌',
  task_question: '❓',
  objective_message: '💬',
  objective_created: '🎯',
  objective_updated: '✏️',
  webhook_received: '🔗',
  self_reminder: '🧠',
  agent_invoked: '🤖',
  cron_triggered: '⏰',
};

function describeEvent(event: EventEntry): string {
  const { type, payload } = event;
  switch (type) {
    case 'task_completed':
      return payload['title'] ? `Task "${String(payload['title']).slice(0, 60)}" completed` : 'Task completed';
    case 'task_failed':
      return payload['title'] ? `Task "${String(payload['title']).slice(0, 60)}" failed` : 'Task failed';
    case 'task_question':
      return payload['title'] ? `Task "${String(payload['title']).slice(0, 60)}" needs attention` : 'Task needs attention';
    case 'objective_message':
      return payload['content']
        ? String(payload['content']).slice(0, 80)
        : 'New message received';
    case 'objective_created':
      return 'Objective created';
    case 'objective_updated':
      return 'Objective updated';
    case 'webhook_received':
      return 'Webhook received';
    case 'self_reminder':
      return payload['content']
        ? String(payload['content']).slice(0, 80)
        : 'Self-reminder';
    case 'agent_invoked': {
      const triggerLabel = payload['trigger_type'] ? String(payload['trigger_type']).replace(/_/g, ' ') : 'manual';
      return `Agent invoked (${triggerLabel})`;
    }
    case 'cron_triggered': {
      const ctx = payload['context'] ? String(payload['context']).slice(0, 60) : String(payload['expression'] ?? '');
      return `Cron: ${ctx}`;
    }
    default:
      return type;
  }
}

const MODAL_STYLE = `<style>
.event-clickable { cursor: pointer; transition: background 0.15s; }
.event-clickable:hover { background: rgba(255,255,255,0.06); }
.transcript-overlay {
  display:none; position:fixed; inset:0; background:rgba(0,0,0,0.7);
  z-index:1000; align-items:center; justify-content:center;
}
.transcript-overlay.active { display:flex; }
.transcript-modal {
  background:#1a1a2e; border:1px solid rgba(255,255,255,0.1);
  border-radius:12px; width:90%; max-width:800px; max-height:80vh;
  display:flex; flex-direction:column; overflow:hidden;
}
.transcript-header {
  display:flex; justify-content:space-between; align-items:center;
  padding:1rem 1.25rem; border-bottom:1px solid rgba(255,255,255,0.1);
}
.transcript-header h3 { margin:0; font-size:0.95rem; color:#e2e8f0; }
.transcript-close {
  background:none; border:none; color:#94a3b8; cursor:pointer;
  font-size:1.25rem; padding:0.25rem;
}
.transcript-close:hover { color:#e2e8f0; }
.transcript-body {
  padding:1.25rem; overflow-y:auto; flex:1;
  font-family:var(--font-mono,monospace); font-size:0.8rem;
  line-height:1.6; color:#cbd5e1; white-space:pre-wrap;
}
.transcript-body .msg-user { color:#60a5fa; }
.transcript-body .msg-assistant { color:#a78bfa; }
.transcript-body .msg-system { color:#64748b; }
.transcript-body .msg-tool { color:#34d399; }
.transcript-loading { text-align:center; padding:2rem; color:#64748b; }
.transcript-error { text-align:center; padding:2rem; color:#ef4444; }
</style>`;

const MODAL_HTML = `<div class="transcript-overlay" id="transcript-overlay">
  <div class="transcript-modal">
    <div class="transcript-header">
      <h3 id="transcript-title">Transcript</h3>
      <button class="transcript-close">&times;</button>
    </div>
    <div class="transcript-body" id="transcript-body"></div>
  </div>
</div>`;

const MODAL_SCRIPT = `<script>
document.addEventListener('click', function(e) {
  var item = e.target.closest('.event-clickable');
  if (!item) return;
  var runId = item.dataset.runId;
  var taskId = item.dataset.taskId;
  if (!runId && !taskId) return;

  var overlay = document.getElementById('transcript-overlay');
  var body = document.getElementById('transcript-body');
  var title = document.getElementById('transcript-title');
  overlay.classList.add('active');
  body.innerHTML = '<div class="transcript-loading">Loading transcript\u2026</div>';

  var url;
  if (runId) {
    title.textContent = 'Run Transcript: ' + runId;
    url = '/api/session-transcripts/' + encodeURIComponent(runId);
  } else {
    title.textContent = 'Task Transcript: ' + taskId;
    url = '/api/session-transcripts/' + encodeURIComponent(taskId);
  }

  fetch(url)
    .then(function(r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function(data) {
      if (!data.entries || data.entries.length === 0) {
        body.innerHTML = '<div class="transcript-error">No transcript found</div>';
        return;
      }
      body.innerHTML = data.entries.map(function(entry) {
        var cls = 'msg-' + (entry.role || entry.type || 'system');
        var label = (entry.role || entry.type || 'system').toUpperCase();
        var content = entry.content || entry.text || JSON.stringify(entry).slice(0, 500);
        if (typeof content === 'object') content = JSON.stringify(content, null, 2);
        if (content.length > 2000) content = content.slice(0, 2000) + '\\n\u2026 (truncated)';
        return '<div class="' + cls + '"><strong>[' + label + ']</strong> ' + escHtml(content) + '</div>';
      }).join('<hr style="border-color:rgba(255,255,255,0.06);margin:0.75rem 0">');
    })
    .catch(function(err) {
      body.innerHTML = '<div class="transcript-error">Failed to load: ' + err.message + '</div>';
    });
});

document.addEventListener('click', function(e) {
  if (e.target.id === 'transcript-overlay' || e.target.closest('.transcript-close')) {
    document.getElementById('transcript-overlay').classList.remove('active');
  }
});
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    document.getElementById('transcript-overlay').classList.remove('active');
  }
});

function escHtml(s) {
  var d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}
</script>`;

/** Render the recent events list (last N events from events.jsonl). */
export function renderEvents({ events }: EventsData): string {
  if (events.length === 0) {
    return `<div class="glass-card">
  <div class="section-label">Recent Events</div>
  <div class="empty-state">
    <span class="empty-icon">📭</span>
    No events recorded yet
  </div>
</div>`;
  }

  const itemsHtml = events.map((event) => {
    const icon = EVENT_ICONS[event.type] ?? '•';
    const desc = describeEvent(event);
    const timeAgo = formatRelative(event.timestamp);

    const dataAttrs: string[] = [];
    if (event.payload['run_id']) dataAttrs.push(`data-run-id="${esc(String(event.payload['run_id']))}"`);
    if (event.payload['task_id']) dataAttrs.push(`data-task-id="${esc(String(event.payload['task_id']))}"`);
    const hasLink = dataAttrs.length > 0;

    return `  <div class="event-item${hasLink ? ' event-clickable' : ''}"${dataAttrs.length ? ' ' + dataAttrs.join(' ') : ''}>
    <span class="event-icon">${icon}</span>
    <div class="event-body">
      <div class="event-type">${esc(event.type)}</div>
      <div class="event-desc">${esc(desc)}</div>
    </div>
    <span class="event-time">${esc(timeAgo)}</span>
  </div>`;
  }).join('\n');

  return `${MODAL_STYLE}
<div class="glass-card">
  <div class="section-label">Recent Events</div>
  <div class="event-list">
${itemsHtml}
  </div>
</div>
${MODAL_HTML}
${MODAL_SCRIPT}`;
}
