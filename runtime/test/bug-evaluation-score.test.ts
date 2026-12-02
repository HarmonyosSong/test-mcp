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
