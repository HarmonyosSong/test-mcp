import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Hono, type Context } from 'hono';

import {
  AuthHttpError,
  employeeIdentity,
  requireIdentity,
  type AuthVariables,
  type IdentityProvider,
  type UserIdentity,
} from '../src/auth/index.js';
import type { ResolveIdentityInput } from '../src/auth/resolve.js';
import { loadRuntimeConfig } from '../src/config.js';
import { APP_PREFIX, api, createTestRuntime, testRuntimeEnv } from './auth-helpers.js';

const SERVICE_TOKEN = 'test-service-token-0123456789';
const SERVICE_AUTH = { pathPrefix: '/api/eval-lab', token: SERVICE_TOKEN };

type FakeProvider = IdentityProvider & { calls: ResolveIdentityInput[] };

/** 假 provider：缺省模拟生产 SSO 未登录（抛 401）；传入 identity 则模拟原流程放行。 */
function fakeProvider(identity?: UserIdentity): FakeProvider {
  const calls: ResolveIdentityInput[] = [];
  const provider = {
    cookieName: 'fake-session',
    resolve(input: ResolveIdentityInput): UserIdentity {
      calls.push(input);
      if (identity) return identity;
      throw new AuthHttpError(401, 'Authentication required');
    },
    calls,
  };
  return provider as unknown as FakeProvider;
}

function buildApp(
  provider: IdentityProvider,
  serviceAuth?: { pathPrefix: string; token: string },
  basePath = '/',
) {
  const app = new Hono<{ Variables: AuthVariables }>().basePath(basePath);
  app.use('/api/*', requireIdentity(provider, serviceAuth));
  const echo = (context: Context<{ Variables: AuthVariables }>) =>
    context.json({ identity: context.get('identity') });
  app.get('/api/eval-lab', echo);
  app.get('/api/eval-lab/datasets', echo);
  app.get('/api/eval-lab-evil', echo);
  app.get('/api/conversations', echo);
  app.get('/api/health', (context) => context.json({ status: 'ok' }));
  return app;
}

function bearer(token: string): HeadersInit {
  return { Authorization: `Bearer ${token}` };
}

async function identityOf(response: Response): Promise<UserIdentity> {
  const body = (await response.json()) as { identity: UserIdentity };
  return body.identity;
}

test('正确 Bearer 命中 eval-lab 前缀 → 200 且 service identity，不再走 provider', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH);
  const response = await app.request('http://testserver/api/eval-lab/datasets', {
    headers: bearer(SERVICE_TOKEN),
  });
  assert.equal(response.status, 200);
  const identity = await identityOf(response);
  assert.equal(identity.subject, 'eval-service');
  assert.equal(identity.displayName, '评测服务令牌');
  assert.equal(identity.issuer, 'service-token');
  assert.equal(provider.calls.length, 0);
});

test('错误 Bearer → 走原 SSO/local 流程（假 provider 抛 401 → 401）', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH);
  const response = await app.request('http://testserver/api/eval-lab/datasets', {
    headers: bearer('wrong-token'),
  });
  assert.equal(response.status, 401);
  assert.equal(provider.calls.length, 1);
});

test('无 Authorization → 原流程：拒绝时 401，放行时拿到 provider 的 identity', async () => {
  const rejecting = fakeProvider();
  const rejected = await buildApp(rejecting, SERVICE_AUTH).request(
    'http://testserver/api/eval-lab/datasets',
  );
  assert.equal(rejected.status, 401);
  assert.equal(rejecting.calls.length, 1);

  const employee = employeeIdentity('080230', 'Tester');
  const allowing = fakeProvider(employee);
  const allowed = await buildApp(allowing, SERVICE_AUTH).request(
    'http://testserver/api/eval-lab/datasets',
  );
  assert.equal(allowed.status, 200);
  assert.deepEqual(await identityOf(allowed), employee);
});

test('正确 Bearer 但路径非 eval-lab → 不越权放行其他 API', async () => {
  const rejecting = fakeProvider();
  const rejected = await buildApp(rejecting, SERVICE_AUTH).request(
    'http://testserver/api/conversations',
    { headers: bearer(SERVICE_TOKEN) },
  );
  assert.equal(rejected.status, 401);
  assert.equal(rejecting.calls.length, 1);

  const employee = employeeIdentity('080230', 'Tester');
  const allowing = fakeProvider(employee);
  const allowed = await buildApp(allowing, SERVICE_AUTH).request(
    'http://testserver/api/conversations',
    { headers: bearer(SERVICE_TOKEN) },
  );
  assert.equal(allowed.status, 200);
  assert.equal((await identityOf(allowed)).subject, '080230');
});

test('serviceAuth 缺省 → 一切如旧（正确 Bearer 也不短路）', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider);
  const response = await app.request('http://testserver/api/eval-lab/datasets', {
    headers: bearer(SERVICE_TOKEN),
  });
  assert.equal(response.status, 401);
  assert.equal(provider.calls.length, 1);
});

