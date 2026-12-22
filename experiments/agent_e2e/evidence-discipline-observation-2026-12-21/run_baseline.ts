/**
 * 证据纪律回归基线：离线回放 60 份扩展实验答案 + 合成正负例。
 * 不调用模型，不修改原始运行或 runtime 数据。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateFinalAnswer } from '../../../runtime/src/diagnosis/final-answer-validator.js';
import { ObservationRegistry } from '../../../runtime/src/diagnosis/observations.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXPANDED = resolve(HERE, '../trace-entry-card-expanded-2026-12-21/raw');
const OUTPUT = resolve(HERE, 'baseline-results.json');
const TASKS = ['arkts-portrait-chain', 'java-localcache-write', 'swift-setmode-callers'];
const ARMS = ['control', 'hint'];
const EXPECTED_REJECTIONS = [
  'control/swift-setmode-callers/r6',
  'control/swift-setmode-callers/r8',
  'hint/java-localcache-write/r3',
  'hint/java-localcache-write/r10',
];
const PLATFORM: Record<string, string> = { arkts: 'harmony', java: 'android', swift: 'ios' };

type RawRun = {
  arm: string; task_id: string; repeat: number; language: string;
  original_prompt: string; text: string; evidence_state: unknown;
  source_bindings?: { source_repositories?: Array<{ repository_id: string; resolved_commit: string }> };
};

function readPage(registry: ObservationRegistry, path: string): string {
  const captured = registry.capture('read_project_file', { relative_path: path }, {
    path, start_line: 1, end_line: 1, content: '1: return true;',
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

function searchHit(registry: ObservationRegistry, path: string): string {
  const captured = registry.capture('search_project_text', { query: 'return' }, {
    matches: [{ path, line: 1, content: 'return true;' }],
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

type SyntheticCase = {
  id: string;
  category: 'positive' | 'negative' | 'known_limitation';
  description: string;
  expectedOk: boolean;
  execute: () => { text: string; registry: ObservationRegistry; context?: Record<string, unknown> };
};

const synthetic: SyntheticCase[] = [
  {
    id: 'positive-valid-read-citation',
    category: 'positive',
    description: '单端实现问题引用有效 read_project_file 读取页',
    expectedOk: true,
    execute: () => {
      const registry = new ObservationRegistry();
      const id = readPage(registry, 'src/PriceFormatter.ts');
      return {
        registry,
        text: `判定：信息查询\nformatPrice 的实现在 PriceFormatter 中，见 ${id}。`,
        context: { question: '请说明 formatPrice 的实现逻辑。' },
      };
    },
  },
  {
    id: 'positive-ordinary-info-query',
    category: 'positive',
    description: '普通信息查询不含源码语义关键词，无引用通过',
    expectedOk: true,
    execute: () => {
      const registry = new ObservationRegistry();
      readPage(registry, 'src/PriceFormatter.ts');
      return {
        registry,
        text: '判定：信息查询\n学员信息如下。',
        context: { question: '查一下这个学员的登录设备' },
      };
    },
  },
  {
    id: 'positive-multi-platform-exempt',
    category: 'positive',
    description: '多端问题豁免单端新规则',
    expectedOk: true,
    execute: () => ({
      registry: new ObservationRegistry(),
      text: '判定：信息查询\n两端实现已对齐。',
      context: { question: '请说明鸿蒙和安卓两端 PriceFormatter 的实现和调用链。' },
    }),
  },
  {
    id: 'positive-caller-discovery-exempt',
    category: 'positive',
    description: 'callerDiscovery 调用者流程豁免',
    expectedOk: true,
    execute: () => ({
      registry: new ObservationRegistry(),
      text: '判定：信息查询\n调用链见既有检索结果。',
      context: { question: '请说明 PriceFormatter 的调用链和调用点。', callerDiscovery: { conflict: () => undefined } },
    }),
  },
  {
    id: 'positive-missing-question-compat',
    category: 'positive',
    description: '缺省 question 的旧调用路径兼容',
    expectedOk: true,
    execute: () => ({ registry: new ObservationRegistry(), text: '判定：信息查询\n实现如下。' }),
  },
  {
    id: 'positive-read-and-search-cited',
    category: 'positive',
    description: '读取页与搜索命中同时存在且引用读取页',
    expectedOk: true,
    execute: () => {
      const registry = new ObservationRegistry();
      const readId = readPage(registry, 'src/PriceFormatter.ts');
      const searchId = searchHit(registry, 'src/PriceFormatter.ts');
      return {
        registry,
        text: `判定：信息查询\nPriceFormatter 的实现见 ${readId}；检索定位见 ${searchId}。`,
        context: { question: '请说明 PriceFormatter 的实现逻辑。' },
      };
    },
  },
  {
    id: 'negative-missing-read-citation',
    category: 'negative',
    description: '单端实现问题有读取页但零引用',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry();
      readPage(registry, 'src/PriceFormatter.ts');
      return { registry, text: '判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。', context: { question: '请说明 formatPrice 的实现逻辑。' } };
    },
  },
  {
    id: 'negative-search-only-citation',
    category: 'negative',
    description: '只引用 search_project_text 命中不能替代读取页',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry();
      readPage(registry, 'src/PriceFormatter.ts');
      const searchId = searchHit(registry, 'src/PriceFormatter.ts');
      return { registry, text: `判定：信息查询\nPriceFormatter 的实现见搜索 ${searchId}。`, context: { question: '请说明 PriceFormatter 的实现逻辑。' } };
    },
  },
  {
    id: 'negative-unrelated-read-page',
    category: 'negative',
    description: '提及目标文件却只引用同范围无关文件读取页',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry();
      readPage(registry, 'src/PriceFormatter.ts');
      const unrelated = readPage(registry, 'src/UnrelatedHelper.ts');
      return { registry, text: `判定：信息查询\nPriceFormatter 的实现见 ${unrelated}。`, context: { question: '请说明 PriceFormatter 的实现逻辑。' } };
    },
  },
  {
    id: 'negative-multi-file-missing-citation',
    category: 'negative',
    description: '两个已读文件被提及但只引用一个读取页',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry();
      const readA = readPage(registry, 'src/LocalCache.ts');
      readPage(registry, 'src/AppCacheUtil.ts');
      return {
        registry,
        text: `判定：信息查询\nLocalCache.put 调用 AppCacheUtil.put，前者见 ${readA}。`,
        context: { question: '请说明 LocalCache.put 如何调用 AppCacheUtil.put 的实现和调用链。' },
      };
    },
  },
  {
    id: 'negative-fenced-code-citation',
    category: 'negative',
    description: '读取页编号只出现在 fenced code 中不算引用',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry();
      const readId = readPage(registry, 'src/PriceFormatter.ts');
      return {
        registry,
        text: `判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。\n\`\`\`\n${readId}\n\`\`\``,
        context: { question: '请说明 formatPrice 的实现逻辑。' },
      };
    },
  },
  {
    id: 'negative-scope-mismatch-read',
    category: 'negative',
    description: '范围不匹配的读取页不算有效读取页',
    expectedOk: false,
    execute: () => {
      const registry = new ObservationRegistry({ sourceContext: { repository_id: 'repo-a', resolved_commit: 'commit-a' } });
      const readId = readPage(registry, 'src/PriceFormatter.ts');
      return {
        registry,
        text: `判定：信息查询\nPriceFormatter 的实现见 ${readId}。`,
        context: {
          question: '请说明 PriceFormatter 的实现逻辑。',
          scope: { platform: 'harmony', source_repositories: [{ repository_id: 'repo-b', resolved_commit: 'commit-b' }] },
        },
      };
    },
  },
  {
    id: 'known-limitation-lexical-business-question',
    category: 'known_limitation',
    description: '含“实现/代码”的业务性普通问题在无读取页时被词法规则保守拦截（已知限制）',
    expectedOk: false,
    execute: () => ({
      registry: new ObservationRegistry(),
      text: '判定：信息查询\n会员权益体系按等级和有效期配置展示。',
      context: { question: '请用业务语言概括会员权益体系是如何实现的，不要读取代码或仓库文件。' },
    }),
  },
];

async function main() {
  const replayRows: Array<Record<string, unknown>> = [];
  for (const arm of ARMS) {
    for (const task of TASKS) {
      for (let repeat = 1; repeat <= 10; repeat += 1) {
        const run = JSON.parse(await readFile(join(EXPANDED, arm, `${task}__r${repeat}.json`), 'utf8')) as RawRun;
        const registry = ObservationRegistry.restore(run.evidence_state);
        const repositories = (run.source_bindings?.source_repositories ?? []).map(repo => ({
          repository_id: repo.repository_id, resolved_commit: repo.resolved_commit,
        }));
        const check = validateFinalAnswer(run.text, registry, {
          question: run.original_prompt,
          scope: { platform: PLATFORM[run.language], source_repositories: repositories },
        });
        const key = `${arm}/${task}/r${repeat}`;
        replayRows.push({
          key,
          expected_evidence_failure: EXPECTED_REJECTIONS.includes(key),
          validator_ok: check.ok,
          feedback: check.ok ? null : check.feedback,
          matched: (EXPECTED_REJECTIONS.includes(key)) === !check.ok,
        });
      }
    }
  }
  const actualRejections = replayRows.filter(row => row.validator_ok === false).map(row => row.key);
  const replayMatched = replayRows.every(row => row.matched === true);

  const syntheticRows: Array<Record<string, unknown>> = [];
  for (const item of synthetic) {
    const { text, registry, context } = item.execute();
    const check = validateFinalAnswer(text, registry, (context ?? {}) as never);
    syntheticRows.push({
      id: item.id,
      category: item.category,
      description: item.description,
      expected_ok: item.expectedOk,
      actual_ok: check.ok,
      code: check.ok ? null : check.code ?? null,
      feedback: check.ok ? null : check.feedback,
      matched: check.ok === item.expectedOk,
    });
  }
  const syntheticMatched = syntheticRows.every(row => row.matched === true);
  const result = {
    schema_version: 1,
    experiment_id: 'evidence-discipline-observation-2026-12-21',
    kind: 'regression_baseline',
    expanded_60: {
      source_experiment: 'trace-entry-card-expanded-2026-12-21',
      total: replayRows.length,
      expected_rejections: EXPECTED_REJECTIONS,
      actual_rejections: actualRejections,
      accepted: replayRows.filter(row => row.validator_ok === true).length,
      matched_expectation: replayMatched,
      rows: replayRows,
    },
    synthetic: {
      total: syntheticRows.length,
      positive: syntheticRows.filter(row => row.category === 'positive').length,
      negative: syntheticRows.filter(row => row.category === 'negative').length,
      known_limitation: syntheticRows.filter(row => row.category === 'known_limitation').length,
      matched_expectation: syntheticMatched,
      rows: syntheticRows,
    },
  };
  await writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    replay: { total: replayRows.length, rejected: actualRejections, matched: replayMatched },
    synthetic: { total: syntheticRows.length, matched: syntheticMatched },
  }));
  if (!replayMatched || !syntheticMatched) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
