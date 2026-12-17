import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { RuntimeConfig } from '../src/config.js';

type RetrievalCase = { split: string; query: string; expected: string | null };
type LookupResult = {
  hits?: Array<{ name: string }>;
  documents?: Array<{ name: string; body: string; authority: string; leads_only: boolean; truncated: boolean }>;
};
type Lookup = (input: { query: string; end?: string; domains?: string[] }, context: unknown) => Promise<LookupResult>;

const projectRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

async function withLookup(check: (lookup: Lookup) => Promise<void>) {
  const directory = await mkdtemp(resolve(tmpdir(), 'mastra-knowledge-regression-'));
  const config = {
    projectRoot,
    knowledgeRoot: 'knowledge',
    knowledgeQueryLog: resolve(directory, 'queries.jsonl'),
    knowledgeRetrievalMode: 'legacy',
    knowledgePreviewStrategy: 'legacy',
    mcpCommand: 'uv',
  } as RuntimeConfig;
  const session = await new CapabilityMcp(config).createKnowledgeSession('retrieval-regression', 'dataset');
  assert.ok(session, 'knowledge MCP must start for retrieval regression');

  try {
    const lookup = (session.toolsets.knowledge as Record<string, { execute?: Lookup }>).lookup_issue;
    assert.ok(lookup?.execute);
    await check(lookup.execute.bind(lookup));
  } finally {
    await session.client.disconnect();
    await rm(directory, { recursive: true, force: true });
  }
}

test('Mastra MCP lookup preserves the legacy retrieval examples without negative matches', async () => {
  const datasetPath = resolve(projectRoot, 'experiments/knowledge_audit/datasets/legacy-knowledge-retrieval.jsonl');
  const cases = (await readFile(datasetPath, 'utf8'))
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as RetrievalCase);
  await withLookup(async lookup => {
    for (const item of cases) {
      const result = await lookup({ query: item.query }, {});
      const names = (result.hits ?? []).map(({ name }) => name);
      if (item.expected) {
        assert.ok(names.includes(item.expected), `${item.split}: ${item.query} expected ${item.expected}, got ${names.join(', ')}`);
      } else {
        assert.equal(names.length, 0, `${item.split}: ${item.query} unexpectedly matched ${names.join(', ')}`);
      }
    }
    assert.equal(cases.length, 24);
  });
});

test('业务提问首选对应入口，在一次查询内给出可核对的限定线索', async () => {
  const routes = [
    ['安卓考勤二维码加载失败，怎么查', 'android', 'attendance-qr', 'go2Zcode'],
    ['鸿蒙家长端转班页空白', 'harmony', 'transfer-course-list', 'requestClassChangeList'],
    ['跨报成功记录找不到结算入口', 'ios', 'cross-report-settlement', 'XesAppCRSuccessTableViewCell'],
    ['跨续报组的原班怎么传到下单接口', 'android', 'renewal-cart-routing', 'createOrderScholarship'],
    ['课表同步到系统日历后少了一节', 'ios', 'ios-course-calendar', 'xesApp_syncAllCalendar'],
    ['我的书房点了没反应', 'ios', 'study-room-entry', 'pushInfoCardByData'],
  ] as const;
  await withLookup(async lookup => {
    for (const [query, end, expected, symbol] of routes) {
      const result = await lookup({ query, end, domains: ['invoice'] }, {});
      assert.equal(result.hits?.[0]?.name, expected, query);
      const preview = result.documents?.find(doc => doc.name === expected + '-sources');
      assert.ok(preview, query);
      assert.ok(preview.body.includes(symbol), query);
      assert.equal(preview.authority, 'auto');
      assert.equal(preview.leads_only, true);
      assert.equal(preview.truncated, false);
    }
    for (const query of ['讲义邮寄页面打不开', '绘本页面打不开', '我的课程列表为空', '网页提示网络异常',
      '签到积分没到账', '购课单的去结算按钮', '跨业务线续报', '学习页课程不在日历', '转班后要补签合同']) {
      const { hits } = await lookup({ query }, {});
      assert.ok(!hits?.some(hit => routes.some(([, , name]) =>
        hit.name === name || hit.name === name + '-sources')), query);
    }
  });
});
