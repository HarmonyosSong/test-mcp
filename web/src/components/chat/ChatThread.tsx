import { Select } from '@arco-design/web-react';
import {
  AlertTriangle,
  Check,
  Copy,
  FlaskConical,
  Hash,
  LoaderCircle,
  MessageSquare,
  Wrench,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatProgress } from '../../hooks/useChatSessions';
import { api } from '../../api';
import { estimateCost, formatCost, formatDate, formatTokens } from '../../format';
import type {
  ChatConversation,
  ChatMessage,
  ModelStatus,
} from '../../types';
import { PenguinHarnessPanel } from './AiTracePanel';
import { AgentDiagnosticStatus } from './AgentDiagnosticStatus';
import { PixelOrb } from '../PixelOrb';
import { MagneticButton } from '../MagneticButton';
import { ChatComposer } from './ChatComposer';
import { MarkdownContent } from './MarkdownContent';
import { ReportCard } from './ReportCard';
import { shouldRevealDiagnosticResult } from './resultReveal';
import { ToolStepList } from './ToolStepList';
import { CaseEditDialog } from '../../eval-lab/CaseEditDialog';
import { captureLogFixtures, createCase, fetchDatasets } from '../../eval-lab/api';
import {
  caseFormToEvalCase,
  extractFirstUserQuestion,
  extractTraceFromAiEntries,
  isSavableFinalMessage,
  parseFinalVerdict,
  suggestCaseId,
  traceNoteForExtractError,
  type CaseForm,
} from '../../eval-lab/utils';

interface ChatThreadProps {
  conversation: ChatConversation;
  sending: boolean;
  composerDisabled: boolean;
  modelStatus: ModelStatus;
  contextWindows: Record<string, number>;
  modelPrices: Record<string, { input: number; output: number }>;
  onSend: (content: string) => void;
  onStop: () => void;
  onModelChange: (spec: string) => void;
  progress: ChatProgress | null;
  /** 服务端协查后台等待中：提示结果稍后自动同步，避免误以为已查完。 */
  followupPending: boolean;
}

/** 从模型名解析上下文窗口的兜底：如 k3-256k → 256k，k3-1m → 1M。 */
function inferContextWindow(modelName: string): number | undefined {
  const match = modelName.toLowerCase().match(/(?:^|[^0-9])(\d+)\s*(k|m)(?:[^0-9]|$)/);
  if (!match) return undefined;
  const value = Number(match[1]);
  return match[2] === 'm' ? value * 1_048_576 : value * 1_024;
}

/** 用户消息气泡:支持拖选复制,也提供一键复制按钮(深色气泡上选区不明显)。 */
function UserMessage({ message }: { message: ChatMessage }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copyContent = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
    } catch {
      // 剪贴板 API 不可用(非安全上下文)时退化为选中原文,由用户手动复制
      const selection = window.getSelection();
      const range = document.createRange();
      const node = document.getElementById(`user-bubble-${message.id}`);
      if (selection && node) {
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="chat-message chat-message-user">
      <div className="chat-bubble-wrap">
        <div className="chat-bubble" id={`user-bubble-${message.id}`}>
          {message.content}
        </div>
        <MagneticButton
          type="button"
          className="chat-copy-button"
          onClick={copyContent}
          title={copied ? '已复制' : '复制'}
          aria-label={copied ? '已复制' : '复制这条消息'}
        >
          <span className="copy-icon-swap" key={copied ? 'copied' : 'copy'}>
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </span>
        </MagneticButton>
      </div>
      <time className="chat-message-time">{formatDate(message.created_at)}</time>
    </div>
  );
}

/** 会话 ID 徽章：常显便于排查定位，点击复制（发给研发/AI 协助分析时直接引用）。 */
function ConversationIdChip({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      // 剪贴板不可用时静默——文本本身可选中手动复制。
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      type="button"
      className="chat-conv-id"
      onClick={copy}
      title={copied ? '已复制' : '复制会话 ID（排查问题时发给协助分析的人）'}
      aria-label={`复制会话 ID ${id}`}
    >
      {copied ? <Check size={12} /> : <Hash size={12} />}
      <span>{id}</span>
    </button>
  );
}

