import { VERDICT_TERMS } from './dataset.js';

/**
 * 规则判定层（spec §6.3 硬门槛）：确定、免费、先于 judge。
 * verdict 词表从 dataset.ts 再导出，保证加题校验与判定同源（ledger Ruling）。
 */

export { VERDICT_TERMS };

export type RuleGateInput = {
  run: { completed: boolean; verdict: string | null; error: string | null };
  goldVerdict?: string;
  expectedScope?: { platform?: string; version?: string; platforms?: string[] };
  actualBinding: { platform: string | null; version: string | null };
  /** 本遍成功绑定过的平台集合（harness 从终稿 steps 的 prepare_source 事件提取）。 */
  actualBoundPlatforms?: string[];
  /** 报告引用了但证据快照中不存在的 ev- 编号（harness 确定性提取；引用造假属诊断失败，不归范围桶）。 */
  missingEvidenceCitations?: string[];
  missingPlatformCitations?: string[];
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
  if (input.missingEvidenceCitations && input.missingEvidenceCitations.length > 0) {
    failures.push(`引用了不存在的证据编号：${input.missingEvidenceCitations.join('、')}`);
  }
  if (input.missingPlatformCitations?.length && input.run.verdict !== '工具异常') {
    failures.push('已有源码观测但正文缺少对应平台引用：' + input.missingPlatformCitations.join('、'));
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
    // 多端对比题：成功绑定集合必须覆盖期望平台（绑定问题同归范围桶）。
    if (input.expectedScope.platforms !== undefined) {
      const bound = new Set(input.actualBoundPlatforms ?? []);
      const missing = input.expectedScope.platforms.filter((platform) => !bound.has(platform));
      if (missing.length > 0) {
        diffs.push(`多端绑定缺失：期望=${input.expectedScope.platforms.join('/')} 成功绑定=${[...bound].sort().join('/') || '无'} 缺=${missing.join('/')}`);
      }
    }
    if (diffs.length > 0) {
      scopeMismatch = true;
      failures.push(`范围绑定不符：${diffs.join('；')}`);
    }
  }
  return { passed: failures.length === 0, failures, scope_mismatch: scopeMismatch };
}
