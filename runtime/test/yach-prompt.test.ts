import assert from 'node:assert/strict';
import test from 'node:test';

import { YACH_ADAPTIVE_REPLY_INSTRUCTIONS, YACH_FOLLOWUP_SYNTHESIS_APPEND } from '../src/diagnosis/yach-prompt.js';
import { synthesisInstructionsFor } from '../src/diagnosis/followup-analysis.js';

test('知音楼单最终答复规范替代旧双回复与故障模板，综合轮继承同一规范', () => {
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /老师只会收到一份最终答复/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /渠道进度卡反馈/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /先回答关键问题/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不要机械套用故障归属/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /结论强度必须由证据支持/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /候选原因使用候选表达/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不把一个页面的代码差异扩展为用户在另一个页面的实际经历/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不要写稍后自动补充/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /先用一两句话直接给出老师可转述的结论/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /应先调用后台协查补齐/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不要只向老师索取 uid 或抓包而跳过协查/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /服务端回执提供了关键字段的实际值或条件/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不要输出“代码来源”/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /第一行必须单独写一个既有判定锚点/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /不用“判定锚点：”等变体/);
  assert.match(YACH_ADAPTIVE_REPLY_INSTRUCTIONS, /ev-ID/);
  assert.doesNotMatch(
    YACH_ADAPTIVE_REPLY_INSTRUCTIONS,
    /【给支持老师】|【问题原因】|【实现说明】|严格按模板输出|首句直接给出可转述的结论|后台核实的统一状态提示由渠道补充/,
  );
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /输出为本轮唯一最终答复/);
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /不再称为“补充答复”/);
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /不继承初稿里没有证据的判断/);
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /先给结论，再列服务端关键字段实际值/);
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /不输出代码来源/);
  assert.match(YACH_FOLLOWUP_SYNTHESIS_APPEND, /必须.*引用本次完成态回执的 ev-ID/);
  for (const intent of ['explanation', 'lookup', 'incident', 'unknown'] as const) {
    const text = synthesisInstructionsFor(intent);
    assert.match(text, /老师只会收到一份最终答复/);
    assert.match(text, /根据老师当前真正想知道的内容/);
    assert.match(text, /输出为本轮唯一最终答复/);
    assert.doesNotMatch(text, /【给支持老师】|【实现原因】|模板输出，禁止模板外内容|你现在根据已完成的服务端核实结果补充回答原问题/);
  }
});
