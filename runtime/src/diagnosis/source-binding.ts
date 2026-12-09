/**
 * 平台词提取与 prepare_source 绑定史——终稿校验器（final-answer-validator）
 * 与 eval 规则门（eval/src/harness.ts）共用的口径模块：
 * - mentionedPlatforms：用户问题提及了哪些端（多端题漏绑校验的输入）；
 * - bindingHistoryOf：本轮哪些端绑成功、哪些端尝试过但失败（打回只针对「从未尝试」）。
 */

export type Platform = 'harmony' | 'android' | 'ios';

/** 平台词归一化：鸿蒙/HarmonyOS→harmony，iOS/苹果→ios，安卓→android。 */
const PLATFORM_WORDS: Array<{ platform: Platform; pattern: RegExp }> = [
  { platform: 'harmony', pattern: /鸿蒙|harmony\s?os|harmony/i },
  { platform: 'ios', pattern: /\bios\b|苹果/i },
  { platform: 'android', pattern: /安卓|android/i },
];

/** 问题文本提及的平台集合（中文/英文/混写都算）。 */
export function mentionedPlatforms(text: string): Set<Platform> {
  const found = new Set<Platform>();
  for (const { platform, pattern } of PLATFORM_WORDS) {
    if (pattern.test(text)) found.add(platform);
  }
  // 集合词兜底（conv-2937fb9153：「三端跨续报逻辑」不点名，漏绑校验曾被绕过）：
  // 未显式点名任何端时，「三端/3端/多端/各端/全端」指全部三端（产品只有三个客户端）。
  // 「两端/双端」不点名无法确定是哪两端，不展开；显式点名优先（更具体）。
  if (found.size === 0 && /三端|3端|多端|各端|全端/.test(text)) {
    return new Set<Platform>(['harmony', 'android', 'ios']);
  }
  return found;
}

export type BindingHistory = {
  /** 本轮 prepare_source 尝试绑过的平台（含失败）。 */
  attempted: Set<Platform>;
  /** 本轮成功绑定的平台（bound/bound_compare，主绑与对照端都算）。 */
  bound: Set<Platform>;
};

type BindingStep = {
  tool?: string;
  arguments_summary?: string | null;
  result_summary?: string | null;
};

/**
 * 从工具事件提取绑定史。
 * 绑定成败不看 ToolEvent.status（工具不抛错，unresolved 也是 completed），
 * 看 result_summary 首字段 status：bound/bound_compare 记成功；同端多次调用有一次成功即算。
 * 文本解析路径（args 无 platform）由会话主绑定（platform + workspace_path）兜底。
 */
export function bindingHistoryOf(
  steps: Iterable<BindingStep>,
  conversation?: { platform?: string | null; workspace_path?: string | null },
): BindingHistory {
  const attempted = new Set<Platform>();
  const bound = new Set<Platform>();
  for (const step of steps) {
    if (step.tool !== 'prepare_source') continue;
    const platform = step.arguments_summary?.match(/"platform"\s*:\s*"(harmony|android|ios)"/)?.[1] as Platform | undefined;
    const status = step.result_summary?.match(/"status"\s*:\s*"(bound_compare|bound|unresolved|unavailable)"/)?.[1];
    if (!platform) continue;
    attempted.add(platform);
    if (status === 'bound' || status === 'bound_compare') bound.add(platform);
  }
  if (conversation?.platform && conversation.workspace_path) {
    const main = mentionedPlatforms(conversation.platform);
    for (const platform of main) {
      attempted.add(platform);
      bound.add(platform);
    }
  }
  return { attempted, bound };
}
