/** Isolated follow-up smoke test. Only the configured model and local repository MCP are used. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityMcp } from '../src/capabilities/mcp.js';
import { loadRuntimeConfig } from '../src/config.js';
import { analyzeFollowupWithSource } from '../src/diagnosis/followup-analysis.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { ModelConfiguration } from '../src/model/configuration.js';

const config = loadRuntimeConfig();
const modelConfiguration = new ModelConfiguration({filePath:config.modelConfigFile});
const capabilities = new CapabilityMcp(config);
const dir = await mkdtemp(join(tmpdir(), 'followup-evidence-'));
const source = [
  'export function buildOrder(course: string | undefined) {',
  "  return { orderInfo: course ?? '' };",
  '}',
  'export function submitEmpty() { return buildOrder(undefined); }',
].join('\n');
const conversation = ConversationRecordSchema.parse({
  id:'fixture-receipt', title:'fixture', workspace_path:dir, repository_id:'fixture',
  resolved_commit:createHash('sha256').update(source).digest('hex'), platform:'android',
});
try {
  await writeFile(join(dir, 'Checkout.ts'), source);
  for (const [expected, text] of [
    [true, '服务端记录该请求 orderInfo 为空串，校验被拒。请确认客户端的构造逻辑。'],
    [false, '未找到对应请求，服务端无法核实。'],
    [false, '服务端机房的内存故障已确认。和客户端参数及调用方式无关。'],
  ] as const) {
    const costs: Array<{inputTokens:number | null; outputTokens:number | null}> = [];
    const skipped: string[] = [];
    const result = await analyzeFollowupWithSource({
      conversation, capabilities, modelConfiguration, onUsage: usage => costs.push(usage), onSkip: reason => skipped.push(reason), question:'测试工程 Checkout.ts 的 submitEmpty() 调用失败。',
      outcome:{state:'completed',text,taskId:null,contextId:null,truncated:false,durationMs:1},
    });
    if (expected) {
      assert.ok(result, skipped.join(' '));
      assert.ok(result.sources?.some(entry => entry.source_context?.path === 'Checkout.ts'
        && entry.source_context.resolved_commit === conversation.resolved_commit && result.text.includes(entry.id)));
      assert.match(result.text,/orderInfo/);
      assert.match(result.text,/空串|空字符串/);
    } else {
      assert.equal(result,null);
      assert.deepEqual(skipped, ['模型判定无需客户端补充分析']);
    }
    assert.equal(costs.length, 1);
    assert.ok(costs[0]?.inputTokens && costs[0]?.outputTokens);
    console.log(JSON.stringify({expected, verified:Boolean(result), costs}));
  }
} finally {
  await capabilities.close();
  await rm(dir,{recursive:true,force:true});
}
