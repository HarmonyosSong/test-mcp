import type { LazySourceHolder } from '../capabilities/lazy-source.js';
import type { SourceSnapshotIdentity } from '../domain/schemas.js';

/**
 * 平台词提取与 prepare_source 绑定史——终稿校验器（final-answer-validator）
 * 与 eval 规则门（eval/src/harness.ts）共用的口径模块：
 * - mentionedPlatforms：用户问题提及了哪些端（多端题漏绑校验的输入）；
 * - bindingHistoryOf：本轮哪些端绑成功、哪些端尝试过但失败（打回只针对「从未尝试」）。
 */

export type Platform = 'harmony' | 'android' | 'ios';

/** 按客户端物理源码后缀判定所属端；.ts 等跨端共享后缀返回 undefined 交由挂载路由判断。 */
export function platformOfSourcePath(path: string | undefined | null): Platform | undefined {
  if (!path) return undefined;
  const clean = path.split(/[?#]/, 1)[0]!.toLowerCase();
  if (clean.endsWith('.ets')) return 'harmony';
  if (clean.endsWith('.kt') || clean.endsWith('.java')) return 'android';
  if (clean.endsWith('.m') || clean.endsWith('.mm')) return 'ios';
  return undefined;
}

/** Keep prepare_source's platform visible in the bounded tool-event summary. */
export function summarizeToolArguments(
  tool: string,
  args: Record<string, unknown>,
  limit = 500,
): string {
  const ordered = tool === 'prepare_source'
    ? {
      ...Object.fromEntries(['platform', 'version', 'form_factor'].flatMap(key =>
        key in args ? [[key, args[key]]] : [])),
      ...Object.fromEntries(Object.entries(args).filter(([key]) =>
        !['platform', 'version', 'form_factor'].includes(key))),
    }
    : args;
  const text = JSON.stringify(ordered, (_key, value) => value, 0) ?? String(ordered);
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** 平台词归一化：鸿蒙/HarmonyOS→harmony，iOS/苹果→ios，安卓→android（含繁体）。 */
const PLATFORM_WORDS: Array<{ platform: Platform; pattern: RegExp }> = [
  { platform: 'harmony', pattern: /鸿蒙|鴻蒙|harmony\s?os|harmony/i },
  { platform: 'ios', pattern: /\bios\b|苹果|蘋果/i },
  { platform: 'android', pattern: /安卓|android/i },
];

/**
 * 集合词：指全部三端（产品只有三个客户端）。与显式平台词取并集——
 * 「鸿蒙等多端」→ 全三端（审计 #3：旧实现显式词吞掉集合词，只绑鸿蒙即放行）。
 * 「两端/双端」不点名无法确定是哪两端，不在此表、不展开。
 */
const COLLECTIVE_ALL = /三端|3端|三个端|三平台|多端|多平台|全端|全平台|所有端|全部端|three\s+platforms|all\s+platforms/i;
const EACH_PLATFORM = /各端|各平台/;

/** 问题文本提及的平台集合（中文/英文/繁简/混写都算）。 */
export function mentionedPlatforms(text: string): Set<Platform> {
  // 集合词命中 → 全三端（是任何显式集合的超集，即并集）。
  if (COLLECTIVE_ALL.test(text)) {
    return new Set<Platform>(['harmony', 'android', 'ios']);
  }
  const found = new Set<Platform>();
  for (const { platform, pattern } of PLATFORM_WORDS) {
    if (pattern.test(text)) found.add(platform);
  }
  // “逐端核实鸿蒙和 Android……各端是否……”回指已经点名的两端。
  // 无明确前文或出现开放列举时，仍按全三端检查。
  const each = text.search(EACH_PLATFORM);
  if (each >= 0) {
    const before = text.slice(0,each);
    const pair = found.size === 2 && /逐端|两端|双端|这两个平台/.test(before) &&
      PLATFORM_WORDS.filter(({pattern})=>pattern.test(before)).length === 2;
    if (!pair || /等|包括|例如|比如|不限于/.test(before) || /等\s*各(?:端|平台)/.test(text)) {
      return new Set<Platform>(['harmony', 'android', 'ios']);
    }
  }
  return found;
}

/**
 * 追问轮 scope 继承（审计 #2）：本轮提问无平台词时（「继续」「那另一端呢」），
 * 继承最近一条含平台词的历史用户提问，避免多端 scope 在追问轮丢失。
 * 本轮已含平台词则用自己的 scope（更具体）；无历史平台词原样返回。
 * priorUserTexts 按时间正序；调用方负责先剥离群聊历史摘要。
 */
export function inheritPlatformScope(current: string, priorUserTexts: readonly string[]): string {
  if (mentionedPlatforms(current).size > 0) return current;
  for (let i = priorUserTexts.length - 1; i >= 0; i -= 1) {
    const prior = priorUserTexts[i]!;
    if (prior !== current && mentionedPlatforms(prior).size > 0) {
      return `${current}\n${prior}`;
    }
  }
  return current;
}

export type BindingHistory = {
  /** 可用绑定平台对应的尝试集合（本轮尝试 + 可用绑定）；打回只针对「从未尝试」。 */
  attempted: Set<Platform>;
  /** 可用绑定：本轮 prepare_source 成功 + 已挂载对照端 + 主绑定兜底（neverTried 判定用）。 */
  bound: Set<Platform>;
  /** 本轮 prepare_source 真绑成功的平台（校验6 守卫用：区分「本轮真绑过」与「仅历史可用」）。 */
  roundBound: Set<Platform>;
};

type BindingStep = {
  tool?: string;
  arguments_summary?: string | null;
  result_summary?: string | null;
};

type BindingConversation = {
  platform?: string | null;
  workspace_path?: string | null;
  compare_sources?: Partial<Record<Platform, { platform?: Platform }>> | null;
};

function jsonRecord(summary: string | null | undefined): Record<string, unknown> | null {
  if (!summary) return null;
  try {
    const value = JSON.parse(summary);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function platformFromArgumentsSummary(summary: string | null | undefined): Platform | undefined {
  const parsed = jsonRecord(summary);
  const value = parsed?.platform;
  if (value === 'harmony' || value === 'android' || value === 'ios') return value;
  const match = summary?.match(/[\"']platform[\"']\s*:\s*[\"'](harmony|android|ios)[\"']/);
  return match?.[1] as Platform | undefined;
}

function statusFromResultSummary(summary: string | null | undefined): string | undefined {
  const parsed = jsonRecord(summary);
  if (typeof parsed?.status === 'string') return parsed.status;
  return summary?.match(/[\"']status[\"']\s*:\s*[\"'](bound_compare|bound|unresolved|unavailable)[\"']/)?.[1];
}

/**
 * 从工具事件 + 会话绑定提取绑定史。
 * 绑定成败不看 ToolEvent.status（工具不抛错，unresolved 也是 completed），
 * 看 result_summary 首字段 status：bound/bound_compare 记成功；同端多次调用有一次成功即算。
 * 可用绑定（bound）并入轮首已挂载的 compare_sources（agent 可直接读、无需重绑，审计 #8）
 * 与主绑定兜底；roundBound 只记本轮 prepare_source 真绑成功，供守卫区分本轮engagement。
 */
export function bindingHistoryOf(
  steps: Iterable<BindingStep>,
  conversation?: BindingConversation,
): BindingHistory {
  const attempted = new Set<Platform>();
  const roundBound = new Set<Platform>();
  for (const step of steps) {
    if (step.tool !== 'prepare_source') continue;
    const platform = platformFromArgumentsSummary(step.arguments_summary);
    const status = statusFromResultSummary(step.result_summary);
    if (!platform) continue;
    attempted.add(platform);
    if (status === 'bound' || status === 'bound_compare') roundBound.add(platform);
  }
  const bound = new Set<Platform>(roundBound);
  // 已挂载对照端计入可用绑定（轮首恢复同源）：多轮对比直接读码不算「从未尝试」。
  for (const entry of Object.values(conversation?.compare_sources ?? {})) {
    if (entry?.platform) {
      bound.add(entry.platform);
      attempted.add(entry.platform);
    }
  }
  // 主绑定兜底（文本解析路径）：只补可用绑定与尝试，不点亮 roundBound 守卫。
  if (conversation?.platform && conversation.workspace_path) {
    for (const platform of mentionedPlatforms(conversation.platform)) {
      bound.add(platform);
      attempted.add(platform);
    }
  }
  return { attempted, bound, roundBound };
}

export type SourceMount = SourceSnapshotIdentity & { mount_path: string };
type SourceScope = {
  platform?: string | null;
  workspace_path?: string | null;
  repository_id?: string | null;
  resolved_commit?: string | null;
  source_repositories?: readonly SourceMount[];
  h5_sources?: readonly SourceMount[];
  compare_sources?: Partial<Record<Platform, SourceScope & { bound_at: string }>> | null;
};

export type SourceRoute = {
  platform: Platform | null;
  mounts: SourceMount[];
  key: string;
};

type SourceRouter = Pick<LazySourceHolder, 'resolveSlot' | 'bound'> & Partial<Pick<LazySourceHolder, 'findTool'>>;

/**
 * 读取获准后取一次真实路由，缓存、观测归属和零命中搜索共用这份快照。
 * 无代理的离线测试沿用轮首恢复对照槽的顺序，取最后绑定的对照端。
 */
export function sourceRouteOf(scope: SourceScope, target: unknown, router?: SourceRouter): SourceRoute | null {
  const main = scope.platform ? [...mentionedPlatforms(scope.platform)][0] ?? null : null;
  let slot: Platform | 'incident' = 'incident';
  if (router) {
    const route = router.resolveSlot(target);
    if ('unbound' in route || !router.bound(route.slot)) return null;
    slot = route.slot;
  } else if (target === 'compare') {
    const latest = Object.values(scope.compare_sources ?? {})
      .filter(item => item && item.platform !== main)
      .sort((a, b) => a.bound_at.localeCompare(b.bound_at)).at(-1);
    if (!latest?.platform) return null;
    slot = latest.platform as Platform;
  } else if ((target === 'harmony' || target === 'ios' || target === 'android') && target !== main) {
    slot = target;
  }
  const binding = slot === 'incident' ? scope : scope.compare_sources?.[slot];
  if (!binding) return null;
  const platform = slot === 'incident' ? main : slot;
  const mounts: SourceMount[] = [...(binding.source_repositories ?? [])];
  if (!mounts.length && binding.workspace_path && binding.repository_id && binding.resolved_commit) {
    mounts.push({ repository_id: binding.repository_id, resolved_commit: binding.resolved_commit, mount_path: '' });
  }
  if (slot === 'incident') mounts.push(...(scope.h5_sources ?? []));
  if (!mounts.length) return null;
  const key = JSON.stringify([platform, mounts.map(repo => [repo.repository_id, repo.resolved_commit, repo.mount_path])]);
  return { platform, mounts, key };
}

type SourceObservation = {
  kind?: string;
  source?: string;
  location?: string | null;
  source_context?: Partial<SourceSnapshotIdentity> | null;
  observation_context?: Record<string, unknown>;
};

/** Resolve by repository and commit. When a shared library is mounted on multiple
 * clients, a legacy record without routing metadata must not count for all of them. */
export function sourcePlatforms<T extends string>(entry: SourceObservation, mounts: ReadonlyMap<T, readonly SourceSnapshotIdentity[]>): T[] {
  const identity = entry.source_context;
  if (!identity?.repository_id || !identity.resolved_commit || (entry.kind && entry.kind !== 'source')
    || !['mcp:read_project_file', 'mcp:search_project_text'].includes(entry.source ?? '')) return [];
  const matches: T[] = [];
  for (const [platform, repos] of mounts) {
    if (repos.some(repo => repo.repository_id === identity.repository_id &&
      repo.resolved_commit === identity.resolved_commit)) matches.push(platform);
  }
  // Composite workspace: file_platform records the physical client language when model read via default incident slot.
  const filePlatform = entry.observation_context?.file_platform;
  if (typeof filePlatform === 'string' && matches.length) return [filePlatform as T];
  const platforms = entry.observation_context?.source_platforms;
  if (Array.isArray(platforms)) return matches.filter(platform => platforms.includes(platform));
  return matches.length === 1 ? matches : [];
}

function clientMounts(scope: SourceScope, router?: SourceRouter) {
  const mounts = new Map<Platform, SourceMount[]>();
  for (const platform of ['harmony', 'android', 'ios'] as const) {
    const route = sourceRouteOf(scope, platform, router);
    if (!route || route.platform !== platform) continue;
    const clients = route.mounts.filter(mount => !scope.h5_sources?.includes(mount));
    if (clients.length) mounts.set(platform, clients);
  }
  return mounts;
}

export function evidencedPlatformsOf(
  entries: Iterable<SourceObservation>,
  scope: SourceScope,
  emptySearches: ReadonlySet<string> = new Set(),
  router?: SourceRouter,
): Set<Platform> {
  const result = new Set<Platform>();
  const mounts = clientMounts(scope, router);
  for (const entry of entries) {
    for (const platform of sourcePlatforms(entry, mounts)) result.add(platform);
    if (result.size === mounts.size) break;
  }
  if (emptySearches.size) {
    for (const platform of mounts.keys()) {
      const route = sourceRouteOf(scope, platform, router);
      if (route && emptySearches.has(route.key)) result.add(platform);
    }
  }
  return result;
}

/** Empty searches are exploration, but never produce an ID to cite. */
export function platformReferences(
  entries: Iterable<SourceObservation & { id: string; kind: string }>, scope: SourceScope, router?: SourceRouter,
): Map<Platform, Set<string>> {
  const result = new Map<Platform, Set<string>>();
  const mounts = clientMounts(scope, router);
  for (const entry of entries) {
    for (const platform of sourcePlatforms(entry, mounts)) {
      const ids = result.get(platform) ?? new Set<string>();
      ids.add(entry.id);
      result.set(platform, ids);
    }
  }
  return result;
}
