import type { PriorityQueue } from './queue';

/**
 * Idle = nothing running and nothing ready to run. Delayed items (future
 * notBefore, e.g. a delayed self_reminder) do not count as pending work.
 */
export function isProcessorIdle(
  status: { activeObjectiveIds: string[] },
  queue: Pick<PriorityQueue, 'readyCount'>,
): boolean {
  return status.activeObjectiveIds.length === 0 && queue.readyCount() === 0;
}
