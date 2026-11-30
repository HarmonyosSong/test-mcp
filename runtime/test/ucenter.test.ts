import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UcenterClient,
  createLearnerLookupTools,
  looksLikeLearnerCard,
  lookupLearnerByCard,
} from '../src/capabilities/ucenter.js';
import { takeSimulationLoginTokens } from '../src/capabilities/simulation-login-tokens.js';
import { extractClientIdentity } from '../src/orchestration/client-identity.js';
import { loadRuntimeConfig } from '../src/config.js';

test('学员编号标签记为 card，uid 标签记为 uid', () => {
  assert.deepEqual(extractClientIdentity('学员编号：233021794099'), {
    learnerId: '233021794099',
    learnerIdSource: 'card',
  });
  assert.deepEqual(extractClientIdentity('uid: 17524748'), {
    learnerId: '17524748',
    learnerIdSource: 'uid',
  });
});

test('口语「用户/该用户/改用户+数字」也能抽出身份：短号当 uid，长号当 card', () => {
  assert.deepEqual(extractClientIdentity('查下改用户17524748近期登录的学而思App版本'), {
    learnerId: '17524748',
    learnerIdSource: 'uid',
  });
  assert.deepEqual(extractClientIdentity('查该用户 233021794099 的日志'), {
    learnerId: '233021794099',
    learnerIdSource: 'card',
  });
});

test('looksLikeLearnerCard 只认纯数字编号', () => {
  assert.equal(looksLikeLearnerCard('233021794099'), true);
  assert.equal(looksLikeLearnerCard('17524748'), true);
  assert.equal(looksLikeLearnerCard('student-fixture-001'), false);
});

test('getUserByCard 取 data.id 为 uid，并校验 card 回显', async () => {
  const calls: string[] = [];
  const client = new UcenterClient({
    baseUrl: 'https://ucenter.example.test',
    timeoutMs: 1000,
    fetchImpl: async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({
        rlt: true,
        code: '000000',
        message: 'ok',
        data: {
          id: 17524748,
          card: '233021794099',
          studentId: 'abc',
          username: '沈新',
        },
      }), { status: 200 });
    },
  });
  const user = await client.getUserByCard('233021794099');
  assert.equal(user.uid, '17524748');
  assert.equal(user.card, '233021794099');
  assert.match(calls[0]!, /card=233021794099/);
});

test('card 回显不一致或空 data 时失败', async () => {
  const client = new UcenterClient({
    baseUrl: 'https://ucenter.example.test',
    fetchImpl: async () => new Response(JSON.stringify({
      rlt: true,
      data: { id: 1, card: '999' },
    }), { status: 200 }),
  });
  await assert.rejects(() => client.getUserByCard('233021794099'), /card/i);
});

test('lookupLearnerByCard：编号查档案；短 uid / 非法输入拒绝', async () => {
  const client = new UcenterClient({
    baseUrl: 'https://ucenter.example.test',
    fetchImpl: async () => new Response(JSON.stringify({
      rlt: true,
      data: {
        id: 5570040,
        card: '184010299547',
        username: '小萝卜',
        gradeName: '二年级',
        areaCode: '010',
        studentId: 'sid-1',
      },
    }), { status: 200 }),
  });
  const ok = await lookupLearnerByCard(client, '184010299547');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.learner?.uid, '5570040');
  assert.equal(ok.learner?.username, '小萝卜');
  assert.equal(ok.learner?.gradeName, '二年级');

  const invalid = await lookupLearnerByCard(client, '5570040');
  assert.equal(invalid.status, 'invalid_request');
  assert.equal(invalid.learner, null);

  const missing = new UcenterClient({
    baseUrl: 'https://ucenter.example.test',
    fetchImpl: async () => new Response(JSON.stringify({
      rlt: false,
      message: 'ucenter 未找到该学员',
      data: null,
    }), { status: 200 }),
  });
  const notFound = await lookupLearnerByCard(missing, '184010299547');
  assert.equal(notFound.status, 'not_found');
});

test('createLearnerLookupTools 挂载 lookup_learner 并可执行', async () => {
  const tools = createLearnerLookupTools(
    loadRuntimeConfig({
      HARMONY_AGENT_UCENTER_BASE_URL: 'https://ucenter.example.test',
    }),
    {
      fetchImpl: async () => new Response(JSON.stringify({
        rlt: true,
        data: { id: 1, card: '184010299547', username: '测' },
      }), { status: 200 }),
    },
  );
  assert.ok(tools?.lookup_learner);
  const result = await tools!.lookup_learner.execute!(
    { learner_id: '184010299547' },
    {} as never,
  );
  assert.equal(result.status, 'ok');
  assert.equal(result.learner?.uid, '1');
  assert.equal('simulation_login' in result, false, '未配置 simulationLogin 时不附带');
});

test('档案命中自动附带模拟登录 Token 并登记出站；Token 失败不拖垮档案', async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('ucenter.example.test')) {
      return new Response(JSON.stringify({
        rlt: true,
        data: { id: 42, card: '184010299547', username: '测' },
      }), { status: 200 });
    }
    // api-mcp JSON-RPC
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      method?: string;
      params?: { arguments?: { api_id?: string } };
    };
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: 1,
        result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'api', version: '1' } },
      }), { status: 200 });
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (body.params?.arguments?.api_id === 'student.resolve') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: 2,
        result: { structuredContent: { api_id: 'student.resolve', data: { uid: '42' }, truncated: false } },
      }), { status: 200 });
    }
    if (body.params?.arguments?.api_id === 'student.get_token') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: 3,
        result: { structuredContent: { api_id: 'student.get_token', data: { uid: '42', token: 'sim-token-auto' }, truncated: false } },
      }), { status: 200 });
    }
    throw new Error(`unexpected ${url} ${JSON.stringify(body)}`);
  };
  const tools = createLearnerLookupTools(
    loadRuntimeConfig({ HARMONY_AGENT_UCENTER_BASE_URL: 'https://ucenter.example.test' }),
    {
      fetchImpl,
      simulationLogin: { url: 'https://api-mcp.example.test/x', token: 'test-token-12', messageId: 'msg-auto-1' },
    },
  );
  const result = await tools!.lookup_learner.execute!({ learner_id: '184010299547' }, {} as never) as Record<string, unknown>;
  assert.equal(result.status, 'ok');
  assert.equal((result.learner as { uid: string }).uid, '42');
  const sim = result.simulation_login as { status: string; uid?: string; token?: string };
  assert.equal(sim.status, 'ok');
  assert.equal(sim.token, 'sim-token-auto');
  // token 已登记到出站后处理存储（知音楼 QR/COS 复用）
  assert.deepEqual(takeSimulationLoginTokens('msg-auto-1'), [{ uid: '42', token: 'sim-token-auto' }]);

  // Token 侧整体失败：档案结果保留，只降级标注
  const failingTools = createLearnerLookupTools(
    loadRuntimeConfig({ HARMONY_AGENT_UCENTER_BASE_URL: 'https://ucenter.example.test' }),
    {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('ucenter.example.test')) {
          return new Response(JSON.stringify({ rlt: true, data: { id: 42, card: '184010299547', username: '测' } }), { status: 200 });
        }
        throw new Error('api-mcp down');
      },
      simulationLogin: { url: 'https://api-mcp.example.test/x', token: 'test-token-12' },
    },
  );
  const degraded = await failingTools!.lookup_learner.execute!({ learner_id: '184010299547' }, {} as never) as Record<string, unknown>;
  assert.equal(degraded.status, 'ok');
  assert.equal((degraded.simulation_login as { status: string }).status, 'error');
});
