import { FlaskConical, LoaderCircle, Play, Plus, Square, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  cancelRun,
  captureLogFixtures,
  createCase,
  deleteCase,
  EvalApiError,
  fetchBadcases,
  fetchBadcaseDetail,
  fetchCase,
  fetchCases,
  fetchDatasets,
  fetchFixtureSummary,
  fetchRun,
  fetchRuns,
  fetchReviewQuality,
  importReviewedDrafts,
  startRun,
  syncPull,
  updateCase,
} from './api';
import { reasonLabels } from '../components/chat/investigation';
import type {
  BadcaseItem,
  CaseAggregate,
  DatasetFileSummary,
  DraftSource,
  EvalCaseItem,
  EvalRunDetail,
  EvalRunRecord,
  FixtureSummary,
  ReplayDiagnostics,
  RunAggregate,
  RunAttempt,
  SkippedCase,
} from './types';
import { ATTEMPT_CATEGORY_LABEL, attemptCategoryLabel, attemptWhy, caseFormToEvalCase, matchesDraftSource, formatElapsed, formatLocatedReview, formatPercent, summarizeAttemptCategories, suggestBadcaseId, type CaseForm } from './utils';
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
  evidence_conflicts_text: '',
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
    evidence_conflicts_text: item.gold.evidence_conflicts?.length ? JSON.stringify(item.gold.evidence_conflicts, null, 2) : '',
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

const FAILURE_CATEGORY_NAME = {
  incomplete: '未完成', rule: '规则门', judge_error: '判分错误', judge_fail: '判分失败', success: '成功',
} as const;

type CaseEditor = {
  file: string;
  form: CaseForm;
  originalId: string | null;
  etag?: string | null;
  source?: DraftSource;
  review?: { archived?: boolean; note: string; cause?: string; trace: string[] };
};

const REVIEW_NOTE = '请核对题干是否包含必要上下文。保留「（待人工补）」前缀可暂存草稿。原排查记录需核实后才能作为正确链路。';

