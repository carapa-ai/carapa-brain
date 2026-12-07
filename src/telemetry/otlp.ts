import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  type IMetricReader,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { DROPPED_ATTRIBUTES_METRIC, EVENTS, type AttributeValue } from './schema';

/**
 * The only module that imports OpenTelemetry. `telemetry/index.ts` loads it with a dynamic import,
 * and only once OTLP export is enabled. The MeterProvider and exporter are built explicitly (no
 * sdk-node auto-configuration), so CLI-oriented OTEL_* variables such as OTEL_METRICS_EXPORTER have no effect.
 */

export interface OtlpStartOptions {
  /** Full metrics URL (`.../v1/metrics`). */
  endpoint: string;
  installId: string;
  version: string;
  /** Called for each failed export; the caller throttles. */
  onExportError: (detail: string) => void;
  /** Test seam: replaces the periodic OTLP reader. */
  reader?: IMetricReader;
}

export interface OtlpSink {
  record(event: string, attributes: Record<string, AttributeValue>, dropped: number): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** `ExportResultCode.SUCCESS` of @opentelemetry/core (not a direct dependency). */
const EXPORT_SUCCESS = 0;
const EXPORT_INTERVAL_MS = 60_000;
const SCOPE = 'carapa-brain-telemetry';

function createReader(opts: OtlpStartOptions): IMetricReader {
  if (opts.reader) return opts.reader;
  const exporter = new OTLPMetricExporter({ url: opts.endpoint });
  const exportOnce = exporter.export.bind(exporter);
  exporter.export = (data, done) =>
    exportOnce(data, (result) => {
      if (result.code !== EXPORT_SUCCESS) opts.onExportError(String(result.error ?? 'export failed'));
      done(result);
    });
  return new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: EXPORT_INTERVAL_MS });
}

export function startOtlp(opts: OtlpStartOptions): OtlpSink {
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      'service.name': 'carapa-brain',
      'service.version': opts.version,
      'service.instance.id': opts.installId,
    }),
    readers: [createReader(opts)],
  });
  const meter = provider.getMeter(SCOPE);
  const dropped = meter.createCounter(DROPPED_ATTRIBUTES_METRIC);
  const instruments = new Map(Object.entries(EVENTS).map(([event, def]) => [event, {
    counter: meter.createCounter(def.metric),
    histograms: new Map(Object.entries(def.attributes)
      .filter(([, a]) => a.kind === 'int' || a.kind === 'decimal')
      .map(([key]) => [key, meter.createHistogram(`${def.metric}.${key}`)])),
  }]));

  return {
    record(event, attributes, droppedCount) {
      if (droppedCount > 0) dropped.add(droppedCount);
      const inst = instruments.get(event);
      if (!inst) return;
      // Enum and boolean attributes label the metrics; numeric attributes are histogram values.
      const labels: Record<string, string | boolean> = {};
      for (const [key, value] of Object.entries(attributes)) {
        if (typeof value !== 'number') labels[key] = value;
      }
      inst.counter.add(1, labels);
      for (const [key, value] of Object.entries(attributes)) {
        if (typeof value === 'number') inst.histograms.get(key)?.record(value, labels);
      }
    },
    forceFlush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
