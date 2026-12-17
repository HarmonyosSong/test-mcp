import { useState } from 'react';
import { reasonLabels } from '../components/chat/investigation';
import type { FailureReason } from '../types';
import type { QualityGroup, QualityScope, UsageStatsItem } from './types';

const scopes: Record<QualityScope, string> = {
  all: '全部诊断', located: '已定位', probable: '可能定位',
  insufficient_evidence: '证据不足', tool_error: '工具异常',
};

function Rate({ label, count, base, unit }: { label: string; count: number; base: number; unit: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{base ? (100 * count / base).toFixed(1) + '%' : '—'}</dd>
      <small>{count} / {base} {unit}</small>
    </div>
  );
}

export interface ReviewActions {
  available: Set<string>;
  onReview: (conversation: string, answer: string) => Promise<void>;
}

const priorities = { failed: 0, vague: 1, none: 2, correct: 3 };
const ratings = { failed: '失败', vague: '模糊', none: '未评价', correct: '正确' };

function ReviewList({ items, scope, onReview }: Pick<ReviewActions, 'onReview'> & {
  items: UsageStatsItem[];
  scope: QualityScope;
}) {
  const previous = window.history.state?.qualityReview;
  const restore = previous?.scope === scope && (previous.filter === 'all' || Object.hasOwn(ratings, previous.filter));
  const [limit, setLimit] = useState(8);
  const [pending, setPending] = useState(false);
  const [filter, setFilter] = useState<string>(restore ? previous.filter : 'all');
  if (!items.length) return null;
  const filtered = items.filter(item => filter === 'all' || item.feedback === filter)
    .sort((a, b) => priorities[a.feedback] - priorities[b.feedback]);
  return (
    <details open={restore}>
      <summary>回到原回答复核 · 当前会话列表中有 {items.length} 轮</summary>
      <div className="quality-list">
        <select aria-label="筛选评价" value={filter} disabled={pending}
          onChange={e => { setFilter(e.target.value); setLimit(8); }}>
          <option value="all">全部评价</option>
          {Object.entries(ratings).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
        {filtered.slice(0, limit).map(item => (
          <button type="button" disabled={pending} key={item.conversation_id + '/' + item.message_id}
            onClick={async () => {
              if (!item.answer_id) return;
              window.history.replaceState({ ...window.history.state, qualityReview: { scope, filter } }, '');
              setPending(true);
              try { await onReview(item.conversation_id, item.answer_id); }
              finally { setPending(false); }
            }}>
            <small>{ratings[item.feedback]} · {item.verdict}</small>
            <span>{item.question}</span>
            <b>复核</b>
          </button>
        ))}
        {!filtered.length && <p>没有符合条件的回答。</p>}
        {filtered.length > limit && <button type="button" onClick={() => setLimit(limit + 8)}>显示更多</button>}
      </div>
    </details>
  );
}

export function QualityReview({ quality, items, available, onReview }: ReviewActions & {
  quality: Record<QualityScope, QualityGroup>;
  items: UsageStatsItem[];
}) {
  const [scope, setScope] = useState<QualityScope>(() => {
    const saved = window.history.state?.qualityReview?.scope;
    return Object.hasOwn(scopes, saved) ? saved : quality.located.total ? 'located' : 'all';
  });
  const group = quality[scope];
  const { total, correct, failed, vague, resolution, reasons, unclassified_signals: hints,
    correct_tokens: tokens, first_evidence_ms: latency } = group;
  const reviewed = correct + failed + vague;
  const segments = [
    ['正确', correct, 'var(--green)'], ['模糊', vague, 'var(--amber)'],
    ['失败', failed, 'var(--red)'], ['未评价', total - reviewed, 'var(--border)'],
  ] as const;
  const classification = (Object.keys(reasons) as FailureReason[])
    .filter(key => reasons[key]).sort((a, b) => reasons[b] - reasons[a]);
  const signals = [
    hints.tool_failed && `工具失败 ${hints.tool_failed} 轮`,
    hints.gaps && `记录了证据缺口 ${hints.gaps} 轮`,
    hints.uncited && `有观测但正文未引用 ${hints.uncited} 轮`,
  ].filter(Boolean);

  return (
    <section className="quality-review" aria-label="诊断质量复核">
      <header>
        <h2>诊断质量复核</h2>
        <span>按提问轮次统计，排除信息查询</span>
        <select aria-label="筛选诊断结论" value={scope} onChange={e => setScope(e.target.value as QualityScope)}>
          {(Object.keys(scopes) as QualityScope[]).map(key =>
            <option key={key} value={key}>{scopes[key]} · {quality[key].total} 轮</option>)}
        </select>
      </header>
      {total === 0 ? <p>该范围内暂无{scope === 'all' ? '诊断结论' : `「${scopes[scope]}」结论`}。</p> : (
        <>
          <div className="quality-legend">
            {segments.map(([label, count, color]) =>
              <span key={label}><i style={{ background: color }} />{label} {count}</span>)}
          </div>
          <div className="quality-bar" aria-hidden="true">
            {segments.map(([key, count, color]) =>
              <div key={key} style={{ flex: count, background: color }} />)}
          </div>
          <dl>
            <Rate label="评价覆盖率" count={reviewed} base={total} unit="轮" />
            <Rate label="被评为失败" count={failed} base={reviewed} unit="轮已评价" />
            <Rate label="评为正确且填写根因" count={group.correct_with_cause} base={correct} unit="轮评为正确" />
            <Rate label="反馈已解决" count={resolution.resolved} base={resolution.open + resolution.resolved} unit="轮状态已知" />
          </dl>
          <p>失败比例只统计已评价的回答。解决状态未知的有 {resolution.unknown} 轮。</p>
          {classification.length > 0 && (
            <div className="quality-reasons">
              <strong>模糊或失败的原因</strong>
              {classification.map(key => <span key={key}>{reasonLabels[key]} {reasons[key]}</span>)}
              {signals.length > 0 && <p>待复核轮次中的线索可重叠，原因需人工确认。{signals.join('、')}。</p>}
            </div>
          )}
          <ReviewList key={scope} scope={scope} onReview={onReview} items={items.filter(item =>
            item.answer_id && item.diagnostic_verdict && available.has(item.conversation_id)
            && (scope === 'all' || scope === item.diagnostic_verdict))} />
          <details>
            <summary>查看耗时和 Token 用量</summary>
            <p>首次观测平均耗时 <b>{latency.samples ? (latency.sum / latency.samples / 1000).toFixed(2) + ' 秒' : '—'}</b>
              （已记录 {latency.samples} / {total} 轮）。观测是否支持结论仍需复核。</p>
            <p>评价正确的回答平均用量 <b>{tokens.samples ? Math.round(tokens.sum / tokens.samples).toLocaleString('zh-CN') + ' Token' : '—'}</b>
              （输入和输出均有记录 {tokens.samples} / {correct} 轮）。只统计所选回答的输入与输出之和。</p>
          </details>
        </>
      )}
    </section>
  );
}
