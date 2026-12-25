import type { DiagnosisCapability } from "../capability.js";
import type { TurnDeps } from "../deps.js";

const DEVICE_LOG_TOOLS = new Set(["search_both_logs", "cloud_search", "query"]);

/** 收集模型发起的线上日志查询参数，供终稿双侧覆盖与日志查询一致性校验使用。 */
export class LogQueryTrackingCapability implements DiagnosisCapability {
  readonly id = "log-query-tracking";

  onModelToolCall(ctx: TurnDeps, call: { name: string; args: Record<string, unknown> }): void {
    const { name, args } = call;
    if (!DEVICE_LOG_TOOLS.has(name)) return;
    if (typeof args.query === "string" && args.query.trim()) {
      ctx.logQueries.push(args.query.trim());
    }
    const cloud = args.cloud;
    if (cloud && typeof cloud === "object" && !Array.isArray(cloud)) {
      if (name === "search_both_logs") ctx.searchBothWithCloud = true;
      const cloudQuery = (cloud as Record<string, unknown>).query;
      if (typeof cloudQuery === "string" && cloudQuery.trim()) {
        ctx.logQueries.push(cloudQuery.trim());
      }
    }
  }
}