/** 与 runtime isFaultFinalAnswer 同口径：含「判定：已定位|可能定位|证据不足|工具异常」锚点且非（初步），不限行首。 */
const FINAL_VERDICT_PATTERN = /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常)(?!\s*[（(]\s*初步)/;

function isArchivableMessage(message: ChatMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.status === 'completed' &&
    FINAL_VERDICT_PATTERN.test(message.content)
  );
}

/** 「存为评测题」空表单（与 EvalLabPage EMPTY_FORM 同构；utils 未导出该常量，本地定义）。 */
const EMPTY_CASE_FORM: CaseForm = {
  id: '',
  question: '',
  platform: '',
  version: '',
  platforms_text: '',
  verdict: '',
  root_cause: '',
  key_facts_text: '',
  trace_text: '',
  evidence_valid_until: '',
};

type FeedbackVerdict = 'correct' | 'vague' | 'failed';

const VERDICT_OPTIONS: Array<{ verdict: FeedbackVerdict; label: string }> = [
  { verdict: 'correct', label: '分析正确' },
  { verdict: 'vague', label: '分析模糊' },
  { verdict: 'failed', label: '分析失败' },
];

function verdictLabel(verdict: FeedbackVerdict): string {
  return VERDICT_OPTIONS.find((option) => option.verdict === verdict)?.label ?? verdict;
}

