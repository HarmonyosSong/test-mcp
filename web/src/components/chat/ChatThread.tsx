import { Select } from '@arco-design/web-react';
import {
  AlertTriangle,
  Check,
  Copy,
  FlaskConical,
  Hash,
  LoaderCircle,
  ScanSearch,
  Wrench,
  X,
  Film,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChatProgress } from '../../hooks/useChatSessions';
import { api } from '../../api';
import { apiPath } from '../../auth/paths';
import { CaseReviewForm } from './CaseReviewForm';
import { estimateCost, formatCost, formatDate, formatTokens } from '../../format';
import type {
  ChatConversation,
  FailureReason,
  ResolutionState,
  ChatImageAttachment,
  ChatMessage,
  ModelStatus,
} from '../../types';
import { PenguinHarnessPanel } from './AiTracePanel';
import { InvestigationView, RoundHeading } from './InvestigationView';
import { EvidenceCodeDrawer } from './EvidenceCodeDrawer';
import { scopeText, resolutionLabels, reasonLabels, reviewDetails } from './investigation';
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
  questionForAnswer,
  extractTraceFromAiEntries,
  isSavableFinalMessage,
  parseFinalVerdict,
  suggestCaseId,
  traceNoteForExtractError,
  type CaseForm,
} from '../../eval-lab/utils';

