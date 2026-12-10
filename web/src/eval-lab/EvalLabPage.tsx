import { FlaskConical, LoaderCircle, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  cancelRun,
  captureLogFixtures,
  createCase,
  deleteCase,
  EvalApiError,
  fetchBadcases,
  fetchCases,
  fetchDatasets,
  fetchFixtureSummary,
  fetchRun,
  fetchRuns,
  startRun,
  syncPull,
  updateCase,
} from './api';
import { api } from '../api';
import type {
  BadcaseItem,
  CaseAggregate,
  DatasetFileSummary,
  EvalCaseItem,
  EvalRunDetail,
  EvalRunRecord,
  FixtureSummary,
  RunAggregate,
  RunAttempt,
  SkippedCase,
} from './types';
import { ATTEMPT_CATEGORY_LABEL, attemptCategoryLabel, attemptWhy, caseFormToEvalCase, extractTraceFromAiEntries, formatElapsed, formatPercent, summarizeAttemptCategories, suggestBadcaseId, type CaseForm } from './utils';
import { CaseEditDialog } from './CaseEditDialog';
import './styles.css';

/** 评测实验室：评测集管理（写回 YAML）+ 触发评测 + 结果查看。 */

const EMPTY_FORM: CaseForm = {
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

function caseToForm(item: EvalCaseItem): CaseForm {
  return {
    id: item.id,
    question: item.question,
    platform: item.expected_scope?.platform ?? '',
    version: item.expected_scope?.version ?? '',
    platforms_text: item.expected_scope?.platforms?.join(' ') ?? '',
    verdict: item.gold.verdict ?? '',
    root_cause: item.gold.root_cause,
    key_facts_text: item.gold.key_facts.join('\n'),
    trace_text: (item.gold.trace ?? []).join('\n'),
    evidence_valid_until: item.evidence_valid_until ?? '',
  };
}

const STATUS_LABEL: Record<EvalRunRecord['status'], string> = {
  running: '进行中',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '被中断',
};

export function EvalLabPage() {
  // ---- 评测集 ----
  const [datasets, setDatasets] = useState<DatasetFileSummary[]>([]);
  const [selectedFile, setSelectedFile] = useState('');
  const [cases, setCases] = useState<EvalCaseItem[]>([]);
  const [skipped, setSkipped] = useState<SkippedCase[]>([]);
  // 当前文件题目列表的 ETag（spec §6.1 乐观锁）：更新/删除带 If-Match，409 即他人已改。
  const [casesEtag, setCasesEtag] = useState<string | null>(null);
  // editing.sourceConversationId：badcase 导入草稿携带源会话 id，保存成功后据此自动捕获日志 fixture。
  const [editing, setEditing] = useState<{ form: CaseForm; originalId: string | null; sourceConversationId?: string } | null>(null);
  const [badcases, setBadcases] = useState<BadcaseItem[] | null>(null);
  // 逐题 fixture 摘要（徽标）：键为 `${file}/${id}`，跨文件切换不串数据；null = 未捕获。
  const [fixtureSummaries, setFixtureSummaries] = useState<Record<string, FixtureSummary | null>>({});
  // ---- 触发 ----
  const [runScope, setRunScope] = useState<'all' | 'file'>('all');
  const [runCaseId, setRunCaseId] = useState('');
  const [runRepeat, setRunRepeat] = useState(10);
  // ---- 结果 ----
  const [runs, setRuns] = useState<EvalRunRecord[]>([]);
  const [activeRun, setActiveRun] = useState<{ run: EvalRunDetail; aggregate: RunAggregate | null; attempts: RunAttempt[] | null } | null>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const showError = useCallback((error: unknown) => {
    setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
  }, []);

  const loadDatasets = useCallback(async () => {
    try {
      const { datasets: list } = await fetchDatasets();
      setDatasets(list);
      setSelectedFile((current) => current || list[0]?.file || '');
    } catch (error) {
      showError(error);
    }
  }, [showError]);

  // 逐题拉 fixture 摘要（题量小，逐题 GET 可接受）：单题失败按未捕获兜底，不阻塞列表渲染。
  const loadFixtureSummaries = useCallback(async (file: string, items: EvalCaseItem[]) => {
    const entries = await Promise.all(items.map(async (item) => {
      try {
        const { fixtures } = await fetchFixtureSummary(file, item.id);
        return [`${file}/${item.id}`, fixtures] as const;
      } catch {
        return [`${file}/${item.id}`, null] as const;
      }
    }));
    setFixtureSummaries((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
  }, []);

  const loadCases = useCallback(async (file: string) => {
    if (!file) return;
    try {
      const result = await fetchCases(file);
      setCases(result.cases);
      setSkipped(result.skipped);
      setCasesEtag(result.etag);
      void loadFixtureSummaries(file, result.cases);
    } catch (error) {
      showError(error);
    }
  }, [showError, loadFixtureSummaries]);

  // 乐观锁冲突（If-Match 过期 → 409）：提示 + 刷新题目列表（取新 ETag）；
  // 编辑弹层保留用户编辑，由用户基于最新列表重新保存。返回是否已按冲突处理。
  const handleConflict = useCallback((error: unknown): boolean => {
    if (!(error instanceof EvalApiError) || error.status !== 409) return false;
    setNotice({ kind: 'error', text: '题目已被他人修改，请重新加载' });
    void loadCases(selectedFile);
    return true;
  }, [loadCases, selectedFile]);

  const loadRuns = useCallback(async () => {
    try {
      const { runs: list } = await fetchRuns();
      setRuns(list);
      return list;
    } catch (error) {
      showError(error);
      return [];
    }
  }, [showError]);

  useEffect(() => {
    void loadDatasets();
    void loadRuns();
  }, [loadDatasets, loadRuns]);

  useEffect(() => {
    void loadCases(selectedFile);
  }, [loadCases, selectedFile]);

  // 进行中 run 轮询（2s）：状态条 + 日志尾；终态后停轮询并刷新历史。
  const watchRun = useCallback((id: string) => {
    if (pollTimer.current) clearInterval(pollTimer.current);
    const tick = async () => {
      try {
        const detail = await fetchRun(id);
        setActiveRun(detail);
        if (detail.run.status !== 'running') {
          if (pollTimer.current) clearInterval(pollTimer.current);
          pollTimer.current = null;
          void loadRuns();
        }
      } catch {
        // 轮询失败静默：下一拍再试。
      }
    };
    void tick();
    pollTimer.current = setInterval(() => void tick(), 2000);
  }, [loadRuns]);

  useEffect(() => () => {
    if (pollTimer.current) clearInterval(pollTimer.current);
  }, []);

  const running = useMemo(() => runs.find((run) => run.status === 'running') ?? null, [runs]);

  const submitCase = async () => {
    if (!editing) return;
    try {
      const payload = caseFormToEvalCase(editing.form);
      if (editing.originalId) {
        // 更新带 If-Match 乐观锁（ETag 来自最近一次 loadCases）
        await updateCase(selectedFile, editing.originalId, payload, casesEtag ?? undefined);
      } else {
        await createCase(selectedFile, payload);
        // badcase 导入保存成功后 fire-and-forget 捕获源会话日志 fixture：失败仅提示，不阻塞保存。
        if (editing.sourceConversationId) {
          const file = selectedFile;
          const caseId = payload.id;
          void captureLogFixtures(file, caseId, editing.sourceConversationId)
            .then(async ({ fixtures }) => {
              setNotice({
                kind: 'info',
                text: `已保存到题库 YAML；日志 fixture 已捕获：${fixtures.full_count} full / ${fixtures.truncated_count} truncated${fixtures.dropped_count > 0 ? ` / ${fixtures.dropped_count} dropped` : ''}。`,
              });
              // 捕获成功后单题刷新徽标摘要（captured_at 以服务端为准）；刷新失败静默，下次加载列表再取。
              try {
                const { fixtures: summary } = await fetchFixtureSummary(file, caseId);
                setFixtureSummaries((prev) => ({ ...prev, [`${file}/${caseId}`]: summary }));
              } catch {
                // 徽标刷新失败不影响捕获结果提示。
              }
            })
            .catch((error: unknown) => {
              setNotice({ kind: 'error', text: `题目已保存，但日志 fixture 捕获失败：${error instanceof Error ? error.message : String(error)}` });
            });
        }
      }
      setEditing(null);
      setNotice({ kind: 'info', text: '已保存到题库 YAML。' });
      void loadCases(selectedFile);
      void loadDatasets();
    } catch (error) {
      // 更新路径 409 = 乐观锁冲突：弹层保留用户编辑，刷新列表后由用户重新保存；
      // 新建路径 409（id 已存在）等其他错误走原消息展示。
      if (editing.originalId && handleConflict(error)) return;
      showError(error);
    }
  };

  const removeCase = async (id: string) => {
    if (!window.confirm(`确认删除题目 ${id}？（写回 YAML，git 可追溯）`)) return;
    try {
      await deleteCase(selectedFile, id, casesEtag ?? undefined);
      void loadCases(selectedFile);
      void loadDatasets();
    } catch (error) {
      if (handleConflict(error)) return;
      showError(error);
    }
  };

  // 「存为 gold.trace」：该遍成功步骤的工具序列写为题目的 gold.trace。
  // 题目所在文件按 datasets 列表逐文件扫描定位（run 可能是全目录跑出来的）。
  const saveTraceAsGold = async (caseId: string, steps: Array<{ tool: string; ok: boolean }>) => {
    const trace = steps.filter((step) => step.ok).map((step) => step.tool);
    if (trace.length === 0) {
      setNotice({ kind: 'error', text: '该遍没有成功步骤，无可存链路。' });
      return;
    }
    try {
      let located: { file: string; item: EvalCaseItem; etag: string | null } | null = null;
      for (const dataset of datasets) {
        const { cases: fileCases, etag } = await fetchCases(dataset.file);
        const found = fileCases.find((item) => item.id === caseId);
        if (found) {
          located = { file: dataset.file, item: found, etag };
          break;
        }
      }
      if (!located) throw new Error(`题库中找不到题目 ${caseId}（可能已被删除）`);
      const { item, file, etag } = located;
      // 刚 GET 的 ETag 随 PUT 回传（If-Match）：GET→PUT 窗口内他人改题则 409，不盲写覆盖。
      await updateCase(file, item.id, {
        id: item.id,
        question: item.question,
        ...(item.expected_scope ? { expected_scope: item.expected_scope } : {}),
        gold: {
          ...(item.gold.verdict ? { verdict: item.gold.verdict } : {}),
          root_cause: item.gold.root_cause,
          key_facts: item.gold.key_facts,
          trace,
        },
        ...(item.evidence_valid_until ? { evidence_valid_until: item.evidence_valid_until } : {}),
      }, etag ?? undefined);
      setNotice({ kind: 'info', text: `已把该遍链路（${trace.length} 步）存为 ${caseId} 的 gold.trace（${file}）。` });
      if (file === selectedFile) void loadCases(selectedFile);
    } catch (error) {
      showError(error);
    }
  };

  // 「从线上同步」：单副本拉取——远端覆盖本地同名题库文件，本地独有保留；确认弹窗防误覆盖本地未上传的编辑。
  const syncFromRemote = async () => {
    if (!window.confirm('以线上为准覆盖本地同名题库文件（本地独有文件保留不删）。确认同步？')) return;
    try {
      const result = await syncPull();
      const total = result.files.reduce((sum, item) => sum + item.case_count, 0);
      setNotice({ kind: 'info', text: `已从线上同步 ${result.files.length} 个文件 ${total} 道题。` });
      void loadDatasets();
      void loadCases(selectedFile);
    } catch (error) {
      showError(error);
    }
  };

  // 「导入 badcase」：归档失败/模糊的会话 → 编辑弹层预填草稿（question=用户原话，
  // trace 拉该会话 AI trace 提取——拉取失败不阻塞导入，留空人工补）。
  const openBadcases = async () => {
    try {
      const { badcases: list } = await fetchBadcases();
      setBadcases(list);
    } catch (error) {
      showError(error);
    }
  };

  const importBadcase = async (item: BadcaseItem) => {
    let traceText = '';
    let traceNote = '';
    try {
      const summaries = (await api.listAiTraces(item.conversation_id))
        .filter((summary) => summary.entry_type !== 'event');
      const details = await Promise.all(
        summaries.map((summary) => api.getAiTrace(item.conversation_id, summary.trace_id)),
      );
      traceText = extractTraceFromAiEntries(
        summaries.map((summary, index) => ({ summary, detail: details[index]! })),
      ).join('\n');
    } catch {
      traceNote = '（trace 拉取失败，可之后从 AI 调试面板导出上传）';
    }
    setBadcases(null);
    setEditing({
      form: {
        ...EMPTY_FORM,
        id: suggestBadcaseId(item.conversation_id, item.feedback_at),
        question: item.question,
        root_cause: '（待人工补）',
        trace_text: traceText,
      },
      originalId: null,
      // 携带源会话 id：保存成功后自动捕获该会话的日志 fixture。
      sourceConversationId: item.conversation_id,
    });
    setNotice({ kind: 'info', text: `已载入 badcase 草稿${traceNote}：补齐 gold 根因/关键事实/判定后保存。` });
  };

  const launchRun = async () => {
    try {
      const { run } = await startRun({
        dataset: runScope === 'all' ? 'datasets' : `datasets/${selectedFile}`,
        ...(runCaseId.trim() ? { case_id: runCaseId.trim() } : {}),
        repeat: runRepeat,
      });
      setNotice({ kind: 'info', text: `评测 ${run.id} 已启动。` });
      void loadRuns();
      watchRun(run.id);
    } catch (error) {
      showError(error);
    }
  };

  return (
    <div className="eval-lab">
      <header className="eval-lab-header">
        <FlaskConical size={18} />
        <h1>评测实验室</h1>
        <span className="eval-lab-hint">gold 题库评测：写回 YAML（git 可追溯）· 版本口径 7.106 / HD 5.106</span>
      </header>

      {notice && (
        <div className={`eval-lab-notice ${notice.kind}`} role="status" onClick={() => setNotice(null)}>
          {notice.text}
        </div>
      )}

      <section className="eval-lab-section">
        <h2>评测集</h2>
        <div className="eval-lab-toolbar">
          <select value={selectedFile} onChange={(event) => setSelectedFile(event.target.value)}>
            {datasets.map((item) => (
              <option key={item.file} value={item.file}>
                {item.file}（{item.case_count} 题{item.skipped_count > 0 ? `，${item.skipped_count} 过期` : ''}）
              </option>
            ))}
          </select>
          <button type="button" className="secondary-button" onClick={() => setEditing({ form: { ...EMPTY_FORM }, originalId: null })}>
            <Plus size={14} /> 新增题目
          </button>
          <button type="button" className="secondary-button" onClick={() => void openBadcases()}>
            导入 badcase
          </button>
          <button type="button" className="secondary-button" title="拉取线上单副本覆盖本地同名题库文件" onClick={() => void syncFromRemote()}>
            从线上同步
          </button>
        </div>
        <table className="eval-lab-table">
          <thead>
            <tr><th>id</th><th>题干</th><th>gold verdict</th><th>有效期</th><th>fixture</th><th></th></tr>
          </thead>
          <tbody>
            {cases.map((item) => {
              const fixture = fixtureSummaries[`${selectedFile}/${item.id}`];
              return (
              <tr key={item.id}>
                <td className="mono">{item.id}</td>
                <td className="eval-lab-question" title={item.question}>{item.question.slice(0, 60)}{item.question.length > 60 ? '…' : ''}</td>
                <td>{item.gold.verdict ?? '—'}</td>
                <td>{item.evidence_valid_until ?? '—'}</td>
                <td>
                  {fixture ? (
                    <span
                      className="eval-lab-fixture"
                      title={`捕获于 ${new Date(fixture.captured_at).toLocaleString('zh-CN')}${fixture.dropped_count > 0 ? `，${fixture.dropped_count} 条超大丢弃` : ''}`}
                    >
                      {fixture.full_count} full{fixture.truncated_count > 0 ? ` / ${fixture.truncated_count} trunc` : ''}
                    </span>
                  ) : '—'}
                </td>
                <td className="eval-lab-actions">
                  <button type="button" onClick={() => setEditing({ form: caseToForm(item), originalId: item.id })}>编辑</button>
                  <button type="button" onClick={() => void removeCase(item.id)}><Trash2 size={13} /></button>
                </td>
              </tr>
              );
            })}
            {skipped.map((item) => (
              <tr key={item.id} className="eval-lab-skipped" title={item.reason}>
                <td className="mono">{item.id}</td>
                <td colSpan={4}>{item.reason}</td>
                <td></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="eval-lab-section">
        <h2>触发评测</h2>
        <div className="eval-lab-toolbar">
          <label>
            范围
            <select value={runScope} onChange={(event) => setRunScope(event.target.value as 'all' | 'file')}>
              <option value="all">全部题库（datasets/）</option>
              <option value="file">当前文件（{selectedFile || '—'}）</option>
            </select>
          </label>
          <label>
            单题 id（可空）
            <input value={runCaseId} onChange={(event) => setRunCaseId(event.target.value)} placeholder="留空跑整范围" />
          </label>
          <label>
            每题遍数
            <input
              type="number"
              min={1}
              max={50}
              value={runRepeat}
              onChange={(event) => setRunRepeat(Math.max(1, Math.min(50, Number(event.target.value) || 1)))}
            />
          </label>
          {running ? (
            <button type="button" className="secondary-button" onClick={() => void cancelRun(running.id).then(() => loadRuns()).catch(showError)}>
              <Square size={14} /> 取消 {running.id}
            </button>
          ) : (
            <button type="button" className="secondary-button" onClick={() => void launchRun()}>
              <Play size={14} /> 开始评测
            </button>
          )}
        </div>
        {activeRun && activeRun.run.status === 'running' && (
          <div className="eval-lab-progress">
            <LoaderCircle size={14} className="spin" />
            <span className="mono">{activeRun.run.id}</span> 进行中（启动于 {new Date(activeRun.run.started_at).toLocaleString('zh-CN')}）
            <pre className="eval-lab-log">{activeRun.run.log_tail.slice(-20).join('\n')}</pre>
          </div>
        )}
      </section>

      <section className="eval-lab-section">
        <h2>结果</h2>
        <table className="eval-lab-table">
          <thead>
            <tr><th>run</th><th>状态</th><th>范围</th><th>遍数</th><th>开始</th><th></th></tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td className="mono">{run.id}</td>
                <td>{STATUS_LABEL[run.status]}{run.error ? `：${run.error.slice(0, 60)}` : ''}</td>
                <td className="mono">{run.case_id ?? run.dataset}</td>
                <td>{run.repeat}</td>
                <td>{new Date(run.started_at).toLocaleString('zh-CN')}</td>
                <td className="eval-lab-actions">
                  <button type="button" onClick={() => watchRun(run.id)}>详情</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {activeRun && activeRun.run.status !== 'running' && (
          <RunResult
            detail={activeRun.run}
            aggregate={activeRun.aggregate}
            attempts={activeRun.attempts}
            onSaveTrace={(caseId, steps) => void saveTraceAsGold(caseId, steps)}
            onClose={() => setActiveRun(null)}
          />
        )}
      </section>

      {badcases && (
        <div className="eval-lab-dialog-backdrop" onClick={() => setBadcases(null)}>
          <div className="eval-lab-dialog" onClick={(event) => event.stopPropagation()}>
            <h3>导入 badcase（归档为「失败/模糊」的会话，{badcases.length} 条）</h3>
            {badcases.length === 0 ? (
              <p className="eval-lab-hint">没有被归档为失败/模糊的会话。</p>
            ) : (
              <table className="eval-lab-table">
                <thead>
                  <tr><th>反馈</th><th>时间</th><th>用户问题</th><th>反馈人</th><th></th></tr>
                </thead>
                <tbody>
                  {badcases.map((item) => (
                    <tr key={item.conversation_id}>
                      <td>{item.verdict === 'failed' ? '失败' : '模糊'}</td>
                      <td>{new Date(item.feedback_at).toLocaleString('zh-CN')}</td>
                      <td className="eval-lab-question">{item.question.slice(0, 60) || item.title || '（无文本）'}</td>
                      <td>{item.feedback_by ?? '—'}</td>
                      <td className="eval-lab-actions">
                        <button type="button" onClick={() => void importBadcase(item)}>导入</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="eval-lab-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setBadcases(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {editing && (
        <CaseEditDialog
          title={editing.originalId ? `编辑 ${editing.originalId}` : '新增题目'}
          form={editing.form}
          onChange={(form) => setEditing({ ...editing, form })}
          onSave={() => void submitCase()}
          onClose={() => setEditing(null)}
          onNotice={(text) => setNotice({ kind: 'info', text })}
          onError={showError}
        />
      )}
    </div>
  );
}

function RunResult({
  detail,
  aggregate,
  attempts,
  onSaveTrace,
  onClose,
}: {
  detail: EvalRunDetail;
  aggregate: RunAggregate | null;
  attempts: RunAttempt[] | null;
  onSaveTrace: (caseId: string, steps: Array<{ tool: string; ok: boolean }>) => void;
  onClose: () => void;
}) {
  // 逐遍明细按题分组（报告顺序即执行顺序，组内保持）
  const attemptsByCase = new Map<string, RunAttempt[]>();
  for (const attempt of attempts ?? []) {
    const bucket = attemptsByCase.get(attempt.case_id) ?? [];
    bucket.push(attempt);
    attemptsByCase.set(attempt.case_id, bucket);
  }
  return (
    <div className="eval-lab-result">
      <div className="eval-lab-toolbar">
        <strong className="mono">{detail.id}</strong>
        <span>{STATUS_LABEL[detail.status]} · {detail.dataset}{detail.case_id ? ` / ${detail.case_id}` : ''} · ×{detail.repeat}</span>
        <button type="button" onClick={onClose}>收起</button>
      </div>
      {aggregate ? (
        <>
          <p className="eval-lab-metrics">
            成功率 <strong>{formatPercent(aggregate.success_rate)}</strong> ·
            幻觉率 <strong>{formatPercent(aggregate.hallucination_rate)}</strong> ·
            范围归因不符 <strong>{aggregate.scope_mismatch}</strong> ·
            {aggregate.total_cases} 题 × 共 {aggregate.total_runs} 遍 ·
            判定分布 {Object.entries(aggregate.verdict_dist).map(([key, count]) => `${key}×${count}`).join('、') || '—'}
          </p>
          <table className="eval-lab-table">
            <thead>
              <tr><th>题</th><th>遍数</th><th>成功</th><th>幻觉</th><th>判定分布</th><th>平均耗时</th><th>平均 tokens</th></tr>
            </thead>
            <tbody>
              {aggregate.cases.map((item: CaseAggregate) => (
                <tr key={item.case_id}>
                  <td className="mono">{item.case_id}</td>
                  <td>{item.runs}</td>
                  <td>{item.success}</td>
                  <td>{item.hallucination}</td>
                  <td>{Object.entries(item.verdicts).map(([key, count]) => `${key}×${count}`).join('、')}</td>
                  <td>{formatElapsed(item.avg_elapsed_ms)}</td>
                  <td>{item.avg_tokens}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {attemptsByCase.size > 0 && (
            <div className="eval-lab-attempts">
              <h3>逐遍明细</h3>
              {[...attemptsByCase.entries()].map(([caseId, caseAttempts]) => {
                const categorySummary = summarizeAttemptCategories(caseAttempts)
                  .map((item) => `${ATTEMPT_CATEGORY_LABEL[item.category]}×${item.count}`)
                  .join('、');
                return (
                <details key={caseId}>
                  <summary>
                    <span className="mono">{caseId}</span>（{caseAttempts.filter((item) => item.success).length}/{caseAttempts.length} 成功
                    {categorySummary && ` · ${categorySummary}`}）
                  </summary>
                  <table className="eval-lab-table">
                    <thead>
                      <tr><th>#</th><th>结果</th><th>归因详情</th><th>判定</th><th>judge</th><th>耗时</th><th>链路</th><th></th></tr>
                    </thead>
                    <tbody>
                      {caseAttempts.map((attempt, index) => {
                        // 旧版 runtime 的 attempts 缺归因字段：一律走 attemptWhy/attemptCategoryLabel 容错，不得白屏
                        const why = attemptWhy(attempt);
                        const empty = why.rule_failures.length === 0 && !why.judge_error && !why.judge_reason
                          && why.unsupported_claims.length === 0;
                        return (
                        <tr key={index}>
                          <td>{index + 1}</td>
                          <td>
                            <span className={`eval-lab-cat ${attempt.success ? 'success' : 'fail'}`}>
                              {attemptCategoryLabel(attempt)}
                            </span>
                          </td>
                          <td className="eval-lab-why">
                            {why.rule_failures.length > 0 && (
                              <ul>{why.rule_failures.map((failure, index) => <li key={index}>{failure}</li>)}</ul>
                            )}
                            {why.judge_error && <p className="eval-lab-why-error">judge 调用失败：{why.judge_error}</p>}
                            {why.judge_reason && <p>{why.judge_reason}</p>}
                            {why.unsupported_claims.length > 0 && (
                              <ul>
                                {why.unsupported_claims.map((claim, index) => (
                                  <li key={index}>幻觉：{claim.claim}（{claim.why}）</li>
                                ))}
                              </ul>
                            )}
                            {empty && '—'}
                          </td>
                          <td>{attempt.verdict ?? '—'}</td>
                          <td>{attempt.judge_status}</td>
                          <td>{formatElapsed(attempt.elapsed_ms)}</td>
                          <td className="eval-lab-trace">
                            {attempt.steps.map((step) => `${step.tool}${step.ok ? '' : '✗'}`).join(' → ') || '—'}
                          </td>
                          <td>
                            <button type="button" onClick={() => onSaveTrace(caseId, attempt.steps)}>
                              存为 gold.trace
                            </button>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </details>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <p className="eval-lab-hint">无聚合数据（报告缺失或 run 未产出）。</p>
      )}
    </div>
  );
}
