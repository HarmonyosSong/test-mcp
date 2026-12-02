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
import type { EvalCaseItem, EvalRunRecord, SourceListItem } from './types';
import './styles.css';

function hasEvalReason(reason: string | null | undefined): boolean {
  return Boolean(reason?.trim());
}

type TabKey = 'source' | 'cases';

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

/** 行内嵌入宙斯详情页；若对方禁止 iframe，保留新窗口链接兜底。 */
function ZeusDetailFrame({ url, title }: { url: string; title: string }) {
  return (
    <div className="eval-detail-block">
      <strong>
        宙斯详情
        <a className="eval-bug-link eval-iframe-open" href={url} target="_blank" rel="noreferrer">
          新窗口打开
        </a>
      </strong>
      <iframe
        className="eval-zeus-iframe"
        title={title}
        src={url}
        referrerPolicy="no-referrer-when-downgrade"
      />
      <p className="eval-muted">
        若框内空白或提示拒绝嵌入，请用「新窗口打开」（宙斯页可能限制被 iframe）。
      </p>
    </div>
  );
}

export function EvaluationPage() {
  const [tab, setTab] = useState<TabKey>('cases');
  const [startDate, setStartDate] = useState(() => daysAgoYmd(7));
  const [endDate, setEndDate] = useState(() => todayYmd());
  const [sourceItems, setSourceItems] = useState<SourceListItem[]>([]);
  const [cases, setCases] = useState<EvalCaseItem[]>([]);
  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);
  const [expandedCaseId, setExpandedCaseId] = useState<string | null>(null);
  const [runsByBug, setRunsByBug] = useState<Record<string, EvalRunRecord[]>>({});
  const [loading, setLoading] = useState(false);
  const [busyBugId, setBusyBugId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const loadSource = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchEvalSource(startDate, endDate);
      if (requestId !== requestIdRef.current) return;
      setSourceItems(result.items);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setSourceItems([]);
      setError(cause instanceof Error ? cause.message : '加载源数据失败');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [endDate, startDate]);

  const loadCases = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchEvalCases();
      if (requestId !== requestIdRef.current) return;
      setCases(result.items);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setCases([]);
      setError(cause instanceof Error ? cause.message : '加载评测数据失败');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'source') void loadSource();
    else void loadCases();
  }, [tab, loadSource, loadCases]);

  const importedCount = useMemo(
    () => sourceItems.filter((item) => item.imported).length,
    [sourceItems],
  );

  const handleImport = async (item: SourceListItem) => {
    setBusyBugId(item.bug_id);
    setError(null);
    try {
      await importEvalSource(item.bug_id, item.source_row);
      setSourceItems((prev) =>
        prev.map((row) => (row.bug_id === item.bug_id ? { ...row, imported: true } : row)),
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
      setSourceItems((prev) =>
        prev.map((row) => (row.bug_id === bugId ? { ...row, imported: false } : row)),
      );
      setCases((prev) => prev.filter((row) => row.bug_id !== bugId));
      setRunsByBug((prev) => {
        const next = { ...prev };
        delete next[bugId];
        return next;
      });
      if (expandedCaseId === bugId) setExpandedCaseId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败');
    } finally {
      setBusyBugId(null);
    }
  };

  const toggleCaseRuns = async (bugId: string) => {
    if (expandedCaseId === bugId) {
      setExpandedCaseId(null);
      return;
    }
    setExpandedCaseId(bugId);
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
        setCases((casesPrev) =>
          casesPrev.map((item) =>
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
    setCases((prev) =>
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

  const handleRunEval = async (item: EvalCaseItem) => {
    if (!hasEvalReason(item.reason)) {
      window.alert('无标准答案（reason），不能评测');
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
      const terminal = await subscribeEvalRunEvents(started.run_id, {
        onEvent: (event) => applyRunToUi(item.bug_id, event.run),
      });
      applyRunToUi(item.bug_id, terminal.run);
      if (terminal.type === 'failed') {
        setError(terminal.run.eval_error || '评测失败');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '评测启动失败');
      void loadCases();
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

      <div className="eval-tabs" role="tablist" aria-label="评测分区">
        <button
          type="button"
          role="tab"
          className={tab === 'cases' ? 'eval-tab active' : 'eval-tab'}
          aria-selected={tab === 'cases'}
          onClick={() => setTab('cases')}
        >
          评测数据
        </button>
        <button
          type="button"
          role="tab"
          className={tab === 'source' ? 'eval-tab active' : 'eval-tab'}
          aria-selected={tab === 'source'}
          onClick={() => setTab('source')}
        >
          源数据
        </button>
      </div>

      {tab === 'source' && (
        <div className="eval-toolbar">
          <label className="eval-field">
            开始日期
            <input
              type="date"
              value={startDate}
              onChange={(event) => setStartDate(event.target.value)}
            />
          </label>
          <label className="eval-field">
            结束日期
            <input type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} />
          </label>
          <button type="button" className="primary" disabled={loading} onClick={() => void loadSource()}>
            {loading ? '查询中…' : '查询'}
          </button>
          <p className="eval-note">
            产品固定学而思 APP（129）。当前 {sourceItems.length} 条，已入库 {importedCount} 条。
          </p>
        </div>
      )}

      {tab === 'cases' && (
        <div className="eval-toolbar">
          <button type="button" className="primary" disabled={loading} onClick={() => void loadCases()}>
            {loading ? '刷新中…' : '刷新'}
          </button>
          <p className="eval-note">已入库 {cases.length} 条。评测执行后续接入；可查看多轮记录。</p>
        </div>
      )}

      {error && <p className="eval-note eval-note-error">加载失败：{error}</p>}
      {loading && (
        <p className="eval-note">
          <LoaderCircle className="spin" size={14} /> 加载中…
        </p>
      )}

      {tab === 'source' && !loading && sourceItems.length === 0 && !error && (
        <p className="eval-note">该时间范围内暂无线上问题。</p>
      )}

      {tab === 'source' && sourceItems.length > 0 && (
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
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sourceItems.map((item) => (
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
                    <td>
                      <button
                        type="button"
                        className="eval-tab"
                        style={{ padding: 0 }}
                        onClick={() =>
                          setExpandedSourceId((prev) =>
                            prev === item.bug_id ? null : item.bug_id,
                          )
                        }
                      >
                        {item.title}
                      </button>
                    </td>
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
                      <div className="eval-actions">
                        {!item.imported ? (
                          <button
                            type="button"
                            className="primary"
                            disabled={busyBugId === item.bug_id}
                            onClick={() => void handleImport(item)}
                          >
                            入库
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="danger"
                            disabled={busyBugId === item.bug_id}
                            onClick={() => void handleDelete(item.bug_id)}
                          >
                            删除
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedSourceId((prev) =>
                              prev === item.bug_id ? null : item.bug_id,
                            )
                          }
                        >
                          {expandedSourceId === item.bug_id ? '收起' : '详情'}
                        </button>
                      </div>
                    </td>
                  </tr>
                  {expandedSourceId === item.bug_id && (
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
      )}

      {tab === 'cases' && !loading && cases.length === 0 && !error && (
        <p className="eval-note">暂无已入库评测数据。请先在「源数据」中入库。</p>
      )}

      {tab === 'cases' && cases.length > 0 && (
        <div className="eval-table-wrap">
          <table className="eval-table">
            <thead>
              <tr>
                <th>BugId</th>
                <th>标题</th>
                <th>入库时间</th>
                <th>最近评测</th>
                <th>结果/打分</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {cases.map((item) => (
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
                    <td>{formatOpenedAt(item.imported_at)}</td>
                    <td>{runStatusLabel(item.latest_run?.eval_status)}</td>
                    <td>
                      {item.latest_run?.eval_result || '—'}
                      {item.latest_run?.eval_score != null
                        ? ` / ${item.latest_run.eval_score}`
                        : ''}
                    </td>
                    <td>
                      <div className="eval-actions">
                        <a
                          className="eval-action-link"
                          href={item.zeus_detail_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          问题详情
                        </a>
                        <button
                          type="button"
                          className="primary"
                          disabled={busyBugId === item.bug_id}
                          onClick={() => void handleRunEval(item)}
                        >
                          {busyBugId === item.bug_id ? '评测中…' : '评测'}
                        </button>
                        <button type="button" onClick={() => void toggleCaseRuns(item.bug_id)}>
                          {expandedCaseId === item.bug_id ? '收起记录' : '评测记录'}
                        </button>
                        <button
                          type="button"
                          className="danger"
                          onClick={() => void handleDelete(item.bug_id)}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                  {expandedCaseId === item.bug_id && (
                    <tr className="eval-detail-row">
                      <td colSpan={6}>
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
                                          className="danger"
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
      )}
    </section>
  );
}
