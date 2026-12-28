import { AstMenuCache, extractStringListPayload } from "./ontology.js";

type SourceSlot = "incident" | "harmony" | "android" | "ios";

type ExecutableTool = {
  execute?: (args: Record<string, unknown>, context?: unknown) => Promise<unknown>;
};

/** 与 LazySourceHolder 的最小结构接口（单测可直接 mock）。 */
export interface SlotHolderLike {
  bound(slot?: SourceSlot): boolean;
  resolveSlot(target: unknown): { slot: SourceSlot } | { unbound: unknown };
  findTool?(name: string, slot?: SourceSlot): ExecutableTool | null;
}

export interface OntologyPlatformHandle {
  /** 传给 read_project_file 等懒代理工具的 target：主槽省略（走 incident），对照槽为平台名。 */
  target?: string;
  /** 该句柄对应的源码平台标签（harmony/android/ios）。 */
  platform: string;
  /** 实时查询该端槽位当前是否已绑定（支持轮内 prepare_source 新绑后立即生效）。 */
  bound(): boolean;
  /** 该端快照的全量文本文件索引（绑定期间轮内缓存）。 */
  fileIndex(): Promise<string[]>;
  /** 该端槽位独立的 AST 菜单缓存（绝不跨端混用菜单）。 */
  astCache: AstMenuCache;
}

export interface OntologySlotResolver {
  /** 按目标平台取句柄；platform 为空时默认取事故主槽（incident）。 */
  forPlatform(platform?: string | null): OntologyPlatformHandle;
  /** 主绑定端平台标签（如 harmony）。 */
  mainPlatform(): string;
  /** 当前已绑定可读的平台列表（harmony/android/ios 中已绑定的部分）。 */
  boundPlatforms(): string[];
  isPlatformBound(platform?: string | null): boolean;
}

export interface OntologySlotResolverOptions {
  holder: SlotHolderLike;
  mainPlatform: () => string | null | undefined;
  /** 懒代理底层工具（带 guard 包装），作为会话内工具缺失时的兜底。 */
  fallbackTools?: Record<string, ExecutableTool | undefined>;
  abortSignal?: AbortSignal;
}

const CLIENT_PLATFORMS = ["harmony", "android", "ios"] as const;

function cleanCodePaths(files: string[]): string[] {
  return [...new Set(files.map((f) => f.replace(/^\.\//, "")).filter(Boolean))].sort();
}

export function createOntologySlotResolver(options: OntologySlotResolverOptions): OntologySlotResolver {
  const { holder, abortSignal } = options;
  const fallback = options.fallbackTools ?? {};
  const caches = new Map<SourceSlot, { astCache: AstMenuCache; filesPromise?: Promise<string[]> }>();

  const slotCacheFor = (slot: SourceSlot, target?: string) => {
    let entry = caches.get(slot);
    if (!entry) {
      const astCache = new AstMenuCache(async ({ relative_paths }) => {
        const direct = holder.findTool?.("get_symbol_menu", slot);
        if (direct?.execute) return direct.execute({ relative_paths }, { abortSignal });
        const proxy = fallback.get_symbol_menu;
        if (proxy?.execute) {
          return proxy.execute({ relative_paths, ...(target ? { target } : {}) }, { abortSignal });
        }
        return { files: [] };
      });
      entry = { astCache };
      caches.set(slot, entry);
    }
    return entry;
  };

  const loadFilesFor = async (slot: SourceSlot, target?: string): Promise<string[]> => {
    const directArgs = { pattern: "**/*", max_files: 50_000 };
    const directIndex = holder.findTool?.("snapshot_file_index", slot);
    if (directIndex?.execute) {
      try {
        const raw = await directIndex.execute(directArgs, { abortSignal });
        const found = extractStringListPayload(raw, "files");
        if (found?.length) return cleanCodePaths(found);
      } catch {
        // 回退代理工具
      }
    }
    for (const name of ["snapshot_file_index", "list_project_files"] as const) {
      const direct = holder.findTool?.(name, slot);
      if (direct?.execute) {
        try {
          const args = name === "list_project_files" ? { pattern: "**/*", limit: 50_000 } : directArgs;
          const found = extractStringListPayload(await direct.execute(args, { abortSignal }), "files");
          if (found?.length) return cleanCodePaths(found);
        } catch {
          // 继续尝试代理兜底
        }
      }
      const proxy = fallback[name];
      if (proxy?.execute) {
        try {
          const base = name === "list_project_files" ? { pattern: "**/*", limit: 50_000 } : directArgs;
          const found = extractStringListPayload(
            await proxy.execute({ ...base, ...(target ? { target } : {}) }, { abortSignal }),
            "files",
          );
          if (found?.length) return cleanCodePaths(found);
        } catch {
          // 继续下一候选
        }
      }
    }
    return [];
  };

  const resolve = (platform?: string | null): { slot: SourceSlot; target?: string; label: string; keyPlatform: string } => {
    const requested = platform === "harmony" || platform === "android" || platform === "ios" ? platform : null;
    if (!requested) {
      return { slot: "incident", target: undefined, label: options.mainPlatform() ?? "incident", keyPlatform: "__incident__" };
    }
    const r = holder.resolveSlot(requested);
    if ("unbound" in r) {
      // 未绑定对照槽：target 用请求的平台名，bound() 每次实时问 holder。
      return { slot: requested, target: requested, label: requested, keyPlatform: requested };
    }
    const target = r.slot === "incident" ? undefined : requested;
    return { slot: r.slot, target, label: requested, keyPlatform: r.slot === "incident" ? "__incident__" : requested };
  };

  const isHandleBound = (platform?: string | null): boolean => {
    if (!platform) {
      try {
        const r = holder.resolveSlot("incident");
        return "slot" in r && holder.bound(r.slot);
      } catch {
        return holder.bound("incident");
      }
    }
    try {
      const r = holder.resolveSlot(platform);
      return "slot" in r && holder.bound(r.slot);
    } catch {
      return false;
    }
  };

  return {
    mainPlatform: () => options.mainPlatform() || "harmony",
    isPlatformBound: (platform) => isHandleBound(platform),
    boundPlatforms: () => CLIENT_PLATFORMS.filter((p) => isHandleBound(p)),
    forPlatform: (platform) => {
      const r = resolve(platform);
      const bound = () => isHandleBound(platform ?? null);
      const entry = slotCacheFor(r.slot, r.target);
      return {
        target: r.target,
        platform: r.label,
        bound,
        astCache: entry.astCache,
        fileIndex: async () => {
          if (!bound()) return [];
          if (!entry.filesPromise) {
            entry.filesPromise = loadFilesFor(r.slot, r.target).then((files) => {
              if (!files.length) entry.filesPromise = undefined;
              return files;
            });
          }
          return entry.filesPromise;
        },
      };
    },
  };
}