interface ChatThreadProps {
  reviewAnswer?: string;
  conversation: ChatConversation;
  sending: boolean;
  composerDisabled: boolean;
  draft: string;
  onDraftChange: (text: string) => void;
  modelStatus: ModelStatus;
  contextWindows: Record<string, number>;
  modelPrices: Record<string, { input: number; output: number }>;
  onSend: (content: string, attachmentIds?: string[]) => void;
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

/** 用户消息气泡:支持图片网格与视频关键帧组展示、翻页大图预览与文本复制。 */
function UserMessage({ message }: { message: ChatMessage }) {
  const [copied, setCopied] = useState(false);
  const [preview, setPreview] = useState<{ list: ChatImageAttachment[]; index: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  useEffect(() => {
    if (!preview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreview(null);
      if (event.key === 'ArrowLeft') {
        setPreview((prev) => (prev && prev.list.length > 1 ? { ...prev, index: (prev.index - 1 + prev.list.length) % prev.list.length } : prev));
      }
      if (event.key === 'ArrowRight') {
        setPreview((prev) => (prev && prev.list.length > 1 ? { ...prev, index: (prev.index + 1) % prev.list.length } : prev));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  const attachments = message.attachments ?? [];
  const plainImages = attachments.filter((att) => att.kind !== 'video_frame' || !att.video);
  const videoFrames = attachments
    .filter((att) => att.kind === 'video_frame' && att.video)
    .sort((a, b) => (a.video!.timestamp_ms - b.video!.timestamp_ms) || (a.video!.index - b.video!.index));
  const videoMeta = videoFrames[0]?.video;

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

  const currentPreview = preview?.list[preview.index];

  return (
    <div className="chat-message chat-message-user">
      <div className="chat-bubble-wrap">
        {plainImages.length ? (
          <div className="chat-attachment-grid">
            {plainImages.map((att, idx) => (
              <button
                type="button"
                key={att.id}
                className="chat-attachment-thumb"
                onClick={() => setPreview({ list: plainImages, index: idx })}
                title={`${att.filename}（${att.width}×${att.height}，点击放大）`}
              >
                <img src={apiPath(att.url)} alt={att.filename} loading="lazy" />
              </button>
            ))}
          </div>
        ) : null}
        {videoMeta && videoFrames.length ? (
          <div className="chat-video-card">
            <div className="chat-video-card-head">
              <Film size={14} />
              <strong title={videoMeta.filename}>{videoMeta.filename}</strong>
              <span>{(videoMeta.duration_ms / 1000).toFixed(1)}s · {videoFrames.length} 帧关键画面</span>
            </div>
            <div className="chat-video-strip">
              {videoFrames.map((att, idx) => (
                <button
                  type="button"
                  key={att.id}
                  className="chat-video-frame-thumb"
                  onClick={() => setPreview({ list: videoFrames, index: idx })}
                  title={`第 ${idx + 1} 帧 · ${(att.video!.timestamp_ms / 1000).toFixed(1)}s（点击放大，左右方向键切换）`}
                >
                  <img src={apiPath(att.url)} alt={`第 ${idx + 1} 帧`} loading="lazy" />
                  <span className="chat-video-frame-time">{(att.video!.timestamp_ms / 1000).toFixed(1)}s</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {message.content ? (
          <div className="chat-bubble" id={`user-bubble-${message.id}`}>
            {message.content}
          </div>
        ) : null}
        {message.content ? (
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
        ) : null}
      </div>
      <time className="chat-message-time">{formatDate(message.created_at)}</time>
      {preview && currentPreview && createPortal(
        <div className="chat-image-lightbox" role="dialog" aria-modal="true" aria-label={currentPreview.filename} onClick={() => setPreview(null)}>
          <div className="chat-image-lightbox-inner" onClick={(event) => event.stopPropagation()}>
            <div className="chat-image-lightbox-bar">
              <span>
                {currentPreview.video
                  ? `第 ${preview.index + 1}/${preview.list.length} 帧 · 时间点 ${(currentPreview.video.timestamp_ms / 1000).toFixed(1)}s · ${currentPreview.video.filename}`
                  : `${currentPreview.filename}（${currentPreview.width}×${currentPreview.height}）${preview.list.length > 1 ? ` · ${preview.index + 1}/${preview.list.length}` : ''}`}
              </span>
              <button type="button" onClick={() => setPreview(null)} aria-label="关闭大图预览"><X size={16} /> 关闭</button>
            </div>
            <div className="chat-image-lightbox-stage">
              {preview.list.length > 1 && (
                <button
                  type="button"
                  className="chat-lightbox-nav is-prev"
                  onClick={() => setPreview({ ...preview, index: (preview.index - 1 + preview.list.length) % preview.list.length })}
                  aria-label="上一帧"
                >
                  <ChevronLeft size={24} />
                </button>
              )}
              <img src={apiPath(currentPreview.url)} alt={currentPreview.filename} />
              {preview.list.length > 1 && (
                <button
                  type="button"
                  className="chat-lightbox-nav is-next"
                  onClick={() => setPreview({ ...preview, index: (preview.index + 1) % preview.list.length })}
                  aria-label="下一帧"
                >
                  <ChevronRight size={24} />
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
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
    (!message.investigation || message.investigation.validation === 'accepted') &&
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
  evidence_conflicts_text: '',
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
  feedback,
  setFeedback,
}: {
  conversationId: string;
  message: ChatMessage;
  feedback: ChatMessage['analysis_feedback'];
  setFeedback: (value: ChatMessage['analysis_feedback']) => void;
}) {
  const [pending, setPending] = useState<FeedbackVerdict | null>(null);
  const [failedSubmit, setFailedSubmit] = useState(false);
  const [editing, setEditing] = useState(false);
  const [cause, setCause] = useState('');
  const [resolution, setResolution] = useState('');
  const [state, setState] = useState<ResolutionState>('unknown');
  const [reason, setReason] = useState<FailureReason>('unknown');

  const submit = async (verdict: FeedbackVerdict, saveNotes = false) => {
    if (pending) return;
    setPending(verdict);
    setFailedSubmit(false);
    try {
      const result = await api.submitMessageFeedback(conversationId, message.id, verdict,
        saveNotes ? {
          actual_cause: cause, resolution, resolution_state: state,
          failure_reason: verdict === 'correct' ? undefined : reason,
        } : undefined);
      if (saveNotes) setEditing(false);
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
          disabled={pending !== null || editing}
          onClick={() => void submit(option.verdict)}
        >
          {pending === option.verdict && <LoaderCircle className="spin" size={11} />}
          {option.label}
        </button>
      ))}
      {feedback && (
        <span className="archive-feedback-meta">
          已归档 · {verdictLabel(feedback.verdict)}
          {feedback.resolution_state && ' · ' + resolutionLabels[feedback.resolution_state]}
          {feedback.by_name || feedback.by_work_code
            ? ` · ${feedback.by_name || feedback.by_work_code}`
            : ''}
        </span>
      )}
      {feedback && !editing && <button type="button" className="archive-feedback-button"
        disabled={!!pending} onClick={() => {
          setState(feedback.resolution_state ?? 'unknown');
          setReason(feedback.failure_reason ?? 'unknown');
          setCause(feedback.actual_cause ?? '');
          setResolution(feedback.resolution ?? '');
          setEditing(true);
        }}>{feedback.actual_cause || feedback.resolution || feedback.resolution_state || feedback.failure_reason ? '查看处理记录' : '补充处理结果'}</button>}
      {feedback && editing && <form className="feedback-details" onSubmit={event => {
        event.preventDefault();
        void submit(feedback.verdict, true);
      }}>
        <div className="feedback-selects">
          <label>解决状态<select value={state} onChange={event => setState(event.target.value as ResolutionState)}>
            {Object.entries(resolutionLabels).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
          </select></label>
          {feedback.verdict !== 'correct' && <label>分析偏差<select value={reason}
            onChange={event => setReason(event.target.value as FailureReason)}>
            {Object.entries(reasonLabels).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
          </select></label>}
        </div>
        <label>实际根因<textarea maxLength={1000} value={cause} onChange={event => setCause(event.target.value)}
          placeholder="填写已核实的原因，暂未确认可留空" /></label>
        <label>处理结果<textarea maxLength={1000} value={resolution} onChange={event => setResolution(event.target.value)}
          placeholder="采取了什么措施，问题是否已解决" /></label>
        <button className="archive-feedback-button" type="submit" disabled={!!pending}>保存记录</button>
        <button className="archive-feedback-button" type="button" disabled={!!pending} onClick={() => setEditing(false)}>取消</button>
      </form>}
      {failedSubmit && <span className="archive-feedback-error">提交失败，请重试</span>}
    </div>
  );
}

function AssistantMessage({
  reviewTarget,
  message,
  question,
  live,
  cost,
  conversationId,
  showFeedback,
  onSaveAsCase,
  onOpenEvidenceCode,
}: {
  reviewTarget: boolean;
  message: ChatMessage;
  question?: string;
  /**
   * 本条回复是否视为仍在流式推进。streaming 即为 live（僵尸 streaming 已由服务端
   * 启动修复转 failed，库里的 streaming 必是本进程活跃轮次，与是否最后一条无关）；
   * 本页发送中的占位消息同样 live。failed 一律中断。
   */
  live: boolean;
  /** 本轮花费估算文本；无价格数据时为 null */
  cost: string | null;
  conversationId: string;
  /** 是否展示归档评价条（按本轮消息独立归档） */
  showFeedback: boolean;
  /** 「存为评测题」回调；可见性独立于归档条（五词锚点，含信息查询） */
  onSaveAsCase?: (message: ChatMessage) => void;
  /** 打开指定源码证据的只读代码原文抽屉 */
  onOpenEvidenceCode: (evId: string) => void;
}) {
  const info = reviewDetails(message);
  const [feedback, setFeedback] = useState(message.analysis_feedback);
  useEffect(() => setFeedback(message.analysis_feedback), [message.analysis_feedback]);
  const streaming = message.status === 'streaming';
  const interrupted = message.status === 'failed' || (streaming && !live);
  const previousStatus = useRef(message.status);
  const sourcesRef = useRef<HTMLDetailsElement>(null);
  function reveal(id: string) {
    const sources = sourcesRef.current;
    if (!sources) return;
    const row = [...sources.querySelectorAll<HTMLElement>('[data-evidence]')].find(item => item.dataset.evidence === id);
    if (!row) return;
    sources.open = true;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest' });
  }
  function handleEvidenceClick(id: string) {
    const entry = info?.evidence.find((item) => item.id === id);
    if (entry && !id.startsWith('ev-user-') && (entry.kind === 'source' || entry.source === 'mcp:read_project_file' || entry.source === 'mcp:search_project_text')) {
      onOpenEvidenceCode(id);
      return;
    }
    reveal(id);
  }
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
    <div id={reviewTarget ? 'review-answer' : undefined} tabIndex={reviewTarget ? -1 : undefined}
      className={`chat-message chat-message-assistant chat-message-${message.status}`}>
      <RoundHeading message={{ ...message, analysis_feedback: feedback }} conversationId={conversationId} question={question} />
      {message.content && (
        <div className={`chat-bubble${revealResult && !message.report ? ' chat-answer-reveal' : ''}`}>
          <MarkdownContent evidence={info?.evidence} onEvidence={handleEvidenceClick}
            content={message.investigation && !streaming
              ? message.content.replace(/^判定\s*[:：]\s*(?:已定位|可能定位|证据不足|工具异常|信息查询)[ \t]*\r?\n+/, '')
              : message.content} />
        </div>
      )}
      {message.report && <ReportCard report={message.report} reveal={revealResult} onInspectEvidence={handleEvidenceClick} />}
      {info && <InvestigationView info={info} sourcesRef={sourcesRef} reveal={reveal} onInspectEvidence={handleEvidenceClick} />}
      {message.steps.length > 0 && (
        <details className="round-tools">
          <summary><Wrench size={14} /> 排查过程 <span>{message.steps.length} 次调用</span></summary>
          <div className="chat-steps" aria-label="工具调用步骤">
            <ToolStepList steps={message.steps} conversationId={conversationId} onInspectEvidence={onOpenEvidenceCode} />
          </div>
        </details>
      )}
      {streaming && live && !message.content && !message.steps.length && (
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
          {showFeedback && <ArchiveFeedbackBar conversationId={conversationId} message={message} feedback={feedback} setFeedback={setFeedback} />}
          {showFeedback && !message.followup_evidence && isArchivableMessage(message) &&
            <CaseReviewForm key={JSON.stringify([conversationId, message.id])} conversationId={conversationId}
              message={message} suggestedCause={feedback?.actual_cause} />}
          {onSaveAsCase && isSavableFinalMessage(message) && (
            <button
              type="button"
              className="archive-feedback-button save-eval-case"
              title="把本次会话存为回归评测题（预填 gold/trace，确认后写回题库）"
              onClick={() => onSaveAsCase({ ...message, analysis_feedback: feedback })}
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
  reviewAnswer,
  conversation,
  sending,
  composerDisabled,
  draft,
  onDraftChange,
  modelStatus,
  contextWindows,
  modelPrices,
  onSend,
  onStop,
  onModelChange,
  progress,
  followupPending,
}: ChatThreadProps) {
  const following = useRef(true);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [showTrace, setShowTrace] = useState(false);
  const [evidenceDrawerId, setEvidenceDrawerId] = useState<string | null>(null);
  useEffect(() => {
    setEvidenceDrawerId(null);
  }, [conversation.id]);
  // 「存为评测题」：弹层状态（form/目标文件/保存中/错误）+ transient 提示横幅。
  const [saveCase, setSaveCase] = useState<{
    messageId: string;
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
      id: suggestCaseId(conversation.id) + "-" + message.id.slice(-8),
      question: questionForAnswer(conversation.messages, message.id, (message.followup_evidence ?? message.investigation)?.question_id),
      root_cause: message.analysis_feedback?.actual_cause?.trim()
        || (message.analysis_feedback?.verdict === 'correct' ? message.content : '（待人工补）'),
      verdict: message.analysis_feedback?.verdict === 'correct' ? parseFinalVerdict(message.content) ?? '' : '',
      platform: ((message.followup_evidence ?? message.investigation)?.scope ?? conversation).platform ?? '',
      version: ((message.followup_evidence ?? message.investigation)?.scope ?? conversation).version ?? '',
    };
    setSaveCase({ messageId: message.id, form, file: 'seed.yaml', files: ['seed.yaml'], saving: false, error: null, traceNote: 'trace 加载中…' });
    void fetchDatasets()
      .then(({ datasets }) => {
        const files = datasets.map((item) => item.file);
        if (files.length === 0) return;
        setSaveCase((prev) => (prev ? { ...prev, files, file: files.includes(prev.file) ? prev.file : files[0]! } : prev));
      })
      .catch(() => undefined);
    void (async () => {
      // 会话守卫：异步结果只落在同一条终稿的弹层上（防快速切换串弹层）。
      const sameSession = (prev: { messageId: string }) => prev.messageId === message.id;
      try {
        const summaries = (await api.listAiTraces(conversation.id)).filter((summary) => summary.entry_type !== 'event' && summary.message_id === message.id);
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
      void captureLogFixtures(file, payload.id, conversation.id, saveCase.messageId)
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
    if (following.current) bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messageCount, lastMessage?.content, lastMessage?.steps.length, consultations.length, progress?.text]);

  useEffect(() => {
    if (!reviewAnswer) return;
    const target = document.getElementById('review-answer');
    if (!target) return;
    following.current = false;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  }, [reviewAnswer]);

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
          disabled={sending || composerDisabled}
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
          <h2 title={conversation.title}>{conversation.title}</h2>
          <ConversationIdChip id={conversation.id} />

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
          scope={scopeText([...conversation.messages].reverse().find(m => m.investigation)?.investigation?.scope ?? conversation)}
          source={[conversation.repository_name, conversation.requested_ref, conversation.resolved_commit?.slice(0, 8)].filter(Boolean).join(' · ')}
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

        <div className="chat-messages scroll-region" onScroll={({ currentTarget: box }) => {
          following.current = box.scrollHeight - box.clientHeight - box.scrollTop < 60;
        }}>
          {conversation.messages.length === 0 ? (
            <div className="chat-empty-thread">
              <ScanSearch size={38} strokeWidth={1.5} />
              <h2>遇到了什么问题？</h2>
              <p>先描述现象，知道多少就写多少。助手会按需查日志、核对版本源码或发起协查。</p>
              {!draft && <button type="button" onClick={() => onDraftChange('问题现象　\n发生时间　\n平台和版本　\n已尝试的操作　')}>插入排查模板</button>}
            </div>
          ) : (
            conversation.messages.map((message, index) =>
              message.role === 'user' ? (
                <UserMessage key={message.id} message={message} />
              ) : (
                <AssistantMessage
                reviewTarget={message.id === reviewAnswer}
                key={message.id}
                message={message}
                question={questionForAnswer(conversation.messages, message.id,
                  (message.followup_evidence ?? message.investigation)?.question_id)}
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
                  isArchivableMessage(message) || message.analysis_feedback != null
                }
                onSaveAsCase={message.investigation && message.investigation.validation !== 'accepted' ? undefined : openSaveCase}
                onOpenEvidenceCode={setEvidenceDrawerId}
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
        value={draft}
        onChange={onDraftChange}
        sending={sending}
        toolbarExtra={toolbarExtra}
        onSend={(content, attachmentIds) => { following.current = true; onSend(content, attachmentIds); }}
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

      {evidenceDrawerId && (
        <EvidenceCodeDrawer
          conversationId={conversation.id}
          evidenceId={evidenceDrawerId}
          onClose={() => setEvidenceDrawerId(null)}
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
