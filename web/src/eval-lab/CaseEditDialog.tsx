import type { ChangeEvent } from 'react';

import { CASE_VERDICT_OPTIONS, extractTraceFromTraceJson, type CaseForm } from './utils';
import './styles.css';

/**
 * 题目编辑弹层（共享组件）：评测实验室「新增/编辑」与会话侧「存为评测题」共用。
 * 从 EvalLabPage 内嵌弹层原样抽出（2026-12-08），字段/文案/交互不变；
 * 保存逻辑留在调用方（onSave），本组件只管渲染、字段回调与 trace 文件提取。
 */

export type CaseEditDialogProps = {
  title: string;
  review?: { archived?: boolean; note: string; cause?: string; trace: string[] };
  form: CaseForm;
  onChange: (form: CaseForm) => void;
  onSave: () => void;
  onClose: () => void;
  /** true → 保存按钮禁用 + 文案「保存中…」。 */
  saving?: boolean;
  /** 非空 → actions 上方红字展示（保存失败等，弹层不关）。 */
  error?: string | null;
  /** 有则渲染「目标题库文件」下拉（会话侧选文件；评测实验室沿用页面已选文件不传）。 */
  fileSelector?: { files: string[]; value: string; onChange: (file: string) => void };
  /** trace 文件提取成功提示。 */
  onNotice?: (text: string) => void;
  /** trace 文件解析失败。 */
  onError?: (message: string) => void;
  /** trace 自动提取状态注记（加载中/已预填 N 步/失败/无成功步骤）：渲染在弹层内 trace 上传入口旁，
   *  不走页面横幅——横幅在遮罩下且 8s 过期，弹层编辑期间不可达（审查 Important 3）。 */
  traceNote?: string | null;
};

export function CaseEditDialog({
  title,
  review,
  form,
  onChange,
  onSave,
  onClose,
  saving,
  error,
  fileSelector,
  onNotice,
  onError,
  traceNote,
}: CaseEditDialogProps) {
  // 上传 trace 留档 JSON（reports/traces/*.json 或 AI 调试面板导出）→ 提取链路回填（纯前端解析，文件不出浏览器）。
  const importTraceFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const lines = extractTraceFromTraceJson(await file.text());
      onChange({ ...form, trace_text: lines.join('\n') });
      onNotice?.(`已从 ${file.name} 提取 ${lines.length} 步链路，确认后随表单保存。`);
    } catch (traceError) {
      onError?.(traceError instanceof Error ? traceError.message : String(traceError));
    }
  };

  return (
    <div className="eval-lab-dialog-backdrop" onClick={onClose}>
      <div className="eval-lab-dialog" onClick={(event) => event.stopPropagation()}>
        <h3>{title}</h3>
        {review && (
          <section className="eval-lab-review">
            <p>{review.note}</p>
            {review.cause && <>
              <p><strong>{review.archived ? '案例复核结论' : '反馈中的实际根因'}</strong>　{review.cause}</p>
              <button type="button" className="secondary-button"
                onClick={() => onChange({ ...form, root_cause: review.cause! })}>{review.archived ? '采用复核根因' : '采用反馈根因'}</button>
            </>}
            {review.trace.length > 0 && (
              <details>
                <summary>原排查记录 · {review.trace.length} 步</summary>
                <ol>{review.trace.map((step, index) => <li key={index}>{step}</li>)}</ol>
                <button type="button" className="secondary-button"
                  onClick={() => onChange({ ...form, trace_text: review.trace.join('\n') })}>
                  已核实，填入正确链路
                </button>
              </details>
            )}
          </section>
        )}
        {(
          [
            ['id', '题 id（字母数字 ._-）', 'input'],
            ['question', '题干（版本号写进题干）', 'textarea'],
            ['platform', '平台（harmony/android/ios，可空）', 'input'],
            ['version', '版本（如 7.106.0，可空）', 'input'],
            ['platforms_text', '多端对比平台（空格/逗号分隔，如 harmony android ios，可空）', 'input'],
            ['root_cause', 'gold 根因', 'textarea'],
            ['key_facts_text', 'gold 关键事实（每行一条）', 'textarea'],
            ['trace_text', 'gold 正确链路参考（每行一步，可空；可从 run 明细「存为 gold.trace」）', 'textarea'],
            ['evidence_conflicts_text', 'gold 冲突证据（JSON 数组，可空，字段为 id/description/observation_a/observation_b）', 'textarea'],
            ['evidence_valid_until', '证据有效期（如 2026-03-01，可空）', 'input'],
          ] as Array<[keyof CaseForm, string, 'input' | 'textarea']>
        ).map(([field, label, kind]) => (
          <label key={field} className="eval-lab-field">
            {label}
            {kind === 'input' ? (
              <input
                readOnly={field === 'id' && review?.archived}
                value={form[field]}
                onChange={(event) => onChange({ ...form, [field]: event.target.value })}
              />
            ) : (
              <textarea
                rows={field === 'question' ? 3 : field === 'evidence_conflicts_text' ? 8 : 4}
                value={form[field]}
                onChange={(event) => onChange({ ...form, [field]: event.target.value })}
              />
            )}
          </label>
        ))}
        <label className="eval-lab-field">
          gold verdict（可空）
          <select
            value={form.verdict}
            onChange={(event) => onChange({ ...form, verdict: event.target.value })}
          >
            <option value="">不校验判定</option>
            {CASE_VERDICT_OPTIONS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        {fileSelector && (
          <label className="eval-lab-field">
            目标题库文件
            <select
              value={fileSelector.value}
              onChange={(event) => fileSelector.onChange(event.target.value)}
            >
              {fileSelector.files.map((file) => <option key={file} value={file}>{file}</option>)}
            </select>
          </label>
        )}
        <label className="eval-lab-field">
          或从 trace 文件提取链路（reports/traces 留档 或 AI 调试面板「导出 JSON」，纯前端解析）
          <input type="file" accept=".json,application/json" onChange={(event) => void importTraceFile(event)} />
        </label>
        {traceNote && <div className="eval-lab-trace-note" role="status">{traceNote}</div>}
        {error && <div className="eval-lab-notice error">{error}</div>}
        <div className="eval-lab-dialog-actions">
          <button type="button" className="secondary-button" onClick={onClose}>取消</button>
          <button type="button" className="secondary-button" disabled={saving === true} onClick={onSave}>
            {saving === true ? '保存中…' : !review ? '保存'
              : form.root_cause.trim().startsWith('（待人工补') ? '保存草稿' : '确认并保存题目'}
          </button>
        </div>
      </div>
    </div>
  );
}
