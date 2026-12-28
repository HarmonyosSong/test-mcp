import {
  Check,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { ChatStep, ToolStepResultResponse } from '../../types';
import { ToolIcon } from './toolIcons';
import { toolActionInfo, toolArgumentSubtitle } from './toolMeta';
import { ToolResultView } from './ToolResultView';
import './evidence-tools.css';

function StepIcon({ status }: { status: string }) {
  if (status === 'running') return <LoaderCircle className="spin" size={13} />;
  if (status === 'failed') return <X size={13} />;
  return <Check size={13} />;
}

/** 消息内联的工具/Skill 调用步骤卡片：中文动作标题 + 关键参数副标 + 结构化结果视图。 */
export function ToolStepCard({
  step,
  conversationId,
  onInspectEvidence,
}: {
  step: ChatStep;
  conversationId?: string;
  onInspectEvidence?: (evId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [full, setFull] = useState<ToolStepResultResponse | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(false);
  const hasDetail = Boolean(step.arguments_summary || step.result_summary);
  const action = toolActionInfo(step.tool);
  const subtitle = toolArgumentSubtitle(step.tool, step.summary, step.arguments_summary);

  useEffect(() => {
    if (!expanded || !conversationId || loadedOnce) return;
    let cancelled = false;
    setLoading(true);
    void api.getToolStepResult(conversationId, step.id)
      .then((res) => {
        if (cancelled) return;
        setFull(res);
        setLoadedOnce(true);
      })
      .catch(() => {
        // 拉取失败时回退到摘要视图，不阻塞展开。
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, conversationId, step.id, loadedOnce]);

  return (
    <div className={`tool-step-card tool-step-${step.status}`}>
      <button
        type="button"
        className="tool-step-header"
        onClick={() => hasDetail && setExpanded((value) => !value)}
        aria-expanded={expanded}
        disabled={!hasDetail}
        title={`${action.title}（${step.tool}）`}
      >
        <span className="tool-step-icon">
          <StepIcon status={step.status} />
        </span>
        <ToolIcon tool={step.tool} />
        <span className="tool-step-title-group">
          <span className="tool-step-title-line"><strong>{action.title}</strong></span>
          {subtitle && <span className="tool-step-subtitle" title={subtitle}>{subtitle}</span>}
        </span>
        <span className="tool-step-right">
          <code className="tool-name-chip">{step.tool}</code>
          {step.duration_ms != null && (
            <span className="tool-step-duration">{step.duration_ms} ms</span>
          )}
          {hasDetail &&
            (expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
        </span>
      </button>
      {expanded && hasDetail && (
        <div className="tool-step-detail">
          {conversationId ? (
            <ToolResultView
              tool={step.tool}
              full={full}
              loading={loading}
              fallbackArguments={step.arguments_summary}
              fallbackResult={step.result_summary}
              onInspectEvidence={onInspectEvidence}
            />
          ) : (
            <>
              {step.arguments_summary && (
                <div className="tool-step-block">
                  <span>调用参数</span>
                  <pre>{step.arguments_summary}</pre>
                </div>
              )}
              {step.result_summary && (
                <div className="tool-step-block">
                  <span>结果摘要</span>
                  <pre>{step.result_summary}</pre>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
