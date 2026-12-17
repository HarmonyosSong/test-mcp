import { outcome } from './investigation.ts';
import type { ChatMessage } from '../../types';

export type AgentVisualState =
  | 'idle'
  | 'thinking'
  | 'tool'
  | 'evidence'
  | 'waiting'
  | 'success'
  | 'error';

export interface AgentVisualModel {
  state: AgentVisualState;
  /** 当前证据链节点；-1 表示尚未开始，4 表示结论节点。 */
  stage: number;
  text: string;
}

interface ResolveAgentStatusInput {
  messages: ChatMessage[];
  sending: boolean;
  progressText?: string;
  followupPending: boolean;
}

/** 只从真实会话状态推导视觉状态，动画本身不伪造排查进度。 */
export function resolveAgentStatus({
  messages,
  sending,
  progressText,
  followupPending,
}: ResolveAgentStatusInput): AgentVisualModel {
  const replies = [...messages].reverse().filter(message => message.role === 'assistant');
  const pending = replies.find(message => message.status === 'streaming');
  const assistant = replies[0];
  if (sending || pending) {
    const step = pending?.steps.find(item => item.status === 'running');
    if (step) return { state: 'tool', stage: 2, text: step.tool === 'record_investigation'
      ? '整理调查进展' : [step.summary, step.tool].filter(Boolean).join(' · ') };
    if (pending?.content) return { state: 'evidence', stage: 3, text: '正在生成回复' };
    return { state: 'thinking', stage: 1,
      text: pending?.steps.length ? '分析检索结果' : progressText || '正在理解问题并规划排查路径' };
  }

  if (followupPending) {
    return {
      state: 'waiting',
      stage: 3,
      text: '服务端协查进行中，结果会自动同步到本会话',
    };
  }

  if (assistant?.status === 'failed') {
    return {
      state: 'error',
      stage: assistant.content ? 3 : assistant.steps.length ? 2 : 1,
      text: assistant.error || '诊断已中断，可以重试',
    };
  }

  if (assistant?.status === 'completed') {
    const text = outcome(assistant);
    if (text === '工具异常' || text === '排查中断') return { state: 'error', stage: 4, text };
    if (text === '证据不足' || text === '结论待核实') return { state: 'waiting', stage: 4, text };
    return { state: 'success', stage: 4, text };
  }

  return {
    state: 'idle',
    stage: -1,
    text: '待命中 · 描述问题后开始诊断',
  };
}
