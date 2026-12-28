import { Check, ClipboardCopy, Code2, LoaderCircle, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../api';
import type { EvidenceCodeResponse } from '../../types';
import { platformLabel } from './toolMeta';
import { languageForPath } from './toolResultParsing';
import { NumberedCodeView } from './NumberedCodeView';
import './evidence-tools.css';

const SOURCE_LABELS: Record<string, string> = {
  trace: '当时交付原文',
  snapshot: '本地快照行段',
  excerpt: '命中行摘要',
};

function sourceBadgeClass(source: EvidenceCodeResponse['source']): string {
  if (source === 'trace') return 'ev-badge ev-badge-trace';
  if (source === 'snapshot') return 'ev-badge ev-badge-snapshot';
  return 'ev-badge ev-badge-excerpt';
}

export function EvidenceCodeDrawer({
  conversationId,
  evidenceId,
  onClose,
}: {
  conversationId: string;
  evidenceId: string;
  onClose: () => void;
}) {
  const [currentEvId, setCurrentEvId] = useState(evidenceId);
  const [data, setData] = useState<EvidenceCodeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'manual'>('idle');
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    setCurrentEvId(evidenceId);
  }, [evidenceId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setCopyState('idle');
    void api.getEvidenceCode(conversationId, currentEvId, 0, 200)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : '加载证据代码失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, currentEvId, reloadToken]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  const loadMore = useCallback(async () => {
    if (!data || data.next_offset == null || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await api.getEvidenceCode(conversationId, currentEvId, data.next_offset, 200);
      setData((prev) => {
        if (!prev || prev.evidence_id !== currentEvId) return prev;
        return {
          ...next,
          lines: [...prev.lines, ...next.lines],
          delivered_start_line: prev.delivered_start_line ?? next.delivered_start_line,
          start_line: prev.start_line || next.start_line,
        };
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载后续行失败');
    } finally {
      setLoadingMore(false);
    }
  }, [conversationId, currentEvId, data, loadingMore]);

  const codeLines = useMemo(() => {
    if (!data) return [];
    return data.lines.map((text, index) => ({ lineNo: data.start_line + index, text }));
  }, [data]);

  const plainCode = useMemo(() => codeLines.map((line) => line.text).join('\n'), [codeLines]);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(plainCode);
      setCopyState('done');
      window.setTimeout(() => setCopyState('idle'), 2000);
    } catch {
      setCopyState('manual');
    }
  };

  const citationText = data
    ? `${data.path ?? currentEvId}${data.start_line ? `:${data.delivered_start_line ?? data.start_line}-${data.delivered_end_line ?? data.end_line}` : ''}${data.commit ? ` (${data.commit.slice(0, 12)})` : ''}`
    : currentEvId;

  const copyCitation = async () => {
    try {
      await navigator.clipboard.writeText(`${citationText}\n证据 ID: ${currentEvId}`);
      setCopyState('done');
      window.setTimeout(() => setCopyState('idle'), 2000);
    } catch {
      setCopyState('manual');
    }
  };

  const fileName = data?.path ? data.path.split('/').at(-1) || data.path : currentEvId;
  const related = data?.related_ev_ids ?? [];
  const segIndex = related.indexOf(currentEvId);

  return createPortal(
    <div className="ev-drawer-backdrop" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <aside className="ev-drawer" role="dialog" aria-modal="true" aria-label="证据代码原文">
        <header className="ev-drawer-header">
          <div className="ev-drawer-heading">
            <div className="ev-drawer-badges">
              <span className={data?.kind === 'search' ? 'ev-badge ev-badge-search' : 'ev-badge ev-badge-read'}>
                {data?.kind === 'search' ? '搜索命中片段' : '源码读页证据'}
              </span>
              {data?.platform && <span className="ev-badge ev-badge-platform">{platformLabel(data.platform)}</span>}
              {data?.source && <span className={sourceBadgeClass(data.source)}>{SOURCE_LABELS[data.source]}</span>}
            </div>
            <strong className="ev-drawer-filename"><Code2 size={16} /> {fileName}</strong>
            {data?.path && <div className="ev-drawer-path" title={data.path}>{data.path}</div>}
            <div className="ev-drawer-meta">
              {data?.available && (
                <span>
                  行段 {data.delivered_start_line ?? data.start_line}–{data.delivered_end_line ?? data.end_line}
                  {data.has_more_after && '（下方可继续加载）'}
                </span>
              )}
              {data?.commit && <span title={data.commit}>commit {data.commit.slice(0, 10)}</span>}
              <span className="ev-drawer-eid" title={currentEvId}>{currentEvId}</span>
            </div>
          </div>
          <div className="ev-drawer-actions">
            {data?.available && (
              <button type="button" className="ev-btn" onClick={() => void copyCode()}>
                {copyState === 'done' ? <Check size={13} /> : <ClipboardCopy size={13} />}
                {copyState === 'done' ? '已复制' : '复制代码'}
              </button>
            )}
            <button type="button" className="ev-btn ev-btn-icon" onClick={onClose} aria-label="关闭代码抽屉">
              <X size={16} />
            </button>
          </div>
        </header>

        {copyState === 'manual' && (
          <div className="ev-manual-copy">
            <span>浏览器限制自动复制，请手动全选复制：</span>
            <textarea readOnly autoFocus rows={3} value={`${citationText}\n\n${plainCode}`} onFocus={(e) => e.target.select()} />
            <button type="button" className="ev-btn" onClick={() => setCopyState('idle')}>收起</button>
          </div>
        )}

        <div className="ev-drawer-body">
          {loading && (
            <div className="ev-state-box">
              <LoaderCircle className="spin" size={20} />
              <span>正在按证据 ID 还原代码原文…</span>
            </div>
          )}
          {!loading && error && (
            <div className="ev-state-box ev-state-error">
              <p>{error}</p>
              <button type="button" className="ev-btn" onClick={() => setReloadToken((n) => n + 1)}>重试</button>
            </div>
          )}
          {!loading && !error && data && !data.available && (
            <div className="ev-unavailable">
              <h3>暂时无法展示这段代码原文</h3>
              <p>{data.reason || '未找到对应的代码内容'}</p>
              <div className="ev-citation-card">
                <code>{data.path ?? '未知文件路径'}{data.delivered_start_line ? `:${data.delivered_start_line}-${data.delivered_end_line ?? data.delivered_start_line}` : ''}</code>
                <span>证据 ID：{data.evidence_id}</span>
                {data.commit && <span>Commit：{data.commit}</span>}
              </div>
              <button type="button" className="ev-btn" onClick={() => void copyCitation()}>
                <ClipboardCopy size={13} /> 复制出处信息
              </button>
            </div>
          )}
          {!loading && !error && data?.available && (
            <>
              {data.note && <div className={`ev-note${data.kind === 'search' ? ' ev-note-warn' : ''}`}>{data.note}</div>}
              {data.kind === 'search' && (
                <div className="ev-note ev-note-warn">
                  提示：这是搜索命中行的上下文片段，不等同于完整方法读页证据；定位到具体方法后建议用「按方法读取源码」核对完整逻辑。
                </div>
              )}
              <div className="ev-code-frame">
                <NumberedCodeView
                  lines={codeLines}
                  highlightLine={data.highlight_line}
                  language={data.path ? languageForPath(data.path) : undefined}
                />
              </div>
              {data.has_more_after && (
                <div className="ev-load-more">
                  <button type="button" className="ev-btn" disabled={loadingMore} onClick={() => void loadMore()}>
                    {loadingMore && <LoaderCircle className="spin" size={13} />}
                    {loadingMore ? '加载中…' : '加载后续 200 行'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {data?.available && related.length > 1 && (
          <footer className="ev-drawer-footer">
            <span className="ev-footer-label">同一方法的读页分段：</span>
            <div className="ev-seg-chips">
              {related.map((id, index) => (
                <button
                  type="button"
                  key={id}
                  className={`ev-seg-chip${id === currentEvId ? ' active' : ''}`}
                  onClick={() => setCurrentEvId(id)}
                  title={id}
                >
                  第 {index + 1} 段{segIndex === index ? '（当前）' : ''}
                </button>
              ))}
            </div>
          </footer>
        )}
      </aside>
    </div>,
    document.body,
  );
}
