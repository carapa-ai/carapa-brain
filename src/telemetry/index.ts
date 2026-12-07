import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pkg from '../../package.json';
import { config } from '../config';
import { logger } from '../logger';
import type { OtlpSink, OtlpStartOptions } from './otlp';
import { filterAttributes, type AttributeValue } from './schema';

/**
 * Content-free telemetry. One closed schema (`schema.ts`), one filter per event, then two sinks:
 * a local JSONL file (on by default) and OTLP metrics export (off unless explicitly enabled).
 * A sink failure never fails or delays the caller.
 */

const LOCAL_MAX_BYTES = 10 * 1024 * 1024;
const EXPORT_WARN_INTERVAL_MS = 60_000;
/** Events kept while the OTLP SDK loads; beyond it the oldest are not replayed. */
const OTLP_BUFFER_MAX = 1000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INSTALL_ID_FILE = 'install-id';

type Env = Record<string, string | undefined>;

export interface TelemetryOptions {
  env: Env;
  groupDir: string;
  version: string;
  /** Test seam: appends one line to the local file (default: size-rotating append). */
  appendLine?: (path: string, line: string) => void;
  /** Test seam: starts the OTLP sink (default: dynamic import of `./otlp`). */
  startOtlp?: (opts: OtlpStartOptions) => Promise<OtlpSink>;
  now?: () => Date;
}

export interface Telemetry {
  record(event: string, attributes: Record<string, unknown>): void;
  /** Attributes dropped by the filter so far. */
  droppedAttributes(): number;
  /** Settles when the OTLP start (if any) is done, successfully or not. */
  ready(): Promise<void>;
  /** Flushes and stops OTLP export; never throws. */
  shutdown(): Promise<void>;
}

const trimmed = (v: string | undefined): string => v?.trim() ?? '';

export function localPath(env: Env, groupDir: string): string {
  return trimmed(env['CARAPA_TELEMETRY_LOCAL_PATH']) || join(groupDir, 'logs', 'telemetry', 'recall-metrics.jsonl');
}

/** OTLP metrics URL, or '' when export is not enabled. Standard OTEL_* variables alone never enable it. */
export function otlpEndpoint(env: Env): string {
  if (trimmed(env['CARAPA_TELEMETRY_EXPORT']).toLowerCase() !== 'otlp') return '';
  const metricsUrl = trimmed(env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT']);
  const base = trimmed(env['CARAPA_TELEMETRY_OTLP_ENDPOINT']) || (metricsUrl ? '' : trimmed(env['OTEL_EXPORTER_OTLP_ENDPOINT']));
  // The metrics-specific standard variable is a full URL; the base variables get `/v1/metrics` appended.
  const url = base ? (base.replace(/\/+$/, '').endsWith('/v1/metrics') ? base : `${base.replace(/\/+$/, '')}/v1/metrics`) : metricsUrl;
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

/** Append one line, rotating to `<path>.1` (one rotated file kept) before the file would pass 10 MB. */
function appendRotating(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  let size = 0;
  try {
    size = statSync(path).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (size > 0 && size + Buffer.byteLength(line) > LOCAL_MAX_BYTES) renameSync(path, `${path}.1`);
  appendFileSync(path, line);
}

/** Random UUIDv4 stored next to the local JSONL. Created on first use, reused later; invalid content is replaced. */
function readInstallId(dir: string, warn: (key: string, msg: string, err?: unknown) => void): string {
  const file = join(dir, INSTALL_ID_FILE);
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (UUID_V4.test(existing)) return existing;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn('install-id-read', 'Telemetry install ID unreadable, replacing it', err);
  }
  const id = randomUUID();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `${id}\n`);
  } catch (err) {
    warn('install-id-write', 'Telemetry install ID not persisted, using an in-memory one', err);
  }
  return id;
}

