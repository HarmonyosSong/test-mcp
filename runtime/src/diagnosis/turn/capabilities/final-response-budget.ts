import type { DiagnosisCapability } from "../capability.js";
import type { TurnDeps } from "../deps.js";

const DEFAULT_STEP_RESERVE = 3;

const FINAL_RESPONSE_INSTRUCTION = "已进入本轮最终回答预算区，服务端已关闭所有工具。" +
  "请立即基于本轮已取得的证据回答，明确区分已确认事实、推测与证据缺口，不再请求工具。";

/**
 * 对应 Compass FinalResponseBudget：在 maxSteps 进入预留区前关闭函数工具。
 * 缺省开启（input.finalResponseBudget.enabled 默认视为 true），显式传 enabled: false 可关闭。
 */
export class FinalResponseBudgetCapability implements DiagnosisCapability {
  readonly id = "final-response-budget";
  private readonly maxSteps: number;

  constructor(maxSteps = 96) {
    this.maxSteps = maxSteps;
  }

  isActive(ctx: TurnDeps): boolean {
    const option = ctx.input.finalResponseBudget;
    if (option?.enabled === false) return false;
    const reserve = option?.stepReserve ?? DEFAULT_STEP_RESERVE;
    return ctx.counters.modelRequests >= this.maxSteps - reserve;
  }

  activeTools(ctx: TurnDeps, _toolNames: string[]): string[] | undefined {
    return this.isActive(ctx) ? [] : undefined;
  }

  systemSections(ctx: TurnDeps): string[] {
    return this.isActive(ctx) ? [FINAL_RESPONSE_INSTRUCTION] : [];
  }
}
