import { AlertTriangle, Check, ChevronDown, ChevronRight, ClipboardCopy, Code2, LoaderCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { ToolStepResultResponse } from '../../types';
import { platformLabel } from './toolMeta';
import { apiPath } from '../../auth/paths';
import {
  extractCodeBlocks,
  extractKeyValues,
  extractLogTable,
  extractMetrics,
  extractOntologyMenu,
  extractPageCandidates,
  extractSearchResult,
  extractUploadedImageId,
  prettyJsonText,
  type LogGroupModel,
} from './toolResultParsing';
import { NumberedCodeView } from './NumberedCodeView';

function WarningsBanner({ warnings }: { warnings: string[] }) {
  if (!warnings.length) return null;
  return (
    <div className="tr-warnings" role="status">
      <AlertTriangle size={14} />
      <div>
        {warnings.map((w, i) => <div key={i}>{w}</div>)}
      </div>
    </div>
  );
}

function LogGroupTable({
  group,
  groupIndex,
  expandedKey,
  onToggle,
}: {
  group: LogGroupModel;
  groupIndex: number;
  expandedKey: string | null;
  onToggle: (key: string | null) => void;
}) {
  return (
    <div className="tr-log-group">
      <div className="tr-group-head">
        <strong>{group.title}</strong>
        <span>{group.rows.length} 行 · 显示 {group.columns.length} 列{group.rowObjects ? '（点行展开全部字段）' : ''}</span>
      </div>
      {group.commonLines.length > 0 && (
        <div className="tr-common-lines">
          {group.commonLines.slice(0, 6).map((line, i) => <div key={i}>{line}</div>)}
        </div>
      )}
      {group.rows.length === 0 ? (
        <div className="tr-empty" style={{ padding: '10px 12px' }}>该来源本次 0 条命中</div>
      ) : (
      <div className="tr-table-scroll">
        <table className="tr-table">
          <thead>
            <tr>
              <th className="tr-idx-col">#</th>
              {group.columns.map((col, i) => <th key={`${col}-${i}`} title={col}>{col}</th>)}
            </tr>
          </thead>
          <tbody>
            {group.rows.map((row, rIdx) => {
              const key = `${groupIndex}-${rIdx}`;
              const open = expandedKey === key;
              const obj = group.rowObjects?.[rIdx];
              return (
                <LogTableRows
                  key={key}
                  row={row}
                  columns={group.columns}
                  rIdx={rIdx}
                  open={open}
                  obj={obj}
                  onToggle={() => onToggle(open ? null : key)}
                />
              );
            })}
          </tbody>
        </table>
      </div>
      )}
    </div>
  );
}

function LogTableRows({
  row,
  columns,
  rIdx,
  open,
  obj,
  onToggle,
}: {
  row: string[];
  columns: string[];
  rIdx: number;
  open: boolean;
  obj?: Record<string, unknown>;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className={`tr-row-clickable${open ? ' active' : ''}`} onClick={onToggle}>
        <td className="tr-idx-col">
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          {rIdx + 1}
        </td>
        {row.map((cell, cIdx) => (
          <td key={cIdx} title={cell}>{cell}</td>
        ))}
      </tr>
      {open && (
        <tr className="tr-detail-row">
          <td colSpan={columns.length + 1}>
            {obj ? (
              <div className="tr-kv-grid">
                {Object.entries(obj).map(([k, v]) => (
                  <div className="tr-kv-item" key={k}>
                    <span className="tr-kv-key">{k}</span>
                    <code className="tr-kv-val">{v === null ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v)}</code>
                  </div>
                ))}
              </div>
            ) : (
              <div className="tr-kv-grid">
                {columns.map((col, i) => (
                  <div className="tr-kv-item" key={`${col}-${i}`}>
                    <span className="tr-kv-key">{col}</span>
                    <code className="tr-kv-val">{row[i]}</code>
                  </div>
                ))}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function SearchHitsView({
  tool,
  output,
  onInspectEvidence,
}: {
  tool: string;
  output: unknown;
  onInspectEvidence?: (evId: string) => void;
}) {
  const model = useMemo(() => extractSearchResult(tool, output), [tool, output]);
  if (!model) return null;
  const groups: Array<{ path: string; items: typeof model.hits }> = [];
  for (const hit of model.hits) {
    const last = groups.at(-1);
    if (last && last.path === hit.path) last.items.push(hit);
    else groups.push({ path: hit.path, items: [hit] });
  }

  return (
    <div className="tr-section">
      <div className="tr-summary-line">
        <strong>命中 {model.hits.length} 处</strong>
        {model.scannedFiles != null && <span>扫描 {model.scannedFiles.toLocaleString('zh-CN')} 个文件</span>}
        <span className="tr-muted">点「上下文」查看命中行前后代码</span>
      </div>
      <WarningsBanner warnings={model.warnings} />
      {!model.hits.length && <div className="tr-empty">本次搜索无文本命中</div>}
      <div className="tr-search-groups">
        {groups.map((g) => (
          <div className="tr-search-file" key={g.path}>
            <div className="tr-search-path" title={g.path}>{g.path}</div>
            {g.items.map((hit, i) => (
              <div className="tr-search-hit" key={`${hit.line}-${i}`}>
                <span className="tr-line-badge">:{hit.line}</span>
                <code className="tr-hit-excerpt" title={hit.excerpt}>{hit.excerpt}</code>
                {hit.evId && onInspectEvidence && (
                  <button type="button" className="ev-mini-btn" onClick={() => onInspectEvidence(hit.evId!)}>
                    上下文
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ToolResultView({
  tool,
  full,
  loading,
  fallbackArguments,
  fallbackResult,
  onInspectEvidence,
}: {
  tool: string;
  full: ToolStepResultResponse | null;
  loading: boolean;
  fallbackArguments?: string | null;
  fallbackResult?: string | null;
  onInspectEvidence?: (evId: string) => void;
}) {
  const [viewMode, setViewMode] = useState<'smart' | 'raw'>('smart');
  const [copied, setCopied] = useState(false);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);

  const available = Boolean(full?.available);
  const output = full?.output;

  const codeBlocks = useMemo(() => (available ? extractCodeBlocks(tool, output) : []), [tool, output, available]);
  const ontologyMenu = useMemo(() => (available ? extractOntologyMenu(tool, output) : null), [tool, output, available]);
  const pageCandidates = useMemo(() => (available ? extractPageCandidates(tool, output) : null), [tool, output, available]);
  const uploadedImageId = useMemo(() => (available ? extractUploadedImageId(tool, output) : null), [tool, output, available]);
  const searchModel = useMemo(
    () => (available && tool === 'search_project_text' ? extractSearchResult(tool, output) : null),
    [tool, output, available],
  );
  const logTable = useMemo(() => (available ? extractLogTable(tool, output) : null), [tool, output, available]);
  const metrics = useMemo(() => (available ? extractMetrics(tool, output) : null), [tool, output, available]);
  const keyValues = useMemo(() => (available ? extractKeyValues(tool, output) : []), [tool, output, available]);
  const errorText = useMemo(() => {
    if (!available || !output || typeof output !== 'object') return '';
    const rec = output as Record<string, unknown>;
    if (full?.success === false || rec.name === 'Error' || rec.isError === true) {
      if (typeof rec.message === 'string' && rec.message) return rec.message;
      if (typeof rec.error === 'string' && rec.error) return rec.error;
    }
    return '';
  }, [available, output, full?.success]);

  const rawText = useMemo(() => {
    if (available) return prettyJsonText(output);
    return full?.fallback_result || fallbackResult || full?.fallback_arguments || fallbackArguments || '';
  }, [available, output, full, fallbackResult, fallbackArguments]);

  const copyResult = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard permission denied: raw view remains selectable below.
      setViewMode('raw');
    }
  };

  const rawLabel = available && full?.output_is_json === false ? '原始文本' : '原始 JSON';

  const hasSmartContent = Boolean(
    ontologyMenu
    || pageCandidates
    || uploadedImageId
    || codeBlocks.length
    || searchModel
    || (logTable && logTable.groups.length)
    || metrics
    || typeof output === 'string'
    || keyValues.length
    || Boolean(errorText),
  );

  const fallbackSummaries = (
    <div className="tr-fallback-summaries">
      {(full?.fallback_arguments || fallbackArguments) && (
        <div className="tool-step-block">
          <span>调用参数</span>
          <pre>{full?.fallback_arguments || fallbackArguments}</pre>
        </div>
      )}
      {(full?.fallback_result || fallbackResult) && (
        <div className="tool-step-block">
          <span>结果摘要</span>
          <pre>{full?.fallback_result || fallbackResult}</pre>
        </div>
      )}
    </div>
  );

  const maxBarValue = metrics?.bars.length ? Math.max(...metrics.bars.map((b) => b.value), 1) : 1;

  return (
    <div className="tool-result-view">
      <div className="tr-toolbar">
        <div className="tr-toolbar-meta">
          {loading ? (
            <span className="tr-muted"><LoaderCircle className="spin" size={12} /> 正在加载完整结果…</span>
          ) : available ? (
            errorText || full?.success === false
              ? <span className="tr-badge-warn">执行失败</span>
              : <span className="tr-badge-ok">完整结果</span>
          ) : (
            <span className="tr-badge-warn">摘要视图</span>
          )}
          {available && rawText && <span className="tr-muted">{rawText.length.toLocaleString('zh-CN')} 字符</span>}
          {full?.output_truncated && <span className="tr-badge-warn">输出超长已截断</span>}
        </div>
        <div className="tr-toolbar-actions">
          <button type="button" className="ev-mini-btn" onClick={() => void copyResult()}>
            {copied ? <Check size={11} /> : <ClipboardCopy size={11} />}
            {copied ? '已复制' : '复制结果'}
          </button>
          <div className="tr-segmented" role="group" aria-label="工具结果展示方式">
            <button
              type="button"
              className={viewMode === 'smart' ? 'active' : ''}
              onClick={() => setViewMode('smart')}
            >结构化视图</button>
            <button
              type="button"
              className={viewMode === 'raw' ? 'active' : ''}
              onClick={() => setViewMode('raw')}
            >{rawLabel}</button>
          </div>
        </div>
      </div>

      {!available && loading && (
        <div className="tr-loading-body">
          {fallbackSummaries}
        </div>
      )}

      {!available && !loading && (
        <div>
          <div className="tr-muted tr-fallback-note">{full?.reason || '未保留完整落盘记录，以下显示会话内摘要'}</div>
          {viewMode === 'smart' ? fallbackSummaries : <pre className="tr-raw-pre">{rawText || '（无内容）'}</pre>}
        </div>
      )}

      {available && viewMode === 'raw' && (
        <pre className="tr-raw-pre">{rawText || '（空结果）'}</pre>
      )}

      {available && viewMode === 'smart' && (
        <div className="tr-smart-body">
          {errorText && (
            <div className="tr-error-card" role="alert">
              <AlertTriangle size={14} />
              <code className="tr-error-text">{errorText}</code>
            </div>
          )}
          {!errorText && uploadedImageId && (
            <div className="tr-section">
              <div className="tr-summary-line">
                <strong>已重新载入用户图片</strong>
              </div>
              <a href={apiPath(`/attachments/${uploadedImageId}`)} target="_blank" rel="noreferrer" className="tr-uploaded-image-link">
                <img src={apiPath(`/attachments/${uploadedImageId}`)} alt="用户上传的图片" className="tr-uploaded-image" loading="lazy" />
              </a>
            </div>
          )}
          {!errorText && pageCandidates && (
            <div className="tr-section">
              <div className="tr-summary-line">
                <strong>候选页面匹配结果</strong>
                <span>{pageCandidates.candidates.length} 个候选</span>
              </div>
              {pageCandidates.candidates.length === 0 && (
                <div className="tr-muted">当前界面线索未匹配到候选页面，可补充标题或特色按钮文字重试。</div>
              )}
              {pageCandidates.candidates.map((page, idx) => (
                <div className="tr-onto-card" key={`${page.platform}-${page.name}-${idx}`}>
                  <div className="tr-onto-head">
                    <strong>{idx + 1}. {page.name}</strong>
                    {page.platform && <span className="ev-badge ev-badge-platform">{platformLabel(page.platform)}</span>}
                    {page.moduleId && <span className="tr-chip">{page.moduleId}</span>}
                    <span className="tr-muted">匹配分 {page.score}</span>
                  </div>
                  {page.summary && <p className="tr-onto-summary">{page.summary}</p>}
                  {page.component && <div className="tr-onto-path">组件：{page.component}{page.source ? ` · ${page.source}` : ''}</div>}
                  {page.route && <div className="tr-routes-line"><span className="tr-muted">路由：</span><code>{page.route}</code></div>}
                  {page.matchedClues.length > 0 && (
                    <div className="tr-sym-chips">
                      {page.matchedClues.map((clue) => <span className="tr-sym-chip" key={clue}>{clue}</span>)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {!errorText && ontologyMenu && (
            <div className="tr-section">
              <div className="tr-summary-line">
                <strong>{ontologyMenu.moduleName ? `模块「${ontologyMenu.moduleName}」页面地图` : ontologyMenu.query ? `菜单检索：${ontologyMenu.query}` : 'AST 方法菜单'}</strong>
                <span>{ontologyMenu.pages.length} 个页面/文件</span>
              </div>
              {ontologyMenu.pageLinks.length > 0 && (
                <details className="tr-links-details">
                  <summary>AST 已核验页面跳转关系（{ontologyMenu.pageLinks.length}）</summary>
                  <div className="tr-links-list">
                    {ontologyMenu.pageLinks.map((link, i) => <code key={i}>{link}</code>)}
                  </div>
                </details>
              )}
              {ontologyMenu.pages.map((page, pIdx) => (
                <div className="tr-onto-card" key={`${page.path}-${pIdx}`}>
                  <div className="tr-onto-head">
                    <strong>{page.title}</strong>
                    {page.platform && <span className="ev-badge ev-badge-platform">{platformLabel(page.platform)}</span>}
                    {page.role && <span className="tr-chip">{page.role}</span>}
                    {page.totalSymbols != null && <span className="tr-muted">{page.totalSymbols} 个符号</span>}
                    {page.outlineDegraded && <span className="tr-badge-warn">AST 降级</span>}
                  </div>
                  {page.summary && <p className="tr-onto-summary">{page.summary}</p>}
                  {page.path && <div className="tr-onto-path" title={page.path}>{page.path}</div>}
                  {page.symbols.length > 0 && (
                    <div className="tr-sym-chips">
                      {page.symbols.slice(0, 40).map((s, sIdx) => (
                        <span className="tr-sym-chip" key={`${s.name}-${sIdx}`} title={`${s.kind || 'symbol'} · ${s.startLine}-${s.endLine} 行`}>
                          {s.name}<small>:{s.startLine}{s.endLine !== s.startLine ? `-${s.endLine}` : ''}</small>
                        </span>
                      ))}
                      {page.symbols.length > 40 && <span className="tr-muted">…另 {page.symbols.length - 40} 个（见原始 JSON）</span>}
                    </div>
                  )}
                  {page.routeUrls.length > 0 && (
                    <div className="tr-routes-line">
                      <span className="tr-muted">跳转 URL：</span>
                      {page.routeUrls.map((u) => <code key={u}>{u}</code>)}
                    </div>
                  )}
                  {page.readEvIds.length > 0 && onInspectEvidence && (
                    <div className="tr-ev-btns">
                      {page.readEvIds.map((ev) => (
                        <button
                          type="button"
                          key={ev.id}
                          className="ev-mini-btn"
                          onClick={() => onInspectEvidence(ev.id)}
                          title={ev.id}
                        >
                          <Code2 size={11} /> 已读 {ev.startLine}–{ev.endLine} 行原文
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {ontologyMenu.knownGaps.length > 0 && (
                <details className="tr-links-details tr-known-gaps-details">
                  <summary>模块边界备注（{ontologyMenu.knownGaps.length} 条，供研发参考）</summary>
                  <ul className="tr-known-gaps-list">
                    {ontologyMenu.knownGaps.map((g, i) => <li key={i}>{g}</li>)}
                  </ul>
                </details>
              )}
            </div>
          )}

          {!errorText && !ontologyMenu && codeBlocks.length > 0 && (
            <div className="tr-section">
              {codeBlocks.map((block, idx) => (
                <div className="tr-code-card" key={`${block.path}-${block.startLine}-${idx}`}>
                  <div className="tr-code-card-head">
                    <div className="tr-code-card-title">
                      <strong>{block.title}</strong>
                      {block.platform && <span className="ev-badge ev-badge-platform">{platformLabel(block.platform)}</span>}
                      <span className="tr-code-sub" title={block.subtitle}>{block.subtitle}</span>
                    </div>
                    {block.evIds.length > 0 && onInspectEvidence && (
                      <div className="tr-ev-btns">
                        {block.evIds.slice(0, 4).map((evId, eIdx) => (
                          <button
                            type="button"
                            key={evId}
                            className="ev-mini-btn ev-mini-btn-primary"
                            onClick={() => onInspectEvidence(evId)}
                            title={`打开带行号完整代码抽屉（${evId}）`}
                          >
                            <Code2 size={11} /> {block.evIds.length > 1 ? `分段 ${eIdx + 1} 原文` : '查看完整原文'}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <NumberedCodeView lines={block.lines} maxHeight={360} language={block.language} />
                </div>
              ))}
            </div>
          )}

          {!errorText && !ontologyMenu && !codeBlocks.length && searchModel && (
            <SearchHitsView tool={tool} output={output} onInspectEvidence={onInspectEvidence} />
          )}

          {!errorText && !ontologyMenu && !codeBlocks.length && !searchModel && logTable && logTable.groups.length > 0 && (
            <div className="tr-section">
              <div className="tr-summary-line">
                <strong>共 {logTable.totalRows.toLocaleString('zh-CN')} 条记录</strong>
                {logTable.groups.length > 1 && <span>{logTable.groups.length} 个分组</span>}
                <span className="tr-muted">点击任意一行可展开完整字段</span>
              </div>
              <WarningsBanner warnings={logTable.warnings} />
              {logTable.groups.map((group, gIdx) => (
                <LogGroupTable
                  key={`${group.title}-${gIdx}`}
                  group={group}
                  groupIndex={gIdx}
                  expandedKey={expandedRow}
                  onToggle={setExpandedRow}
                />
              ))}
            </div>
          )}

          {!errorText && !ontologyMenu && !codeBlocks.length && !searchModel && !(logTable && logTable.groups.length) && metrics && (
            <div className="tr-section">
              {metrics.cards.length > 0 && (
                <div className="tr-metric-cards">
                  {metrics.cards.map((card) => (
                    <div className="tr-metric-card" key={card.label}>
                      <span>{card.label}</span>
                      <strong>{card.value}</strong>
                    </div>
                  ))}
                </div>
              )}
              {metrics.bars.length > 0 && (
                <div className="tr-bars">
                  {metrics.bars.map((bar, i) => (
                    <div className="tr-bar-row" key={`${bar.label}-${i}`}>
                      <span className="tr-bar-label" title={bar.label}>{bar.label}</span>
                      <div className="tr-bar-track">
                        <div className="tr-bar-fill" style={{ width: `${Math.max(2, (bar.value / maxBarValue) * 100)}%` }} />
                      </div>
                      <span className="tr-bar-val">{bar.value.toLocaleString('zh-CN')}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {available && typeof output === 'string' && !errorText && !ontologyMenu && !codeBlocks.length && !logTable && (
            <pre className="tr-text-pre">{output}</pre>
          )}

          {available && keyValues.length > 0 && !errorText && !ontologyMenu && !codeBlocks.length && !searchModel && !(logTable && logTable.groups.length) && (
            <div className="tr-section">
              <div className="tr-kv-grid tr-kv-standalone">
                {keyValues
                  .filter((kv) => !metrics?.cards.some((c) => c.label === kv.key))
                  .map((kv) => (
                    <div className="tr-kv-item" key={kv.key}>
                      <span className="tr-kv-key">{kv.key}</span>
                      <code className="tr-kv-val">{kv.value}</code>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {available && !hasSmartContent && !errorText && (
            <pre className="tr-raw-pre">{rawText || '（空结果）'}</pre>
          )}
        </div>
      )}
    </div>
  );
}
