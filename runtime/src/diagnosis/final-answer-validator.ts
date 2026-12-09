import type { ObservationRegistry } from './observations.js';
import { mentionedPlatforms, type BindingHistory, type Platform } from './source-binding.js';

/**
 * 最终答案校验器：去编排化后替代 submit_diagnosis_report 硬契约。
 *
 * 只校验机器可判的事，其余（结论质量、证据充分性）交给 skills 指引与评测：
 * 1. 回答非空且不只是阶段说明；
 * 2. 无 DSML/工具协议文本泄露（代码块内豁免——讨论协议语法是合法内容）；
 * 3. 文中引用的 ev-ID 必须真实存在于观测注册表（防编造，存在性而非逐字摘录校验）；
 * 4. 含「判定：」锚点行（verdict 的文本载体，下游日志/知音楼/eval 从它解析）；
 * 5. 声称「已发起/进行中」的服务端协查必须真的调用了协查工具（防「嘴上说协查」）；
 * 6. 多端题绑定完整性：问题提及 ≥2 端且本轮绑过源码时，提及的端要么绑成功、要么尝试过
 *    （失败如实写缺口放行）；「从未尝试」的缺端打回（2026-12-07 评测：agent 绑两端就收尾）；
 * 7. 「某端源码读不到」声称与该端绑定成功矛盾时打回（防谎称读不到；组件级缺口豁免）。
 *
 * 校验失败返回 feedback，由调用方追加为纠错消息让模型重答（≤2 次）。
 */

export type VerdictMarker =
  | 'located'
  | 'probable'
  | 'insufficient_evidence'
  | 'tool_error'
  | 'info_lookup';

const VERDICT_MARKERS: Record<string, VerdictMarker> = {
  已定位: 'located',
  可能定位: 'probable',
  证据不足: 'insufficient_evidence',
  工具异常: 'tool_error',
  信息查询: 'info_lookup',
};

const FENCED_CODE = /```[\s\S]*?```/g;
const TEXTUAL_TOOL_MARKUP = /<\s*\/?\s*(?:(?:[｜|]{2}DSML[｜|]{2}\s*)(?:calls|invoke|parameter)|(?:invoke|parameter))\b[^>]*>/i;
const EVIDENCE_ID_PATTERN = /\bev-(?:user-)?[0-9a-f]{12,16}\b/g;
const VERDICT_LINE = /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)/;
/** 信息查询里「无设备 / 未登录」类空结论；须双侧日志覆盖后才允许写。 */
const EMPTY_DEVICE_CLAIM =
  /最近\s*[37]\s*天未登录|暂无.{0,24}(登录|设备)|无近\s*[37]\s*天.{0,12}(登录|设备)|未检索到.{0,24}(登录|设备)|无法给出近\s*[37]\s*天的设备/;
/**
 * 「协查已在途/已发起」声称的句级判定：同一小句内「协查」与完成/进行/承诺态词共现、
 * 且否定词只在「协查」前紧邻（或紧随「协查」）时豁免，即视为声称在途，返回命中的小句。
 * 枚举「发起/提交」动词追不上话术变体（2026-12-02 线上两起假声称：「已把这个问题发往
 * 服务端协查」、倒装「服务端协查已在后台发起：核实…」均绕过旧正则），改为时态共现后
 * 动词写法不再相关。判定细节全部有测试钉住（final-answer-validator.test.ts）：
 * - 「了」排除「为了/除了」；「已知」不算完成态；「协查中/进行中」算进行态；
 * - 承诺态词（稍后/随后/同步/推送）须与「结果/结论/会话」共现——「请同步研发同学
 *   协查跟进」是转发义、「稍后我可以发起」是意愿态，均放行；
 * - 合法放行：紧邻否定（未发起协查/无需协查/协查未发起）、意愿疑问（需要我发起吗）、
 *   纯建议（需要服务端协查）。
 */
