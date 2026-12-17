import { GitBranch, LoaderCircle, Radar } from 'lucide-react';
import type { ChatMessage } from '../../types';
import { resolveAgentStatus } from './agentStatus';
import './agent-diagnostic.css';

interface AgentDiagnosticStatusProps {
  messages: ChatMessage[];
  sending: boolean;
  progressText?: string;
  followupPending: boolean;
  scope: string;
  source: string;
}

export function AgentDiagnosticStatus(props: AgentDiagnosticStatusProps) {
  const model = resolveAgentStatus(props);
  if (!props.messages.length && !props.sending) return null;
  const active = (model.stage > 0 && model.stage < 4 && model.state !== 'error');
  return (
    <section className="investigation-status" aria-label="调查范围">
      <Radar size={15} />
      <strong>{props.scope || '范围待确认'}</strong>
      {props.source && <span title={props.source}><GitBranch size={13} /> {props.source}</span>}
      {active && <span className="live-action" role="status" title={model.text}>
        <LoaderCircle size={14} className="spin" /> {model.text}
      </span>}
    </section>
  );
}
