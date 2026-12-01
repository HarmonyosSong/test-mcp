import type { ChatMessageStatus } from '../../types';

/** 仅本轮实时流式回复完成时揭幕；历史 completed 消息和失败重试不重播。 */
export function shouldRevealDiagnosticResult(
  previousStatus: ChatMessageStatus,
  nextStatus: ChatMessageStatus,
): boolean {
  return previousStatus === 'streaming' && nextStatus === 'completed';
}
