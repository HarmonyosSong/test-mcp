import assert from 'node:assert/strict';
import test from 'node:test';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { analyzeFollowupWithSource } from '../src/diagnosis/followup-analysis.js';
import { groundSourceAnalysis } from '../src/diagnosis/followup-evidence.js';

async function replay(answer: string, tool?: 'read_project_file' | 'search_project_text') {
  let calls = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async () => {
      const chunks: any[] = [{ type:'stream-start', warnings:[] }];
      const read = calls++ === 0 && tool;
      if (read) chunks.push(
        {type:'text-start',id:'transition'}, {type:'text-delta',id:'transition',delta:'临时判断 fake/Pay.ts:999'},
        {type:'text-end',id:'transition'},
        {type:'tool-call', toolCallId:'fixture-call', toolName:tool,
          input:JSON.stringify(tool === 'read_project_file' ? {relative_path:'app/Pay.ts'} : {query:'pay'}) });
      else chunks.push({type:'text-start',id:'final'}, {type:'text-delta',id:'final',delta:answer}, {type:'text-end',id:'final'});
      chunks.push({type:'finish', finishReason:read ? 'tool-calls':'stop', usage:{inputTokens:10,outputTokens:4,totalTokens:14}});
      return {stream:new ReadableStream({ start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      } })};
    },
  });
  const conversation = ConversationRecordSchema.parse({id:'fixture',title:'t',workspace_path:'/fixture',
    platform:'android',version:'4.0.0',repository_id:'android',resolved_commit:'abc123'});
  const capabilities = { createRepositorySession:async () => ({
    client:{disconnect:async () => {}}, toolsets:{ repository:{
      read_project_file:{ execute:async () => ({path:'app/Pay.ts',start_line:7,end_line:8,requested_end_line:200,
        content:'7: function pay() {\n8: return null;', truncated:true, next_line:10,skipped_lines:[9]}) },
      search_project_text:{ execute:async () => ({matches:[{path:'app/Pay.ts',line:7,content:'function pay() {'}]}) },
    } },
  }) };
  return analyzeFollowupWithSource({
    conversation, capabilities:capabilities as never, modelConfiguration:{ languageModel:async () => model } as never,
    question:'支付失败',outcome:{state:'completed',text:'服务端确认缺少订单参数。',taskId:null,contextId:null,truncated:false,durationMs:1},
  });
}

test('协查补充分析未读文件、仅有搜索命中、越界或混入假位置均不能转发', async () => {
  assert.equal(await replay('构造点在 app/Pay.ts:7'), null);
  assert.equal(await replay('构造点在 app/Pay.ts:7','search_project_text'), null);
  for (const body of ['没有附上位置', 'app/Pay.ts:9 已跳过', 'app/Pay.ts:7-9 超出交付范围',
    'app/Pay.ts:7-L999 越界', 'app/Pay.ts:7-8 和 app/Pay.ts:999',
    'app/Pay.ts:7 和 fake/Pay.ts:8', 'app/Pay.ts:7 ev-aaaaaaaaaaaaaaaa']) {
    assert.equal(await replay(body,'read_project_file'),null,body);
  }
});

test('协查补充分析保留已读路径和行号，剥离调用工具前的过渡文本', async () => {
  const result = await replay('构造点在 app/Pay.ts:7-8。','read_project_file');
  assert.ok(result);
  assert.match(result.text,/app\/Pay.ts:7-8/);
  assert.doesNotMatch(result.text,/临时判断|fake\/Pay\.ts:999/);
  assert.match(result.text,/ev-[a-f0-9]{16}/);
  assert.equal(result.inputTokens,20);
});

test('行内代码后仍能逐个核对源码引用，带空格的路径须整体匹配', async () => {
  const result = await replay('构造点 app/Pay.ts:7 中 \x60return null\x60，即返回空值；后续在 app/Pay.ts:8。','read_project_file');
  const entry = result?.sources?.[0];
  assert.ok(entry);
  const pages = [{ ...entry, location:'支付 模块/Pay.ts:7' }];
  assert.ok(groundSourceAnalysis('\x60支付 模块/Pay.ts:7-8\x60', pages));
  assert.ok(groundSourceAnalysis('\x60支付 模块/Pay.ts\x60:7-8', pages));
  // 裸文件名仅在“已交付读页中唯一对应一个全路径且行号被覆盖”时接受，并规范化为全路径；带目录的错误路径仍拒绝。
  const shorthand = groundSourceAnalysis('Pay.ts:7', pages);
  assert.ok(shorthand);
  assert.match(shorthand.text, /支付 模块\/Pay\.ts:7/);
  assert.equal(groundSourceAnalysis('Pay.ts:99', pages), null);
  assert.equal(groundSourceAnalysis('Pay.ts:7 和 未读/Pay.ts:7', pages), null);
  assert.equal(groundSourceAnalysis('另一/Pay.ts:7', pages), null);
  assert.equal(groundSourceAnalysis('\x60另一 模块/Pay.ts:7-8\x60', pages), null);

  const otherDirPage = { ...entry, id: 'ev-other', location: '其他模块/Pay.ts:7' };
  assert.equal(groundSourceAnalysis('Pay.ts:7', [...pages, otherDirPage]), null, '两个不同目录同名文件均已读时裸文件名有歧义，拒绝');
});

