import assert from 'node:assert/strict';
import test from 'node:test';

import { ExportResultCode } from '@opentelemetry/core';

import {
  createLoggingOtlpTraceExporter,
  createOpikOtelExporter,
  enrichReadableSpanForOpik,
  probeOpikOtel,
  tracesEndpoint,
} from '../src/observability/opik-otel-exporter.js';

test('tracesEndpoint appends Opik OTEL path', () => {
  assert.equal(
    tracesEndpoint('https://test-openai-inner.speiyou.com/eval-backend/api/'),
    'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/otel/v1/traces',
  );
});

test('createOpikOtelExporter builds flushing bridge over official OtelExporter', () => {
  const exporter = createOpikOtelExporter({
    baseUrl: 'https://test-openai-inner.speiyou.com/eval-backend/api',
    projectName: 'troubleshoot-odyssey',
    apiKey: 'k-test',
    workspace: 'ws-demo',
  });
  assert.equal(typeof exporter.flush, 'function');
  assert.equal(typeof exporter.shutdown, 'function');
  assert.equal(exporter.name, 'opik-flushing-exporter');
});

test('enrichReadableSpanForOpik maps mastra.*.input/output to input.value/output.value', () => {
  const attributes: Record<string, unknown> = {
    'mastra.span.type': 'agent_run',
    'mastra.agent_run.input': '用户问题：登录失败',
    'mastra.agent_run.output': '结论：账号被锁定',
  };
  enrichReadableSpanForOpik({ attributes } as never);
  assert.equal(attributes['input.value'], '用户问题：登录失败');
  assert.equal(attributes['output.value'], '结论：账号被锁定');
  assert.equal(attributes['opik.span_type'], 'general');
});

test('createLoggingOtlpTraceExporter reports success via callback', async () => {
  const endpoint = 'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/otel/v1/traces';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;

  try {
    const exporter = createLoggingOtlpTraceExporter({
      endpoint,
      headers: { projectName: 'troubleshoot-odyssey' },
    });
    const result = await new Promise<ExportResultCode>((resolve) => {
      exporter.export([], (outcome) => resolve(outcome.code));
    });
    assert.equal(result, ExportResultCode.SUCCESS);
    await exporter.shutdown();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('probeOpikOtel posts OTLP JSON to Opik endpoint', async () => {
  const posts: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posts.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: JSON.parse(String(init?.body ?? '{}')),
    });
    return new Response('', { status: 200 });
  }) as typeof fetch;

  try {
    const result = await probeOpikOtel({
      baseUrl: 'https://test-openai-inner.speiyou.com/eval-backend/api',
      projectName: 'troubleshoot-odyssey',
      apiKey: 'k-test',
      workspace: 'ws-demo',
    });
    assert.equal(result.ok, true);
    assert.equal(posts.length, 1);
    assert.equal(
      posts[0]!.url,
      'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/otel/v1/traces',
    );
    assert.equal(posts[0]!.headers.authorization, 'k-test');
    assert.equal(posts[0]!.headers['comet-workspace'], 'ws-demo');
    assert.equal(posts[0]!.headers.projectname, 'troubleshoot-odyssey');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
