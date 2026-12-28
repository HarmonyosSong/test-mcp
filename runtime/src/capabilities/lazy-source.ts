import { z } from 'zod';

import { createTool } from '@mastra/core/tools';
import type { ToolsetsInput } from '@mastra/core/agent';

import type { CapabilityMcp, MastraToolsets } from './mcp.js';

/**
 * 懒源码会话：解决 Mastra toolsets 在 agent.stream 调用时固定、轮内不可热插拔的约束。
 *
 * 轮首即注册一组代理工具（schema 静态、与 repository MCP 工具合同一致）；
 * execute 时从持有器解析当前真实会话——未绑定返回 unbound 提示（软指引，
 * 替代原 client-observation-gate 的硬阻断）；prepare_source 绑定成功后
 * 调用 bind() 轮内替换真实会话（串行 dispatch 保证无并发执行）。
 *
 * 多平台槽位（设计 2026-12-08-multi-platform-source-slots）：incident（主绑定，默认）
 * + 按平台名的对照槽（harmony/android/ios），各端各绑一次、互不顶掉。
 * 代理工具 target 传平台名直接路由；'compare' 为兼容别名（最近绑定的对照平台）。
 * 未绑定平台明确报错，绝不静默回落事故端。
 */

type RepositorySession = {
  client: { disconnect(): Promise<void> };
  toolsets: MastraToolsets;
};

