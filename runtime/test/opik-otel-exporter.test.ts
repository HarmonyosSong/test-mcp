import assert from 'node:assert/strict';
import test from 'node:test';

import { SpanType } from '@mastra/core/observability';

import { OpikOtelExporter } from '../src/observability/opik-otel-exporter.js';

test('OpikOtelExporter posts OTLP JSON when root span ends', async () => {
  const posts: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    posts.push({ url, body: JSON.parse(String(init?.body ?? '{}')), headers });
    return new Response('', { status: 200 });
  }) as typeof fetch;

  try {
    const exporter = new OpikOtelExporter({
      baseUrl: 'https://test-openai-inner.speiyou.com/eval-backend/api',
      projectName: 'troubleshoot-odyssey',
      apiKey: 'k-test',
      workspace: 'ws-demo',
    });

    const meta = { conversation_id: 'conv-opik', message_id: 'msg-1' };
    const base = {
      traceId: 'trace-opik-demo-001',
      startTime: new Date(1_000),
      endTime: new Date(2_000),
      isEvent: false,
      isValid: true,
      metadata: meta,
    };

    await exporter.exportTracingEvent({
      type: 'span_ended',
      exportedSpan: {
        ...base,
        id: 'tool-1',
        parentSpanId: 'agent-1',
        name: "tool: 'lookup_issue'",
        type: SpanType.TOOL_CALL,
        input: { q: 'hi' },
        output: { ok: true },
      },
    } as never);

    assert.equal(posts.length, 0);

    await exporter.exportTracingEvent({
      type: 'span_ended',
      exportedSpan: {
        ...base,
        id: 'agent-1',
        name: 'diagnosis-agent',
        type: SpanType.AGENT_RUN,
        input: { text: 'hello' },
        output: { text: 'world' },
      },
    } as never);

    await exporter.flush();
    assert.equal(posts.length, 1);
    assert.equal(
      posts[0]!.url,
      'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/otel/v1/traces',
    );
    assert.equal(posts[0]!.headers.authorization, 'k-test');
    assert.equal(posts[0]!.headers['comet-workspace'], 'ws-demo');
    assert.equal(posts[0]!.headers.projectname, 'troubleshoot-odyssey');
    assert.equal(posts[0]!.body.resourceSpans[0].scopeSpans[0].spans.length, 2);
    assert.equal(exporter.stats.exports, 1);
    assert.equal(exporter.stats.failures, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
