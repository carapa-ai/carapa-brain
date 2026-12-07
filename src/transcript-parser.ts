/**
 * Transcript parser.
 * Reads a saved Run V1 event stream (`<runId>.v1.jsonl`) and condenses it into
 * a compact text format suitable for the reflection LLM.
 */

import { readFile } from 'fs/promises';
import { parseRunV1Events } from './run-v1.js';

/** Default condensed-character budget for reflection transcripts. */
export const DEFAULT_TRANSCRIPT_CHARS = 12000;

/** Share of the budget reserved for tool-error lines outside the recent window. */
const ERROR_SHARE = 0.25;

function isErrorEntry(text: string): boolean {
  return text.startsWith('[TOOL_ERROR]');
}

export interface ParsedTranscript {
  /** Condensed text suitable for the observer */
  condensed: string;
  /** Approximate character count */
  length: number;
  /** Number of user/assistant turns */
  turnCount: number;
}

/**
 * Parse a saved Run V1 event stream into a condensed transcript.
 * Extracts user/assistant messages, tool names, tool failures and the terminal
 * run outcome. Tool inputs and outputs are omitted to keep the token count low.
 *
 * @param v1JsonlPath - path to the `<runId>.v1.jsonl` file
 * @param maxChars - character budget for the condensed output. The final
 *   [RESULT] entry is always kept (it may alone exceed the budget by at most
 *   its 1,000-char truncation); tool-error lines get up to a quarter of the
 *   budget (most recent first); the most recent other entries fill the rest.
 */
export async function parseTranscript(
  v1JsonlPath: string,
  maxChars = DEFAULT_TRANSCRIPT_CHARS,
): Promise<ParsedTranscript> {
  let raw: string;
  try {
    raw = await readFile(v1JsonlPath, 'utf-8');
  } catch {
    return { condensed: '', length: 0, turnCount: 0 };
  }

  // Condensed entries in chronological order; `turn` marks user/assistant turns.
  const parts: Array<{ text: string; turn: boolean; result?: boolean }> = [];
  const add = (text: string, turn = false, result = false) => parts.push({ text, turn, result });

  // Tool-call id → name (the name may sit on only some events of an id)
  const toolNames = new Map<string, string>();
  const announced = new Set<string>();
  const failed = new Set<string>();
  let lastAssistant = '';

  for (const ev of parseRunV1Events(raw)) {
    if (ev.type === 'message') {
      if (typeof ev.content !== 'string') continue;
      if (ev.role === 'user') {
        // Strip AGENT_CONTEXT prefix for brevity
        const cleaned = ev.content.replace(/^\[AGENT_CONTEXT:.*?\]\s*/s, '').trim();
        if (cleaned) add(`[USER] ${truncate(cleaned, 2000)}`, true);
      } else if (ev.role === 'assistant' && ev.content.trim()) {
        lastAssistant = ev.content;
        add(`[ASSISTANT] ${truncate(ev.content, 2000)}`, true);
      }
      continue;
    }

    if (ev.type === 'tool_call') {
      if (typeof ev.id !== 'string') continue;
      if (typeof ev.name === 'string' && ev.name) {
        toolNames.set(ev.id, ev.name);
        if (!announced.has(ev.id)) {
          announced.add(ev.id);
          add(`[TOOL] ${ev.name}`);
        }
      }
      if (ev.status === 'failed' && !failed.has(ev.id)) {
        failed.add(ev.id);
        const message = typeof ev.error?.message === 'string' ? ev.error.message : '';
        const text = message.replace(/\s+/g, ' ').trim() || 'no error text';
        add(`[TOOL_ERROR] ${toolNames.get(ev.id) ?? 'tool'}: ${truncate(text, 200)}`);
      }
      continue;
    }

    if (ev.type === 'run') {
      if (ev.status === 'failed') {
        const message = typeof ev.error?.message === 'string' ? ev.error.message.trim() : '';
        add(`[RESULT] ${truncate(`failed: ${message || 'no error text'}`, 1000)}`, false, true);
      } else if ((ev.status === 'completed' || ev.status === 'interrupted') && lastAssistant.trim()) {
        add(`[RESULT] ${truncate(lastAssistant, 1000)}`, false, true);
      }
    }
  }

  // Apply the budget to condensed output: always keep the final [RESULT],
  // then add the most recent entries (backwards) while they fit.
  const SEP = 2; // '\n\n'
  const keep = new Set<number>();
  let used = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].result) {
      keep.add(i);
      used += parts[i].text.length + SEP;
      break;
    }
  }
  // Tool errors are the main reflection signal; keep them (most recent first)
  // even when they sit before the recent window, within a bounded share.
  const errorBudget = Math.floor(maxChars * ERROR_SHARE);
  let errorsUsed = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    if (keep.has(i) || !isErrorEntry(parts[i].text)) continue;
    const cost = parts[i].text.length + SEP;
    if (errorsUsed + cost > errorBudget || used + cost - SEP > maxChars) break;
    keep.add(i);
    used += cost;
    errorsUsed += cost;
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    const cost = parts[i].text.length + SEP;
    if (used + cost - SEP > maxChars) break;
    keep.add(i);
    used += cost;
  }
  const kept = parts.filter((_, i) => keep.has(i));
  const turnCount = kept.filter((p) => p.turn).length;
  const condensed = kept.map((p) => p.text).join('\n\n');
  return { condensed, length: condensed.length, turnCount };
}

/** Truncate a string to maxLen characters. */
function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + '...';
}