test('回归 conv-d834031536：纠正主轮根因的补充分析（3 处裸文件名、行号均已交付）不再被 groundSourceAnalysis 误杀', () => {
  const base = {
    kind: 'source', source: 'mcp:read_project_file',
    source_context: { repository_id: 'r', resolved_commit: 'c', path: '' },
  };
  const entries = [
    { ...base, id: 'ev-1111111111111111', location: 'XesOrder/src/main/ets/components/crossReport/view/CrossReportSucceedListItem.ets:80', source_context: { ...base.source_context, path: 'XesOrder/src/main/ets/components/crossReport/view/CrossReportSucceedListItem.ets' }, observation_context: { delivered_end_line: 150 } },
    { ...base, id: 'ev-2222222222222222', location: 'XesOrder/src/main/ets/components/crossReport/viewModel/CrossReportViewModel.ets:70', source_context: { ...base.source_context, path: 'XesOrder/src/main/ets/components/crossReport/viewModel/CrossReportViewModel.ets' }, observation_context: { delivered_end_line: 200 } },
    { ...base, id: 'ev-3333333333333333', location: 'XesOrder/src/main/ets/components/crossReport/CrossReportSucceedListPage.ets:140', source_context: { ...base.source_context, path: 'XesOrder/src/main/ets/components/crossReport/CrossReportSucceedListPage.ets' }, observation_context: { delivered_end_line: 185 } },
  ];
  const answer = [
    '「去结算」按钮的显隐只在 `XesOrder/src/main/ets/components/crossReport/view/CrossReportSucceedListItem.ets:109-115` 一处判定。',
    '字段定义在 `XesOrder/src/main/ets/components/crossReport/viewModel/CrossReportViewModel.ets:106-110`。',
    '另外，`ClassGroupsBean.clone()`（CrossReportViewModel.ets:138-176）没有拷贝 kuabaoType，但 CrossReportSucceedListPage.ets:154-169 只对 MyPreselection clone。',
    '同时客户端目前只在 CrossReportSucceedListItem.ets:117-121 引用 orderCreated 做弹窗文案。',
  ].join('\n');
  const result = groundSourceAnalysis(answer, entries);
  assert.ok(result, '真实纠正分析应通过核对');
  assert.equal(result.sources.length, 3);
  assert.ok(!/[^/]CrossReportViewModel\.ets:/.test(result.text.replace(/XesOrder\/[^\s`]*CrossReportViewModel\.ets:/g, '')), '裸文件名已规范化为全路径');
  assert.match(result.text, /CrossReportSucceedListPage\.ets:154-169/);
  assert.doesNotMatch(result.text, /（CrossReportViewModel\.ets:/, '正文里的裸文件名引用已被改写为全路径');
});

test('groundSourceAnalysis 判废跳过只触发 onSkip，不再把内部校验原因写进面向老师的 onGap', async () => {
  const { analyzeFollowupWithSource } = await import('../src/diagnosis/followup-analysis.js');
  const skips: string[] = [];
  const gaps: string[] = [];
  const conversation = ConversationRecordSchema.parse({ id: 'fixture-skip', title: 't', workspace_path: '/fixture', platform: 'harmony', version: '7.105.0' });
  const result = await analyzeFollowupWithSource({
    conversation,
    capabilities: { createRepositorySession: async () => ({}) } as never,
    modelConfiguration: {} as never,
    question: '去结算按钮不显示',
    outcome: { state: 'completed', text: '服务端结论', taskId: null, contextId: null, truncated: false, durationMs: 1 },
    runRound: async () => ({ text: '', skipped: '客户端补充分析缺少可核对的源码位置或超出长度限制，已保留原回执。', inputTokens: 10, outputTokens: 5 }),
    onSkip: (r) => skips.push(r),
    onGap: (g) => gaps.push(g),
  });
  assert.equal(result, null);
  assert.equal(skips.length, 1);
  assert.deepEqual(gaps, [], '内部校验跳过原因只进 trace，不进用户可见 gaps');
});
