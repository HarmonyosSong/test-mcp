import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRevealDiagnosticResult } from '../src/components/chat/resultReveal.ts';

test('实时回复从 streaming 变为 completed 时揭幕一次', () => {
  assert.equal(shouldRevealDiagnosticResult('streaming', 'completed'), true);
  assert.equal(shouldRevealDiagnosticResult('completed', 'completed'), false);
});

test('历史完成消息、失败和中途状态变化不触发揭幕', () => {
  assert.equal(shouldRevealDiagnosticResult('completed', 'streaming'), false);
  assert.equal(shouldRevealDiagnosticResult('streaming', 'failed'), false);
  assert.equal(shouldRevealDiagnosticResult('failed', 'completed'), false);
});
