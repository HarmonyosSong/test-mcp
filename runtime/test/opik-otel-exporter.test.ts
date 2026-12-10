import assert from 'node:assert/strict';
import test from 'node:test';

import { SpanType } from '@mastra/core/observability';

import { OpikOtelExporter } from '../src/observability/opik-otel-exporter.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test('OpikOtelExporter posts trace + spans via REST API with UUID v7 ids', async () => {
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

    const meta = { conversation_id: 'conv-opik', message_id: 'msg-1', x_opik_request_id: 'req-abc-123' };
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

    // 子 span 到达不入队上报，等根 span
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

    // 1 trace + 2 spans = 3 POST
    assert.equal(posts.length, 3);

    // 第一个 POST 是 trace
    const tracePost = posts[0]!;
    assert.equal(
      tracePost.url,
      'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/traces',
    );
    assert.equal(tracePost.headers.authorization, 'k-test');
    assert.equal(tracePost.headers['comet-workspace'], 'ws-demo');
    assert.equal(tracePost.headers.projectname, 'troubleshoot-odyssey');
    // x_opik_request_id 透传到 HTTP header
    assert.equal(tracePost.headers['x_opik_request_id'], 'req-abc-123');
    // trace id 是 UUID v7
    assert.match(tracePost.body.id, UUID_RE);
    // trace metadata 直接写入 body
    assert.equal(tracePost.body.metadata.x_opik_request_id, 'req-abc-123');
    assert.equal(tracePost.body.metadata.conversation_id, 'conv-opik');
    assert.equal(tracePost.body.metadata.message_id, 'msg-1');
    assert.equal(tracePost.body.project_name, 'troubleshoot-odyssey');

    // 后两个 POST 是 spans
    const spanPosts = posts.slice(1);
    assert.equal(
      spanPosts[0]!.url,
      'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/spans',
    );
    assert.equal(
      spanPosts[1]!.url,
      'https://test-openai-inner.speiyou.com/eval-backend/api/v1/private/spans',
    );

    // span id 都是 UUID v7
    assert.match(spanPosts[0]!.body.id, UUID_RE);
    assert.match(spanPosts[1]!.body.id, UUID_RE);

    // 验证 span 的 trace_id 指向 trace
    const traceId = tracePost.body.id;
    assert.equal(spanPosts[0]!.body.trace_id, traceId);
    assert.equal(spanPosts[1]!.body.trace_id, traceId);

    // 验证 parent_span_id 串联（tool-1 的 parent 是 agent-1）
    const agentSpan = spanPosts.find((p) => p.body.name === 'diagnosis-agent')!;
    const toolSpan = spanPosts.find((p) => p.body.name === "tool: 'lookup_issue'")!;
    assert.equal(toolSpan.body.parent_span_id, agentSpan.body.id);
    assert.equal(agentSpan.body.parent_span_id, null);

    // span metadata 也带 x_opik_request_id
    assert.equal(toolSpan.body.metadata.x_opik_request_id, 'req-abc-123');
    assert.equal(agentSpan.body.metadata.x_opik_request_id, 'req-abc-123');

    assert.equal(exporter.stats.exports, 1);
    assert.equal(exporter.stats.failures, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
