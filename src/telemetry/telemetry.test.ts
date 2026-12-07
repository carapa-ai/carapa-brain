import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryMetricExporter, AggregationTemporality, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { createTelemetry, otlpEndpoint, type TelemetryOptions } from './index';
import { startOtlp, type OtlpSink, type OtlpStartOptions } from './otlp';
import { filterAttributes } from './schema';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'telemetry-test-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const file = () => join(dir, 'recall-metrics.jsonl');
const lines = (): Array<Record<string, unknown>> =>
  existsSync(file()) ? readFileSync(file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const make = (env: Record<string, string>, extra: Partial<TelemetryOptions> = {}) =>
  createTelemetry({ env: { CARAPA_TELEMETRY_LOCAL_PATH: file(), ...env }, groupDir: dir, version: '9.9.9', ...extra });
const OTLP_ENV = { CARAPA_TELEMETRY_EXPORT: 'otlp', CARAPA_TELEMETRY_OTLP_ENDPOINT: 'http://collector:4318' };
const run = { trigger_type: 'cron_triggered', recall_outcome: 'ok', recall_injected: 3, score: 7.25, no_output: false };

/** OTLP sink that records what it was given. */
const fakeSink = (log: Array<{ event: string; attributes: unknown; dropped: number }>): OtlpSink => ({
  record: (event, attributes, dropped) => { log.push({ event, attributes, dropped }); },
  forceFlush: async () => {},
  shutdown: async () => {},
});

describe('attribute filter', () => {
  it('drops unknown keys, strings, wrong types and out-of-range values, checked before rounding', () => {
    const r = filterAttributes('objective_run', {
      ...run,
      score: 10.04, // > 10 before rounding, although it rounds to 10
      recall_chars: 100_049, // > 100000 before bucketing
      recent_lines: 21,
      recall_cited: 1.5,
      recall_calls: '4',
      note: 'free text',
      trigger_type: 'my-custom-trigger',
      constructor: 'x',
    });
    expect(r?.dropped).toBe(8);
    expect(r?.attributes).toEqual({ recall_outcome: 'ok', recall_injected: 3, no_output: false });
  });

  it('rounds a valid decimal to one decimal and buckets recall_chars to the nearest 100', () => {
    const r = filterAttributes('objective_run', { score: 7.26, recall_chars: 1249 });
    expect(r).toEqual({ attributes: { score: 7.3, recall_chars: 1200 }, dropped: 0 });
  });

  it('counts dropped keys on the telemetry instance and still records the valid ones', () => {
    const t = make({});
    t.record('objective_run', { ...run, secret: 'abc', score: 11 });
    expect(t.droppedAttributes()).toBe(2);
    expect(lines()[0]?.['attributes']).toEqual({ trigger_type: 'cron_triggered', recall_outcome: 'ok', recall_injected: 3, no_output: false });
  });
});

describe('local sink', () => {
  it('writes one line with only event, timestamp, version and allowlisted attributes', () => {
    const t = make({});
    t.record('objective_run', { ...run, query: 'memory text' });
    t.record('not_an_event', { a: 1 });
    const out = lines();
    expect(out).toHaveLength(1);
    expect(Object.keys(out[0]!).sort()).toEqual(['attributes', 'event', 'timestamp', 'version']);
    expect(out[0]).toMatchObject({ event: 'objective_run', version: '9.9.9' });
    expect(Number.isNaN(Date.parse(out[0]!['timestamp'] as string))).toBe(false);
    expect(JSON.stringify(out[0])).not.toContain('memory text');
  });

  it('CARAPA_TELEMETRY_LOCAL=off writes nothing', () => {
    make({ CARAPA_TELEMETRY_LOCAL: 'off' }).record('objective_run', run);
    expect(existsSync(file())).toBe(false);
  });

  it('a throwing local sink does not throw to the caller and the OTLP sink still gets the event', async () => {
    const log: Array<{ event: string; attributes: unknown; dropped: number }> = [];
    const t = make(OTLP_ENV, {
      appendLine: () => { throw new Error('disk full'); },
      startOtlp: async () => fakeSink(log),
    });
    await t.ready();
    expect(() => t.record('objective_run', run)).not.toThrow();
    expect(log).toHaveLength(1);
  });

  it('a throwing OTLP sink does not throw to the caller and the local line is written', async () => {
    const t = make(OTLP_ENV, {
      startOtlp: async () => ({ ...fakeSink([]), record: () => { throw new Error('boom'); } }),
    });
    await t.ready();
    expect(() => t.record('objective_run', run)).not.toThrow();
    expect(lines()).toHaveLength(1);
  });
});

describe('OTLP export', () => {
  it('stays off with only OTEL_* variables set: no start, no install-id', async () => {
    let started = 0;
    const startOtlp = async () => { started++; return fakeSink([]); };
    const envs: Array<Record<string, string>> = [
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' },
      { OTEL_METRICS_EXPORTER: 'console' },
      { CARAPA_TELEMETRY_EXPORT: 'otlp' }, // no endpoint
    ];
    for (const env of envs) {
      const t = make(env, { startOtlp });
      t.record('objective_run', run);
      await t.ready();
    }
    expect(started).toBe(0);
    expect(existsSync(join(dir, 'install-id'))).toBe(false);
  });

  it('resolves the endpoint: base URLs get /v1/metrics, the metrics-specific URL is used as is', () => {
    const on = { CARAPA_TELEMETRY_EXPORT: 'otlp' };
    expect(otlpEndpoint({ ...on, CARAPA_TELEMETRY_OTLP_ENDPOINT: 'http://c:4318/' })).toBe('http://c:4318/v1/metrics');
    expect(otlpEndpoint({ ...on, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' })).toBe('http://c:4318/v1/metrics');
    expect(otlpEndpoint({ ...on, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://c/m' })).toBe('http://c/m');
    expect(otlpEndpoint({ ...on, OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' })).toBe('');
  });

  it('install ID is stable across starts, replaced after deletion and absent when export is off', async () => {
    const ids: string[] = [];
    const startOtlp = async (o: OtlpStartOptions) => { ids.push(o.installId); return fakeSink([]); };
    await make({}, { startOtlp }).ready();
    expect(existsSync(join(dir, 'install-id'))).toBe(false);

    await make(OTLP_ENV, { startOtlp }).ready();
    await make(OTLP_ENV, { startOtlp }).ready();
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[1]).toBe(ids[0]!);

    rmSync(join(dir, 'install-id'));
    await make(OTLP_ENV, { startOtlp }).ready();
    expect(ids[2]).not.toBe(ids[0]!);
    expect(readFileSync(join(dir, 'install-id'), 'utf8').trim()).toBe(ids[2]!);
  });

  it('an event recorded while the SDK loads is in the local file once and replayed to OTLP once', async () => {
    const log: Array<{ event: string; attributes: unknown; dropped: number }> = [];
    let release!: (s: OtlpSink) => void;
    const t = make(OTLP_ENV, { startOtlp: () => new Promise<OtlpSink>((resolve) => { release = resolve; }) });
    t.record('objective_run', { ...run, extra: 1 });
    expect(log).toHaveLength(0);
    release(fakeSink(log));
    await t.ready();
    t.record('objective_run', run);
    expect(lines()).toHaveLength(2);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ event: 'objective_run', dropped: 1 });
  });

  it('a failing SDK start keeps the local file working and never throws', async () => {
    const t = make(OTLP_ENV, { startOtlp: async () => { throw new Error('load failed'); } });
    t.record('objective_run', run);
    await t.ready();
    t.record('objective_run', run);
    expect(lines()).toHaveLength(2);
  });

  it('exports exactly the allowlisted metrics, attributes and resource', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
    const sink = startOtlp({ endpoint: 'http://c/v1/metrics', installId: 'iid', version: '9.9.9', onExportError: () => {}, reader });
    const filtered = filterAttributes('objective_run', { ...run, recall_chars: 1249, free: 'text' })!;
    sink.record('objective_run', filtered.attributes, filtered.dropped);
    await sink.forceFlush();

    const rm = exporter.getMetrics().at(-1)!;
    expect(rm.resource.attributes).toMatchObject({ 'service.name': 'carapa-brain', 'service.version': '9.9.9', 'service.instance.id': 'iid' });
    const metrics = rm.scopeMetrics.flatMap((s) => s.metrics);
    const byName = new Map(metrics.map((m) => [m.descriptor.name, m]));
    expect([...byName.keys()].sort()).toEqual([
      'carapa.telemetry.dropped_attributes',
      'carapa.telemetry.objective_run',
      'carapa.telemetry.objective_run.recall_chars',
      'carapa.telemetry.objective_run.recall_injected',
      'carapa.telemetry.objective_run.score',
    ]);
    // Enum and boolean attributes label the metrics; numbers do not.
    expect(byName.get('carapa.telemetry.objective_run')!.dataPoints[0]!.attributes).toEqual({
      trigger_type: 'cron_triggered', recall_outcome: 'ok', no_output: false,
    });
    expect(byName.get('carapa.telemetry.dropped_attributes')!.dataPoints[0]!.value).toBe(1);
    await sink.shutdown();
  });
});
