import { Check, ClipboardCopy, Code2, FileSearch, ScanSearch } from 'lucide-react';
import { useState, type RefObject } from 'react';
import type { ChatMessage, Investigation } from '../../types';
import { handoff, hypothesisLabels, locationRange, outcome, platformEvidence, scopeText, sourceLabels } from './investigation';
import './evidence-tools.css';

export function RoundHeading({ message, conversationId, question }: {
  message: ChatMessage; conversationId: string; question?: string;
}) {
  const [copy, setCopy] = useState<'idle' | 'done' | 'manual'>('idle');
  const info = message.investigation;
  const receipt = message.followup_evidence;
  const summary = () => handoff(conversationId, message, question);
  const write = async () => {
    try {
      await navigator.clipboard.writeText(summary());
      setCopy('done');
      window.setTimeout(() => setCopy('idle'), 2000);
    } catch {
      setCopy('manual');
    }
  };
  return <>
    <header className="round-title">
      <ScanSearch size={17} />
      <strong data-result={outcome(message)}>{outcome(message)}</strong>
      {receipt && <span>{scopeText(receipt.scope)}</span>}
      {info && <span>{scopeText(info.scope)}{info.scope_changed && ' · 范围有变化'}</span>}
      {message.status !== 'streaming' && <button onClick={write} type="button">
        {copy === 'done' ? <Check size={14} /> : <ClipboardCopy size={14} />}
        {copy === 'done' ? '已复制' : '复制交接摘要'}
      </button>}
    </header>
    {receipt && question && <div className="round-line"><strong>原问题</strong><div>{question.slice(0, 120)}{question.length > 120 && '…'}</div></div>}
    {copy === 'manual' && <div className="handoff-fallback">
      <label>请手动复制交接摘要<textarea autoFocus readOnly onFocus={event => event.target.select()} value={summary()} /></label>
      <button onClick={() => setCopy('idle')}>关闭</button>
    </div>}
  </>;
}

export function InvestigationView({ info, sourcesRef, reveal, onInspectEvidence }: {
  info: Investigation;
  sourcesRef: RefObject<HTMLDetailsElement | null>;
  reveal: (id: string) => void;
  onInspectEvidence?: (id: string) => void;
}) {
  const citations = info.evidence.filter(entry => entry.cited);
  function refs(ids?: string[]) {
    return [...new Set(ids)].map(id => {
      const index = info.evidence.findIndex(entry => entry.id === id);
      if (index < 0) return <code key={id}>{id}</code>;
      return <button className="evidence-ref" type="button" key={id} title={'查看证据 ' + id}
        onClick={() => (onInspectEvidence ? onInspectEvidence(id) : reveal(id))}>[{index + 1}]</button>;
    });
  }
  return <div className="round-review">
    {info.platforms?.map(platform => {
      const { label, citations } = platformEvidence(info, platform.evidence_ids);
      return <div className="round-line platform-review" key={platform.platform}>
        <strong>{scopeText({ platform: platform.platform })}</strong>
        <div>{scopeText({ version: platform.version, build: platform.build }) || '版本未标明'} · {label} {refs(citations)}</div>
      </div>;
    })}
    {!!info.gaps.length && <div className="round-line gap-line">
      <strong>待核实</strong><div>{info.gaps.map((text, index) => <p key={index}>{text}</p>)}</div>
    </div>}
    {!!info.next_checks.length && <div className="round-line">
      <strong>下一步</strong><div>{info.next_checks.map((text, index) => <p key={index}>{text}</p>)}</div>
    </div>}
    {!!(info.evidence.length || info.facts.length || info.hypotheses.length) &&
      <details ref={sourcesRef} className="round-sources">
        <summary><FileSearch size={15} /> 复核依据
          <span>引用 {citations.length} · 观测 {info.evidence.length}</span>
        </summary>
        {info.claims?.map((claim, i) => <div className="round-line claim-line" key={`claim-${i}`}>
          <strong>要点 {i + 1}</strong><div>{claim.text} {refs(claim.evidence_ids)}</div>
        </div>)}
        {info.facts.map((text, i) => <div className="round-line" key={i}>
          <strong>分析记录</strong><div>{text} {refs(info.fact_evidence?.[i])}</div>
        </div>)}
        {info.hypotheses.map((item, i) => <div className="round-line" key={i}>
          <strong>{hypothesisLabels[item.status]}</strong><div>{item.text} {refs(item.evidence_ids)}</div>
        </div>)}
        {info.evidence.map((entry, i) => <div data-evidence={entry.id} tabIndex={-1} className="round-line source-line"  key={entry.id}>
          <strong>[{i + 1}] {sourceLabels[entry.kind] ?? entry.kind}</strong>
          <div>
            {entry.cited && <b>已引用</b>}{entry.source} {locationRange(entry)}
            {entry.kind === 'source' && onInspectEvidence && (
              <button type="button" className="ev-code-btn" onClick={() => onInspectEvidence(entry.id)}>
                <Code2 size={11} /> 查看代码原文
              </button>
            )}
            <code className="evidence-identity" title={entry.id}>{entry.repository_id && entry.commit ? entry.repository_id + ' · ' + entry.commit.slice(0, 8) : entry.id}</code>
          </div>
        </div>)}
      </details>}
  </div>;
}
