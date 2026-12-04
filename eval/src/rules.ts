import { VERDICT_TERMS } from './dataset.js';

/**
 * 规则判定层（spec §6.3 硬门槛）：确定、免费、先于 judge。
 * verdict 词表从 dataset.ts 再导出，保证加题校验与判定同源（ledger Ruling）。
 */

export { VERDICT_TERMS };

export type RuleGateInput = {
  run: { completed: boolean; verdict: string | null; error: string | null };
  goldVerdict?: string;
  expectedScope?: { platform?: string; version?: string };
  actualBinding: { platform: string | null; version: string | null };
};

export type RuleGate = {
  passed: boolean;
  failures: string[];
  scope_mismatch: boolean;
};

export function evaluateRuleGate(input: RuleGateInput): RuleGate {
  const failures: string[] = [];
  if (!input.run.completed) {
    failures.push(`诊断未完成：${input.run.error ?? '无终态事件'}`);
  }
  if (input.run.completed && (!input.run.verdict || !(VERDICT_TERMS as readonly string[]).includes(input.run.verdict))) {
    failures.push(`verdict 不可解析或不在词表：${input.run.verdict ?? 'null'}`);
  }
  if (input.goldVerdict && input.run.verdict && input.run.verdict !== input.goldVerdict) {
    failures.push(`verdict 不一致：实际=${input.run.verdict}，gold=${input.goldVerdict}`);
  }
  // 范围归因（用户拍板：连范围推断一起测，推断错与诊断错分开统计）。
  let scopeMismatch = false;
  if (input.expectedScope) {
    const diffs: string[] = [];
    if (input.expectedScope.platform !== undefined && input.actualBinding.platform !== input.expectedScope.platform) {
      diffs.push(`platform 期望=${input.expectedScope.platform} 实际=${input.actualBinding.platform ?? '未绑定'}`);
    }
    if (input.expectedScope.version !== undefined && input.actualBinding.version !== input.expectedScope.version) {
      diffs.push(`version 期望=${input.expectedScope.version} 实际=${input.actualBinding.version ?? '未绑定'}`);
    }
    if (diffs.length > 0) {
      scopeMismatch = true;
      failures.push(`范围绑定不符：${diffs.join('；')}`);
    }
  }
  return { passed: failures.length === 0, failures, scope_mismatch: scopeMismatch };
}