const CONSULT_TENSE_STRONG = /协查中|进行中|已(?!知)|正在|在后台|(?<![为除])了/;
const CONSULT_TENSE_PROMISE = /稍后|随后|同步|推送/;
const CONSULT_PROMISE_TARGET = /结果|结论|会话/;
const CONSULT_NEGATION_PREFIX = /未(?!来)|没有|没|不|尚未|无需|无|勿/;
const CLAUSE_BOUNDARY = /[。；！？：，,、;:!?\n]/;
function claimsConsultInFlight(text: string): string | null {
  for (const clause of text.split(CLAUSE_BOUNDARY)) {
    const anchor = clause.indexOf('协查');
    if (anchor < 0) continue;
    // 否定豁免：否定词出现在「协查」前 6 字内（未发起协查/无需协查），或紧随「协查」（协查未发起）。
    if (CONSULT_NEGATION_PREFIX.test(clause.slice(Math.max(0, anchor - 6), anchor))) continue;
    if (/^协查[未没不]/.test(clause.slice(anchor))) continue;
    if (CONSULT_TENSE_STRONG.test(clause)) return clause.trim();
    if (CONSULT_TENSE_PROMISE.test(clause) && CONSULT_PROMISE_TARGET.test(clause)) return clause.trim();
  }
  return null;
}
/** 真正发起协查的两个工具：同步 consult_compass 与后台 request_compass_followup。 */
const CONSULT_TOOL_NAMES = new Set(['request_compass_followup', 'consult_compass']);
/** 纯数字且 ≥11 位，按本项目约定视为学员编号/card，不是 uid。 */
const CARD_LIKE_QUERY = /^\d{11,}$/;
const UID_LIKE_QUERY = /^\d{1,10}$/;

/** 设备结论要求双侧：search_both_logs 且带 cloud 参数（不带只查日志中心），或 cloud_search + query。 */
export function hasBilateralDeviceLogCoverage(
  calledTools: ReadonlySet<string> | readonly string[],
  searchBothWithCloud = false,
): boolean {
  const called = calledTools instanceof Set ? calledTools : new Set(calledTools);
  if (called.has('search_both_logs') && searchBothWithCloud) return true;
  return called.has('cloud_search') && called.has('query');
}

export type FinalAnswerValidationContext = {
  /** 本轮（含校验重试）已发起的工具名；信息查询空设备结论依赖它。 */
  calledTools?: ReadonlySet<string> | readonly string[];
  /** 本轮日志工具实际使用的 query 字符串（顶层或 cloud.query）。 */
  logQueries?: readonly string[];
  /** 本轮 search_both_logs 是否至少有一次带 cloud 参数（不带只查日志中心单侧）。 */
  searchBothWithCloud?: boolean;
  /**
   * 会话历史存在已发出的协查（sent/completed/failed/unknown/expired）：
   * 协查是跨轮异步设计，后续轮引述「协查进行中/已确认根因」是合法陈述而非假声称，
   * 为 true 时跳过协查声称校验。
   */
  hasPriorConsultation?: boolean;
  /** 用户本轮提问原文：多端绑定完整性校验的平台词来源；缺省跳过校验 6。 */
  question?: string;
  /** 本轮 prepare_source 绑定史（source-binding.ts）；缺省跳过校验 6/7。 */
  bindingHistory?: BindingHistory;
  /**
   * 已有源码取证的平台集合（跨轮证据归属 ∪ 本轮读取/搜索活动，source-binding.ts）；
   * 提供时启用校验 8「绑定未取证」，缺省跳过（向后兼容）。
   */
  evidencedPlatforms?: ReadonlySet<Platform>;
};

/** 校验 6/7 的平台中文名（打回文案用）。 */
const PLATFORM_LABEL: Record<Platform, string> = { harmony: '鸿蒙', android: '安卓', ios: 'iOS' };

/**
 * 「X 端源码/快照读不到」声称：平台词紧贴源码/快照词 + 否定动词（两个语序都覆盖）。
 * 组件级缺口（「某组件快照不全」）合法——命中段含「组件」即豁免，只拦端级声称。
 */
const UNREADABLE_PLATFORM_FIRST =
  /(鸿蒙|harmony\s?os|harmony|ios|苹果|安卓|android)\s*(?:端)?\s*的?\s*(?:源码|快照|代码)[^。；！？\n]{0,20}?(?:读不到|看不到|无法读取|无法获取|获取不到|不完整|不全|缺失)/gi;
const UNREADABLE_VERB_FIRST =
  /(?:读不到|无法读取|无法获取)[^。；！？\n]{0,12}?(鸿蒙|harmony\s?os|harmony|ios|苹果|安卓|android)\s*(?:端)?\s*的?\s*(?:源码|快照|代码)/gi;

/** 解析判定锚点；返回 null 表示缺失或不规范。 */
export function parseVerdictMarker(text: string): VerdictMarker | null {
  const match = VERDICT_LINE.exec(text);
  return match ? VERDICT_MARKERS[match[1]!] ?? null : null;
}

