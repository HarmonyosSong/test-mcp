import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractVerdictText,
  finalizeEvalScore,
  scoreAgainstReason,
} from '../src/bug-evaluation/score.js';
import { buildEvalUserMessage, htmlToPlainText } from '../src/bug-evaluation/input.js';

test('htmlToPlainText strips tags and keeps readable steps', () => {
  const text = htmlToPlainText('<p>学员编号1</p><br/><div>点击知识树</div>');
  assert.match(text, /学员编号1/);
  assert.match(text, /点击知识树/);
  assert.equal(text.includes('<'), false);
});

test('buildEvalUserMessage excludes reason and solution', () => {
  const message = buildEvalUserMessage({
    bugId: '65618',
    title: '知识树不变绿',
    steps: '<p>复现步骤</p>',
  });
  assert.match(message, /知识树不变绿/);
  assert.match(message, /复现步骤/);
  assert.equal(message.includes('reason'), false);
});

test('extractVerdictText prefers 判定段落', () => {
  const text = extractVerdictText('前文说明\n\n判定：缓存未刷新导致状态不更新\n\n其他');
  assert.match(text, /缓存未刷新/);
});

test('scoreAgainstReason marks high overlap as found', () => {
  const scored = scoreAgainstReason(
    '判定：知识树缓存未刷新，导致状态不变绿',
    '知识树缓存未刷新导致不变绿',
  );
  assert.equal(scored.result, 'found');
  assert.ok((scored.score ?? 0) >= 70);
});

test('scoreAgainstReason marks asking-more as not_found', () => {
  const scored = scoreAgainstReason(
    '判定：请提供客户端版本与完整日志后再排查',
    '知识树缓存未刷新导致不变绿',
  );
  assert.equal(scored.result, 'not_found');
  assert.ok((scored.score ?? 100) <= 40);
});

test('finalizeEvalScore skips compare when reason missing', () => {
  const scored = finalizeEvalScore('判定：版本校验逻辑误判导致上传失败', null);
  assert.equal(scored.result, null);
  assert.equal(scored.score, null);
  assert.match(scored.summary, /未比对/);
});

test('标准判定与原因分段时只比较直接原因，忽略代码块、现象和补充信息', () => {
  const reason = '客户端缓存未刷新导致列表过期';
  const other = '网关限流导致请求失败';
  const report = [
    '判定：已定位', '', '**【给支持老师】请同步客户端**', '', '**【问题原因】**',
    '- 现象：' + other, '', '- **直接原因：**' + reason,
    '```text', '直接原因：' + other, '```', '- 影响范围：全端', '**【补充信息】**', other,
  ].join('\r\n');
  assert.equal(scoreAgainstReason(report, reason).result, 'found');
  assert.equal(scoreAgainstReason(report, other).result, 'wrong');
  assert.ok(!extractVerdictText(report).includes(other));
  assert.equal(scoreAgainstReason('判定：已定位\n\n' + reason, reason).result, 'found');
});

test('明确否定与尚未确认的原因均不能靠字面重合得分', () => {
  const reason = '客户端缓存未刷新';
  for (const claim of ['已排除' + reason, '并非' + reason, reason + '已排除', '不能排除' + reason]) {
    assert.notEqual(scoreAgainstReason('判定：已定位\n\n直接原因：' + claim, reason).result, 'found');
  }
  const actual = '网关限流导致请求失败';
  const text = '判定：已定位\n\n直接原因：不是' + reason + '，而是' + actual;
  assert.equal(scoreAgainstReason(text, actual).result, 'found');
  assert.equal(scoreAgainstReason(text, reason).result, 'wrong');
  assert.equal(scoreAgainstReason('判定：证据不足\n\n直接原因：' + actual, actual).result, 'not_found');
});

test('旧式独立判定标题仍能取正文，极短内容不因刚好相等得分', () => {
  assert.equal(extractVerdictText('背景\n判定\n原始结论'), '原始结论');
  assert.equal(scoreAgainstReason('判定：已定位\n\n直接原因：无', '无').result, 'not_found');
});