type ExecutableTool = {
  execute?: (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
};

export type ClientPlatform = 'harmony' | 'android' | 'ios';
export type SourceSlot = 'incident' | ClientPlatform;

const PLATFORM_LABEL: Record<ClientPlatform, string> = { harmony: '鸿蒙', android: '安卓', ios: 'iOS' };

const UNBOUND_HINT =
  '当前会话尚未绑定源码快照。请先调用 prepare_source 依据用户描述与已确认日志事实解析并绑定版本快照；' +
  '若仅需分析用户粘贴的日志或知识检索，可直接进行，无需源码。';

const COMPARE_UNBOUND_HINT =
  '对照端源码快照尚未绑定。需要跨端实现对比时，先调用 prepare_source 并传入目标平台的 ' +
  'platform（如 ios/android/harmony）绑定该端快照；之后源码工具传 target=平台名查阅，' +
  '或传 target="compare" 查阅最近绑定的对照端。';

function platformUnboundHint(platform: ClientPlatform): string {
  return `${PLATFORM_LABEL[platform]} 端源码快照尚未绑定。请先调用 prepare_source 并传 platform="${platform}" 绑定该端快照，再用 target="${platform}" 查阅。`;
}

export class LazySourceHolder {
  private current = new Map<SourceSlot, RepositorySession | null>();
  private binding = new Map<SourceSlot, Promise<void>>();
  /** 主绑定平台（incident 槽绑定时由调用方告知）：平台名 target 等于它时路由主槽。 */
  private mainPlatform: ClientPlatform | null = null;
  /** 最近绑定的对照平台：target='compare' 兼容别名指向它。 */
  private lastComparePlatform: ClientPlatform | null = null;

  constructor(
    private readonly provider: Pick<CapabilityMcp, 'createRepositorySession'>,
    private readonly conversationId: string,
  ) {}

  bound(slot: SourceSlot = 'incident'): boolean {
    return this.current.get(slot) != null;
  }

  /**
   * 绑定/换绑快照：关旧会话、开新会话。按槽位串行化以避免并发 bind 竞争。
   * incident 槽须带 platform（主绑定平台身份）；平台槽绑定即更新 compare 别名。
   */
  bind(snapshotPath: string, slot: SourceSlot = 'incident', platform?: ClientPlatform): Promise<void> {
    if (slot === 'incident') {
      this.mainPlatform = platform ?? null;
    } else {
      this.lastComparePlatform = slot;
    }
    const task = (this.binding.get(slot) ?? Promise.resolve()).then(async () => {
      const previous = this.current.get(slot) ?? null;
      this.current.set(slot, null);
      if (previous) await previous.client.disconnect().catch(() => undefined);
      this.current.set(slot, await this.provider.createRepositorySession(this.conversationId, snapshotPath));
    });
    this.binding.set(slot, task.catch(() => undefined));
    return task;
  }

  /** 释放指定槽位（主平台切换时清理旧对照身份）：关会话、清别名指向。 */
  async release(slot: SourceSlot): Promise<void> {
    await this.binding.get(slot)?.catch(() => undefined);
    const previous = this.current.get(slot) ?? null;
    this.current.delete(slot);
    this.binding.delete(slot);
    if (previous) await previous.client.disconnect().catch(() => undefined);
    if (slot === 'incident') this.mainPlatform = null;
    if (this.lastComparePlatform === slot) this.lastComparePlatform = null;
  }

  /** target 路由解析：平台名等于主绑定平台 → 主槽；compare 别名 → 最近对照平台。 */
  resolveSlot(target: unknown): { slot: SourceSlot } | { unbound: 'compare' | ClientPlatform } {
    if (target === 'compare') {
      const alias = this.lastComparePlatform;
      if (!alias || !this.bound(alias)) return { unbound: 'compare' };
      return { slot: alias };
    }
    if (target === 'harmony' || target === 'android' || target === 'ios') {
      if (target === this.mainPlatform) return { slot: 'incident' };
      if (!this.bound(target)) return { unbound: target };
      return { slot: target };
    }
    return { slot: 'incident' };
  }

  /** 从指定槽位当前会话的全部命名空间里按工具名解析真实工具。 */
  findTool(name: string, slot: SourceSlot = 'incident'): ExecutableTool | null {
    const session = this.current.get(slot);
    if (!session) return null;
    for (const tools of Object.values(session.toolsets)) {
      const tool = (tools as Record<string, ExecutableTool>)[name];
      if (tool?.execute) return tool;
    }
    return null;
  }

  async close(): Promise<void> {
    const slots = [...new Set([...this.current.keys(), ...this.binding.keys()])];
    await Promise.all(slots.map((slot) => this.binding.get(slot)?.catch(() => undefined)));
    await Promise.all(slots.map(async (slot) => {
      const previous = this.current.get(slot) ?? null;
      this.current.delete(slot);
      if (previous) await previous.client.disconnect().catch(() => undefined);
    }));
    this.binding.clear();
    this.mainPlatform = null;
    this.lastComparePlatform = null;
  }
}

type ProxySpec = {
  description: string;
  schema: z.ZodTypeAny;
  /** 未绑定时的定制提示（默认 UNBOUND_HINT）。 */
  unboundHint?: string;
  /** 是否支持 target 路由（parse_hilog 只面向事故端粘贴日志，不支持）。 */
  routable?: boolean;
};

/** 可路由工具的 target 参数：默认 incident（主绑定）；平台名直接路由该端槽位；compare 为兼容别名。 */
const TARGET_PARAM = {
  target: z.enum(['incident', 'compare', 'harmony', 'android', 'ios']).optional().describe(
    '源码快照路由：默认 incident（主绑定端）；跨端查阅直接传平台名（harmony/android/ios，需先 prepare_source 绑定该端）；' +
    'compare 为兼容别名，指向最近绑定的对照端。多端逻辑查询各端各绑一次、互不顶掉。',
  ),
};

const PROXY_TOOLS: Record<string, ProxySpec> = {
  read_project_file: {
    description:
      'Read one snapshot text file (fallback: prefer ontology_read by symbols for code methods). When truncated, continue from next_line. Up to five later disjoint additional_ranges share the line and character limits. Cite each returned range separately.',
    schema: z.object({
      relative_path: z.string().min(1),
      start_line: z.number().int().min(1).nullish(),
      end_line: z.number().int().min(1).nullish(),
      max_chars: z.number().int().positive().nullish(),
      additional_ranges: z.array(z.object({
        start_line:z.number().int().positive(),end_line:z.number().int().positive(),
      }).strict()).min(1).max(5).nullish(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  search_project_text: {
    description:
      'Case-insensitive literal substring search across ALL snapshot text files. Pass raw literal query text only: NEVER wrap query in quotes and never use regex syntax (e.g. pass blackListUser, not "blackListUser"). Narrow file_glob (e.g. "**/*.java") for speed. A complete empty result (matches=[], next_cursor=null, scan_limit_reached=false) means this literal is absent from the snapshot: do NOT retry the same string with quotes, different target or case variants. If a caller is not found after 1-2 informed keyword searches, report it as a snapshot gap and finish with existing read evidence.',
    schema: z.object({
      query: z.string().min(1),
      file_glob: z.string().nullish(),
      limit: z.number().int().positive().nullish(),
      cursor: z.string().nullish(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  get_symbol_menu: {
    description: 'AST method/function spans and URL string literals for snapshot files (navigation only, internal).',
    schema: z.object({
      relative_paths: z.array(z.string().min(1)).min(1).max(60),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  snapshot_file_index: {
    description: 'Full sorted text file path index for Ontology routing (metadata only, internal).',
    schema: z.object({
      pattern: z.string().optional(),
      max_files: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  list_project_files: {
    description: 'List text files inside the bound repository snapshot.',
    schema: z.object({
      pattern: z.string().optional(),
      limit: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  parse_hilog: {
    description: 'Extract errors, request-tagged INFO/WARN lines and file references from pasted hilog.',
    schema: z.object({
      log_text: z.string().min(1),
      limit: z.number().int().positive().optional(),
    }),
    unboundHint:
      '未绑定源码快照时 parse_hilog 不可用；用户粘贴的日志已在对话中，可直接阅读分析。' +
      '确需结构化解析并登记观测时，先调用 prepare_source 绑定快照。',
  },
  load_business_context: {
    description: 'Load repository-local skills, contracts, and module references relevant to an issue.',
    schema: z.object({
      query: z.string().min(1),
      limit: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  search_code_symbols: {
    description:
      'Search callable symbols (functions, methods, constructors, field initializers) in the optional code graph; navigation only, confirm with read_project_file. Builtin search does not index class/interface/struct/enum declarations: an empty result does not mean the class or file is absent. Use search_project_text (for example "class Name") to locate a file, then get_code_outline for callables. Copy a returned qn into trace_code_path.function_name.',
    schema: z.object({
      query: z.string().min(1),
      file_pattern: z.string().optional(),
      limit: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  get_code_outline: {
    description:
      'List indexed callable symbols in one snapshot file; navigation only, not evidence. Returned qn values are directly accepted by trace_code_path.function_name. If the file is unsupported, parse_errors are present, or the outline is empty (e.g. Objective-C++ mixed with C++), fall back to search_project_text and read_project_file.',
    schema: z.object({
      relative_path: z.string().min(1),
      limit: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
  trace_code_path: {
    description: 'function_name must be the exact qn returned by search_code_symbols or get_code_outline in this session; bare method names and file names are rejected. Builtin inbound traces accept preferred_caller as one exact relative supported-source path (for example src/Page.java), not a basename; it only prioritizes that file and never excludes other files. At inbound depth 2 use expand_components for upstream entries across multiple direct pages. Check component_site on direct rows for an extra caller of that same component method. Pass navigation.caller_page.next_cursor (direct) or navigation.method_page.next_cursor (match each component parent in current or prior pages) as caller_cursor for inbound, or navigation.callee_page.next_cursor as callee_cursor for outbound. Keep other arguments identical. Check additional_sites for repeated calls and use each site’s own callback and registration lines. For inherited_static read the derived class and base method. Verify in read_project_file.',
    schema: z.object({
      function_name: z.string().min(1),
      preferred_caller: z.string().min(1).max(320).optional(),
      expand_components: z.boolean().optional(),
      caller_cursor: z.string().regex(/^[a-f0-9]{32}$/).optional(),
      callee_cursor: z.string().regex(/^[a-f0-9]{32}$/).optional(),
      direction: z.enum(['inbound', 'outbound', 'both']).optional(),
      depth: z.number().int().positive().optional(),
      limit: z.number().int().positive().optional(),
      ...TARGET_PARAM,
    }),
    routable: true,
  },
};

const NAVIGATION_ONLY = new Set(['search_code_symbols', 'get_code_outline', 'trace_code_path']);

/** 代理工具组：命名空间与直接挂载 repository MCP 时一致，模型无感知。 */
export function createLazySourceToolset(
  holder: LazySourceHolder,
  options: { includeCodeNavigation?: boolean } = {},
): ToolsetsInput {
  const includeCodeNavigation = options.includeCodeNavigation ?? true;
  const tools: Record<string, ReturnType<typeof createTool>> = {};
  for (const [name, spec] of Object.entries(PROXY_TOOLS)) {
    // 未配置代码索引时直接隐藏导航工具，避免模型看到可用工具并误入不可用分支。
    if (!includeCodeNavigation && NAVIGATION_ONLY.has(name)) continue;
    tools[name] = createTool({
      id: name,
      description: spec.description,
      inputSchema: spec.schema,
      execute: async (args, context) => {
        // target 是代理层路由参数，下发前剥离；可选字段的 null 一并剔除，避免底层 Python MCP 非空标量校验报错。
        const { target, ...rest } = args as Record<string, unknown>;
        const cleanArgs = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null));
        // 不可路由工具（parse_hilog）永远走主槽；可路由工具显式解析，未绑定明确报错不静默回落。
        const resolved = spec.routable ? holder.resolveSlot(target) : { slot: 'incident' as SourceSlot };
        if ('unbound' in resolved) {
          return {
            status: 'unbound',
            limitation: resolved.unbound === 'compare' ? COMPARE_UNBOUND_HINT : platformUnboundHint(resolved.unbound),
          };
        }
        const slot = resolved.slot;
        const tool = holder.findTool(name, slot);
        if (!tool?.execute) {
          if (holder.bound(slot) && NAVIGATION_ONLY.has(name)) {
            return {
              status: 'unavailable',
              limitation: '代码导航索引未配置或不可用；请回退到 search_project_text 文本搜索。',
            };
          }
          return {
            status: 'unbound',
            limitation: slot === 'incident' ? (spec.unboundHint ?? UNBOUND_HINT) : platformUnboundHint(slot),
          };
        }
        return tool.execute(cleanArgs, context);
      },
    });
  }
  return { repository: tools };
}
