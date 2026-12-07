import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardClient } from './board-client';
import { config } from './config';
import { escapeRegExp, readLedger } from './decisions';
import { logger } from './logger';

const DEFAULT_CAP = 10;
const RECALL_LIMIT = 50;
const PROCESSED_FILE = '.memory-status-sync.json';
const PENDING_RE = /\b(not (yet )?(live|deployed)|pending (board |box )?deploy|awaiting (deploy|user|owner|approval|review)|in flight|blocked on|held until|due \d{4}-\d{2}-\d{2}|re-?(measure|check)\w* (due|scheduled))/i;

export interface MemoryStatusSyncResult { checked: number; superseded: number; conflicts: number; errors: number }

interface ClosedItem { id: string; since: string; note: string }

async function readProcessed(file: string): Promise<Set<string>> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { done?: unknown };
    return new Set(Array.isArray(parsed.done) ? parsed.done.filter((x): x is string => typeof x === 'string') : []);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    // Unreadable state: redoing work is safe (markers dedupe), so start empty rather than fail.
    logger.warn({ err, file }, 'memory status sync: processed file unreadable — starting empty');
    return new Set();
  }
}

async function writeProcessed(file: string, done: Set<string>): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ done: [...done] }, null, 2)}\n`);
  await rename(tmp, file);
}

/**
 * Supersede board memories that freeze a pending status ("not yet live", "due …") for ledger ids that are
 * now live (decisions) or closed (actions). Appends a ledger marker; never forgets or invalidates.
 */
export async function syncMemoryStatus(
  objectiveDir: string,
  client: Pick<BoardClient, 'recallMemories' | 'supersedeMemory'>,
  opts: { memoryProject: string; objectiveId?: string; cap?: number; now?: Date },
): Promise<MemoryStatusSyncResult> {
  const result: MemoryStatusSyncResult = { checked: 0, superseded: 0, conflicts: 0, errors: 0 };
  if (config.MEMORY_STATUS_SYNC === 'off') return result;
  const cap = opts.cap ?? DEFAULT_CAP;
  const nowIso = (opts.now ?? new Date()).toISOString();

  const ledger = await readLedger(objectiveDir);
  const closed: ClosedItem[] = [
    ...ledger.decisions.filter((d) => d.liveAt && d.verdict !== 'reverted' && d.status !== 'reverted').map((d) => ({ id: d.id, since: d.statusAt, note: `live since ${d.liveAt}` })),
    ...ledger.actions
      .filter((a) => a.status === 'done' || a.status === 'dropped')
      .map((a) => ({ id: a.id, since: a.createdAt, note: `closed (${a.status})` })),
  ].sort((a, b) => Date.parse(b.since) - Date.parse(a.since));

  const dir = join(objectiveDir, 'decisions');
  const file = join(dir, PROCESSED_FILE);
  const done = await readProcessed(file);
  let changed = false;

  for (const item of closed) {
    if (done.has(item.id)) continue;
    if (result.checked >= cap || result.superseded >= cap) break;
    result.checked++;

    let memories: Awaited<ReturnType<typeof client.recallMemories>>;
    try {
      memories = await client.recallMemories({ query: item.id, objectiveId: opts.objectiveId, limit: RECALL_LIMIT });
    } catch (err) {
      result.errors++;
      logger.warn({ err, id: item.id }, 'memory status sync: recall failed');
      continue;
    }

    const idRe = new RegExp(`(^|[^A-Za-z0-9-])${escapeRegExp(item.id)}(?![0-9A-Za-z-])`, 'i');
    const marker = `[ledger ${item.id}`;
    const ownMarkerRe = new RegExp(`\\[ledger [^\\]]*: ${escapeRegExp(item.id)} (live|closed)`, 'i');
    const matches = memories.filter((m) =>
      m.group === opts.memoryProject
      && (m.objective_id === null || m.objective_id === opts.objectiveId)
      && idRe.test(m.content)
      && PENDING_RE.test(m.content)
      && !m.content.includes(marker)
      && !ownMarkerRe.test(m.content));

    let complete = true;
    if (memories.length >= RECALL_LIMIT) {
      // Matches ranked beyond the limit are unseen: retry next pass instead of marking done.
      complete = false;
      logger.debug({ id: item.id, limit: RECALL_LIMIT }, 'memory status sync: recall hit limit — id will be retried');
    }
    for (const m of matches) {
      if (result.superseded >= cap) { complete = false; break; }
      try {
        const outcome = await client.supersedeMemory({
          memoryId: m.id,
          expectedVersion: m.updated,
          memoryType: m.type,
          ...(m.importance !== undefined ? { importance: m.importance } : {}),
          content: `${m.content}\n[ledger ${nowIso}: ${item.id} ${item.note}]`,
        });
        if (outcome === 'ok') result.superseded++;
        else { result.conflicts++; complete = false; }
      } catch (err) {
        result.errors++;
        complete = false;
        logger.warn({ err, id: item.id, memoryId: m.id }, 'memory status sync: supersede failed');
      }
    }
    if (complete) { done.add(item.id); changed = true; }
  }

  if (changed) {
    try {
      await mkdir(dir, { recursive: true });
      await writeProcessed(file, done);
    } catch (err) {
      result.errors++;
      logger.warn({ err, file }, 'memory status sync: could not persist processed ids');
    }
  }
  logger.info({ ...result }, 'memory status sync');
  return result;
}
