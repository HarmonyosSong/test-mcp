import { useState } from 'react';
import { api } from '../../api';
import type { CaseReview, ChatMessage } from '../../types';
import { sourceLabels } from './investigation';

const labels = { confirmed: '根因已确认', uncertain: '尚未确认', rejected: '已排除原结论' };

export function CaseReviewForm({ conversationId, message, suggestedCause }: {
  conversationId: string;
  message: ChatMessage;
  suggestedCause?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [archive, setArchive] = useState<Awaited<ReturnType<typeof api.caseReview>>>();
  const [form, setForm] = useState<CaseReview>();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const evidence = message.investigation?.evidence ?? message.report?.evidence ?? archive?.legacy ?? [];
  const open = async () => {
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const data = await api.caseReview(conversationId, message.id);
      setArchive(data);
      setForm(data.review ?? { outcome: 'uncertain', diagnosis: 'unrated', root_cause: '', evidence_ids: [] });
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取复核记录失败');
    } finally {
      setBusy(false);
    }
  };
  if (!archive || !form) return <>
    <button type="button" className="archive-feedback-button" onClick={open} disabled={busy}>
      {busy ? '正在读取…' : '复核根因'}
    </button>
    {saved && <span className="archive-feedback-meta" role="status">{saved}</span>}
    {error && <span className="archive-feedback-error" role="alert">{error}</span>}
  </>;

  const confirmed = form.outcome === 'confirmed';
  const missingEvidence = confirmed && !form.evidence_ids.length;
  const save = async () => {
    if (busy || missingEvidence || !form.root_cause.trim()) return;
    setError('');
    setBusy(true);
    try {
      await api.saveCaseReview(conversationId, message.id, { ...form, revision: archive.revision });
      setSaved(confirmed ? '根因已确认，可在评测实验室生成草稿' : '复核已保存 · ' + labels[form.outcome]);
      setForm(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : '复核保存失败');
    } finally {
      setBusy(false);
    }
  };
  return <form className="feedback-details case-review-form" onSubmit={event => {
    event.preventDefault();
    void save();
  }}>
    <div className="feedback-selects">
      <label>复核结论<select value={form.outcome} disabled={busy} onChange={event =>
        setForm({ ...form, outcome: event.target.value as CaseReview['outcome'], diagnosis: 'unrated' })}>
        {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      {confirmed && <label>原回答的根因判断<select disabled={busy} value={form.diagnosis ?? 'unrated'}
        onChange={event => setForm({ ...form, diagnosis: event.target.value as CaseReview['diagnosis'] })}>
        <option value="unrated">不评价</option><option value="correct">正确</option><option value="incorrect">错误</option>
      </select></label>}
    </div>
    <label>{confirmed ? '已核实的根因和理由' : '复核理由'}
      <textarea required maxLength={2000} disabled={busy} value={form.root_cause}
        onChange={event => setForm({ ...form, root_cause: event.target.value })} />
    </label>
    {confirmed && !form.root_cause && suggestedCause?.trim() && <button type="button" className="archive-feedback-button"
      disabled={busy} onClick={() => setForm({ ...form, root_cause: suggestedCause.trim() })}>填入处理记录中的根因</button>}
    <fieldset disabled={busy}>
      <legend>本轮核实依据{confirmed ? ' · 至少选择一项' : ' · 可选'}</legend>
      {archive.legacy && <p>旧归档仅展示与本轮引用、文件读取结果和源码版本一致的记录。</p>}
      {!archive.eligible_ids.length && <p>没有可核实的日志或源码，暂时无法确认根因。</p>}
      {evidence.map((entry, index) => archive.eligible_ids.includes(entry.id) && <label key={entry.id}>
        <input type="checkbox" checked={form.evidence_ids.includes(entry.id)}
          onChange={event => setForm({ ...form, evidence_ids: event.target.checked
            ? [...form.evidence_ids, entry.id] : form.evidence_ids.filter(id => id !== entry.id) })} />
        <span>[{index + 1}] {sourceLabels[entry.kind]} · {entry.location || entry.source}
          <small>{entry.id}{'commit' in entry && entry.commit && ' · ' + entry.commit.slice(0, 8)}</small>
        </span>
      </label>)}
    </fieldset>
    {error && <p className="archive-feedback-error" role="alert">{error}</p>}
    <button type="submit" disabled={busy || missingEvidence || !form.root_cause.trim()} className="archive-feedback-button">
      {busy ? '正在保存…' : '保存复核'}
    </button>
    <button type="button" disabled={busy} className="archive-feedback-button"
      onClick={() => { setForm(undefined); setError(''); }}>取消</button>
  </form>;
}
