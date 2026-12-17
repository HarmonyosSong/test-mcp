import { hasUnresolvedCallSiteReference } from './call-site-references.js';
import { sourceClaimConflict, unreadRangeConflict, type SkippedHit } from './source-read.js';
import { citationIds, isRelevantObservation } from './investigation.js';
import { asksAboutMissingIncident, assertsIncidentCause, conflictingLogField } from './incident-evidence.js';
import type { CallerDiscovery } from './caller-discovery.js';
import { appVersions, versionAdvice, versionMismatch } from '../capabilities/version-evidence.js';
import { asksActualServerOutcome, asksServerOutcome, conflictingReference, matchesRequest, requestTargets, type RequestTarget } from './request-evidence.js';
import type { ObservationEntry, ObservationRegistry } from './observations.js';
import { mentionedPlatforms, type BindingHistory, type Platform } from './source-binding.js';
import { comparisonConflict, type NullishField, type StringReturn } from './platform-comparison.js';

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

const VERDICT_LINE = /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)/;
/** 信息查询里「无设备 / 未登录」类空结论；须双侧日志覆盖后才允许写。 */
const EMPTY_DEVICE_CLAIM =
  /近\s*[37]\s*天(?:内)?(?:未|没有)登录|暂无.{0,24}(登录|设备)|无近\s*[37]\s*天.{0,12}(登录|设备)|未检索到.{0,24}(登录|设备)|无法给出近\s*[37]\s*天的设备/;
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
    if (/协查(?:次数|额度|预算|工具)(?:已|不足|耗尽|不可用)/.test(clause)) continue;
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
  ambiguousAttempt?:boolean;
  missingIncident?: boolean;
  previousPages?: readonly ObservationEntry[];
  targetRequests?: readonly RequestTarget[];
  scope?: Parameters<typeof isRelevantObservation>[1];
  deviceCoverage?: boolean;
  /** 当前问题中用户明确报告了故障，供缺少现场信息的澄清轮判定。 */
  incidentReported?: boolean;
  consultationPending?: boolean;
  consultationCompleted?: boolean;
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
  /** Only platform coverage inherits a previous question. */
  platformQuestion?: string;
  /** 本轮 prepare_source 绑定史（source-binding.ts）；缺省跳过校验 6/7。 */
  bindingHistory?: BindingHistory;
  /**
   * 已有源码取证的平台集合（跨轮证据归属 ∪ 本轮读取/搜索活动，source-binding.ts）；
   * 提供时启用校验 8「绑定未取证」，缺省跳过（向后兼容）。
   */
  evidencedPlatforms?: ReadonlySet<Platform>;
  /** Explicit comparisons on ready mounts, excluding unavailable tools and failed routes. */
  comparisonTargets?: ReadonlySet<Platform>;
  /** 本轮在各端实际获得的可引用观测。零命中和未绑定不生成引用。 */
  platformReferences?: ReadonlyMap<Platform, ReadonlySet<string>>;
  callerDiscovery?: Pick<CallerDiscovery, 'conflict'>;
  sharedPaths?: readonly string[];
  stringReturns?: readonly StringReturn[];
  nullishFields?: readonly NullishField[];
  skippedHits?: readonly SkippedHit[];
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
const ABSENT_SNAPSHOT =
  /(?:^|[。；\n])\s*(?:当前|本次|本)?(?:工作区|会话)?(?:中|里)?(?:没有|不存在|未挂载)\s*(鸿蒙|harmony\s?os|harmony|ios|苹果|安卓|android)\s*端?的?(?:源码|代码)?快照(?=\s*(?:$|[，。；、—\n]))/gi;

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
  observations: Pick<ObservationRegistry, 'has' | 'get'> & Partial<Pick<ObservationRegistry, 'sourceIdentifiers'>>,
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
  if (context.callerDiscovery && hasUnresolvedCallSiteReference(body)) {
    return {ok:false,feedback:'源码行引用无法对应本轮已读页。请核对平台、文件代号与行号，跨页或不连续行请拆分。表格内也要用完整双中括号标记或真实读取编号，删除重复的代号列。'};
  }
  if (body.includes('[[BRANCH_TABLE]]') || body.includes('[[STRING_FLOW_TABLE]]')) {
    return {ok:false,feedback:'目前无法生成这张对照表。请直接按各端已读取的源码与引用回答，不使用占位符。'};
  }
  if (TEXTUAL_TOOL_MARKUP.test(withoutCode)) {
    return {
      ok: false,
      feedback: '回答中包含文本形式的工具调用标记。请使用结构化工具调用；工具不可用时基于已有证据回答，并说明证据缺口。',
    };
  }

  const cited = citationIds(withoutCode);
  const unknown = [...cited].filter((id) => !observations.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      feedback: `回答引用了不存在的观测 ID：${unknown.join('、')}。只能引用当前问题下实际出现的 evidence_refs/ev-user- ID；禁止自创。请移除或改为真实观测 ID 后重答。`,
    };
  }

  const incompatible = [...cited].filter(id => {
    const entry = observations.get(id);
    return entry && context.scope && !isRelevantObservation(entry, context.scope);
  });
  if (incompatible.length) {
    return { ok: false, feedback: '引用与当前调查范围不匹配，请重查或移除旧引用 ' + incompatible.join('、') };
  }
  const verdict = parseVerdictMarker(withoutCode);
  const verdicts = new Set([...withoutCode.matchAll(new RegExp(VERDICT_LINE, 'g'))].map(m => m[1]));
  if (verdicts.size > 1) return { ok: false, feedback: '只保留一个最终判定，删除相互矛盾的判定锚点。' };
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
  const consultClaim = claimsConsultInFlight(withoutCode);
  if (consultClaim && context.consultationPending !== undefined) {
    const pending = /进行中|协查中|在后台|已发起|已提交|稍后|随后|推送|同步/.test(consultClaim)
      || /协查.{0,60}(?:稍后|随后|推送|同步)/.test(withoutCode);
    const completed = /已确认|已完成|已返回|已查明|已定位/.test(consultClaim);
    if ((pending && !context.consultationPending) || (completed && !context.consultationCompleted)
      || !(context.consultationCompleted || context.consultationPending)) {
      return { ok: false, feedback: '无对应的协查状态，请删除协查进行中或已确认的表述，不要承诺后续推送。' };
    }
  }
  if (consultClaim !== null && context.consultationPending === undefined && !context.hasPriorConsultation && ![...CONSULT_TOOL_NAMES].some((name) => called.has(name))) {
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
    const mentioned = mentionedPlatforms(context.platformQuestion ?? context.question ?? '');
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
    //    另覆盖本轮明确要求且可执行的逐端源码核对。单纯历史挂载不触发。
    //    取证信号=跨轮证据归属 ∪ 本轮读取/搜索活动（0 命中搜索也算真实探索，防死循环）。
    if (mentioned.size >= 2 && context.evidencedPlatforms) {
      const evidenced = context.evidencedPlatforms;
      const required = new Set(bindingHistory.roundBound);
      if (verdict !== 'tool_error') {
        for (const platform of context.comparisonTargets ?? []) {
          if (mentioned.has(platform) && bindingHistory.bound.has(platform)) required.add(platform);
        }
      }
      const silent = [...required].filter((platform) => !evidenced.has(platform));
      if (silent.length > 0) {
        const labels = silent.map((platform) => PLATFORM_LABEL[platform]).join('、');
        return {
          ok: false,
          feedback:
            `${labels} 端源码已绑定，但缺少可核实的读取/搜索观测。搜索达到扫描上限时，请沿 next_cursor 续查或缩小 file_glob。` +
            `请对 ${labels} 端实际调用 search_project_text / read_project_file（target 指定该端）核实实现后再收尾；` +
            '不得以「待补」「尚未读取」「请确认是否继续」把取证留到下一轮。' +
            '若该端确实没有此实现，用多个关键词搜索核实后如实写明「该端未命中」。',
        };
      }
    }
    // A comparison can reuse already-mounted snapshots without prepare_source.
    // Do not require citations for a platform with no actual observation.
    if (mentioned.size >= 2 && context.platformReferences && verdict !== 'tool_error') {
      const conflict = sourceClaimConflict(withoutCode, context.skippedHits) ??
        unreadRangeConflict(withoutCode, context.platformReferences,id=>observations.get(id)) ??
        context.callerDiscovery?.conflict(withoutCode,context.platformReferences,
        [...cited].every(id => observations.get(id)?.kind === 'source'), id=>observations.get(id)) ??
        comparisonConflict(withoutCode,context.platformReferences,context.question,context.stringReturns,context.nullishFields);
      if (conflict) return { ok:false, feedback:conflict };
      const missingFiles: string[] = [];
      const unchecked: string[] = [];
      for (const platform of mentioned) {
        const ids = [...(context.platformReferences.get(platform) ?? [])];
        for (const path of context.sharedPaths ?? []) {
          const pages = ids.flatMap(id => {
            const entry = observations.get(id);
            if (entry?.source !== 'mcp:read_project_file' || !entry.location) return [];
            return [{id,path:entry.location.replace(/:\d+$/,'')}];
          });
          const reads = pages.filter(page => page.path === path);
          const alternatives = pages.filter(page => page.path.endsWith('/' + path));
          if (!reads.length && !(new Set(alternatives.map(page=>page.path)).size === 1 &&
              alternatives.some(page => cited.has(page.id)))) unchecked.push(PLATFORM_LABEL[platform] + ' ' + path);
          if (reads.length && !reads.some(page => cited.has(page.id))) {
            missingFiles.push(PLATFORM_LABEL[platform] + ' ' + path + '（' + reads.at(-1)!.id + '）');
          }
        }
      }
      if (missingFiles.length) return { ok:false, feedback:'用户指定逐端核对的文件已读取，但回答漏引了 ' +
        missingFiles.join('、') + '。请在对应结论旁引用实际读取结果，文件不相关时说明其范围。' };
      if (unchecked.length && (verdict === 'located' || verdict === 'probable')) {
        return {ok:false,feedback:'仍有指定文件没有可引用的读取结果。请核实 ' + unchecked.join('、') +
          ' 的实际路径。无法核实时保留已读依据，标明缺口并判定证据不足。'};
      }
      const missing = [...mentioned].filter(platform => {
        const ids = context.platformReferences!.get(platform);
        return ids?.size && ![...cited].some(id => ids.has(id));
      });
      if (missing.length) {
        return {
          ok: false,
          feedback: `多端对比中，${missing.map(platform => PLATFORM_LABEL[platform]).join('、')} 已有源码观测，但正文缺少对应引用。请核对各端实现，在相应结论旁引用该端真实 ev-ID。文件同名也要分端核实。若只找到无关内容，请标明检索范围和未核实项，不能据此推断该端行为。`,
        };
      }
      if (verdict === 'info_lookup' && /逐端|分别读取|三端对照|逐一核实/.test(context.question ?? '')
          && /差异|核实|对照|比较/.test(context.question ?? '')
          && !/只问实现|只问逻辑|信息查询/.test(context.question ?? '')
          && [...mentioned].every(platform => context.platformReferences!.get(platform)?.size)) {
        return {ok:false,feedback:'请按多端核实的结果判定。若逐端证据确定实现差异，使用已定位。若追问事故且缺少对应现场观测，使用证据不足。保留每端对应的源码引用。'};
      }
    }
    // 7. 「X 端源码读不到/快照不全」声称与 X 端绑定成功矛盾 → 打回（2026-12-07 评测幻觉：
    //    iOS bound_compare 成功却声称「iOS 源码快照不全读不到」）。组件级缺口豁免。
    for (const pattern of [UNREADABLE_PLATFORM_FIRST, UNREADABLE_VERB_FIRST, ABSENT_SNAPSHOT]) {
      for (const match of withoutCode.matchAll(pattern)) {
        if (match[0].includes('组件')) continue;
        // Bound snapshots can still yield partial search or traversal results.
        if (pattern===UNREADABLE_PLATFORM_FIRST &&
            /(?:源码|快照|代码)\s*的?\s*(?:检索|搜索|扫描|追踪)(?:结果|范围|覆盖率?)\s*(?:不完整|不全)$/.test(match[0])) continue;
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

  // Only challenge an explicit non-answer about the incident. A successful
  // lookup with a secondary gap or an implementation explanation can stay informational.
  if (verdict === 'info_lookup' && context.incidentReported && !called.size
      && ![...cited].some(id => observations.get(id))
      && /工单|故障时间|发生时间|设备型号|平台|版本号/.test(context.question ?? '')) {
    const lead = withoutCode.replace(VERDICT_LINE, '').trim().slice(0, 100);
    if (/^(?:仍然|暂时|目前|还)?(?:不[能可]|无法)(?:确认|确定|判断|给出|得知)|^(?:仅|根据|从|这次|本次|当前|你)[^。！？\n]{0,70}(?:无法|不能|没有提供|未提供)/.test(lead)) {
      return { ok:false, feedback:'你说明缺少现场信息，尚未确认用户追问的事实。若确实无法确认，请用「判定：证据不足」并只列出必要缺口。若已查到信息，请先写明已确认的结果和依据。' };
    }
  }

  if (verdict === 'info_lookup' && EMPTY_DEVICE_CLAIM.test(withoutCode)) {
    if (!(context.deviceCoverage ?? hasBilateralDeviceLogCoverage(called, context.searchBothWithCloud ?? false))) {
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

  const requests = context.targetRequests ?? requestTargets([context.question ?? '']);
  const question = context.question ?? '';
  const sources = [...cited].map(id => observations.get(id)).filter(entry => !!entry);
  if (context.previousPages?.length && verdict === 'insufficient_evidence' &&
      !sources.some(entry => entry.source === 'mcp:read_project_file') &&
      /分支|返回|打印|命中|触发/.test(withoutCode)) {
    const previous = context.previousPages.filter(entry => {
      const path = entry.location?.split(':')[0];
      return path && withoutCode.includes(path) && context.scope && isRelevantObservation(entry, context.scope);
    });
    if (previous.length) return {ok:false, feedback:'你复述了上轮文件的分支行为，请重引实际支持该说明的源码读取编号。' +
      '若上轮页面不足以支持，请重新核实或删除该断言。可核对 ' + previous.map(entry => entry.id).join('、')};
  }
  if ((context.missingIncident ?? asksAboutMissingIncident([question])) &&
      !sources.some(entry => (entry.kind === 'log' || entry.kind === 'external') &&
        !entry.observation_context?.truncated && !entry.observation_context?.projection) &&
      (verdict === 'located' || assertsIncidentCause(withoutCode) ||
        (verdict === 'probable' && /(?:无法|不能|不足以)(?:据此|直接)?(?:确定|确认|证明|判断|认定|归因|下结论)/.test(withoutCode)))) {
    return { ok:false, feedback:'当前引用缺少可核实的现场信息，无法确定实际触发条件。请引用对应的现场日志或完整协查回执。若没有，请用「判定：证据不足」，说明代码中仍有可能的路径及区分它们所需的最小信息。' };
  }
  if (requests.length) {
    for (const line of withoutCode.split('\n')) {
      const inline = [...citationIds(line)].map(id => observations.get(id)).filter(entry => !!entry);
      const field = conflictingLogField(line, inline);
      if (field) return { ok:false, feedback:'正文中的 ' + field +
        ' 和同一行引用的日志字段值不一致。请核对原始记录，逐个请求分别写明实际字段与引用。条件推演单独列出，不能当作现场结果。' };
    }
  }
  const pair = mentionedPlatforms(question).size < 2 && appVersions(question).conflict;
  if (pair && verdict !== 'tool_error' && versionMismatch(withoutCode,pair)) {
    return { ok:false, feedback:versionAdvice(pair) };
  }
  const lead = context.question?.split('\n',1)[0] ?? '';
  if (verdict === 'info_lookup' && requests.length && /直接原因|失败原因|根因/.test(lead) &&
      !/只问实现|只看实现|只问逻辑|只问源码/.test(lead) &&
      requests.every(request => sources.some(entry => matchesRequest(entry,request))) &&
      /(?:实际|本次|这次|此次)?(?:直接原因|失败原因|根因)\s*(?:是|为|[:：])/.test(withoutCode)) {
    return {ok:false,feedback:'问题要求定位故障，正文已明确给出原因。请按证据判定故障，能唯一确认直接原因时用已定位，仍有缺口时说明不确定性，并保留日志和源码依据。'};
  }
  if (/本地(?:最小)?复现|最小复现/.test(lead) && sources.length && sources.every(entry => entry.kind === 'source') &&
      withoutCode.split(/[。！？；\n]/).some(sentence =>
        !/未|没有|无法|并非|不能|不代表|假设|如果|会打印|预计|推演|推导/.test(sentence) &&
        /实际打印(?:了|的|为|出)|实测(?:输出|打印)|运行日志(?:显示|记录)|已(?:经)?运行(?:过|了)/.test(sentence))) {
    return {ok:false,feedback:'引用只有源码。请按给定输入逐步推演，写明会打印什么、在哪一步返回，不要声称已经运行或看到了实际输出。确定的本地控制流仍可判定已定位。'};
  }
  if (verdict === 'info_lookup' && /本地(?:最小)?复现|最小复现/.test(lead)
      && /为什么|原因|导致|故障/.test(lead) && !/只问实现|只看实现|只问逻辑/.test(lead)
      && [...cited].some(id => observations.get(id)?.kind === 'source')
      && withoutCode.split(/[。！？；\n]/).some(sentence =>
        !/不一定|未必|不见得|并非|无法确定|不能确定|不必然|不总是|可能会/.test(sentence) &&
        /一定|必然|必定|必现|总是|每次都|只会(?:走|进入|命中|触发|返回)|(?<!不)会(?:命中|进入|触发)[^。\n]{0,40}分支|按源码推演.{0,100}(?<!不)会打印/.test(sentence))) {
    return { ok:false, feedback:'提问要求解释本地复现原因，你已描述确定性分支。请按直接原因判定并保留源码依据。已核实输入及必经分支用已定位，仍缺条件请按实际证据调整，勿外推到线上。' };
  }
  const checkPairs = (verdict === 'located' || verdict === 'probable') && requests[0]?.field === 'requestId+traceId';
  const conflict = requests.length && conflictingReference(withoutCode,id => observations.get(id),checkPairs,requests);
  if (conflict) return { ok:false, feedback:'正文中同一行的请求编号或 attempt 和日志引用 ' + conflict +
    ' 不一致。请按日志原行逐项核对，使用对应的 ev-ID，不能按出现次序配对。' };
  if (requests.length && observations.sourceIdentifiers) {
    const sources = [...cited].filter(id => observations.get(id)?.kind === 'source');
    const files = sources.map(id => observations.sourceIdentifiers!(id));
    // Check literal inline conditions only, never infer variable names from prose.
    if (files.length && files.every(file => !!file)) {
      for (const match of withoutCode.matchAll(/\x60(?:if\s*\(\s*)?!\s*([a-zA-Z_$][\w$]*)\s*\)?\x60/g)) {
        const name = match[1]!;
        if (files.some(file => file.has(name))) continue;
        const prefix = withoutCode.slice(Math.max(0,match.index - 24),match.index);
        if (/例如|示例|伪代码|假设|并非|不存在|不是|没有|建议|改成|改为/.test(prefix)) continue;
        return { ok:false, feedback:'引用的源码全文中没有条件变量 ' + name +
          '。请对照当前快照中的原始变量名、分支顺序和返回值重新回答。若来自其他文件，请先读取并引用该文件。' };
      }
    }
  }
  if (verdict === 'located' || verdict === 'probable') {
    if (context.ambiguousAttempt) return {ok:false,feedback:'同一编号下不同 attempt 有不同分支，未指定目标尝试。请分别引用记录说明各次结果，判定证据不足，追问对应的 attempt 或准确时间。'};
    if (asksActualServerOutcome(question) && !sources.some(entry =>
      (entry.kind === 'log' || entry.kind === 'external') &&
      !entry.observation_context?.truncated && !entry.observation_context?.projection &&
      (!context.scope || isRelevantObservation(entry,context.scope)))) {
      return {ok:false, feedback:'问题要求确认服务端实际结果。当前引用只有客户端实现或不完整记录。请保留已核实的客户端链路并判定证据不足，或补充能直接证明结果的现场日志或完整协查回执。'};
    }
    if (requests.length && asksServerOutcome(question) &&
        /(?:无法|不能|不足以|未能|尚未)(?:据此|直接|单独|据此直接)?(?:断言|确认|确定|证明|判断|推断)|(?:缺少|没有|缺乏)(?:对应的?)?服务端(?:响应|回执|记录|结果)/.test(withoutCode)) {
      return { ok:false, feedback:'问题问的是服务端处理结果，正文说明该结果尚未证实。请区分本地标记和远端结果。若没有同一请求的服务端依据，判定证据不足并保留已核实的客户端证据。' };
    }
    const missing = requests.flatMap((target,i) => sources.some(entry => matchesRequest(entry,target)) ? [] : [i+1]);
    if (missing.length) {
      return { ok:false, feedback:'提问中第' + missing.join('、') + '个 ' + requests[0]!.field +
        ' 与引用的现场证据未精确对应。请核对同编号的日志或完整协查回执并引用其 ev-ID。其他请求只可对照，不能靠源码推断现场分支。没有匹配证据请用「判定：证据不足」，保留源码依据并说明还缺什么。' };
    }
    const hasEvidence = [...cited].some(id => {
      const entry = observations.get(id);
      return entry && (context.scope ? isRelevantObservation(entry, context.scope) : ['log', 'source', 'external'].includes(entry.kind));
    });
    if (!hasEvidence) {
      return {
        ok: false,
        feedback: '已定位或可能定位必须在关键结论旁引用适用于当前范围的真实源码、日志或完成态协查 ev-ID。没有有效观测请改为证据不足并提出最小追问。规则说明可用信息查询。',
      };
    }
  }
  return { ok: true, verdict };
}
