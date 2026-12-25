import type { ToolsetsInput } from "@mastra/core/agent";
import type { TurnDeps } from "./deps.js";

export type ToolLike = {
  execute?: (...args: any[]) => any;
  [key: string]: any;
};

export interface SystemSection {
  content: string;
}

/**
 * TS 版 Compass Capability：每个横切关注点独立实现自己的钩子，
 * 通过 composePrepareStep 与 composeToolsets 两个桥接器挂进 Mastra。
 * 规则：只返回提示片段或包装工具，绝不直接改写用户消息历史。
 */
export interface DiagnosisCapability {
  readonly id: string;
  /** 每次模型请求生成动态 system 片段（按注册顺序追加到既有 systemMessages 之后）。 */
  systemSections?(ctx: TurnDeps): Array<string | undefined | null>;
  /** 过滤当前模型可见工具名；返回 undefined 表示不干预。 */
  activeTools?(ctx: TurnDeps, toolNames: string[]): string[] | undefined;
  /** 在已包装工具外层追加包装（按注册顺序逐个叠加，后注册的在最外层）。 */
  wrapTool?(ctx: TurnDeps, server: string, name: string, tool: ToolLike): ToolLike;
  /** Mastra fullStream 的 tool-call 事件。 */
  onModelToolCall?(ctx: TurnDeps, call: { id: string; name: string; args: Record<string, unknown> }): void;
  /** Mastra fullStream 的 tool-result / tool-error 事件（在工具统计与事件生成前触发）。 */
  onToolResult?(ctx: TurnDeps, result: {
    id: string;
    name: string;
    args: Record<string, unknown>;
    value: unknown;
    isError: boolean;
    kind: "result" | "error";
  }): void;
}

export interface PrepareStepBridgeOptions {
  /** 每次 prepareStep 先从 systemMessages 剔除的托管前缀（避免跨步重复叠加）。 */
  replacePrefixes: readonly string[];
  /** 返回非 undefined 时作为 activeTools 参与交集计算。 */
  extraActiveTools?: (deps: TurnDeps, toolNames?: string[]) => string[] | undefined;
}

export function composeToolsets(
  deps: TurnDeps,
  capabilities: readonly DiagnosisCapability[],
  toolsets: ToolsetsInput,
): ToolsetsInput {
  const result: Record<string, Record<string, ToolLike>> = {};
  for (const [server, tools] of Object.entries(toolsets)) {
    result[server] = {};
    for (const [name, tool] of Object.entries(tools as Record<string, ToolLike>)) {
      let wrapped: ToolLike = tool;
      for (const capability of capabilities) {
        if (capability.wrapTool) wrapped = capability.wrapTool(deps, server, name, wrapped);
      }
      result[server]![name] = wrapped;
    }
  }
  return result as unknown as ToolsetsInput;
}

/**
 * 对应 Compass 各 Capability.get_instructions() / prepare_tools() 的统一出口。
 * 有 Capability 产生提示或过滤工具时返回 systemMessages 与 activeTools。
 */
export function createPrepareStepBridge(
  deps: TurnDeps,
  capabilities: readonly DiagnosisCapability[],
  options: PrepareStepBridgeOptions,
) {
  // Mastra 会把 prepareStep 返回的 systemMessages 持久化进 messageList 并带入下一步；
  // 记录本桥接器产出过的片段正文并在后续步骤先剔除，保证任何 capability 片段都不会跨步叠加。
  const emittedSections = new Set<string>();
  return ({ systemMessages, tools }: { systemMessages: Array<{ role: string; content: unknown }>; tools?: Record<string, unknown> }) => {
    let removedManaged = false;
    const base = systemMessages.filter((message) => {
      const content = message.content;
      if (typeof content !== "string") return true;
      const managed = emittedSections.has(content) || options.replacePrefixes.some((prefix) => content.startsWith(prefix));
      if (managed) removedManaged = true;
      return !managed;
    });
    for (const capability of capabilities) {
      if (!capability.systemSections) continue;
      for (const section of capability.systemSections(deps)) {
        if (section) {
          base.push({ role: "system", content: section });
          emittedSections.add(section);
        }
      }
    }

    const toolNames = tools ? Object.keys(tools) : undefined;
    let activeTools = options.extraActiveTools?.(deps, toolNames);
    if (toolNames) {
      for (const capability of capabilities) {
        if (!capability.activeTools) continue;
        const filtered = capability.activeTools(deps, toolNames);
        if (filtered) activeTools = activeTools ? activeTools.filter((n) => filtered.includes(n)) : filtered;
      }
    }

    if (!activeTools && !removedManaged && base.length === systemMessages.length) return undefined;
    return { activeTools, systemMessages: base };
  };
}