export function createTelemetry(opts: TelemetryOptions): Telemetry {
  const { env } = opts;
  const now = opts.now ?? (() => new Date());
  const appendLine = opts.appendLine ?? appendRotating;
  const path = localPath(env, opts.groupDir);
  const localOn = trimmed(env['CARAPA_TELEMETRY_LOCAL']).toLowerCase() !== 'off';
  const endpoint = otlpEndpoint(env);
  let droppedTotal = 0;

  const warned = new Set<string>();
  /** At most one warning per failure kind and process. */
  const warnOnce = (key: string, msg: string, err?: unknown): void => {
    if (warned.has(key)) return;
    warned.add(key);
    logger.warn(err === undefined ? {} : { err: String(err) }, msg);
  };
  if (trimmed(env['CARAPA_TELEMETRY_EXPORT']).toLowerCase() === 'otlp' && !endpoint) {
    warnOnce('export-endpoint', 'CARAPA_TELEMETRY_EXPORT=otlp needs a valid http(s) OTLP endpoint; export stays off');
  }

  type Pending = { event: string; attributes: Record<string, AttributeValue>; dropped: number };
  let otlpState: 'off' | 'loading' | 'ready' | 'failed' = endpoint ? 'loading' : 'off';
  let sink: OtlpSink | undefined;
  /** Replayed into OTLP only; the local file already has these lines. */
  let buffer: Pending[] = [];
  let lastExportWarn = 0;

  const sendOtlp = (p: Pending): void => {
    try {
      sink?.record(p.event, p.attributes, p.dropped);
    } catch (err) {
      warnOnce('otlp-record', 'Telemetry OTLP record failed', err);
    }
  };

  const start = async (): Promise<void> => {
    try {
      const installId = readInstallId(dirname(path), warnOnce);
      const startFn = opts.startOtlp ?? (async (o: OtlpStartOptions) => (await import('./otlp')).startOtlp(o));
      sink = await startFn({
        endpoint,
        installId,
        version: opts.version,
        onExportError: (detail) => {
          const t = Date.now();
          if (t - lastExportWarn < EXPORT_WARN_INTERVAL_MS) return;
          lastExportWarn = t;
          logger.warn({ err: detail }, 'Telemetry OTLP export failed');
        },
      });
      otlpState = 'ready';
      const replay = buffer;
      buffer = [];
      for (const p of replay) sendOtlp(p);
    } catch (err) {
      otlpState = 'failed';
      buffer = [];
      warnOnce('otlp-start', 'Telemetry OTLP export could not start; export stays off', err);
    }
  };
  const started = otlpState === 'loading' ? start() : Promise.resolve();

  const writeLocal = (event: string, attributes: Record<string, AttributeValue>): void => {
    if (!localOn) return;
    try {
      appendLine(path, `${JSON.stringify({ event, timestamp: now().toISOString(), version: opts.version, attributes })}\n`);
    } catch (err) {
      warnOnce('local-write', 'Telemetry local sink failed', err);
    }
  };

  return {
    record(event, raw) {
      try {
        const filtered = filterAttributes(event, raw);
        if (!filtered) return;
        droppedTotal += filtered.dropped;
        writeLocal(event, filtered.attributes);
        const pending: Pending = { event, attributes: filtered.attributes, dropped: filtered.dropped };
        if (otlpState === 'ready') sendOtlp(pending);
        else if (otlpState === 'loading' && buffer.length < OTLP_BUFFER_MAX) buffer.push(pending);
      } catch (err) {
        warnOnce('record', 'Telemetry record failed', err);
      }
    },
    droppedAttributes: () => droppedTotal,
    ready: () => started,
    async shutdown() {
      try {
        await started;
        await sink?.shutdown();
      } catch (err) {
        warnOnce('otlp-shutdown', 'Telemetry shutdown failed', err);
      }
    },
  };
}

let instance: Telemetry | undefined;

/** Record an event on the process-wide telemetry (built from the environment on first use). Never throws. */
export function recordTelemetry(event: string, attributes: Record<string, unknown>): void {
  try {
    instance ??= createTelemetry({ env: process.env, groupDir: config.GROUP_DIR, version: pkg.version });
    instance.record(event, attributes);
  } catch (err) {
    logger.debug({ err: String(err) }, 'Telemetry unavailable');
  }
}

/** Flush OTLP export before the process exits. */
export async function shutdownTelemetry(): Promise<void> {
  await instance?.shutdown();
}
