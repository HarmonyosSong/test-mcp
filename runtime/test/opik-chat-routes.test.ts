import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';
import { Hono } from 'hono';

import type { AuthVariables } from '../src/auth/index.js';
import { requireOpikEvalToken } from '../src/auth/opik-eval.js';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import { createConversationRoutes } from '../src/http/conversations.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { ProductStore } from '../src/product/store.js';

const TOKEN = 'opik-eval-test-token-32chars-min!!';

function mount(routes: Hono<{ Variables: AuthVariables }>) {
  const app = new Hono<{ Variables: AuthVariables }>();
  // 模拟 app.ts：/api/opik 跳过 SSO，由路由自身验签。
  app.use('/api/*', async (context, next) => {
    if (context.req.path.includes('/api/opik/')) {
      await next();
      return;
    }
    context.set('identity', {
      subject: 'web-user',
      displayName: 'Web',
      issuer: 'test',
    });
    await next();
  });
  app.route('/api', routes);
  return app;
}

test('requireOpikEvalToken: 未配置 token 时一律 503（紧急关闭）', async () => {
  const app = new Hono();
  app.post('/x', requireOpikEvalToken(''), (context) => context.json({ ok: true }));
  const response = await app.request('/x', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(response.status, 503);
});

test('requireOpikEvalToken: 缺 token / 错 token → 401，对的通过并注入身份', async () => {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.post('/x', requireOpikEvalToken(TOKEN), (context) =>
    context.json({ subject: context.get('identity').subject }),
  );

  const missing = await app.request('/x', { method: 'POST' });
  assert.equal(missing.status, 401);

  const wrong = await app.request('/x', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-token' },
  });
  assert.equal(wrong.status, 401);

  const ok = await app.request('/x', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { subject: 'opik-eval' });
});

test('POST /opik/chat/messages: 无 conversation_id 时自动建会话并 SSE', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'opik-chat-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  const routes = createConversationRoutes(
    store,
    {
      async *stream() {
        yield {
          type: 'completed',
          text: 'opik-ok',
          report: null,
          evidence_state: {},
          messages_state: [],
          tool_usage: {},
        };
      },
    } as unknown as DiagnosisAgent,
    { createKnowledgeSession: async () => null } as unknown as CapabilityMcp,
    { enabled: true } as ModelConfiguration,
    { opikEvalToken: TOKEN },
  );
  const app = mount(routes);

  try {
    const before = (await store.listConversations()).length;
    const response = await app.request('/api/opik/chat/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ content: 'Opik 测评问题', title: 'Opik测评' }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    const body = await response.text();
    assert.match(body, /RUN_STARTED/);
    assert.match(body, /conversation_id/);
    assert.match(body, /RUN_FINISHED/);
    const after = await store.listConversations();
    assert.equal(after.length, before + 1);
    const created = await store.getConversation(after[0]!.id);
    assert.equal(created.owner_subject, 'opik-eval');
    assert.equal(created.title, 'Opik测评');
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('POST /opik/chat/messages: 可指定已有 conversation_id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'opik-chat-reuse-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  const routes = createConversationRoutes(
    store,
    {
      async *stream() {
        yield {
          type: 'completed',
          text: 'reuse-ok',
          report: null,
          evidence_state: {},
          messages_state: [],
          tool_usage: {},
        };
      },
    } as unknown as DiagnosisAgent,
    { createKnowledgeSession: async () => null } as unknown as CapabilityMcp,
    { enabled: true } as ModelConfiguration,
    { opikEvalToken: TOKEN },
  );
  const app = mount(routes);

  try {
    const existing = await store.createConversation({ title: '已有会话' });
    const response = await app.request('/api/opik/chat/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ content: '追问', conversation_id: existing.id }),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, new RegExp(existing.id));
    assert.equal((await store.listConversations()).length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('POST /opik/chat/messages: 无 Bearer 时 401，不建会话', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'opik-chat-deny-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  const routes = createConversationRoutes(
    store,
    {
      async *stream() {
        yield { type: 'completed', text: 'x', report: null, evidence_state: {}, messages_state: [], tool_usage: {} };
      },
    } as unknown as DiagnosisAgent,
    { createKnowledgeSession: async () => null } as unknown as CapabilityMcp,
    { enabled: true } as ModelConfiguration,
    { opikEvalToken: TOKEN },
  );
  const app = mount(routes);

  try {
    const response = await app.request('/api/opik/chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '不应进入' }),
    });
    assert.equal(response.status, 401);
    assert.equal((await store.listConversations()).length, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