/** 归档评价条：对故障终稿提交/改评 正确/模糊/失败；重复评价以最新覆盖。 */
function ArchiveFeedbackBar({
  conversationId,
  message,
}: {
  conversationId: string;
  message: ChatMessage;
}) {
  const [feedback, setFeedback] = useState(message.analysis_feedback ?? null);
  const [pending, setPending] = useState<FeedbackVerdict | null>(null);
  const [failedSubmit, setFailedSubmit] = useState(false);

  // 服务端刷新（如知音楼侧评价）后同步最新归档状态。
  useEffect(() => {
    setFeedback(message.analysis_feedback ?? null);
  }, [message.analysis_feedback]);

  const submit = async (verdict: FeedbackVerdict) => {
    if (pending) return;
    setPending(verdict);
    setFailedSubmit(false);
    try {
      const result = await api.submitMessageFeedback(conversationId, message.id, verdict);
      setFeedback(
        result.feedback ?? { verdict, by_work_code: null, by_name: null, at: new Date().toISOString() },
      );
    } catch {
      setFailedSubmit(true);
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="archive-feedback" aria-label="问题归档评价">
      <span className="archive-feedback-label">问题归档</span>
      {VERDICT_OPTIONS.map((option) => (
        <button
          key={option.verdict}
          type="button"
          className={`archive-feedback-button archive-feedback-${option.verdict}${
            feedback?.verdict === option.verdict ? ' selected' : ''
          }`}
          disabled={pending !== null}
          onClick={() => void submit(option.verdict)}
        >
          {pending === option.verdict && <LoaderCircle className="spin" size={11} />}
          {option.label}
        </button>
      ))}
      {feedback && (
        <span className="archive-feedback-meta">
          已归档：{verdictLabel(feedback.verdict)}
          {feedback.by_name || feedback.by_work_code
            ? ` · ${feedback.by_name || feedback.by_work_code}`
            : ''}
        </span>
      )}
      {failedSubmit && <span className="archive-feedback-error">提交失败，请重试</span>}
    </div>
  );
}

function AssistantMessage({
  message,
  live,
  cost,
  conversationId,
  showFeedback,
  onSaveAsCase,
}: {
  message: ChatMessage;
  /**
   * 本条回复是否视为仍在流式推进。streaming 即为 live（僵尸 streaming 已由服务端
   * 启动修复转 failed，库里的 streaming 必是本进程活跃轮次，与是否最后一条无关）；
   * 本页发送中的占位消息同样 live。failed 一律中断。
   */
  live: boolean;
  /** 本轮花费估算文本；无价格数据时为 null */
  cost: string | null;
  conversationId: string;
  /** 是否展示归档评价条（最近一条可归档终稿，或历史上已归档的消息） */
  showFeedback: boolean;
  /** 「存为评测题」回调；可见性独立于归档条（五词锚点，含信息查询） */
  onSaveAsCase?: (message: ChatMessage) => void;
}) {
  const streaming = message.status === 'streaming';
  const interrupted = message.status === 'failed' || (streaming && !live);
  const previousStatus = useRef(message.status);
  const [revealResult, setRevealResult] = useState(false);

  useEffect(() => {
    const completedLive = shouldRevealDiagnosticResult(previousStatus.current, message.status);
    previousStatus.current = message.status;
    if (!completedLive) return;
    setRevealResult(true);
    const timeout = window.setTimeout(() => setRevealResult(false), 1100);
    return () => window.clearTimeout(timeout);
  }, [message.status]);

  return (
    <div className={`chat-message chat-message-assistant chat-message-${message.status}`}>
      {message.steps.length > 0 && (
        <div className="chat-steps" aria-label="工具调用步骤">
          <ToolStepList steps={message.steps} />
        </div>
      )}
      {message.content && (
        <div className={`chat-bubble${revealResult && !message.report ? ' chat-answer-reveal' : ''}`}>
          <MarkdownContent content={message.content} />
        </div>
      )}
      {message.report && <ReportCard report={message.report} reveal={revealResult} />}
      {streaming && live && !message.content && (
        <div className="chat-bubble chat-thinking">正在思考…</div>
      )}
      {streaming && live && message.content && (
        <span className="chat-cursor" aria-hidden="true" />
      )}
      {interrupted && (
        <div className="chat-error-note" role="alert">
          <AlertTriangle size={13} />
          <span>{message.error || '回复中断'}</span>
        </div>
      )}
      {(showFeedback || (onSaveAsCase && isSavableFinalMessage(message))) && (
        <div className="archive-feedback-row">
          {showFeedback && <ArchiveFeedbackBar conversationId={conversationId} message={message} />}
          {onSaveAsCase && isSavableFinalMessage(message) && (
            <button
              type="button"
              className="archive-feedback-button save-eval-case"
              title="把本次会话存为回归评测题（预填 gold/trace，确认后写回题库）"
              onClick={() => onSaveAsCase(message)}
            >
              <FlaskConical size={11} />
              存为评测题
            </button>
          )}
        </div>
      )}
      <time className="chat-message-time">
        {formatDate(message.created_at)}
        {message.steps.length > 0 && (
          <span className="chat-message-usage" title="本轮工具调用次数">
            <Wrench size={11} />
            {message.steps.length} 次工具
          </span>
        )}
        {message.input_tokens != null && (
          <span className="chat-message-usage" title="本轮 token 用量（输入 / 输出）与花费估算">
            ↑{formatTokens(message.input_tokens)}
            {message.output_tokens != null && ` ↓${formatTokens(message.output_tokens)}`}
            {cost && ` ≈ ${cost}`}
          </span>
        )}
      </time>
    </div>
  );
}

export function ChatThread({
  conversation,
  sending,
  composerDisabled,
  modelStatus,
  contextWindows,
  modelPrices,
  onSend,
  onStop,
  onModelChange,
  progress,
  followupPending,
}: ChatThreadProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [showTrace, setShowTrace] = useState(false);
  // 「存为评测题」：弹层状态（form/目标文件/保存中/错误）+ transient 提示横幅。
  const [saveCase, setSaveCase] = useState<{
    form: CaseForm;
    file: string;
    files: string[];
    saving: boolean;
    error: string | null;
    /** trace 自动提取状态注记：渲染在弹层内（横幅在遮罩下且 8s 过期，编辑期间不可达）。 */
    traceNote: string | null;
  } | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!savedNotice) return;
    const timeout = window.setTimeout(() => setSavedNotice(null), 8000);
    return () => window.clearTimeout(timeout);
  }, [savedNotice]);

  /** 点「存为评测题」：同步预填立即开弹层；文件列表与 trace 异步补全（失败不阻塞）。 */
  const openSaveCase = (message: ChatMessage) => {
    const form: CaseForm = {
      ...EMPTY_CASE_FORM,
      id: suggestCaseId(conversation.id),
      question: extractFirstUserQuestion(conversation.messages),
      root_cause: message.content,
      verdict: parseFinalVerdict(message.content) ?? '',
      platform: conversation.platform ?? '',
      version: conversation.version ?? '',
    };
    setSaveCase({ form, file: 'seed.yaml', files: ['seed.yaml'], saving: false, error: null, traceNote: 'trace 加载中…' });
    void fetchDatasets()
      .then(({ datasets }) => {
        const files = datasets.map((item) => item.file);
        if (files.length === 0) return;
        setSaveCase((prev) => (prev ? { ...prev, files, file: files.includes(prev.file) ? prev.file : files[0]! } : prev));
      })
      .catch(() => undefined);
    void (async () => {
      // 会话守卫：异步结果只落在同一条终稿的弹层上（防快速切换串弹层）。
      const sameSession = (prev: { form: CaseForm }) => prev.form.root_cause === message.content;
      try {
        const summaries = (await api.listAiTraces(conversation.id)).filter((summary) => summary.entry_type !== 'event');
        const details = await Promise.all(
          summaries.map((summary) => api.getAiTrace(conversation.id, summary.trace_id)),
        );
        const lines = extractTraceFromAiEntries(
          summaries.map((summary, index) => ({ summary, detail: details[index]! })),
        );
        setSaveCase((prev) => (prev && sameSession(prev)
          ? {
              ...prev,
              // 仅当 trace 仍是初始空值时回填，防覆盖用户已编辑内容。
              form: prev.form.trace_text === '' ? { ...prev.form, trace_text: lines.join('\n') } : prev.form,
              traceNote: `已预填 ${lines.length} 步链路`,
            }
          : prev));
      } catch (error) {
        // 零成功步骤与拉取失败分开提示（前者导出上传同样为空）；注记进弹层，不走横幅。
        const note = traceNoteForExtractError(error);
        setSaveCase((prev) => (prev && sameSession(prev) ? { ...prev, traceNote: note } : prev));
      }
    })();
  };

  const submitSaveCase = async () => {
    if (!saveCase || saveCase.saving) return;
    setSaveCase({ ...saveCase, saving: true, error: null });
    try {
      const payload = caseFormToEvalCase(saveCase.form);
      const file = saveCase.file;
      await createCase(file, payload);
      setSaveCase(null);
      setSavedNotice(`已存为评测题 ${payload.id}（${file}）`);
      // 保存成功后 fire-and-forget 捕获本会话日志 fixture：失败仅提示，不影响已保存的题目。
      void captureLogFixtures(file, payload.id, conversation.id)
        .then(({ fixtures }) => {
          // dropped 计数与 EvalLabPage 口径一致：超大丢弃可见（spec 风险表），为 0 时不展示。
          setSavedNotice(`已存为评测题 ${payload.id}（${file}）；日志 fixture 已捕获：${fixtures.full_count} full / ${fixtures.truncated_count} truncated${fixtures.dropped_count > 0 ? ` / ${fixtures.dropped_count} dropped` : ''}`);
        })
        .catch((error: unknown) => {
          setSavedNotice(`已存为评测题 ${payload.id}（${file}），但日志 fixture 捕获失败：${error instanceof Error ? error.message : String(error)}`);
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSaveCase((prev) => (prev ? { ...prev, saving: false, error: message } : prev));
    }
  };
  const fetchingModels = useRef(false);
  const messageCount = conversation.messages.length;
  const lastMessage = conversation.messages.at(-1);
  const consultations = conversation.consultations ?? [];
  // 归档评价条挂点：最近一条可归档终稿（与知音楼「回写最近一条」同口径）；历史上已归档的消息也显示状态。
  const lastArchivableId = useMemo(() => {
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
      const message = conversation.messages[index]!;
      if (isArchivableMessage(message)) return message.id;
    }
    return null;
  }, [conversation.messages]);

  const activeModelName = useMemo(() => {
    const override = conversation.model_override;
    if (override) return override.split(':').pop() || override;
    return modelStatus.model_name || '';
  }, [conversation.model_override, modelStatus.model_name]);

  const contextUsage = useMemo(() => {
    const assistants = [...conversation.messages].reverse();
    // 优先窗口水位快照（本轮最后一次模型请求的实报输入）；旧消息无此字段时回退轮累计输入。
    const snapshot = assistants.find(
      (message) => message.role === 'assistant' && message.context_tokens != null,
    );
    const legacy = snapshot
      ? null
      : assistants.find((message) => message.role === 'assistant' && message.input_tokens != null);
    const tokens = snapshot?.context_tokens ?? legacy?.input_tokens ?? null;
    if (!tokens) return null;
    const window =
      (activeModelName ? contextWindows[activeModelName] : undefined) ??
      (activeModelName ? inferContextWindow(activeModelName) : undefined);
    // 缓存命中率：与水位同次请求的命中占比（仅快照口径有数据）。
    const cacheRead = snapshot?.context_cache_read_tokens ?? null;
    const hitRate =
      snapshot && cacheRead != null && (snapshot.context_tokens ?? 0) > 0
        ? cacheRead / (snapshot.context_tokens as number)
        : null;
    return { tokens, window, estimated: !snapshot, hitRate };
  }, [conversation.messages, activeModelName, contextWindows]);

  const sessionCost = useMemo(() => {
    const total = conversation.messages
      .filter((message) => message.role === 'assistant' && message.input_tokens != null)
      .reduce(
        (sum, message) =>
          sum +
          (estimateCost(
            message.input_tokens,
            message.output_tokens,
            activeModelName,
            modelPrices,
          ) ?? 0),
        0,
      );
    return total > 0 ? total : null;
  }, [conversation.messages, activeModelName, modelPrices]);

  const loadModels = () => {
    if (!modelStatus.configured || fetchingModels.current) return;
    fetchingModels.current = true;
    void api
      .availableModels()
      .then((models) => setAvailableModels(models))
      .catch(() => {
        // 拉取失败时选择器仅显示当前模型，不影响聊天
      })
      .finally(() => {
        fetchingModels.current = false;
      });
  };

  useEffect(() => {
    loadModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelStatus.configured, modelStatus.provider]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messageCount, lastMessage?.content, lastMessage?.steps.length, consultations.length, progress?.text]);

  const modelOptions = useMemo(() => {
    const options = new Set(availableModels);
    if (modelStatus.model_name) options.add(modelStatus.model_name);
    if (activeModelName) options.add(activeModelName);
    return [...options];
  }, [availableModels, modelStatus.model_name, activeModelName]);

  const toolbarExtra = (
    <>
      {modelStatus.configured && (
        <Select
          className="chat-model-select"
          showSearch
          value={conversation.model_override || ''}
          onChange={(value) => onModelChange(String(value))}
          onFocus={() => {
            // 打开下拉时如果列表为空（首次拉取失败/未完成），自动重试
            if (availableModels.length === 0) loadModels();
          }}
          options={[
            {
              value: '',
              label: `默认 · ${modelStatus.model_name}`,
            },
            ...modelOptions
              .filter((name) => name !== modelStatus.model_name)
              .map((name) => ({ value: name, label: name })),
          ]}
          aria-label="会话模型"
        />
      )}
      {sessionCost != null && (
        <span
          className="chat-context-usage"
          title="本次会话累计花费估算（按当前模型参考价，不含缓存折扣与套餐价）"
        >
          本会话 ≈ {formatCost(sessionCost)}
        </span>
      )}
      {contextUsage && (
        <span
          className="chat-context-usage"
          title={contextUsage.estimated
            ? '上下文水位（历史消息缺少快照字段，回退为轮累计输入，多步轮会偏高）'
            : '上下文水位（本轮最后一次模型请求的实报输入 tokens，含系统提示、工具定义与历史）'}
        >
          上下文水位 {formatTokens(contextUsage.tokens)}
          {contextUsage.window
            ? ` / ${formatTokens(contextUsage.window)}（${Math.min(
                  999,
                  Math.round((contextUsage.tokens / contextUsage.window) * 100),
                )}%）`
            : ''}
          {contextUsage.hitRate != null && (
            <span title="同次请求输入的缓存命中率（命中按 0.1 折计费，但仍占上下文窗口）">
              {' '}· 缓存 {Math.round(contextUsage.hitRate * 100)}%
            </span>
          )}
        </span>
      )}
    </>
  );

  return (
    <section className="chat-thread" aria-label={`会话 ${conversation.title}`}>
      <div className="chat-thread-main">
        <header className="chat-thread-header">
          <h2>{conversation.title}</h2>
          <ConversationIdChip id={conversation.id} />
          {conversation.repository_name && (
            <span className="chat-thread-source">
              {conversation.repository_name} @ {conversation.requested_ref}
            </span>
          )}
          <MagneticButton
            type="button"
            className={`chat-trace-toggle pixel-orb-toggle${showTrace ? ' active' : ''}${progress ? ' thinking' : ''}`}
            onClick={() => setShowTrace((value) => !value)}
            title="打开 PenguinHarness · AI 轨迹观测"
            aria-pressed={showTrace}
          >
            <PixelOrb active={!!progress} size={20} />
            <span>AI 调试</span>
          </MagneticButton>
        </header>

        <AgentDiagnosticStatus
          messages={conversation.messages}
          sending={sending}
          progressText={progress?.text}
          followupPending={followupPending}
        />

        {savedNotice && (
          <div className="eval-lab-notice info save-eval-notice" role="status">
            <span>{savedNotice}</span>
            <button type="button" aria-label="关闭提示" onClick={() => setSavedNotice(null)}>×</button>
          </div>
        )}

        <div className="chat-messages scroll-region">
          {conversation.messages.length === 0 ? (
            <div className="chat-empty-thread">
              <MessageSquare size={26} strokeWidth={1.6} />
              <p>描述你遇到的培优问题，助手会按需检索知识、检查代码并自动协查。</p>
            </div>
          ) : (
            conversation.messages.map((message, index) =>
              message.role === 'user' ? (
                <UserMessage key={message.id} message={message} />
              ) : (
                <AssistantMessage
                key={message.id}
                message={message}
                live={
                  // streaming 即「在跑」：进程启动时已把僵尸 streaming 修复为 failed，
                  // 库里存在的 streaming 必是本进程活跃轮次——不能要求它是最后一条：
                  // 后台协查 settle 会把回执消息追加到末尾，使仍在跑的轮次变成倒数第二条
                  // （知音楼「协查中继续提问」常态），误显「回复中断」。
                  message.status === 'streaming' ||
                  (sending && index === conversation.messages.length - 1)
                }
                conversationId={conversation.id}
                showFeedback={
                  message.id === lastArchivableId || message.analysis_feedback != null
                }
                onSaveAsCase={openSaveCase}
                cost={(() => {
                  const value = estimateCost(
                    message.input_tokens,
                    message.output_tokens,
                    activeModelName,
                    modelPrices,
                  );
                  return value != null && value > 0 ? formatCost(value) : null;
                })()}
              />
            ),
          )
        )}
        <div ref={bottomRef} />
      </div>

      <ChatComposer
        disabled={composerDisabled}
        sending={sending}
        toolbarExtra={toolbarExtra}
        onSend={onSend}
        onStop={onStop}
      />
      </div>

      {showTrace && (
        <PenguinHarnessPanel
          conversationId={conversation.id}
          contextWindow={contextUsage?.window}
          onClose={() => setShowTrace(false)}
        />
      )}

      {saveCase && (
        <CaseEditDialog
          title="存为评测题"
          form={saveCase.form}
          onChange={(form) => setSaveCase((prev) => (prev ? { ...prev, form } : prev))}
          onSave={() => void submitSaveCase()}
          onClose={() => setSaveCase(null)}
          saving={saveCase.saving}
          error={saveCase.error}
          fileSelector={{
            files: saveCase.files,
            value: saveCase.file,
            onChange: (file) => setSaveCase((prev) => (prev ? { ...prev, file } : prev)),
          }}
          onNotice={(text) => setSavedNotice(text)}
          onError={(message) => setSaveCase((prev) => (prev ? { ...prev, error: message } : prev))}
          traceNote={saveCase.traceNote}
        />
      )}
    </section>
  );
}
