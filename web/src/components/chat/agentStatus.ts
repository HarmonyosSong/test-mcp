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
  const assistant = [...messages].reverse().find((message) => message.role === 'assistant');
  // 评测后台开跑 / 刷新重进：消息仍是 streaming，但本页 sending=false，不能当成中断。
  const inFlight = sending || assistant?.status === 'streaming';

  if (inFlight) {
    if (assistant?.content) {
      return {
        state: 'evidence',
        stage: 3,
        text: '正在汇总代码、日志与工具证据',
      };
    }
    if (assistant?.steps.length) {
      const step = [...assistant.steps].reverse().find((item) => item.status === 'running') ?? assistant.steps.at(-1)!;
      return {
        state: 'tool',
        stage: 2,
        text: `正在调用 ${step.tool} · ${step.summary}`,
      };
    }
    return {
      state: 'thinking',
      stage: 1,
      text: progressText || '正在理解问题并规划排查路径',
    };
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
    return {
      state: 'success',
      stage: 4,
      text: '诊断完成 · 证据与结论已同步',
    };
  }

  return {
    state: 'idle',
    stage: -1,
    text: '待命中 · 描述问题后开始诊断',
  };
}
