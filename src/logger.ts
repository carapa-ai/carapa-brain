import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import pino from 'pino';
import { config } from './config';

const DEFAULT_LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_FILE_MAX_FILES = 3;

export interface AttachLogFileOptions {
  /** Size at which the file is rotated (default 10 MiB). */
  maxBytes?: number;
  /** Rotated files kept next to the live file: `path.1` .. `path.N` (default 3). */
  maxFiles?: number;
}

export interface CreateLoggerOptions {
  level: pino.LevelWithSilent;
  /** Where the stdout stream goes; defaults to fd 1. */
  destination?: pino.DestinationStream;
  /** Pretty-print the stdout stream (dev). Falls back to JSON when pino-pretty is not installed. */
  pretty?: boolean;
}

interface FileSink {
  write(line: string): void;
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

function ignoreMissing(err: unknown): void {
  if (errorCode(err) !== 'ENOENT') throw err;
}

/**
 * Synchronous size-rotating sink: one `writeSync` per record, `path.1` .. `path.maxFiles` as history.
 * Any I/O error closes the file, disables the sink for good and is reported once through `onError`.
 * Throws when the initial open fails (the caller reports that).
 */
function openRotatingSink(
  path: string,
  maxBytes: number,
  maxFiles: number,
  onError: (err: unknown) => void,
): FileSink {
  let fd = openSync(path, 'a');
  let size: number;
  try {
    size = fstatSync(fd).size;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  let disabled = false;

  const disable = (err: unknown): void => {
    disabled = true;
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // already failing; the original error is what gets reported
      }
      fd = -1;
    }
    onError(err);
  };

  const rotate = (): void => {
    closeSync(fd);
    fd = -1;
    try {
      unlinkSync(`${path}.${maxFiles}`);
    } catch (err) {
      ignoreMissing(err);
    }
    for (let i = maxFiles - 1; i >= 1; i--) {
      try {
        renameSync(`${path}.${i}`, `${path}.${i + 1}`);
      } catch (err) {
        ignoreMissing(err);
      }
    }
    try {
      renameSync(path, `${path}.1`);
    } catch (err) {
      ignoreMissing(err);
    }
    fd = openSync(path, 'a');
    size = 0;
  };

  return {
    write(line: string): void {
      if (disabled) return;
      try {
        const bytes = Buffer.byteLength(line);
        if (size > 0 && size + bytes > maxBytes) rotate();
        writeSync(fd, line);
        size += bytes;
      } catch (err) {
        disable(err);
      }
    },
  };
}

function openPrettyStream(destination?: pino.DestinationStream): pino.DestinationStream | undefined {
  try {
    // pino-pretty as a direct stream avoids Bun's worker-thread incompatibility
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pretty = require('pino-pretty');
    return pretty({ colorize: true, ignore: 'pid,hostname', ...(destination ? { destination } : {}) });
  } catch {
    // pino-pretty not installed — fall through to default JSON output
    return undefined;
  }
}

/**
 * Builds a logger writing to stdout (JSON, or pretty in dev). A log file can be attached later with
 * `attachLogFile`; nothing touches the filesystem until then, so importing this module is side-effect free.
 */
export function createLogger(options: CreateLoggerOptions): {
  logger: pino.Logger;
  attachLogFile: (path: string, options?: AttachLogFileOptions) => boolean;
} {
  const stdout =
    (options.pretty ? openPrettyStream(options.destination) : undefined) ??
    options.destination ??
    pino.destination(1);
  const streams = pino.multistream([{ level: 'trace', stream: stdout }]);
  // Pino worker transports do not work under Bun, so only direct streams are used.
  const logger = pino({ level: options.level }, streams);

  let attached = false;

  function attachLogFile(path: string, fileOptions: AttachLogFileOptions = {}): boolean {
    if (attached) return true;
    const maxBytes = fileOptions.maxBytes ?? DEFAULT_LOG_FILE_MAX_BYTES;
    const maxFiles = fileOptions.maxFiles ?? DEFAULT_LOG_FILE_MAX_FILES;
    const warn = (err: unknown): void => {
      logger.warn({ code: errorCode(err), logFile: path }, 'Brain log file unavailable; continuing with stdout only');
    };
    try {
      mkdirSync(dirname(path), { recursive: true });
      const sink = openRotatingSink(path, maxBytes, maxFiles, (err) => {
        // Deferred: the error surfaces inside a multistream write, and logging there would re-enter it.
        queueMicrotask(() => warn(err));
      });
      streams.add({ level: 'trace', stream: sink });
      attached = true;
      return true;
    } catch (err) {
      warn(err);
      return false;
    }
  }

  return { logger, attachLogFile };
}

const instance = createLogger({
  level: config.LOG_LEVEL,
  pretty: process.env.NODE_ENV !== 'production',
});

export const logger = instance.logger;

/**
 * Mirrors every log line to `path` as size-rotated JSON lines. Fail-open: returns false (after one
 * warn on stdout) when the file cannot be opened; a later write error disables the file the same way.
 * Call from the server process only.
 */
export const attachLogFile = instance.attachLogFile;