test('恒时比较行为：长度不同/同长不同内容/空 token 都拒绝并回落原流程', async () => {
  const variants = [
    `${SERVICE_TOKEN}-longer`, // 长度不同（更长）
    'short', // 长度不同（更短）
    `${SERVICE_TOKEN.slice(0, -1)}X`, // 同长度不同内容
    '', // Bearer 后为空
  ];
  for (const variant of variants) {
    const provider = fakeProvider();
    const app = buildApp(provider, SERVICE_AUTH);
    const response = await app.request('http://testserver/api/eval-lab/datasets', {
      headers: bearer(variant),
    });
    assert.equal(response.status, 401, `variant=${JSON.stringify(variant)}`);
    assert.equal(provider.calls.length, 1, `variant=${JSON.stringify(variant)}`);
  }
});

test('appPrefix 挂载变体：/xesapp-agent/api/eval-lab/* 同样命中', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH, APP_PREFIX);
  for (const path of [
    `${APP_PREFIX}/api/eval-lab`,
    `${APP_PREFIX}/api/eval-lab/datasets`,
  ]) {
    const response = await app.request(`http://testserver${path}`, {
      headers: bearer(SERVICE_TOKEN),
    });
    assert.equal(response.status, 200, path);
    assert.equal((await identityOf(response)).subject, 'eval-service', path);
  }
  assert.equal(provider.calls.length, 0);
});

test('前缀按段边界匹配：/api/eval-lab-evil 不放行', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH);
  const response = await app.request('http://testserver/api/eval-lab-evil', {
    headers: bearer(SERVICE_TOKEN),
  });
  assert.equal(response.status, 401);
  assert.equal(provider.calls.length, 1);
});

test('serviceAuth.token 为空 = 功能关闭，走原流程', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, { pathPrefix: '/api/eval-lab', token: '' });
  const response = await app.request('http://testserver/api/eval-lab/datasets', {
    headers: bearer(SERVICE_TOKEN),
  });
  assert.equal(response.status, 401);
  assert.equal(provider.calls.length, 1);
});

test('Bearer scheme 大小写不敏感（RFC 7235）', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH);
  const response = await app.request('http://testserver/api/eval-lab/datasets', {
    headers: { Authorization: `bearer ${SERVICE_TOKEN}` },
  });
  assert.equal(response.status, 200);
  assert.equal((await identityOf(response)).subject, 'eval-service');
});

test('health 仍公开，不受 serviceAuth 影响', async () => {
  const provider = fakeProvider();
  const app = buildApp(provider, SERVICE_AUTH);
  const response = await app.request('http://testserver/api/health');
  assert.equal(response.status, 200);
  assert.equal(provider.calls.length, 0);
});

test('config：EVAL_SERVICE_TOKEN 映射 evalServiceToken，缺省空字符串', () => {
  const dataDir = join(tmpdir(), 'eval-service-token-config');
  const configured = loadRuntimeConfig(
    testRuntimeEnv(dataDir, { EVAL_SERVICE_TOKEN: 'abc123' }),
  );
  assert.equal(configured.evalServiceToken, 'abc123');
  const unset = loadRuntimeConfig(testRuntimeEnv(dataDir));
  assert.equal(unset.evalServiceToken, '');
});

test('app 接线：配置 EVAL_SERVICE_TOKEN 后令牌直连 eval-lab；未配置行为如旧', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'eval-service-token-'));
  try {
    const runtime = await createTestRuntime(dataDir, { EVAL_SERVICE_TOKEN: SERVICE_TOKEN });
    try {
      const ok = await runtime.app.request(`http://testserver${api('/eval-lab/datasets')}`, {
        headers: bearer(SERVICE_TOKEN),
      });
      assert.equal(ok.status, 200);
      const bad = await runtime.app.request(`http://testserver${api('/eval-lab/datasets')}`, {
        headers: bearer('wrong-token'),
      });
      assert.equal(bad.status, 401);
      // 令牌只对 eval-lab 生效：其他 API 仍走 SSO（无会话 → 401）
      const other = await runtime.app.request(`http://testserver${api('/meta')}`, {
        headers: bearer(SERVICE_TOKEN),
      });
      assert.equal(other.status, 401);
    } finally {
      await runtime.mastra.getStorage()?.close();
      await runtime.store.close();
    }

    const disabled = await createTestRuntime(dataDir);
    try {
      const response = await disabled.app.request(
        `http://testserver${api('/eval-lab/datasets')}`,
        { headers: bearer(SERVICE_TOKEN) },
      );
      assert.equal(response.status, 401);
    } finally {
      await disabled.mastra.getStorage()?.close();
      await disabled.store.close();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});