import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { tracer, withSpan } from '../src/tracing.js';

// el orden de producción: el tracer se importa antes de que initTelemetry registre el provider con el register() del sdk
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();

test('the module tracer reaches a provider registered after import through the sdk register()', async () => {
  withSpan('active', () => tracer.startSpan('child').end(), { root: true });
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map((span) => span.name).sort(), ['active', 'child']);
  assert.equal(spans.find((span) => span.name === 'child')?.parentSpanContext?.spanId, spans.find((span) => span.name === 'active')?.spanContext().spanId);
});
