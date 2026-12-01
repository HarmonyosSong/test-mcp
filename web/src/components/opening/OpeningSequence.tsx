import { gsap } from 'gsap';
import { ScanSearch, ShieldCheck, Stamp, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toolIcon } from '../chat/toolIcons';
import {
  markOpeningSeen,
  resolveOpeningMode,
  type OpeningMode,
  type OpeningStorage,
} from './openingStorage';
import './opening-sequence.css';

const LogIcon = toolIcon('cloud_search');
const SourceIcon = toolIcon('read_project_file');
const ConsultIcon = toolIcon('consult_compass');
// 判定节点：submit_diagnosis_report 工具已退役（去编排化），直接用 lucide 图标。
const VerdictIcon = Stamp;

const NODES = [
  { key: 'log', label: '日志', caption: '定位异常', Icon: LogIcon },
  { key: 'source', label: '源码', caption: '核对实现', Icon: SourceIcon },
  { key: 'consult', label: '协查', caption: '补齐证据', Icon: ConsultIcon },
  { key: 'verdict', label: '判定', caption: '证据收敛', Icon: VerdictIcon },
] as const;

function browserStorage(): OpeningStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

interface OpeningSequenceProps {
  onComplete: () => void;
}

/** 证据链点亮：启动层与业务加载并行，不打断后台会话初始化。 */
export function OpeningSequence({ onComplete }: OpeningSequenceProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const timelineRef = useRef<gsap.core.Timeline | null>(null);
  const closingRef = useRef(false);
  const finishedRef = useRef(false);
  const [reducedMotion, setReducedMotion] = useState(() =>
    window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const [mode, setMode] = useState<OpeningMode>(() =>
    resolveOpeningMode(browserStorage(), new Date(), reducedMotion),
  );

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      setReducedMotion(media.matches);
      setMode(resolveOpeningMode(browserStorage(), new Date(), media.matches));
    };
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    markOpeningSeen(browserStorage(), new Date());
    onComplete();
  }, [onComplete]);

  const skip = useCallback(() => {
    if (closingRef.current || finishedRef.current) return;
    closingRef.current = true;
    timelineRef.current?.kill();
    if (reducedMotion || !rootRef.current) {
      finish();
      return;
    }
    gsap.to(rootRef.current, { opacity: 0, duration: 0.16, ease: 'power1.out', onComplete: finish });
  }, [finish, reducedMotion]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const context = gsap.context(() => {
      if (mode === 'reduced') {
        gsap.delayedCall(0.24, () => {
          gsap.to(root, { opacity: 0, duration: 0.1, onComplete: finish });
        });
        return;
      }

      const timeline = gsap.timeline({ onComplete: finish });
      timelineRef.current = timeline;
      timeline
        .fromTo(
          '.opening-brand',
          { opacity: 0, y: 8, scale: 0.96 },
          { opacity: 1, y: 0, scale: 1, duration: 0.22, ease: 'power2.out' },
          0,
        )
        .fromTo(
          '.opening-signal',
          { opacity: 0, y: 5 },
          { opacity: 1, y: 0, duration: 0.2 },
          0.1,
        )
        .fromTo(
          '.opening-log-line',
          { opacity: 0, x: -8 },
          { opacity: 0.62, x: 0, duration: 0.2, stagger: 0.045 },
          0.16,
        )
        .fromTo(
          '.opening-node',
          { opacity: 0, y: 10, scale: 0.92 },
          { opacity: 1, y: 0, scale: 1, duration: 0.24, stagger: 0.1, ease: 'back.out(1.5)' },
          0.32,
        )
        .fromTo(
          '.opening-link',
          { scaleX: 0 },
          { scaleX: 1, duration: 0.22, stagger: 0.1, ease: 'power1.inOut' },
          0.4,
        )
        .fromTo(
          '.opening-scan',
          { opacity: 0, xPercent: 0 },
          { opacity: 1, xPercent: 735, duration: 0.64, ease: 'power1.inOut' },
          0.34,
        )
        .to('.opening-scan', { opacity: 0, duration: 0.1 }, 0.94)
        .to('.opening-noise', { opacity: 0.16, duration: 0.24 }, 0.9)
        .fromTo(
          '.opening-evidence-pip',
          { scale: 0 },
          { scale: 1, duration: 0.16, stagger: 0.06, ease: 'back.out(2)' },
          1,
        )
        .fromTo(
          '.opening-verdict',
          { opacity: 0, y: 7 },
          { opacity: 1, y: 0, duration: 0.24 },
          1.04,
        )
        .fromTo(
          '.opening-progress-fill',
          { scaleX: 0 },
          { scaleX: 1, duration: 1.42, ease: 'none' },
          0.04,
        )
        .to('.opening-scene', { opacity: 0, y: -8, scale: 0.985, duration: 0.22 }, 1.34)
        .to(root, { opacity: 0, duration: 0.22 }, 1.54);

      // 完整版约 4 秒，给扫描与证据收敛留出阅读时间；当天短版约 0.9 秒。
      timeline.timeScale(mode === 'short' ? 1.9 : 0.44);
    }, root);

    return () => {
      timelineRef.current = null;
      context.revert();
    };
  }, [finish, mode]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        skip();
      } else if (event.key === 'Tab') {
        // 启动层只有“跳过”一个操作，Tab 不进入背后的工作台。
        event.preventDefault();
        closeRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus({ preventScroll: true });
    };
  }, [skip]);

  return (
    <div
      ref={rootRef}
      className={`opening-sequence opening-${mode}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="opening-title"
      aria-describedby="opening-tagline"
    >
      <div className="opening-grid" aria-hidden="true" />
      <div className="opening-noise" aria-hidden="true">
        <div className="opening-log-column opening-log-left">
          <span className="opening-log-line">12:04:18.206 · event=page_enter</span>
          <span className="opening-log-line">12:04:19.814 · request=settlement</span>
          <span className="opening-log-line opening-log-error">12:04:20.017 · ERR_UNEXPECTED_STATE</span>
          <span className="opening-log-line">12:04:20.106 · trace=8f2a…c91e</span>
        </div>
        <div className="opening-log-column opening-log-right">
          <span className="opening-log-line">read_project_file()</span>
          <span className="opening-log-line">evidence_refs → ev-08c2</span>
          <span className="opening-log-line">consult_compass()</span>
          <span className="opening-log-line">observation verified</span>
        </div>
      </div>

      <button ref={closeRef} type="button" className="opening-skip" onClick={skip} aria-label="跳过开场动画">
        <span>跳过</span>
        <X size={15} aria-hidden="true" />
      </button>

      <div className="opening-scene">
        <div className="opening-brand">
          <span className="opening-brand-mark" aria-hidden="true">
            <ScanSearch size={24} strokeWidth={1.8} />
          </span>
          <div>
            <strong id="opening-title">学而思App诊断工作台</strong>
            <span>DIAGNOSTIC WORKBENCH</span>
          </div>
        </div>

        <div className="opening-signal" aria-hidden="true">
          <span className="opening-signal-dot" />
          <span>捕获异常信号</span>
          <code>ERR_UNEXPECTED_STATE</code>
        </div>

        <div className="opening-chain" aria-hidden="true">
          <div className="opening-scan-track">
            <span className="opening-scan" />
          </div>
          {NODES.map(({ key, label, caption, Icon }, index) => (
            <div className="opening-chain-fragment" key={key}>
              <div className={`opening-node opening-node-${key}`}>
                <span className="opening-node-icon">
                  <Icon size={22} strokeWidth={1.65} />
                  <i className="opening-evidence-pip" />
                </span>
                <strong>{label}</strong>
                <small>{caption}</small>
              </div>
              {index < NODES.length - 1 && <span className="opening-link" />}
            </div>
          ))}
        </div>

        <div className="opening-verdict">
          <ShieldCheck size={19} strokeWidth={1.7} aria-hidden="true" />
          <strong id="opening-tagline">每一次判断，都有证据</strong>
          <span>从现象，到证据，再到结论</span>
        </div>
      </div>

      <div className="opening-progress" aria-hidden="true">
        <span className="opening-progress-fill" />
      </div>
    </div>
  );
}
