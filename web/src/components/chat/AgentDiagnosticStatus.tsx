import {
  BrainCircuit,
  Check,
  FileSearch,
  Flag,
  Radio,
  ScanSearch,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '../../types';
import { resolveAgentStatus, type AgentVisualState } from './agentStatus';
import './agent-diagnostic.css';

const GLYPHS = '01ABCDEF#%*+<>/';

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return reduced;
}

/** 状态文字短暂解码；屏幕阅读器始终只读最终文本。 */
function DecodeText({ text }: { text: string }) {
  const reducedMotion = useReducedMotion();
  const [display, setDisplay] = useState(text);

  useEffect(() => {
    if (reducedMotion) {
      setDisplay(text);
      return;
    }

    const characters = Array.from(text);
    let frame = 0;
    const totalFrames = 12;
    const timer = window.setInterval(() => {
      frame += 1;
      const revealed = Math.floor((frame / totalFrames) * characters.length);
      setDisplay(
        characters
          .map((character, index) => {
            if (index < revealed || /\s/.test(character)) return character;
            return GLYPHS[(index * 7 + frame * 11) % GLYPHS.length];
          })
          .join(''),
      );
      if (frame >= totalFrames) {
        window.clearInterval(timer);
        setDisplay(text);
      }
    }, 26);

    return () => window.clearInterval(timer);
  }, [text, reducedMotion]);

  return (
    <span className="decode-text" aria-label={text} title={text}>
      <span aria-hidden="true">{display}</span>
    </span>
  );
}

const CORE_ICONS = {
  idle: ScanSearch,
  thinking: BrainCircuit,
  tool: Wrench,
  evidence: FileSearch,
  waiting: Radio,
  success: Check,
  error: X,
} as const;

function AgentStatusCore({ state }: { state: AgentVisualState }) {
  const Icon = CORE_ICONS[state];
  return (
    <span className={`agent-status-core agent-core-${state}`} aria-hidden="true">
      <span className="agent-core-ripple" />
      <span className="agent-core-orbit">
        <i />
        <i />
        <i />
      </span>
      <span className="agent-core-body">
        <Icon size={18} strokeWidth={1.8} />
      </span>
    </span>
  );
}

const EVIDENCE_STAGES = [
  { label: '理解问题', icon: ScanSearch },
  { label: '模型思考', icon: BrainCircuit },
  { label: '工具检索', icon: Wrench },
  { label: '证据汇总', icon: FileSearch },
  { label: '诊断结论', icon: Flag },
] as const;

function EvidenceChain({ state, stage }: { state: AgentVisualState; stage: number }) {
  const flowing = state === 'thinking' || state === 'tool' || state === 'evidence' || state === 'waiting';
  return (
    <ol className="evidence-chain" aria-label="诊断证据链">
      {EVIDENCE_STAGES.map(({ label, icon: Icon }, index) => {
        const complete = state === 'success' || index < stage;
        const active = index === stage && state !== 'idle' && state !== 'success';
        const failed = active && state === 'error';
        return (
          <li
            key={label}
            className={`evidence-node${complete ? ' complete' : ''}${active ? ' active' : ''}${failed ? ' failed' : ''}`}
            aria-current={active ? 'step' : undefined}
          >
            <span className="evidence-node-icon" aria-hidden="true">
              <Icon size={13} strokeWidth={1.8} />
            </span>
            <span className="evidence-node-label">{label}</span>
            {index < EVIDENCE_STAGES.length - 1 && (
              <span
                className={`evidence-connector${index < stage || state === 'success' ? ' complete' : ''}${flowing && index < stage ? ' flowing' : ''}`}
                aria-hidden="true"
              >
                <span className="evidence-connector-fill" />
                <i className="evidence-connector-pulse" />
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

interface AgentDiagnosticStatusProps {
  messages: ChatMessage[];
  sending: boolean;
  progressText?: string;
  followupPending: boolean;
}

export function AgentDiagnosticStatus({
  messages,
  sending,
  progressText,
  followupPending,
}: AgentDiagnosticStatusProps) {
  const model = useMemo(
    () => resolveAgentStatus({ messages, sending, progressText, followupPending }),
    [messages, sending, progressText, followupPending],
  );

  return (
    <section className={`agent-diagnostic-status agent-state-${model.state}`} aria-label="AI 诊断状态">
      <div className="agent-status-primary">
        <AgentStatusCore state={model.state} />
        <div className="agent-status-copy">
          <span className="agent-status-kicker">AI DIAGNOSTIC</span>
          <div className="agent-status-text" role="status" aria-live="polite">
            <DecodeText text={model.text} />
          </div>
        </div>
      </div>
      <EvidenceChain state={model.state} stage={model.stage} />
    </section>
  );
}