export function EvalLabPage({ onReview }: { onReview?: (conversationId: string, messageId: string) => Promise<void> }) {
  // ---- 评测集 ----
  const [datasets, setDatasets] = useState<DatasetFileSummary[]>([]);
  const [selectedFile, setSelectedFile] = useState('');
  const [cases, setCases] = useState<EvalCaseItem[]>([]);
  const [skipped, setSkipped] = useState<SkippedCase[]>([]);
  // 当前文件题目列表的 ETag（spec §6.1 乐观锁）：更新/删除带 If-Match，409 即他人已改。
  const [casesEtag, setCasesEtag] = useState<string | null>(null);
  const [editing, setEditing] = useState<CaseEditor | null>(null);
  const [saving, setSaving] = useState(false);
  const [editorError, setEditorError] = useState('');
  const [reviewQuality, setReviewQuality] = useState<Awaited<ReturnType<typeof fetchReviewQuality>>>();
  const [opening, setOpening] = useState(false);
  const latestRequest = useRef(0);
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
    const request = ++latestRequest.current;
    if (!file) return;
    try {
      const result = await fetchCases(file);
      if (request !== latestRequest.current) return;
      setCases(result.cases);
      setSkipped(result.skipped);
      setCasesEtag(result.etag);
      void loadFixtureSummaries(file, result.cases);
    } catch (error) {
      showError(error);
    }
  }, [showError, loadFixtureSummaries]);

  // 乐观锁冲突（If-Match 过期 → 409）：提示 + 刷新题目列表（取新 ETag）；
  // 弹层保留打开时的版本号，刷新列表不会让过期表单覆盖他人的修改。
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
    setCases([]);
    setSkipped([]);
    setCasesEtag(null);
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

  const openEditor = (editor: CaseEditor) => {
    setEditorError('');
    setEditing(editor);
  };

  const showReviewQuality = async () => {
    setOpening(true);
    try {
      setReviewQuality(await fetchReviewQuality());
    } catch (error) {
      setReviewQuality(undefined);
      showError(error);
    } finally {
      setOpening(false);
    }
  };

  const importReviewed = async () => {
    setOpening(true);
    try {
      const { file, created, existing, invalid, unconfirmed } = await importReviewedDrafts();
      setNotice({ kind: 'info', text: `新增 ${created} 道复核草稿，已有 ${existing} 道。跳过未确认 ${unconfirmed} 条、无效归档 ${invalid} 条。` });
      if (created) {
        await loadDatasets();
        if (selectedFile === file) await loadCases(file);
        else setSelectedFile(file);
      }
    } catch (error) {
      showError(error);
    } finally {
      setOpening(false);
    }
  };

  const reviewSkipped = async (id: string) => {
    setOpening(true);
    try {
      const { case: item, status, etag, reviewed_cause } = await fetchCase(selectedFile, id);
      const form = caseToForm(item);
      const editor: CaseEditor = { file: selectedFile, form, originalId: item.id, etag };
      if (status === 'draft') {
        const source = item.draft_source;
        let note = REVIEW_NOTE;
        let cause: string | undefined;
        if (source?.review_digest) {
          cause = reviewed_cause ?? undefined;
          note += cause ? ' 请核对复核结论后再采用。' : ' 原复核已变更、撤回或无法读取，请独立核实后手动填写根因。';
        } else if (source) {
          try {
            const { badcase } = await fetchBadcaseDetail(source.conversation_id, source.message_id);
            if (matchesDraftSource(source, badcase)) cause = badcase.actual_cause;
            else if (source.message_id && source.message_id === badcase.message_id
              && source.conversation_id === badcase.conversation_id
              && Date.parse(badcase.feedback_at) > Date.parse(source.feedback_at)) {
              note += ' 这轮反馈在建题后有更新，请核对最新根因。';
              cause = badcase.actual_cause;
            } else note += ' 原反馈已变更，请重新核对。';
          } catch {
            note += ' 暂时无法读取原反馈，可手动核对。';
          }
        }
        editor.source = source;
        editor.review = { archived: !!source?.review_digest, note, cause, trace: source?.trace ?? item.draft_trace ?? item.gold.trace ?? [] };
        if (!source?.trace && !item.draft_trace) form.trace_text = '';
      }
      openEditor(editor);
    } catch (error) {
      showError(error);
    } finally {
      setOpening(false);
    }
  };

  const submitCase = async () => {
    if (!editing || saving) return;
    setSaving(true);
    setEditorError('');
    try {
      const { file, source, review } = editing;
      const payload = caseFormToEvalCase(editing.form);
      const isDraft = payload.gold.root_cause.startsWith('（待人工补');
      if (isDraft) {
        if (source) payload.draft_source = source.review_digest ? source : { ...source, trace: review?.trace ?? [] };
      }
      if (editing.originalId) {
        const manualReview = !!source?.review_digest && !review?.cause && !isDraft;
        await updateCase(file, editing.originalId, payload, editing.etag ?? undefined, manualReview);
      } else {
        await createCase(file, payload);
      }
      setEditing(null);
      setNotice({ kind: 'info', text: isDraft ? '草稿已保存，暂不参评。' : '已保存到题库 YAML。' });
      void loadCases(file);
      void loadDatasets();
      // Never broaden a round-scoped import to the whole conversation, or replace an existing fixture.
      if (source?.message_id && (!editing.originalId || !isDraft)) {
        const messageId = source.message_id;
        const caseId = payload.id;
        void (async () => {
          if (editing.originalId && (await fetchFixtureSummary(file, caseId)).fixtures) return;
          const { fixtures } = await captureLogFixtures(file, caseId, source.conversation_id, messageId);
          setNotice({ kind: 'info', text: `题目已保存，本轮日志已捕获 ${fixtures.full_count} 条完整记录、${fixtures.truncated_count} 条截断记录、${fixtures.dropped_count} 条丢弃记录。` });
          const { fixtures: summary } = await fetchFixtureSummary(file, caseId);
          setFixtureSummaries(prev => ({ ...prev, [`${file}/${caseId}`]: summary }));
        })().catch(error => {
          setNotice({ kind: 'error', text: `题目已保存，本轮日志捕获或刷新失败。 ${error instanceof Error ? error.message : String(error)}` });
        });
      } else if (source && !source.message_id) {
        setNotice({ kind: 'info', text: '题目已保存。旧记录没有回答标识，未自动捕获日志。' });
      }
    } catch (error) {
      if (editing.originalId && handleConflict(error)) {
        setEditorError(error instanceof Error && error.message.includes('原案例复核')
          ? error.message : '题库已更新或题号冲突。请保留编辑内容，关闭后重新打开最新版本核对。');
      } else {
        setEditorError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setSaving(false);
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
          ...(item.gold.evidence_conflicts ? { evidence_conflicts: item.gold.evidence_conflicts } : {}),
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

  const openBadcases = async () => {
    try {
      const { badcases: list } = await fetchBadcases();
      setBadcases(list);
    } catch (error) {
      showError(error);
    }
  };

  const importBadcase = async (item: BadcaseItem) => {
    setOpening(true);
    try {
      const { badcase } = await fetchBadcaseDetail(item.conversation_id, item.message_id);
      if (!matchesDraftSource(item, badcase)) throw new Error('反馈已更新，请重新打开案例列表。');
      const { conversation_id, message_id, feedback_at } = item;
      setBadcases(null);
      openEditor({
        file: selectedFile,
        form: { ...EMPTY_FORM, id: item.suggested_case_id ?? suggestBadcaseId(conversation_id, feedback_at),
          question: badcase.question, root_cause: badcase.actual_cause || '（待人工补）' },
        originalId: null,
        source: { conversation_id, message_id, feedback_at },
        review: { note: REVIEW_NOTE, trace: badcase.trace ?? [] },
      });
    } catch (error) {
      setBadcases(null);
      showError(error);
    } finally {
      setOpening(false);
    }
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
          <select disabled={opening} value={selectedFile} onChange={(event) => setSelectedFile(event.target.value)}>
            {datasets.map((item) => (
              <option key={item.file} value={item.file}>
                {item.file}（{item.case_count} 题{item.skipped_count > 0 ? `，${item.skipped_count} 未参评` : ''}）
              </option>
            ))}
          </select>
          <button type="button" className="secondary-button" disabled={opening} onClick={() => openEditor({ file: selectedFile, form: { ...EMPTY_FORM }, originalId: null })}>
            <Plus size={14} /> 新增题目
          </button>
          <button type="button" className="secondary-button" onClick={() => void openBadcases()}>
            导入 badcase
          </button>
          <button type="button" className="secondary-button" disabled={opening} onClick={() => void importReviewed()}
            title="将已确认案例的题干与来源写入 reviewed.yaml，人工确认答案后才参评">
            生成复核草稿
          </button>
          <button type="button" className="secondary-button" disabled={opening} onClick={() => void showReviewQuality()}>
            {reviewQuality ? '刷新复核统计' : '查看复核统计'}
          </button>
          <button type="button" className="secondary-button" title="拉取线上单副本覆盖本地同名题库文件" onClick={() => void syncFromRemote()}>
            从线上同步
          </button>
        </div>
        {reviewQuality && <section className="eval-review-quality" aria-label="人工复核统计">
          <table className="eval-lab-table">
            <thead><tr><th>原回答</th><th>有可选证据</th><th>根因已确认</th><th>已判对错 / 总数</th><th>已判样本错误率</th><th>每次正确定位消耗</th></tr></thead>
            <tbody>{(['located', 'probable'] as const).map(key => {
              const row = reviewQuality[key];
              return <tr key={key}>
                <td>{key === 'located' ? '已定位' : '可能定位'}</td>
                <td>{row.eligible}</td>
                <td>{row.confirmed}</td>
                <td>{row.rated} / {row.total}{row.coverage != null && '（' + formatPercent(row.coverage) + '）'}</td>
                <td>{row.error_rate == null ? '尚无判定' : row.incorrect + ' / ' + row.rated + '（' + formatPercent(row.error_rate) + '）'}</td>
                <td>{row.tokens_per_correct == null ? '未知' : row.tokens_per_correct.toLocaleString() + ' tokens'}</td>
              </tr>;
            })}</tbody>
          </table>
          <p className="eval-lab-hint">仅统计本机归档。错误率仅针对有证据且人工判过对错的样本。消耗包含判错回答，缺少用量或无正确样本时显示未知。异常记录 {reviewQuality.invalid} 条。</p>
          {!!reviewQuality.review_queue_total && <div className="eval-review-queue">
            <h3>待复核的可验证回答 · {reviewQuality.review_queue_total}</h3>
            <p>列表不展示问题正文、日志内容或根因。打开原会话后，请核对当轮证据再填写复核。</p>
            <ul>{reviewQuality.review_queue.map(item => <li key={item.conversation_id + '/' + item.message_id}>
              <span>{item.verdict === 'located' ? '已定位' : '可能定位'} · {item.created_at?.slice(0, 10) ?? '日期未知'} · 可选证据 {item.eligible_evidence} 条</span>
              {onReview && <button type="button" className="secondary-button" disabled={opening}
                onClick={() => void onReview(item.conversation_id, item.message_id)}>打开原回答复核</button>}
            </li>)}</ul>
            {reviewQuality.review_queue_total > reviewQuality.review_queue.length &&
              <p>当前显示最早的 {reviewQuality.review_queue.length} 条。</p>}
          </div>}
        </section>}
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
                  <button type="button" disabled={opening} onClick={() => openEditor({ file: selectedFile, form: caseToForm(item), originalId: item.id, etag: casesEtag })}>编辑</button>
                  <button type="button" onClick={() => void removeCase(item.id)}><Trash2 size={13} /></button>
                </td>
              </tr>
              );
            })}
            {skipped.map((item) => (
              <tr key={item.id} className="eval-lab-skipped" title={item.reason}>
                <td className="mono">{item.id}</td>
                <td colSpan={4}>{item.reason}</td>
                <td className="eval-lab-actions">
                  <button type="button" disabled={opening} onClick={() => void reviewSkipped(item.id)}>打开复核</button>
                </td>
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
            <h3>导入 badcase（归档为「失败/模糊」的回答，{badcases.length} 条）</h3>
            {badcases.length === 0 ? (
              <p className="eval-lab-hint">没有被归档为失败/模糊的会话。</p>
            ) : (
              <table className="eval-lab-table">
                <thead>
                  <tr><th>反馈</th><th>分析偏差</th><th>根因</th><th>时间</th><th>用户问题</th><th>反馈人</th><th></th></tr>
                </thead>
                <tbody>
                  {badcases.map((item) => (
                    <tr key={item.suggested_case_id ?? item.conversation_id}>
                      <td>{item.verdict === 'failed' ? '失败' : '模糊'}</td>
                      <td>{reasonLabels[item.failure_reason ?? 'unknown']}</td>
                      <td>{item.has_reviewed_cause ? '已填写' : '待补充'}</td>
                      <td>{new Date(item.feedback_at).toLocaleString('zh-CN')}</td>
                      <td className="eval-lab-question">{item.question.slice(0, 60) || item.title || '（无文本）'}</td>
                      <td>{item.feedback_by ?? '—'}</td>
                      <td className="eval-lab-actions">
                        <button type="button" disabled={opening} onClick={() => void importBadcase(item)}>导入</button>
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
          title={editing.review ? '复核回归题' : editing.originalId ? `编辑 ${editing.originalId}` : '新增题目'}
          review={editing.review}
          saving={saving}
          error={editorError}
          form={editing.form}
          onChange={(form) => setEditing({ ...editing, form })}
          onSave={() => void submitCase()}
          onClose={() => { if (!saving) setEditing(null); }}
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
  const reviewSummary = formatLocatedReview(aggregate?.located_review);
  const failureSummary = aggregate
    ? Object.entries(aggregate.failure_categories)
      .filter(([category, count]) => category !== 'success' && count > 0)
      .map(([category, count]) => `${FAILURE_CATEGORY_NAME[category as keyof typeof FAILURE_CATEGORY_NAME]}×${count}`)
      .join('、') || '无失败'
    : '';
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
            有效判分 {aggregate.judged_runs}/{aggregate.total_runs} · 幻觉率 <strong>{aggregate.hallucination_rate == null ? '暂无有效样本' : formatPercent(aggregate.hallucination_rate)}</strong> ·
            范围归因不符 <strong>{aggregate.scope_mismatch}</strong> ·
            {aggregate.evidence_conflict_retention && <>冲突证据保留 <strong>{aggregate.evidence_conflict_retention.assessed
              ? `${aggregate.evidence_conflict_retention.preserved}/${aggregate.evidence_conflict_retention.assessed}（${formatPercent(aggregate.evidence_conflict_retention.rate ?? 0)}）`
              : '暂无有效样本'}</strong>（标注机会 {aggregate.evidence_conflict_retention.labeled}） ·</>}
            失败归因 {failureSummary} ·
            本次 badcase 回归 {aggregate.badcase_regression.runs ? `${aggregate.badcase_regression.success}/${aggregate.badcase_regression.runs} 成功（${aggregate.badcase_regression.cases} 题，${aggregate.badcase_regression.success_rate == null ? '暂无成功率' : formatPercent(aggregate.badcase_regression.success_rate)}）` : '未覆盖'} ·
            {aggregate.total_cases} 题 × 共 {aggregate.total_runs} 遍 ·
            判定分布 {Object.entries(aggregate.verdict_dist).map(([key, count]) => `${key}×${count}`).join('、') || '—'}
          </p>
          {reviewSummary && (
            <p className="eval-lab-metrics">
              <strong>{reviewSummary}</strong> · judge 判定结论未通过或关键断言缺少支撑，详见逐遍明细。
            </p>
          )}
          {aggregate.log_fixture_coverage && aggregate.log_fixture_coverage.runs > 0 && (
            <ReplaySummary stats={aggregate.log_fixture_coverage} />
          )}
          <table className="eval-lab-table">
            <thead>
              <tr><th>题</th><th>遍数</th><th>成功</th><th>幻觉</th><th>失败归因</th><th>判定分布</th><th>平均耗时</th><th>平均 tokens</th></tr>
            </thead>
            <tbody>
              {aggregate.cases.map((item: CaseAggregate) => (
                <tr key={item.case_id}>
                  <td className="mono">{item.case_id}</td>
                  <td>{item.runs}</td>
                  <td>{item.success}</td>
                  <td>{item.hallucination}</td>
                  <td>{Object.entries(item.failure_categories).filter(([category, count]) => category !== 'success' && count > 0).map(([category, count]) => `${FAILURE_CATEGORY_NAME[category as keyof typeof FAILURE_CATEGORY_NAME]}×${count}`).join('、') || '—'}</td>
                  <td>{Object.entries(item.verdicts).map(([key, count]) => `${key}×${count}`).join('、')}</td>
                  <td>{formatElapsed(item.avg_elapsed_ms)}</td>
                  <td>{item.avg_tokens == null ? '未知' : item.avg_tokens.toLocaleString()} <small>（{item.token_samples}/{item.runs}）</small></td>
                </tr>
              ))}
            </tbody>
          </table>
          {attemptsByCase.size > 0 && (
            <div className="eval-lab-attempts">
              <h3>逐遍明细</h3>
              {[...attemptsByCase.entries()].map(([caseId, caseAttempts]) => {
                const missed = caseAttempts.filter(item => item.log_fixtures?.misses).length;
                const flagged = caseAttempts.filter(item => item.located_review === 'flagged').length;
                const categorySummary = summarizeAttemptCategories(caseAttempts)
                  .map((item) => `${ATTEMPT_CATEGORY_LABEL[item.category]}×${item.count}`)
                  .join('、');
                return (
                <details key={caseId}>
                  <summary>
                    <span className="mono">{caseId}</span>（{caseAttempts.filter((item) => item.success).length}/{caseAttempts.length} 成功
                    {flagged > 0 && <strong className="eval-lab-why-error"> · 已定位待复核 {flagged} 遍</strong>}
                    {missed > 0 && <strong> · 回放有缺口 {missed} 遍</strong>}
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
                          && why.unsupported_claims.length === 0 && why.evidence_conflicts.length === 0;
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
                            {why.evidence_conflicts.length > 0 && (
                              <ul>{why.evidence_conflicts.map((item) => (
                                <li key={item.conflict_id}>冲突 {item.conflict_id}：{item.preserved ? '已保留' : '未保留'}（{item.reason}）</li>
                              ))}</ul>
                            )}
                            {attempt.log_fixtures && <AttemptReplay stats={attempt.log_fixtures} />}
                            {empty && !attempt.log_fixtures && '—'}
                          </td>
                          <td>
                            {attempt.verdict ?? '—'}
                            {attempt.located_review === 'flagged' && <strong className="eval-lab-why-error"> · 待复核</strong>}
                            {attempt.located_review === 'unassessed' && <small> · 未判分</small>}
                          </td>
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

function replayDetails({ hit_kinds: hits, miss_kinds: misses }: ReplayDiagnostics) {
  return [
    ['可引用日志', hits.log_records], ['聚合计数', hits.aggregate], ['目录等元数据', hits.metadata],
    ['空结果', hits.empty], ['查询不完整', hits.incomplete], ['类型未知', hits.unknown],
    ['参数不匹配', misses.unrecorded_query], ['工具未录制', misses.unrecorded_tool], ['录制被截断', misses.truncated_entry],
  ].filter(([, count]) => count).map(([label, count]) => `${label} ${count} 次`).join(' · ');
}

function ReplaySummary({ stats }: { stats: NonNullable<RunAggregate['log_fixture_coverage']> }) {
  const classified = stats.runs - stats.unclassified_runs;
  const details = replayDetails(stats);
  return (
    <section className="eval-lab-replay" aria-label="日志回放覆盖">
      <strong>日志回放 · {stats.runs} 遍</strong>
      <span>命中 {stats.hits} 次 · 未命中 {stats.misses} 次</span>
      {classified > 0 && <span>有可引用日志 {stats.runs_with_logs}/{classified} 遍（已分类）</span>}
      {stats.runs_without_calls > 0 && <span>未调用 {stats.runs_without_calls} 遍</span>}
      {stats.unclassified_runs > 0 && <span>{stats.unclassified_runs} 遍只有总数，结果类型和未命中原因未知</span>}
      {details && <div>已分类调用 · {details}</div>}
      {stats.runs_with_misses > 0 && (
        <div className="eval-lab-why-error">{stats.runs_with_misses} 遍有未命中调用。请先核对录制范围，未命中时的模拟响应不能证明现场没有日志。</div>
      )}
    </section>
  );
}

function AttemptReplay({ stats }: { stats: NonNullable<RunAttempt['log_fixtures']> }) {
  if (!stats.hits && !stats.misses) return <p>日志回放 · 未调用</p>;
  return (
    <p>
      <strong>日志回放 · 命中 {stats.hits} 次 · 未命中 {stats.misses} 次</strong><br />
      {stats.diagnostics ? replayDetails(stats.diagnostics) : '仅有总数，分类未知'}
    </p>
  );
}
