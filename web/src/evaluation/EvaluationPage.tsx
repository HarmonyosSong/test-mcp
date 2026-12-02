import { ClipboardList, LoaderCircle } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteEvalRun,
  deleteEvalSource,
  fetchEvalCases,
  fetchEvalRuns,
  fetchEvalSource,
  importEvalSource,
  startEvalRun,
  subscribeEvalRunEvents,
} from './api';
import type { EvalCaseLatestRun, EvalRunRecord, SourceListItem } from './types';
import './styles.css';

type ExpandKind = 'detail' | 'runs';

type UnifiedRow = SourceListItem & {
  latest_run: EvalCaseLatestRun | null;
};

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

export function EvaluationPage({ onConversationsChanged }: EvaluationPageProps = {}) {
  const [startDate, setStartDate] = useState(() => daysAgoYmd(7));
  const [endDate, setEndDate] = useState(() => todayYmd());
  const [rows, setRows] = useState<UnifiedRow[]>([]);
  const [expandedBugId, setExpandedBugId] = useState<string | null>(null);
  const [expandKind, setExpandKind] = useState<ExpandKind | null>(null);
  const [runsByBug, setRunsByBug] = useState<Record<string, EvalRunRecord[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyBugId, setBusyBugId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const loadList = useCallback(async (options?: { clearError?: boolean }) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    if (options?.clearError !== false) setError(null);
    try {
      const [source, cases] = await Promise.all([
        fetchEvalSource(startDate, endDate),
        fetchEvalCases(),
      ]);
      if (requestId !== requestIdRef.current) return;
      const latestByBug = new Map(
        cases.items.map((item) => [item.bug_id, item.latest_run] as const),
      );
      setRows(
        source.items.map((item) => ({
          ...item,
          latest_run: item.imported ? latestByBug.get(item.bug_id) ?? null : null,
        })),
      );
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setRows([]);
      setError(cause instanceof Error ? cause.message : '加载评测列表失败');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [endDate, startDate]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const importedCount = useMemo(
    () => rows.filter((item) => item.imported).length,
    [rows],
  );

  const toggleExpand = (bugId: string, kind: ExpandKind) => {
    if (expandedBugId === bugId && expandKind === kind) {
      setExpandedBugId(null);
      setExpandKind(null);
      return;
    }
    setExpandedBugId(bugId);
    setExpandKind(kind);
  };

  const handleImport = async (item: UnifiedRow) => {
    setBusyBugId(item.bug_id);
    setError(null);
    try {
      await importEvalSource(item.bug_id, item.source_row);
      setRows((prev) =>
        prev.map((row) =>
          row.bug_id === item.bug_id ? { ...row, imported: true, latest_run: null } : row,
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '入库失败');
    } finally {
      setBusyBugId(null);
    }
  };

  const handleDelete = async (bugId: string) => {
    setBusyBugId(bugId);
    setError(null);
    try {
      await deleteEvalSource(bugId);
      setRows((prev) =>
        prev.map((row) =>
          row.bug_id === bugId ? { ...row, imported: false, latest_run: null } : row,
        ),
      );
      setRunsByBug((prev) => {
        const next = { ...prev };
        delete next[bugId];
        return next;
      });
      if (expandedBugId === bugId) {
        setExpandedBugId(null);
        setExpandKind(null);
      }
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
        setRows((rowsPrev) =>
          rowsPrev.map((item) =>
            item.bug_id !== bugId
              ? item
              : {
                  ...item,
                  latest_run: latest
                    ? {
                        id: latest.id,
                        run_no: latest.run_no,
                        eval_status: latest.eval_status,
                        eval_result: latest.eval_result,
                        eval_score: latest.eval_score,
                        finished_at: latest.finished_at,
                        created_at: latest.created_at,
                      }
                    : null,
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
    setRows((prev) =>
      prev.map((item) =>
        item.bug_id !== bugId
          ? item
          : {
              ...item,
              latest_run: {
                id: run.id,
                run_no: run.run_no,
                eval_status: run.eval_status,
                eval_result: run.eval_result,
                eval_score: run.eval_score,
                finished_at: run.finished_at,
                created_at: run.created_at,
              },
            },
      ),
    );
    setRunsByBug((prev) => {
      const current = prev[bugId] ?? [];
      const without = current.filter((item) => item.id !== run.id);
      return { ...prev, [bugId]: [run, ...without].sort((a, b) => b.run_no - a.run_no) };
    });
  };

  const handleRunEval = async (item: UnifiedRow) => {
    if (!item.imported) {
      window.alert('请先入库后再评测');
      return;
    }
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
      void loadList({ clearError: false });
    } finally {
      setBusyBugId(null);
    }
  };

  return (
    <section className="eval-page" aria-label="评测">
      <header className="eval-page-header">
        <span className="eval-page-eyebrow">ONLINE BUG EVALUATION</span>
        <h1>
          <ClipboardList size={18} />
          评测
        </h1>
      </header>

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
        <button type="button" disabled={loading} onClick={() => void loadList()}>
          查询
        </button>
      </div>
      <p className="eval-hint">
        产品固定学而思 APP（129）。默认最近 7 天。当前 {rows.length} 条，已入库 {importedCount}{' '}
        条。须入库后才能评测。
      </p>

      <div className="eval-loading-slot" aria-live="polite">
        {loading ? (
          <span className="eval-note">
            <LoaderCircle className="spin" size={14} /> 加载中…
          </span>
        ) : null}
      </div>
      {error && <p className="eval-note eval-note-error">{error}</p>}
      {!loading && rows.length === 0 && !error && (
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
              <th>最近评测</th>
              <th>结果/打分</th>
              <th className="eval-col-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((item) => (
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
                  <td>
                    {item.imported
                      ? runStatusLabel(item.latest_run?.eval_status)
                      : '—'}
                  </td>
                  <td>
                    {item.imported ? (
                      <>
                        {item.latest_run?.eval_result || '—'}
                        {item.latest_run?.eval_score != null
                          ? ` / ${item.latest_run.eval_score}`
                          : ''}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="eval-col-actions">
                    <div className="eval-actions">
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
                      ) : (
                        <>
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
                            onClick={() => void handleDelete(item.bug_id)}
                          >
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
                  {expandedBugId === item.bug_id && expandKind === 'detail' && (
                    <tr className="eval-detail-row">
                      <td colSpan={10}>
                        <div className="eval-detail">
                          <ZeusDetailFrame
                            url={item.zeus_detail_url}
                            title={`宙斯详情 ${item.bug_id}`}
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                  {expandedBugId === item.bug_id && expandKind === 'runs' && (
                    <tr className="eval-detail-row">
                      <td colSpan={10}>
                        <div className="eval-detail">
                          <div className="eval-detail-block">
                            <strong>评测记录（bug {item.bug_id}）</strong>
                            {(runsByBug[item.bug_id] ?? []).length === 0 ? (
                              <span className="eval-muted">暂无评测记录</span>
                            ) : (
                              <table className="eval-table">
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
                                      <td>#{run.run_no}</td>
                                      <td>{runStatusLabel(run.eval_status)}</td>
                                      <td>{run.eval_result || '—'}</td>
                                      <td>{run.eval_score ?? '—'}</td>
                                      <td>
                                        {run.agent_input ? (
                                          <pre className="eval-agent-input">{run.agent_input}</pre>
                                        ) : (
                                          '—'
                                        )}
                                      </td>
                                      <td>{run.eval_summary || '—'}</td>
                                      <td>{run.eval_error || '—'}</td>
                                      <td>{formatOpenedAt(run.started_at)}</td>
                                      <td>{formatOpenedAt(run.finished_at)}</td>
                                      <td>{formatOpenedAt(run.created_at)}</td>
                                      <td>{run.created_by || '—'}</td>
                                      <td>
                                        <button
                                          type="button"
                                          disabled={busyBugId === run.id}
                                          onClick={() => void handleDeleteRun(item.bug_id, run.id)}
                                        >
                                          删除
                                        </button>
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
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
    </section>
  );
}
