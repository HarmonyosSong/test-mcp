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
  assert.equal(groundSourceAnalysis('Pay.ts:7',pages),null);
  assert.equal(groundSourceAnalysis('\x60另一 模块/Pay.ts:7-8\x60',pages),null);
});