/**
 * 历史协查是否足以让「协查在途/已完成」类引述合法：只有在途（sent）与完成（completed）
 * 才算——failed/expired/unknown 是已终结或失联状态，不存在「在途协查」，此时再写
 * 「协查进行中」正是假声称，必须照常拦截（2026-12-03 审查：豁免口径曾放宽到含终态）。
 */
export function hasActionablePriorConsultation(
  consultations: ReadonlyArray<{ status: string }>,
): boolean {
  return consultations.some((item) => item.status === 'sent' || item.status === 'completed');
}

/**
 * 裁掉判定锚点之前的流式过程文本（「我会先…」式的步骤播报）。
 * 供只展示最终结论的渠道（知音楼 IM）使用；锚点缺失时原样返回。
 */
export function trimToVerdictAnchor(text: string): string {
  const match = VERDICT_LINE.exec(text);
  if (!match) return text;
  return text.slice(match.index).trim();
}

export type FinalAnswerCheck =
  | { ok: true; verdict: VerdictMarker }
  | { ok: false; feedback: string };

export function validateFinalAnswer(
  text: string,
  observations: Pick<ObservationRegistry, 'has' | 'get'>,
  context: FinalAnswerValidationContext = {},
): FinalAnswerCheck {
  const body = text.trim();
  if (!body) {
    return {
      ok: false,
      feedback: '当前没有输出任何回答内容。请直接给出已有证据支持的结论及必要缺口，不要只输出过程说明。',
    };
  }

  const withoutCode = body.replace(FENCED_CODE, '');
  if (TEXTUAL_TOOL_MARKUP.test(withoutCode)) {
    return {
      ok: false,
      feedback: '回答中包含文本形式的工具调用标记。请使用结构化工具调用；工具不可用时基于已有证据回答，并说明证据缺口。',
    };
  }

  const cited = new Set(withoutCode.match(EVIDENCE_ID_PATTERN) ?? []);
  const unknown = [...cited].filter((id) => !observations.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      feedback: `回答引用了不存在的观测 ID：${unknown.join('、')}。只能引用本轮或历史工具结果中实际出现的 evidence_refs/ev-user- ID；禁止自创。请移除或改为真实观测 ID 后重答。`,
    };
  }

  const verdict = parseVerdictMarker(body);
  if (!verdict) {
    return {
      ok: false,
      feedback: '回答缺少判定锚点。请在首行输出「判定：已定位|可能定位|证据不足|工具异常|信息查询」之一，再展开结论。',
    };
  }

  const called = context.calledTools
    ? context.calledTools instanceof Set
      ? context.calledTools
      : new Set(context.calledTools)
    : new Set<string>();

  // 声称协查已发起/进行中，本轮却未调用协查工具、会话历史也无已发出协查：打回，要么真调，要么删表述。
  const consultClaim = context.hasPriorConsultation ? null : claimsConsultInFlight(withoutCode);
  if (consultClaim !== null && ![...CONSULT_TOOL_NAMES].some((name) => called.has(name))) {
    return {
      ok: false,
      feedback:
        `回答中「${consultClaim.slice(0, 60)}」一句声称协查已发起/在途（「协查」与完成/进行/承诺态词共现），但本轮并未调用 request_compass_followup 或 consult_compass，会话历史也没有已发出的协查。要么现在真正调用协查工具再收尾，要么删掉这句、如实写明本地证据缺口与「未协查」。禁止声称一个不存在的协查。注意：若本地证据已闭环、协查并非必需，直接删掉协查表述即可——不要为通过校验而发起一次多余的协查。`,
    };
  }

  // 校验 6/7（源码绑定类）只对排查判定启用：信息查询/工具异常不涉源码绑定。
  const bindingHistory = context.bindingHistory;
  // 绑定完整性是结构性校验，不由判定词 gating（审计 #1：tool_error 曾是无条件逃生门）。
  // 守卫只认「本轮 prepare_source 真绑成功」（roundBound）：历史可用/已挂载对照端不点亮守卫，
  // 避免多轮对比直接读码、纯日志多端提问被误打回（审计 #8）；绑定真失败时 roundBound=0 自然豁免。
  if (bindingHistory) {
    // 6. 多端题漏绑「从未尝试」的端 → 打回。尝试过但失败的放行（agent 已如实承担缺口，
    //    打回也绑不上）；可用绑定（bound）含已挂载对照端，多轮对比直接读码不算漏绑。
    const mentioned = context.question ? mentionedPlatforms(context.question) : new Set<Platform>();
    if (mentioned.size >= 2 && bindingHistory.roundBound.size >= 1) {
      const neverTried = [...mentioned].filter(
        (platform) => !bindingHistory.bound.has(platform) && !bindingHistory.attempted.has(platform),
      );
      if (neverTried.length > 0) {
        const missing = neverTried.map((platform) => PLATFORM_LABEL[platform]).join('、');
        return {
          ok: false,
          feedback:
            `问题涉及 ${[...mentioned].map((platform) => PLATFORM_LABEL[platform]).join('、')} 多端，` +
            `但你还没有尝试绑定 ${missing} 端的源码快照就结束了排查。请调用 prepare_source（platform 指定该端，对照端用对照绑定）绑定并核实后再下结论；` +
            `若该端确实无法绑定（如快照未登记、版本歧义重试仍失败），尝试之后在回答中如实写明该端缺口即可。`,
        };
      }
    }
    // 8. 绑定未取证：绑定是廉价调用，绑齐三端却只读一端、其余端写「待补/请确认是否继续」
    //    是契约漏洞（conv-794b3d74e4：三端 bound 成功、iOS/安卓零读取即收工）。
    //    守卫与校验 6 同口径只认 roundBound（历史可用不点亮，审计 #8）；
    //    取证信号=跨轮证据归属 ∪ 本轮读取/搜索活动（0 命中搜索也算真实探索，防死循环）。
    if (mentioned.size >= 2 && bindingHistory.roundBound.size >= 1 && context.evidencedPlatforms) {
      const evidenced = context.evidencedPlatforms;
      const silent = [...bindingHistory.roundBound].filter((platform) => !evidenced.has(platform));
      if (silent.length > 0) {
        const labels = silent.map((platform) => PLATFORM_LABEL[platform]).join('、');
        return {
          ok: false,
          feedback:
            `${labels} 端源码已成功绑定，但会话中没有任何该端的读取/搜索观测——绑定不是取证。` +
            `请对 ${labels} 端实际调用 search_project_text / read_project_file（target 指定该端）核实实现后再收尾；` +
            '不得以「待补」「尚未读取」「请确认是否继续」把取证留到下一轮。' +
            '若该端确实没有此实现，用多个关键词搜索核实后如实写明「该端未命中」。',
        };
      }
    }
    // 7. 「X 端源码读不到/快照不全」声称与 X 端绑定成功矛盾 → 打回（2026-12-07 评测幻觉：
    //    iOS bound_compare 成功却声称「iOS 源码快照不全读不到」）。组件级缺口豁免。
    for (const pattern of [UNREADABLE_PLATFORM_FIRST, UNREADABLE_VERB_FIRST]) {
      for (const match of withoutCode.matchAll(pattern)) {
        if (match[0].includes('组件')) continue;
        const claimed = [...mentionedPlatforms(match[1] ?? '')][0];
        if (claimed && bindingHistory.bound.has(claimed)) {
          return {
            ok: false,
            feedback:
              `你声称「${match[0].slice(0, 60)}」，但本轮 ${PLATFORM_LABEL[claimed]} 端源码快照已成功绑定，` +
              'read_project_file / search_project_text 可直接查阅。请实际调用源码工具核实后再下结论；' +
              '若只是个别文件或组件缺失，写明具体路径与缺口，不要下端级「读不到」结论。',
          };
        }
      }
    }
  }

  if (verdict === 'info_lookup' && EMPTY_DEVICE_CLAIM.test(withoutCode)) {
    if (!hasBilateralDeviceLogCoverage(called, context.searchBothWithCloud ?? false)) {
      return {
        ok: false,
        feedback:
          '信息查询写了「未登录/暂无设备线索」，但本轮尚未双侧覆盖日志（须 search_both_logs 且带 cloud 参数（如 cloud={}），或 cloud_search + query）。请用学员 uid 裸数字查近 3 天两侧日志再写设备段；若 log-mcp 不可用，写「设备侧暂不可查」，不要写「未登录」。',
      };
    }

    const queries = (context.logQueries ?? [])
      .map((item) => item.trim())
      .filter(Boolean);
    const personQueries = queries.filter((item) => CARD_LIKE_QUERY.test(item) || UID_LIKE_QUERY.test(item));
    if (
      personQueries.length > 0 &&
      personQueries.every((item) => CARD_LIKE_QUERY.test(item))
    ) {
      return {
        ok: false,
        feedback:
          '信息查询写了「未登录/暂无设备线索」，但本轮日志 query 用的是学员编号（≥11 位），客户端日志通常只有 uid。请改用档案里的 uid 裸数字重查后再写设备段。',
      };
    }
  }

  return { ok: true, verdict };
}
