import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createOpikOtelExporter,
  probeOpikOtel,
  tracesEndpoint,
} from '../src/observability/opik-otel-exporter.js';

test('tracesEndpoint appends Opik OTEL path', () => {
  assert.equal(
    tracesEndpoint('https://test-openai-inner.speiyou.com/eval-backend/api/'),
    'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/otel/v1/traces',
  );
});

test('createOpikOtelExporter builds REST exporter', () => {
  const exporter = createOpikOtelExporter({
    baseUrl: 'https://test-openai-inner.speiyou.com/eval-backend/api',
    projectName: 'troubleshoot-odyssey',
    apiKey: 'k-test',
    workspace: 'ws-demo',
  });
  assert.equal(typeof exporter.flush, 'function');
  assert.equal(typeof exporter.shutdown, 'function');
  assert.equal(exporter.name, 'opik-rest-exporter');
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
