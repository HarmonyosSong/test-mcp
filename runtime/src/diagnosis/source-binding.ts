/**
 * 平台词提取与 prepare_source 绑定史——终稿校验器（final-answer-validator）
 * 与 eval 规则门（eval/src/harness.ts）共用的口径模块：
 * - mentionedPlatforms：用户问题提及了哪些端（多端题漏绑校验的输入）；
 * - bindingHistoryOf：本轮哪些端绑成功、哪些端尝试过但失败（打回只针对「从未尝试」）。
 */

export type Platform = 'harmony' | 'android' | 'ios';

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
const COLLECTIVE_ALL = /三端|3端|三个端|三平台|多端|多平台|各端|各平台|全端|全平台|所有端|全部端|three\s+platforms|all\s+platforms/i;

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
    const platform = step.arguments_summary?.match(/"platform"\s*:\s*"(harmony|android|ios)"/)?.[1] as Platform | undefined;
    const status = step.result_summary?.match(/"status"\s*:\s*"(bound_compare|bound|unresolved|unavailable)"/)?.[1];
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
