import type { Progress } from './investigation.js';
import type { Platform } from './source-binding.js';
import { comparisonHint, requestHint, type RequestTarget } from './request-evidence.js';
import { investigationScopeHint, type InvestigationScopeAssessment } from './investigation-scope.js';
import type { SourceNavigationPlan } from './source-navigation-plan.js';

type PlanState = {
  request?: { targets: RequestTarget[]; matched: number; serverOutcome: boolean; ambiguousAttempt?:boolean };
  progress?: Progress;
  missing: Platform[];
  logIncomplete: boolean;
  stalled: boolean;
  observed: boolean;
  callsLeft: number;
  failuresLeft: number;
  millisecondsLeft?: number;
  scope?: InvestigationScopeAssessment;
  navigation?: SourceNavigationPlan;
};

// Only static instructions, counts and normalized platform names reach system messages.
// Never elevate a model note, a tool payload or a historical claim to an instruction.
export const PLAN_PREFIX = '【当前调查提示】';
export function investigationHint(state: PlanState): string {
  const { progress, callsLeft, failuresLeft, millisecondsLeft } = state;
  const scopeHint = state.scope ? investigationScopeHint(state.scope) : '';
  const navigationHint = state.navigation?.suggested ? state.navigation.hint : '';
  if (callsLeft <= 0 || failuresLeft <= 0 || (millisecondsLeft ?? Infinity) <= 0) {
    return PLAN_PREFIX + [scopeHint, '工具预算已用尽。用现有证据收尾，明确未验证项。'].filter(Boolean).join('');
  }
  const hints: string[] = scopeHint ? [scopeHint] : [];
  if (navigationHint) hints.push(navigationHint);
  if (state.request?.ambiguousAttempt) hints.push('同一编号下有多个 attempt 且分支不同。逐次引用日志并保留差异，未指定实际尝试时判定证据不足，追问 attempt 或时间。');
  else if (state.request?.serverOutcome) hints.push('本轮核实服务端结果。客户端发送标记只证明本地步骤；没有对应响应或远端依据时判定证据不足，重引对应日志和源码。');
  else if (state.request) hints.push(state.request.targets.length > 1
    ? comparisonHint(state.request.targets.length, state.request.matched)
    : requestHint(state.request.targets[0]!, !!state.request.matched));
  if (callsLeft <= 3 || failuresLeft <= 1 || (millisecondsLeft ?? Infinity) <= 15_000) {
    hints.push('预算紧张，只保留最能改变判定的一项检查，证据够用就收尾。');
  }
  if (state.missing.length) hints.push(state.missing.join('、') + ' 尚无匹配当前版本的源码取证，不能从其他端外推。');
  if (state.logIncomplete) hints.push('日志覆盖不完整，核实缺失侧和时间窗，不能以未命中证明未发生。');
  if (state.stalled) hints.push('近期检查无新增，换用独立来源或追问一个决定性条件，避免重复。');
  const pending = progress?.hypotheses.filter(item => item.status === 'pending').length ?? 0;
  const supported = progress?.hypotheses.filter(item => item.status === 'supported').length ?? 0;
  if (supported > 1 || (supported && pending)) {
    hints.push('有多个候选，优先核对能区分它们的触发条件或反例。若证据冲突，保留分歧。');
  } else if (pending) {
    hints.push('仍有' + pending + '项待验证，结合调查记录选择可证伪的检查，无法验证时注明缺口。');
  } else if (progress && (progress.gaps.length || progress.next_checks.length)) {
    hints.push('对照调查记录核实未解决的缺口，跳过已完成的检查。');
  }
  if (!hints.length) return '';
  if (!state.observed) hints.push('本轮尚无有效工具观测。');
  return PLAN_PREFIX + hints.join('');
}
