import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CircleHelp,
  ClipboardCheck,
  FileSearch,
  MapPin,
  ShieldAlert,
} from 'lucide-react';
import { severityLabel } from '../../format';
import type { DiagnosticReport } from '../../types';
import './report-reveal.css';

const VERDICT_LABELS = {
  located: '已定位',
  probable: '可能定位',
  insufficient_evidence: '证据不足',
  tool_error: '工具异常',
  info_lookup: '信息查询',
} as const;

function percent(value: number): number {
  const normalized = value > 1 ? value : value * 100;
  return Math.max(0, Math.min(100, Math.round(normalized)));
}

/** 嵌入聊天消息的结构化诊断报告卡片：已通过服务端证据校验。 */
export function ReportCard({ report, reveal = false, onInspectEvidence }: {
  report: DiagnosticReport;
  reveal?: boolean;
  onInspectEvidence?: (id: string) => void;
}) {
  return (
    <div
      className={`report-card verdict-border-${report.verdict}${reveal ? ' report-result-reveal' : ''}`}
      aria-label="诊断报告"
    >
      <section className="diagnosis-summary">
        <div className="diagnosis-badges">
          <span className={`severity-badge severity-${report.severity.toLowerCase()}`}>
            <ShieldAlert size={14} />
            {severityLabel(report.severity)}风险
          </span>
          <span className={`verdict-badge verdict-${report.verdict}`}>
            {VERDICT_LABELS[report.verdict]}
          </span>
        </div>
        <h3>诊断结论</h3>
        <p>{report.summary}</p>
        <span className="issue-category">{report.issue_category}</span>
      </section>

      {report.likely_location && (
        <section className="likely-location report-section">
          <div className="report-section-title">
            <MapPin size={16} />
            <h3>最可能位置</h3>
          </div>
          <code>{report.likely_location}</code>
        </section>
      )}

      {report.root_cause_candidates.length > 0 && (
        <section className="report-section root-cause-section">
          <div className="report-section-title">
            <FileSearch size={16} />
            <h3>根因假设</h3>
            <span>{report.root_cause_candidates.length}</span>
          </div>
          <div className="root-cause-list">
            {report.root_cause_candidates.map((cause, index) => (
              <article className="root-cause" key={`${cause.title}-${index}`}>
                <div>
                  <span>0{index + 1}</span>
                  <strong>{cause.title}</strong>
                  <small>{percent(cause.confidence)}%</small>
                </div>
                <p>{cause.explanation}</p>
                {cause.evidence_ids.length > 0 && (
                  <div className="evidence-links" aria-label="关联证据">
                    {cause.evidence_ids.map((id) => (
                      onInspectEvidence ? (
                        <button
                          type="button"
                          className="evidence-ref"
                          key={id}
                          title={`查看证据代码/出处（${id}）`}
                          onClick={() => onInspectEvidence(id)}
                        >{id}</button>
                      ) : <code key={id}>{id}</code>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </div>
        </section>
      )}

      {report.checks_performed.length > 0 && (
        <section className="report-section">
          <div className="report-section-title">
            <ClipboardCheck size={16} />
            <h3>已执行检查</h3>
          </div>
          <ul className="check-list">
            {report.checks_performed.map((item, index) => (
              <li key={`${item}-${index}`}>
                <CheckCircle2 size={14} />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {report.ruled_out.length > 0 && (
        <section className="report-section">
          <div className="report-section-title">
            <Ban size={16} />
            <h3>已排除</h3>
          </div>
          <ul className="ruled-out-list">
            {report.ruled_out.map((item, index) => (
              <li key={`${item}-${index}`}>
                <CheckCircle2 size={14} />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {report.missing_information.length > 0 && (
        <section className="report-section missing-information">
          <div className="report-section-title">
            <CircleHelp size={16} />
            <h3>仍缺信息</h3>
          </div>
          <ul>
            {report.missing_information.map((item, index) => (
              <li key={`${item}-${index}`}>{item}</li>
            ))}
          </ul>
        </section>
      )}

      {report.limitations.length > 0 && (
        <section className="limitations report-section">
          <div className="report-section-title">
            <AlertTriangle size={16} />
            <h3>诊断边界</h3>
          </div>
          {report.limitations.map((item, index) => (
            <p key={`${item}-${index}`}>{item}</p>
          ))}
        </section>
      )}
    </div>
  );
}
