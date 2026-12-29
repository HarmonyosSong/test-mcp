import { useCallback, useEffect, useRef, useState } from 'react';
import { streamChatMessage } from '../agui/client';
import { api } from '../api';
import { hasActiveAssistantStream, hasPendingFollowup } from '../lib/followup';
import { loadSessionState } from '../sessionFlow';
import type {
  ChatConversation,
  ChatConversationSummary,
  ConnectionState,
  CreateConversationInput,
} from '../types';

/** 单 loop 时代的进度提示：只有「进行中」一种状态，编排阶段的 waiting 已退役。 */
export interface ChatProgress {
  text: string;
}

/** 协查中轮询：5s 一次；上限略大于服务端协查等待上限（660s），超时收敛提示避免永久悬置。 */
const FOLLOWUP_POLL_INTERVAL_MS = 5_000;
const FOLLOWUP_POLL_MAX_MS = 12 * 60_000;

/** 后台流式（评测开跑 / 刷新重进）：无本页 SSE 时轮询会话快照，避免误显「回复中断」。 */
const STREAM_POLL_INTERVAL_MS = 3_000;
const STREAM_POLL_MAX_MS = 30 * 60_000;

interface UseChatSessionsOptions {
  connection: ConnectionState;
  onNotice: (notice: { kind: 'info' | 'error'; message: string }) => void;
}

export interface ChatController {
  summaries: ChatConversationSummary[];
  active: ChatConversation | null;
  activeId: string | null;
  sending: boolean;
  loaded: boolean;
  switching: boolean;
  draft: string;
  setDraft: (text: string) => void;
  progress: ChatProgress | null;
  /** 本轮已初步收尾、服务端协查仍在后台等待：提示用户结果稍后自动同步。 */
  followupPending: boolean;
  select: (id: string, answerId?: string) => Promise<boolean>;
  createNew: (input?: CreateConversationInput) => Promise<boolean>;
  refresh: () => Promise<boolean>;
  /** 仅刷新侧栏会话摘要（不重载当前详情）。 */
  refreshList: () => Promise<void>;
  remove: (id: string) => Promise<void>;
  send: (content: string, attachmentIds?: string[]) => Promise<void>;
  stop: () => void;
  setModelOverride: (spec: string) => Promise<void>;
}

