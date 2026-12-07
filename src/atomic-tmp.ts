let seq = 0;

/**
 * Unique temp path next to `target` for write-then-rename. The counter keeps
 * two writes in the same process and millisecond from sharing one temp file.
 */
export function uniqueTmpPath(target: string): string {
  return `${target}.tmp.${process.pid}.${Date.now()}.${++seq}`;
}
