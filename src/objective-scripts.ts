import { access } from 'fs/promises';
import { join } from 'path';

/** Hard limit for any per-objective script before it is killed. */
export const OBJECTIVE_SCRIPT_TIMEOUT_MS = 30_000;
/** Bytes of stderr kept for logging (callers log at most the first 500 characters). */
const STDERR_CAPTURE_BYTES = 2048;

export interface ObjectiveScriptResult {
  exitCode: number;
  /** Trimmed stdout, at most `stdoutCapBytes` UTF-8 bytes; empty when the cap is 0. */
  stdout: string;
  /** True when the trimmed stdout was longer than `stdoutCapBytes`. */
  stdoutTruncated: boolean;
  stderr: string;
  timedOut: boolean;
}

export interface ObjectiveScriptOptions {
  args?: string[];
  env?: Record<string, string>;
  /** Max UTF-8 bytes of *trimmed* stdout kept (default 0 = discard stdout). The stream is always drained. */
  stdoutCapBytes?: number;
  timeoutMs?: number;
}

/** Path of `<objectiveFolder>/.agent/scripts/<name>`. */
export function objectiveScriptPath(objectiveFolder: string, name: string): string {
  return join(objectiveFolder, '.agent', 'scripts', name);
}

/** True when `<objectiveFolder>/.agent/scripts/<name>` exists. */
export async function objectiveScriptExists(objectiveFolder: string, name: string): Promise<boolean> {
  return access(objectiveScriptPath(objectiveFolder, name)).then(() => true, () => false);
}

/** Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let cut = maxBytes;
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return { text: buf.subarray(0, cut).toString('utf8'), truncated: true };
}

/**
 * Drains stdout to its end, keeping the first `capBytes` of the trimmed text (leading and
 * trailing whitespace dropped, as `String.trim`). Whitespace runs are never buffered beyond
 * the cap, so memory stays bounded however much whitespace or output the script writes.
 * `truncated` is true only when the trimmed text is longer than `capBytes`.
 */
function drainTrimmed(stream: ReadableStream<Uint8Array> | undefined, capBytes: number) {
  const decoder = new TextDecoder();
  const reader = stream?.getReader();
  let head = '';
  let pendingWs = '';
  let started = false;
  let truncated = false;
  const feed = (raw: string) => {
    if (truncated || !raw) return;
    let chunk = raw;
    if (!started) {
      chunk = chunk.trimStart();
      if (!chunk) return;
      started = true;
    }
    const body = chunk.trimEnd();
    if (!body) {
      pendingWs = (pendingWs + chunk).slice(0, capBytes + 1);
      return;
    }
    head += pendingWs + body;
    pendingWs = chunk.slice(body.length);
    if (Buffer.byteLength(head, 'utf8') > capBytes) {
      truncated = true;
      head = truncateUtf8(head, capBytes).text;
      pendingWs = '';
    }
  };
  const done = (async () => {
    if (!reader) return;
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        feed(decoder.decode(value, { stream: true }));
      }
      feed(decoder.decode());
    } catch {
      // cancelled or broken pipe: keep what was read
    }
  })();
  return {
    done,
    cancel: () => { void reader?.cancel().catch(() => {}); },
    result: () => ({ text: head, truncated }),
  };
}

/** Drains a pipe to its end, keeping only the first `limit` bytes. `cancel` stops reading early. */
function drain(stream: ReadableStream<Uint8Array> | undefined, limit: number) {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  const reader = stream?.getReader();
  const done = (async () => {
    if (!reader) return;
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) return;
        const room = limit - kept;
        if (room > 0) {
          const part = value.subarray(0, room);
          chunks.push(part);
          kept += part.length;
        }
      }
    } catch {
      // cancelled or broken pipe: keep what was read
    }
  })();
  return {
    done,
    cancel: () => { void reader?.cancel().catch(() => {}); },
    result: () => ({ text: Buffer.concat(chunks).toString('utf8') }),
  };
}

/**
 * Runs `bun <objectiveFolder>/.agent/scripts/<name>` with cwd = the objective folder.
 * Returns `null` when the script does not exist. After `timeoutMs` the process is killed
 * and we stop waiting for its pipes (a grandchild may hold them open): the result has
 * `timedOut: true`. Output is drained continuously but only a bounded amount is kept.
 * Spawn errors throw.
 */
export async function runObjectiveScript(
  objectiveFolder: string,
  name: string,
  options: ObjectiveScriptOptions = {},
): Promise<ObjectiveScriptResult | null> {
  if (!(await objectiveScriptExists(objectiveFolder, name))) return null;
  const script = objectiveScriptPath(objectiveFolder, name);

  const stdoutCap = options.stdoutCapBytes ?? 0;
  const proc = Bun.spawn(['bun', script, ...(options.args ?? [])], {
    cwd: objectiveFolder,
    env: { ...process.env, ...options.env },
    stdout: stdoutCap > 0 ? 'pipe' : 'ignore',
    stderr: 'pipe',
  });
  const out = drainTrimmed(stdoutCap > 0 ? (proc.stdout as ReadableStream<Uint8Array>) : undefined, stdoutCap);
  const err = drain(proc.stderr as ReadableStream<Uint8Array>, STDERR_CAPTURE_BYTES);

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      resolve();
    }, options.timeoutMs ?? OBJECTIVE_SCRIPT_TIMEOUT_MS);
  });
  let exitCode: number;
  try {
    const finished = Promise.all([out.done, err.done, proc.exited]).then(([, , code]) => code);
    exitCode = await Promise.race([finished, timeout.then(() => -1)]);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) {
    out.cancel();
    err.cancel();
    exitCode = proc.exitCode ?? -1;
  }
  const stdout = out.result();
  return { exitCode, stdout: stdout.text, stdoutTruncated: stdout.truncated, stderr: err.result().text, timedOut };
}
