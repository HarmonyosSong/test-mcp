import { AlertTriangle, ClipboardList, LoaderCircle, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  createManualEvalCase,
  deleteEvalRun,
  deleteEvalSource,
  fetchEvalCases,
  fetchEvalRuns,
  fetchEvalSource,
  importEvalSource,
  saveEvalClean,
  startEvalRun,
  subscribeEvalRunEvents,
} from './api';
import type { EvalCaseItem, EvalCaseLatestRun, EvalRunRecord, SourceListItem } from './types';
import './styles.css';

type EvalTab = 'source' | 'cases';
type ExpandKind = 'detail' | 'runs';

type EvaluationPageProps = {
  /** 评测创建会话后回调，用于刷新侧栏聊天列表。 */
  onConversationsChanged?: () => void;
};

function todayYmd(timeZone = 'Asia/Shanghai'): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function daysAgoYmd(days: number, timeZone = 'Asia/Shanghai'): string {
  const now = new Date();
  const shifted = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(shifted);
}

function formatOpenedAt(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

function runStatusLabel(status: string | null | undefined): string {
  if (!status) return '未评测';
  if (status === 'pending') return '待评测';
  if (status === 'running') return '评测中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  return status;
}

/** 与后端 htmlToPlainText 对齐：弹窗首次预填用。 */
function htmlToPlainText(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*p\s*>/gi, '\n')
    .replace(/<\/\s*div\s*>/gi, '\n')
    .replace(/<\/\s*li\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function draftCleanFields(item: EvalCaseItem): { description: string; reason: string } {
  if (item.cleaned_at) {
    return {
      description: item.clean_description ?? '',
      reason: item.clean_reason ?? '',
    };
  }
  return {
    description: htmlToPlainText(item.steps),
    reason: htmlToPlainText(item.reason),
  };
}

function toLatestRun(run: EvalRunRecord): EvalCaseLatestRun {
  return {
    id: run.id,
    run_no: run.run_no,
    eval_status: run.eval_status,
    eval_result: run.eval_result,
    eval_score: run.eval_score,
    finished_at: run.finished_at,
    created_at: run.created_at,
  };
}

function isManualCase(item: EvalCaseItem): boolean {
  return Boolean(item.manual) || item.bug_id.startsWith('manual-');
}

function caseDescription(item: EvalCaseItem): string {
  return (
    item.clean_description?.trim() ||
    htmlToPlainText(item.steps) ||
    '（暂无问题描述）'
  );
}

/** 行内嵌入宙斯问题详情。 */
function ZeusDetailFrame({ url, title }: { url: string; title: string }) {
  return (
    <div className="eval-detail-block">
      <strong>宙斯详情</strong>
      <iframe
        className="eval-zeus-iframe"
        title={title}
        src={url}
        referrerPolicy="no-referrer-when-downgrade"
      />
    </div>
  );
}

/** 手动样本：直接展示问题描述。 */
function ManualDetailFrame({ item }: { item: EvalCaseItem }) {
  return (
    <div className="eval-detail-block">
      <strong>问题描述</strong>
      <pre className="eval-manual-detail">{caseDescription(item)}</pre>
      {item.clean_reason?.trim() || item.reason?.trim() ? (
        <>
          <strong>问题原因</strong>
          <pre className="eval-manual-detail">
            {item.clean_reason?.trim() || htmlToPlainText(item.reason)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

function CaseDetailPanel({ item }: { item: EvalCaseItem }) {
  if (isManualCase(item)) {
    return <ManualDetailFrame item={item} />;
  }
  return <ZeusDetailFrame url={item.zeus_detail_url} title={`宙斯详情 ${item.bug_id}`} />;
}

type SampleDialogProps = {
  item: EvalCaseItem;
  onClose: () => void;
  onSaved: (saved: EvalCaseItem) => void;
};

type ManualEntryDialogProps = {
  onClose: () => void;
  onCreated: (item: EvalCaseItem) => void;
};

/** 手动录入评测样本，保存后自动生成问题 ID。 */
function ManualEntryDialog({ onClose, onCreated }: ManualEntryDialogProps) {
  const [title, setTitle] = useState('');
  const [moduleName, setModuleName] = useState('');
  const [description, setDescription] = useState('');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const created = await createManualEvalCase({
        title,
        module_name: moduleName,
        description,
        reason,
      });
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '手动录入失败');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <section
        className="new-case-dialog eval-clean-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="eval-manual-title"
      >
        <header className="dialog-header">
          <div>
            <span className="eyebrow">MANUAL ENTRY</span>
            <h2 id="eval-manual-title">手动录入</h2>
          </div>
          <button
            className="icon-button light"
            type="button"
            onClick={onClose}
            disabled={pending}
            title="关闭"
            aria-label="关闭手动录入"
          >
            <X size={19} />
          </button>
        </header>

        <form onSubmit={(event) => void submit(event)}>
          <p className="snapshot-note">
            标题、问题描述、问题原因必填。保存后自动生成问题 ID；状态与指派留空，列表显示为 —。
          </p>

          <label className="eval-clean-field">
            <span>标题 *</span>
            <input
              type="text"
              value={title}
              required
              disabled={pending}
              placeholder="问题标题"
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>

          <label className="eval-clean-field">
            <span>模块</span>
            <input
              type="text"
              value={moduleName}
              disabled={pending}
              onChange={(event) => setModuleName(event.target.value)}
            />
          </label>

          <label className="eval-clean-field">
            <span>问题描述 *</span>
            <textarea
              value={description}
              rows={8}
              required
              disabled={pending}
              placeholder="喂给 Agent 的现象与复现步骤"
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <label className="eval-clean-field">
            <span>问题原因 *</span>
            <textarea
              value={reason}
              rows={5}
              required
              disabled={pending}
              placeholder="用于评测结果比对打分"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>

          {error ? (
            <div className="form-error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          ) : null}

          <footer className="dialog-actions">
            <button className="secondary-button" type="button" onClick={onClose} disabled={pending}>
              取消
            </button>
            <button className="primary-button" type="submit" disabled={pending}>
              {pending ? <LoaderCircle className="spin" size={16} /> : null}
              {pending ? '保存中…' : '保存'}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}

/** 把线上问题整理成问题描述 + 问题原因，供评测提问与打分比对。 */
function SampleDialog({ item, onClose, onSaved }: SampleDialogProps) {
  const draft = draftCleanFields(item);
  const [description, setDescription] = useState(draft.description);
  const [reason, setReason] = useState(draft.reason);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const saved = await saveEvalClean(item.bug_id, { description, reason });
      onSaved({
        ...item,
        ...saved,
        latest_run: item.latest_run,
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存样本失败');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <section
        className="new-case-dialog eval-clean-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="eval-sample-title"
      >
        <header className="dialog-header">
          <div>
            <span className="eyebrow">EVAL SAMPLE</span>
            <h2 id="eval-sample-title">编辑样本 · #{item.bug_id}</h2>
          </div>
          <button
            className="icon-button light"
            type="button"
            onClick={onClose}
            disabled={pending}
            title="关闭"
            aria-label="关闭编辑样本"
          >
            <X size={19} />
          </button>
        </header>

        <form onSubmit={(event) => void submit(event)}>
          <p className="snapshot-note">
            {item.cleaned_at
              ? '可继续修改问题描述与问题原因后保存。评测时用描述提问 Agent，用原因比对结果。'
              : '已自动带入宙斯列表中的描述与原因，确认或修改后保存为评测样本。'}
          </p>
          <p className="snapshot-note eval-clean-title-line">标题：{item.title || '—'}</p>

          <label className="eval-clean-field">
            <span>问题描述</span>
            <textarea
              value={description}
              rows={8}
              required
              disabled={pending}
              placeholder="喂给 Agent 的现象与复现步骤"
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <label className="eval-clean-field">
            <span>问题原因</span>
            <textarea
              value={reason}
              rows={5}
              disabled={pending}
              placeholder="可为空；有内容时用于评测结果比对打分"
              onChange={(event) => setReason(event.target.value)}
            />
          </label>

          {error ? (
            <div className="form-error" role="alert">
              <AlertTriangle size={16} />
              <span>{error}</span>
            </div>
          ) : null}

          <footer className="dialog-actions">
            <button className="secondary-button" type="button" onClick={onClose} disabled={pending}>
              取消
            </button>
            <button className="primary-button" type="submit" disabled={pending}>
              {pending ? <LoaderCircle className="spin" size={16} /> : null}
              {pending ? '保存中…' : '保存'}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}

export function EvaluationPage({ onConversationsChanged }: EvaluationPageProps = {}) {
  const [tab, setTab] = useState<EvalTab>('source');
  const [startDate, setStartDate] = useState(() => daysAgoYmd(7));
  const [endDate, setEndDate] = useState(() => todayYmd());
  const [sourceRows, setSourceRows] = useState<SourceListItem[]>([]);
  const [caseRows, setCaseRows] = useState<EvalCaseItem[]>([]);
  const [expandedBugId, setExpandedBugId] = useState<string | null>(null);
  const [expandKind, setExpandKind] = useState<ExpandKind | null>(null);
  const [runsByBug, setRunsByBug] = useState<Record<string, EvalRunRecord[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyBugId, setBusyBugId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sampleItem, setSampleItem] = useState<EvalCaseItem | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const requestIdRef = useRef(0);

  const clearExpand = () => {
    setExpandedBugId(null);
    setExpandKind(null);
  };

  const loadSource = useCallback(async (options?: { clearError?: boolean }) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    if (options?.clearError !== false) setError(null);
    try {
      const source = await fetchEvalSource(startDate, endDate);
      if (requestId !== requestIdRef.current) return;
      setSourceRows(source.items);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setSourceRows([]);
      setError(cause instanceof Error ? cause.message : '加载线上问题失败');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [endDate, startDate]);

  const loadCases = useCallback(async (options?: { clearError?: boolean }) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    if (options?.clearError !== false) setError(null);
    try {
      const cases = await fetchEvalCases();
      if (requestId !== requestIdRef.current) return;
      setCaseRows(cases.items);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setCaseRows([]);
      setError(cause instanceof Error ? cause.message : '加载评测数据集失败');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'source') {
      void loadSource();
      return;
    }
    void loadCases();
  }, [tab, loadSource, loadCases]);

  const switchTab = (next: EvalTab) => {
    if (next === tab) return;
    setTab(next);
    clearExpand();
    setError(null);
  };

  const toggleExpand = (bugId: string, kind: ExpandKind) => {
    if (expandedBugId === bugId && expandKind === kind) {
      clearExpand();
      return;
    }
    setExpandedBugId(bugId);
    setExpandKind(kind);
  };

  const handleImport = async (item: SourceListItem) => {
    setBusyBugId(item.bug_id);
    setError(null);
    try {
      await importEvalSource(item.bug_id, item.source_row);
      setSourceRows((prev) =>
        prev.map((row) => (row.bug_id === item.bug_id ? { ...row, imported: true } : row)),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '入库失败');
    } finally {
      setBusyBugId(null);
    }
  };

  const handleDeleteCase = async (bugId: string) => {
    setBusyBugId(bugId);
    setError(null);
    try {
      await deleteEvalSource(bugId);
      setCaseRows((prev) => prev.filter((row) => row.bug_id !== bugId));
      setSourceRows((prev) =>
        prev.map((row) => (row.bug_id === bugId ? { ...row, imported: false } : row)),
      );
      setRunsByBug((prev) => {
        const next = { ...prev };
        delete next[bugId];
        return next;
      });
      if (expandedBugId === bugId) clearExpand();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败');
    } finally {
      setBusyBugId(null);
    }
  };

  const toggleCaseRuns = async (bugId: string) => {
    const closing = expandedBugId === bugId && expandKind === 'runs';
    toggleExpand(bugId, 'runs');
    if (closing) return;
    setError(null);
    try {
      const result = await fetchEvalRuns(bugId);
      setRunsByBug((prev) => ({ ...prev, [bugId]: result.items }));
    } catch (cause) {
      setRunsByBug((prev) => ({ ...prev, [bugId]: [] }));
      setError(cause instanceof Error ? cause.message : '加载评测记录失败');
    }
  };

  const handleDeleteRun = async (bugId: string, runId: string) => {
    setBusyBugId(runId);
    setError(null);
    try {
      await deleteEvalRun(runId);
      setRunsByBug((prev) => {
        const nextRuns = (prev[bugId] ?? []).filter((run) => run.id !== runId);
        const latest = nextRuns[0] ?? null;
        setCaseRows((rowsPrev) =>
          rowsPrev.map((item) =>
            item.bug_id !== bugId
              ? item
              : {
                  ...item,
                  latest_run: latest ? toLatestRun(latest) : null,
                },
          ),
        );
        return { ...prev, [bugId]: nextRuns };
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除评测记录失败');
    } finally {
      setBusyBugId(null);
    }
  };

  const applyRunToUi = (bugId: string, run: EvalRunRecord) => {
    setCaseRows((prev) =>
      prev.map((item) =>
        item.bug_id !== bugId
          ? item
          : {
              ...item,
              latest_run: toLatestRun(run),
            },
      ),
    );
    setRunsByBug((prev) => {
      const current = prev[bugId] ?? [];
      const without = current.filter((item) => item.id !== run.id);
      return { ...prev, [bugId]: [run, ...without].sort((a, b) => b.run_no - a.run_no) };
    });
  };

  const handleRunEval = async (item: EvalCaseItem) => {
    setBusyBugId(item.bug_id);
    setError(null);
    try {
      const started = await startEvalRun(item.bug_id);
      applyRunToUi(item.bug_id, {
        id: started.run_id,
        bug_id: item.bug_id,
        run_no: started.run_no,
        conversation_id: started.conversation_id,
        agent_input: started.agent_input ?? null,
        eval_status: started.eval_status,
        eval_result: null,
        eval_score: null,
        eval_summary: null,
        eval_error: null,
        started_at: new Date().toISOString(),
        finished_at: null,
        created_at: new Date().toISOString(),
        created_by: null,
        updated_at: new Date().toISOString(),
      });
      onConversationsChanged?.();
      const terminal = await subscribeEvalRunEvents(started.run_id, {
        onEvent: (event) => applyRunToUi(item.bug_id, event.run),
      });
      applyRunToUi(item.bug_id, terminal.run);
      if (terminal.type === 'failed') {
        setError(terminal.run.eval_error || '评测失败');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '评测启动失败');
      void loadCases({ clearError: false });
    } finally {
      setBusyBugId(null);
    }
  };

  const importedCount = sourceRows.filter((item) => item.imported).length;

  return (
    <section className="eval-page" aria-label="评测">
      <header className="eval-page-header">
        <span className="eval-page-eyebrow">ONLINE BUG EVALUATION</span>
        <h1>
          <ClipboardList size={18} />
          评测
        </h1>
      </header>

      <div className="eval-tabs" role="tablist" aria-label="评测数据分类">
        <button
          type="button"
          role="tab"
          className={`eval-tab${tab === 'source' ? ' active' : ''}`}
          aria-selected={tab === 'source'}
          onClick={() => switchTab('source')}
        >
          线上问题
        </button>
        <button
          type="button"
          role="tab"
          className={`eval-tab${tab === 'cases' ? ' active' : ''}`}
          aria-selected={tab === 'cases'}
          onClick={() => switchTab('cases')}
        >
          评测数据集
        </button>
      </div>

      {tab === 'source' ? (
        <>
          <div className="eval-toolbar">
            <div className="eval-date-range" role="group" aria-label="日期范围">
              <input
                type="date"
                value={startDate}
                aria-label="开始日期"
                onChange={(event) => setStartDate(event.target.value)}
              />
              <span className="eval-date-sep" aria-hidden="true">
                –
              </span>
              <input
                type="date"
                value={endDate}
                aria-label="结束日期"
                onChange={(event) => setEndDate(event.target.value)}
              />
            </div>
            <button type="button" disabled={loading} onClick={() => void loadSource()}>
              查询
            </button>
            {loading ? (
              <span className="eval-note eval-inline-loading" aria-live="polite">
                <LoaderCircle className="spin" size={14} /> 加载中…
              </span>
            ) : null}
          </div>
          <p className="eval-hint">
            产品固定学而思 APP（129）。默认最近 7 天。当前 {sourceRows.length} 条，已入库{' '}
            {importedCount} 条。入库后请到「评测数据集」编辑样本并评测；出库也只能在评测集操作。
          </p>
        </>
      ) : (
        <>
          <div className="eval-toolbar">
            <button type="button" disabled={loading} onClick={() => void loadCases()}>
              刷新
            </button>
            {loading ? (
              <span className="eval-note eval-inline-loading" aria-live="polite">
                <LoaderCircle className="spin" size={14} /> 加载中…
              </span>
            ) : null}
          </div>
          <div className="eval-cases-headline">
            <p className="eval-hint">
              展示已入库样本，共 {caseRows.length} 条。可用「编辑样本」整理问题描述与原因；也支持手动录入。
            </p>
            <button type="button" onClick={() => setManualOpen(true)}>
              手动录入
            </button>
          </div>
        </>
      )}

      {error && <p className="eval-note eval-note-error">{error}</p>}

      {tab === 'source' ? (
        <>
          {!loading && sourceRows.length === 0 && !error && (
            <p className="eval-note">该时间范围内暂无线上问题。</p>
          )}
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>BugId</th>
                  <th>标题</th>
                  <th>模块</th>
                  <th>状态</th>
                  <th>指派</th>
                  <th>创建时间</th>
                  <th>入库</th>
                  <th className="eval-col-actions eval-col-actions-source">操作</th>
                </tr>
              </thead>
              <tbody>
                {sourceRows.map((item) => (
                  <Fragment key={item.bug_id}>
                    <tr>
                      <td>
                        <a
                          className="eval-bug-link"
                          href={item.zeus_detail_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {item.bug_id}
                        </a>
                      </td>
                      <td>{item.title}</td>
                      <td>{item.module_name || '—'}</td>
                      <td>{item.status || '—'}</td>
                      <td>{item.assigned_user || '—'}</td>
                      <td>{formatOpenedAt(item.opened_at)}</td>
                      <td>
                        <span className={`eval-status-pill${item.imported ? ' imported' : ''}`}>
                          {item.imported ? '已入库' : '未入库'}
                        </span>
                      </td>
                      <td className="eval-col-actions eval-col-actions-source">
                        <div className="eval-actions eval-actions-source">
                          <button
                            type="button"
                            className={
                              expandedBugId === item.bug_id && expandKind === 'detail'
                                ? 'active'
                                : undefined
                            }
                            onClick={() => toggleExpand(item.bug_id, 'detail')}
                          >
                            {expandedBugId === item.bug_id && expandKind === 'detail'
                              ? '收起详情'
                              : '问题详情'}
                          </button>
                          {!item.imported ? (
                            <button
                              type="button"
                              disabled={busyBugId === item.bug_id}
                              onClick={() => void handleImport(item)}
                            >
                              入库
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                    {expandedBugId === item.bug_id && expandKind === 'detail' && (
                      <tr className="eval-detail-row">
                        <td colSpan={8}>
                          <div className="eval-detail">
                            <ZeusDetailFrame
                              url={item.zeus_detail_url}
                              title={`宙斯详情 ${item.bug_id}`}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <>
          {!loading && caseRows.length === 0 && !error && (
            <p className="eval-note">暂无已入库数据，请先在「线上问题」中入库。</p>
          )}
          <div className="eval-table-wrap">
            <table className="eval-table">
              <thead>
                <tr>
                  <th>BugId</th>
                  <th>标题</th>
                  <th>模块</th>
                  <th>状态</th>
                  <th>指派</th>
                  <th>操作者</th>
                  <th>入库时间</th>
                  <th className="eval-col-actions eval-col-actions-cases">操作</th>
                </tr>
              </thead>
              <tbody>
                {caseRows.map((item) => (
                    <Fragment key={item.bug_id}>
                      <tr>
                        <td>
                          {isManualCase(item) ? (
                            <button
                              type="button"
                              className={`eval-bug-link eval-bug-link-button${
                                expandedBugId === item.bug_id && expandKind === 'detail'
                                  ? ' active'
                                  : ''
                              }`}
                              onClick={() => toggleExpand(item.bug_id, 'detail')}
                            >
                              {item.bug_id}
                            </button>
                          ) : (
                            <a
                              className="eval-bug-link"
                              href={item.zeus_detail_url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {item.bug_id}
                            </a>
                          )}
                        </td>
                        <td>{item.title}</td>
                        <td>{item.module_name || '—'}</td>
                        <td>{item.status || '—'}</td>
                        <td>{item.assigned_user || '—'}</td>
                        <td>{item.imported_by_name || item.imported_by || '—'}</td>
                        <td>{formatOpenedAt(item.imported_at)}</td>
                        <td className="eval-col-actions eval-col-actions-cases">
                          <div className="eval-actions eval-actions-cases">
                            <button
                              type="button"
                              className={
                                expandedBugId === item.bug_id && expandKind === 'detail'
                                  ? 'active'
                                  : undefined
                              }
                              onClick={() => toggleExpand(item.bug_id, 'detail')}
                            >
                              {expandedBugId === item.bug_id && expandKind === 'detail'
                                ? '收起详情'
                                : '问题详情'}
                            </button>
                            <button type="button" onClick={() => setSampleItem(item)}>
                              编辑样本
                            </button>
                            <button
                              type="button"
                              disabled={busyBugId === item.bug_id}
                              onClick={() => void handleRunEval(item)}
                            >
                              {busyBugId === item.bug_id ? '评测中…' : '发起评测'}
                            </button>
                            <button
                              type="button"
                              className={
                                expandedBugId === item.bug_id && expandKind === 'runs'
                                  ? 'active'
                                  : undefined
                              }
                              onClick={() => void toggleCaseRuns(item.bug_id)}
                            >
                              {expandedBugId === item.bug_id && expandKind === 'runs'
                                ? '收起记录'
                                : '评测记录'}
                            </button>
                            <button
                              type="button"
                              disabled={busyBugId === item.bug_id}
                              onClick={() => void handleDeleteCase(item.bug_id)}
                            >
                              删除
                            </button>
                          </div>
                        </td>
                      </tr>
                      {expandedBugId === item.bug_id && expandKind === 'detail' && (
                        <tr className="eval-detail-row">
                          <td colSpan={8}>
                            <div className="eval-detail">
                              <CaseDetailPanel item={item} />
                            </div>
                          </td>
                        </tr>
                      )}
                      {expandedBugId === item.bug_id && expandKind === 'runs' && (
                        <tr className="eval-detail-row">
                          <td colSpan={8}>
                            <div className="eval-detail">
                              <div className="eval-detail-block">
                                <strong>评测记录（bug {item.bug_id}）</strong>
                                {(runsByBug[item.bug_id] ?? []).length === 0 ? (
                                  <span className="eval-muted">暂无评测记录</span>
                                ) : (
                                  <div className="eval-runs-wrap">
                                    <table className="eval-table eval-runs-table">
                                      <thead>
                                        <tr>
                                          <th>轮次</th>
                                          <th>状态</th>
                                          <th>结果</th>
                                          <th>打分</th>
                                          <th>喂给 Agent</th>
                                          <th>摘要</th>
                                          <th>错误</th>
                                          <th>开始时间</th>
                                          <th>结束时间</th>
                                          <th>创建时间</th>
                                          <th>触发人</th>
                                          <th>操作</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {(runsByBug[item.bug_id] ?? []).map((run) => (
                                          <tr key={run.id}>
                                            <td className="eval-cell-nowrap">#{run.run_no}</td>
                                            <td className="eval-cell-nowrap">
                                              {runStatusLabel(run.eval_status)}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {run.eval_result || '—'}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {run.eval_score ?? '—'}
                                            </td>
                                            <td>
                                              {run.agent_input ? (
                                                <pre className="eval-agent-input">
                                                  {run.agent_input}
                                                </pre>
                                              ) : (
                                                '—'
                                              )}
                                            </td>
                                            <td>
                                              <div className="eval-cell-clip">
                                                {run.eval_summary || '—'}
                                              </div>
                                            </td>
                                            <td>
                                              <div className="eval-cell-clip">
                                                {run.eval_error || '—'}
                                              </div>
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {formatOpenedAt(run.started_at)}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {formatOpenedAt(run.finished_at)}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {formatOpenedAt(run.created_at)}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              {run.created_by || '—'}
                                            </td>
                                            <td className="eval-cell-nowrap">
                                              <button
                                                type="button"
                                                disabled={busyBugId === run.id}
                                                onClick={() =>
                                                  void handleDeleteRun(item.bug_id, run.id)
                                                }
                                              >
                                                删除
                                              </button>
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {sampleItem ? (
        <SampleDialog
          item={sampleItem}
          onClose={() => setSampleItem(null)}
          onSaved={(saved) => {
            setCaseRows((prev) =>
              prev.map((row) =>
                row.bug_id === saved.bug_id
                  ? { ...row, ...saved, latest_run: row.latest_run, manual: row.manual }
                  : row,
              ),
            );
          }}
        />
      ) : null}

      {manualOpen ? (
        <ManualEntryDialog
          onClose={() => setManualOpen(false)}
          onCreated={(created) => {
            setCaseRows((prev) => [{ ...created, latest_run: null, manual: true }, ...prev]);
          }}
        />
      ) : null}
    </section>
  );
}