export function useChatSessions({
  connection,
  onNotice,
}: UseChatSessionsOptions): ChatController {
  const [summaries, setSummaries] = useState<ChatConversationSummary[]>([]);
  const [active, setActive] = useState<ChatConversation | null>(null);
  // 选中目标只从已加载的详情派生，失败保留原会话。
  const activeId = active?.id ?? null;
  const [switching, setSwitching] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [followupPending, setFollowupPending] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const activeIdRef = useRef<string | null>(null);
  const selection = useRef(0);
  const requests = useRef(new Map<string, { controller: AbortController; latest?: ChatConversation }>());
  const sending = !!activeId && running.has(activeId);

  function updateDraft(id: string, value: string) {
    setDrafts((previous) => {
      const next = { ...previous };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }

  const refreshSummaries = useCallback(async () => {
    try {
      setSummaries(await api.listConversations());
    } catch {
      onNotice({ kind: 'error', message: '会话列表刷新失败，请重试。' });
    }
  }, [onNotice]);

  const show = useCallback((detail: ChatConversation | null) => {
    const visible = detail && (requests.current.get(detail.id)?.latest ?? detail);
    activeIdRef.current = visible?.id ?? null;
    setActive(visible);
    setFollowupPending(visible ? hasPendingFollowup(visible) : false);
    setSwitching(false);
  }, []);

  const load = useCallback(async (): Promise<boolean> => {
    const token = ++selection.current;
    setSwitching(true);
    try {
      const state = await loadSessionState(api, activeIdRef.current);
      if (token !== selection.current) return false;
      setSummaries(state.summaries);
      show(state.active);
      setLoaded(true);
      return true;
    } catch {
      if (token === selection.current) {
        setSwitching(false);
        onNotice({ kind: 'error', message: '会话列表加载失败，请稍后刷新。' });
      }
      return false;
    }
  }, [onNotice, show]);

  useEffect(() => {
    if (connection === 'connected' && !loaded) void load();
  }, [connection, loaded, load]);

  // 恢复后台诊断与协查。串行拉取，清理时作废最后一个在途请求。
  const streamPending = hasActiveAssistantStream(active);
  useEffect(() => {
    if (!activeId || sending || (!streamPending && !followupPending)) return;
    const id = activeId;
    const startedAt = Date.now();
    let stale = false;
    let timer: number;
    const interval = streamPending ? STREAM_POLL_INTERVAL_MS : FOLLOWUP_POLL_INTERVAL_MS;
    const limit = streamPending ? STREAM_POLL_MAX_MS : FOLLOWUP_POLL_MAX_MS;
    const poll = async () => {
      if (Date.now() - startedAt > limit) {
        onNotice({ kind: 'error', message: '自动同步已超时，请刷新会话确认进度。' });
        return;
      }
      try {
        const detail = await api.getConversation(id);
        if (stale || activeIdRef.current !== id || requests.current.has(id)) return;
        setActive(detail);
        setFollowupPending(hasPendingFollowup(detail));
        if (!hasActiveAssistantStream(detail) && !hasPendingFollowup(detail)) {
          void refreshSummaries();
          return;
        }
      } catch {
        // 短暂网络故障等待下个周期。
      }
      if (!stale) timer = window.setTimeout(poll, interval);
    };
    timer = window.setTimeout(poll, interval);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [activeId, sending, streamPending, followupPending, refreshSummaries, onNotice]);

  const select = useCallback(async (id: string, answerId?: string) => {
    const token = ++selection.current;
    setSwitching(true);
    try {
      const detail = await api.getConversation(id);
      if (token !== selection.current) return false;
      const visible = requests.current.get(id)?.latest ?? detail;
      if (answerId && (visible.id !== id || !visible.messages.some(m => m.id === answerId && m.role === 'assistant'))) {
        setSwitching(false);
        onNotice({ kind: 'error', message: '找不到原回答，请刷新统计后重试。' });
        return false;
      }
      show(detail);
      return true;
    } catch {
      if (token !== selection.current) return false;
      setSwitching(false);
      onNotice({ kind: 'error', message: '会话详情加载失败，未切换会话。' });
      return false;
    }
  }, [onNotice, show]);

  const createNew = useCallback(async (input: CreateConversationInput = {}) => {
    const token = ++selection.current;
    setSwitching(true);
    try {
      const created = await api.createConversation(input);
      if (token === selection.current) show(created);
      void refreshSummaries();
      return true;
    } catch (error) {
      if (token === selection.current) setSwitching(false);
      onNotice({ kind: 'error', message: error instanceof Error ? error.message : '创建会话失败' });
      return false;
    }
  }, [onNotice, refreshSummaries, show]);

  const remove = useCallback(async (id: string) => {
    try {
      await api.deleteConversation(id);
      updateDraft(id, '');
      if (activeIdRef.current === id) show(null);
      void refreshSummaries();
    } catch (error) {
      onNotice({ kind: 'error', message: error instanceof Error ? error.message : '删除会话失败' });
    }
  }, [onNotice, refreshSummaries, show]);

  const send = async (content: string, attachmentIds?: string[]) => {
    // 闭包绑定可见详情，按钮和 Enter 共享同步防重锁。
    const id = activeId;
    if (!id || id !== activeIdRef.current || switching || streamPending || requests.current.has(id)) return;
    const controller = new AbortController();
    const current: { controller: AbortController; latest?: ChatConversation } = { controller };
    requests.current.set(id, current);
    setRunning(new Set(requests.current.keys()));
    try {
      await streamChatMessage(id, content, {
        signal: controller.signal,
        attachmentIds,
        onEvent: (event, conversation) => {
          // 上轮结束后 SSE 仍可能补发协查快照。由本轮快照与轮询接管，避免回盖新消息。
          if (requests.current.get(id) !== current) return;
          if (event.type === 'RUN_STARTED' && conversation?.id === id) updateDraft(id, '');
          if (conversation?.id === id) current.latest = conversation;
          if (activeIdRef.current !== id) return;
          if (current.latest) setActive(current.latest);
          if (event.type === 'FOLLOWUP_PENDING') setFollowupPending(true);
          else if (conversation) setFollowupPending(hasPendingFollowup(conversation));
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        onNotice({ kind: 'error', message: error instanceof Error ? error.message : '消息发送失败' });
      }
      try {
        const detail = await api.getConversation(id);
        if (activeIdRef.current === id) {
          setActive(detail);
          setFollowupPending(hasPendingFollowup(detail));
        }
      } catch {
        // 已有 streaming 消息会在本页请求结束后自动转入轮询。
      }
    } finally {
      requests.current.delete(id);
      setRunning(new Set(requests.current.keys()));
      void refreshSummaries();
    }
  };

  function stop() {
    if (activeId) requests.current.get(activeId)?.controller.abort();
  }

  const setModelOverride = async (model_override: string) => {
    const id = activeId;
    if (!id || activeIdRef.current !== id || switching || sending || streamPending) return;
    try {
      const updated = await api.updateConversation(id, { model_override });
      setActive((prev) => prev?.id === id ? { ...prev, model_override: updated.model_override } : prev);
    } catch (error) {
      onNotice({ kind: 'error', message: error instanceof Error ? error.message : '切换模型失败' });
    }
  };

  return {
    summaries,
    active,
    activeId,
    sending,
    loaded,
    switching,
    draft: activeId ? drafts[activeId] ?? '' : '',
    setDraft: (text: string) => { if (activeId) updateDraft(activeId, text); },
    progress: sending ? { text: '正在准备排查' } : null,
    followupPending,
    select,
    createNew,
    refresh: load,
    refreshList: refreshSummaries,
    remove,
    send,
    stop,
    setModelOverride,
  };
}
