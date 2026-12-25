import { hasUnresolvedCallSiteReference } from './call-site-references.js';
import { citationIds, isRelevantObservation } from './investigation.js';
import { asksActualServerOutcome, matchesRequest, requestTargets, type RequestTarget } from './request-evidence.js';
import type { ObservationEntry, ObservationRegistry } from './observations.js';
import { mentionedPlatforms, type BindingHistory, type Platform } from './source-binding.js';
import type { CallerDiscovery } from './caller-discovery.js';
import type { InvestigationScopeAssessment } from './investigation-scope.js';
import type { NavigationObservationState } from './source-navigation-plan.js';
import type { SearchCandidateObservationState } from './search-navigation-candidates.js';

/**
 * 最终答案硬规则校验器（第 3 期校验瘦身后）：
 * 只校验机器字段、ID 集合、观测元数据、工具调用状态与固定协议标记，不再用正则猜测中文语义、时态、
 * 行号位置或措辞强度。文本质量/措辞强度判断交给 skills 指引与展示层；followup 综合轮的文本规范
 * 函数保留在 followup-text-guards.ts 并在此 re-export 以兼容既有引用。
 *
 * 保留的硬规则：
 * 1. 非空、无伪工具调用协议标签/未渲染占位符、判定锚点唯一且为合法枚举；
 * 2. 引用 ID（正文内联 ev- ∪ 契约块 structuredEvidenceIds）真实存在且与当前 scope 匹配；
 * 3. 契约块 consultation_requested=true 必须有真实协查工具调用记录；
 * 4. 导航命中非空未回读 / 搜索候选未回读时不得下 located/probable 定位结论（纯状态字段判断）；
 * 5. 整篇真实读页底线（routeReadCitationIssue：按 cited 条目 source 类型与读页计数判断）；
 * 6. 绑定完整性集合规则（漏尝试平台、已绑未取证平台、指定文件与平台读页 ID 集合漏引）；
 * 7. 缺现场时判定锚点与现场观测元数据一致性、截断回执元数据、ambiguousAttempt、
 *    targetRequests 的 request_hashes 元数据匹配、hasEvidence 有效观测存在性。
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

/** 真正发起协查的两个工具：同步 consult_compass 与后台 request_compass_followup。 */
const CONSULT_TOOL_NAMES = new Set(['request_compass_followup', 'consult_compass']);
const CARD_LIKE_QUERY = /^\d{11,}$/;
const UID_LIKE_QUERY = /^\d{1,10}$/;

/** 纯工具集合硬规则 helper：双侧日志覆盖判定（供需要该规则的上层/测试直接调用）。 */
export function hasBilateralDeviceLogCoverage(
  calledTools: ReadonlySet<string> | readonly string[],
  searchBothWithCloud = false,
): boolean {
  const called = calledTools instanceof Set ? calledTools : new Set(calledTools);
  if (called.has('search_both_logs') && searchBothWithCloud) return true;
  return called.has('cloud_search') && called.has('query');
}

export function isCardLikeQuery(query: string): boolean {
  return CARD_LIKE_QUERY.test(query.trim());
}

const PLATFORM_LABEL: Record<Platform, string> = { harmony: '鸿蒙', android: '安卓', ios: 'iOS' };

/** 解析判定锚点；返回 null 表示缺失或不规范。 */
export function parseVerdictMarker(text: string): VerdictMarker | null {
  const match = VERDICT_LINE.exec(text);
  return match ? VERDICT_MARKERS[match[1]!] ?? null : null;
}

/** 历史协查是否处于可操作状态：只有 sent/completed 算有效在途或完成态。 */
export function hasActionablePriorConsultation(
  consultations: ReadonlyArray<{ status: string }>,
): boolean {
  return consultations.some((item) => item.status === 'sent' || item.status === 'completed');
}

/** 裁掉判定锚点之前的流式过程文本（供只展示最终结论的渠道使用）。 */
export function trimToVerdictAnchor(text: string): string {
  const match = VERDICT_LINE.exec(text);
  if (!match) return text;
  return text.slice(match.index).trim();
}

export type FinalAnswerFailureCode = 'source_read_citation' | 'server_claim_without_remote_evidence';

export type FinalAnswerCheck =
  | { ok: true; verdict: VerdictMarker }
  | { ok: false; feedback: string; code?: FinalAnswerFailureCode };

export type FinalAnswerValidationContext = {
  ambiguousAttempt?: boolean;
  missingIncident?: boolean;
  targetRequests?: readonly RequestTarget[];
  scope?: Parameters<typeof isRelevantObservation>[1];
  calledTools?: ReadonlySet<string> | readonly string[];
  question?: string;
  platformQuestion?: string;
  bindingHistory?: BindingHistory;
  evidencedPlatforms?: ReadonlySet<Platform>;
  comparisonTargets?: ReadonlySet<Platform>;
  platformReferences?: ReadonlyMap<Platform, ReadonlySet<string>>;
  callerDiscovery?: Pick<CallerDiscovery, 'conflict'>;
  sharedPaths?: readonly string[];
  navigation?: Pick<NavigationObservationState, 'suggested' | 'called' | 'resultNonempty' | 'followedByRead' | 'paths' | 'tokens'>;
  searchCandidates?: Pick<SearchCandidateObservationState, 'eligible' | 'attached' | 'followedByRead' | 'paths' | 'tokens'>;
  requireReadPageCitation?: boolean;
  structuredEvidenceIds?: readonly string[];
  consultationRequested?: boolean;
  serverClaim?: boolean;
  readHandleCatalog?: string;
  // 以下可选字段仅为兼容旧调用方对象字面量保留类型签名，主硬规则校验不再读取：
  previousPages?: readonly ObservationEntry[];
  deviceCoverage?: boolean;
  incidentReported?: boolean;
  consultationPending?: boolean;
  consultationCompleted?: boolean;
  logQueries?: readonly string[];
  searchBothWithCloud?: boolean;
  hasPriorConsultation?: boolean;
  stringReturns?: readonly import('./platform-comparison.js').StringReturn[];
  nullishFields?: readonly import('./platform-comparison.js').NullishField[];
  skippedHits?: readonly import('./source-read.js').SkippedHit[];
  investigationScope?: InvestigationScopeAssessment;
};

export { answerStrengthIssue, fabricatedComparisonPageIssue, hasDefinitiveServerClaim } from './followup-text-guards.js';

function navigationReadbackIssue(verdict: VerdictMarker, context: FinalAnswerValidationContext): string | null {
  const navigation = context.navigation;
  if (!navigation?.called || !navigation.resultNonempty || navigation.followedByRead) return null;
  if (verdict !== 'located' && verdict !== 'probable') return null;
  return '本轮代码导航有命中但尚未用 read_project_file 回读源码，不能据此给出已定位/可能定位结论。请先回读对应源码文件并在末尾 diagnosis-meta 契约块 evidence_ids 中引用读页 ev-ID，或改判「证据不足」。';
}

function searchCandidateReadbackIssue(
  cited: ReadonlySet<string>,
  observations: Pick<ObservationRegistry, 'has' | 'get'>,
  verdict: VerdictMarker,
  context: FinalAnswerValidationContext,
): string | null {
  const candidates = context.searchCandidates;
  if (!candidates?.attached || candidates.followedByRead) return null;
  if (verdict !== 'located' && verdict !== 'probable') return null;
  const hasCitedReadPage = [...cited].some((id) => {
    const entry = observations.get(id);
    return entry?.source === 'mcp:read_project_file' && (!context.scope || isRelevantObservation(entry, context.scope));
  });
  if (hasCitedReadPage) return null;
  return '搜索结果旁的关联候选尚未用 read_project_file 回读源码页，不能作为定位依据。请先回读源码并在末尾 diagnosis-meta 契约块 evidence_ids 中引用读页 ev-ID，或改判「证据不足」。';
}

function routeReadCitationIssue(
  cited: ReadonlySet<string>,
  observations: Pick<ObservationRegistry, 'has' | 'get'> & Partial<Pick<ObservationRegistry, 'entries'>>,
  context: FinalAnswerValidationContext,
  verdict: VerdictMarker,
): string | null {
  if (!context.requireReadPageCitation) return null;
  if (verdict === 'insufficient_evidence' || verdict === 'tool_error') return null;
  const entries = [...cited]
    .map((id) => observations.get(id))
    .filter((entry): entry is ObservationEntry => Boolean(entry));
  const isReadPage = (entry: ObservationEntry) => entry.source === 'mcp:read_project_file';
  const isSourceEvidence = (entry: ObservationEntry) => isReadPage(entry) || entry.source === 'mcp:search_project_text';
  const citedReadCount = entries.filter(isReadPage).length;
  const allEntries = observations.entries ? [...observations.entries.values()] : entries;
  const totalReads = allEntries.filter(isReadPage).length;
  if (verdict === 'info_lookup' && !entries.some(isSourceEvidence) && !(totalReads > 0 && cited.size === 0)) return null;
  if (citedReadCount > 0) {
    if (context.readHandleCatalog && totalReads >= 12 && citedReadCount < totalReads * 0.25) {
      return '本轮工具已返回多段源码证据，但契约块引用的读页编号明显偏少。' +
        `已读证据句柄目录（格式 ev-ID（句柄））：${context.readHandleCatalog}。` +
        '请完整保留正文所有结论，把覆盖对应要点的真实读页 ev-ID 补进末尾 diagnosis-meta 契约块的 evidence_ids（或 claims[].evidence_ids）中，正文保持干净不用贴编号，也不要为了引用而删减正文。';
    }
    return null;
  }

  // 纯现场观测结论豁免源码读页底线：未引用源码证据（读页或搜索命中），但已引用有效未截断现场日志/回执，
  // 或本轮未读源码页；避免纯日志定位因顺手读过一页源码而被逼挂无关源码 ID。
  const hasSourceEvidenceCited = entries.some(isSourceEvidence);
  const hasValidIncidentObservation = entries.some((entry) =>
    (entry.kind === 'log' || entry.kind === 'external') &&
    !entry.observation_context?.truncated && !entry.observation_context?.projection &&
    (!context.scope || isRelevantObservation(entry, context.scope)));
  if (verdict !== 'info_lookup' && !hasSourceEvidenceCited && (totalReads === 0 || hasValidIncidentObservation)) {
    return null;
  }

  const readPages = allEntries.filter((entry) => isReadPage(entry) && entry.location).slice(-30).reverse();
  const catalog = readPages.map((entry) => `${entry.id}（${entry.location}）`).join('、');
  return '源码实现/分支结论必须引用真实的源码读页 ev-ID（read_project_file / ontology_read 返回的 ev_id），不能只引用搜索命中或遗漏引用。' +
    (catalog
      ? `本轮已有读页清单（格式 ev-ID（文件:起始行），按内容直接选用，无需重读）：${catalog}。`
      : (() => {
        const searchFiles = [...new Set(entries
          .filter((entry) => entry.source === 'mcp:search_project_text' && entry.location)
          .map((entry) => entry.location!))];
        return searchFiles.length
          ? `当前只引用了搜索命中（${searchFiles.slice(0, 5).join('、')}），请先用 read_project_file（或可用的 ontology_read）读取对应文件获取源码读页。`
          : '请先调用 read_project_file（或可用的 ontology_read）获取源码读页。';
      })()) +
    '请完整保留已核实的流程、分支与三端差异，把上述覆盖结论的真实读页 ev-ID 写进末尾 diagnosis-meta 契约块的 evidence_ids（或 claims[].evidence_ids）后重答，正文不用贴编号；若现有读页确实无法支撑，则如实写「判定：证据不足」。';
}

export function validateFinalAnswer(
  text: string,
  observations: Pick<ObservationRegistry, 'has' | 'get'> & Partial<Pick<ObservationRegistry, 'sourceIdentifiers' | 'entries'>>,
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
    return { ok: false, feedback: '源码行引用无法对应本轮已读页。请使用真实读取编号写进末尾契约块 evidence_ids，删除文件代号占位符。' };
  }
  if (body.includes('[[BRANCH_TABLE]]') || body.includes('[[STRING_FLOW_TABLE]]')) {
    return { ok: false, feedback: '目前无法生成这张对照表。请直接按各端已读取的源码回答，不使用占位符。' };
  }
  if (TEXTUAL_TOOL_MARKUP.test(withoutCode)) {
    return {
      ok: false,
      feedback: '回答中包含文本形式的工具调用标记。请使用结构化工具调用；工具不可用时基于已有证据回答，并说明证据缺口。',
    };
  }

  const cited = new Set<string>([...citationIds(withoutCode), ...(context.structuredEvidenceIds ?? [])]);
  const unknown = [...cited].filter((id) => !observations.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      feedback: `回答引用了不存在的观测 ID：${unknown.join('、')}。只能引用当前问题下实际出现的 evidence_refs/ev-user- ID（写进末尾契约块 evidence_ids）；禁止自创。`,
    };
  }

  const incompatible = [...cited].filter((id) => {
    const entry = observations.get(id);
    return entry && context.scope && !isRelevantObservation(entry, context.scope);
  });
  if (incompatible.length) {
    return { ok: false, feedback: '引用与当前调查范围不匹配，请重查或移除旧引用 ' + incompatible.join('、') };
  }
  const verdict = parseVerdictMarker(withoutCode);
  const verdicts = new Set([...withoutCode.matchAll(new RegExp(VERDICT_LINE, 'g'))].map((m) => m[1]));
  if (verdicts.size > 1) return { ok: false, feedback: '只保留一个最终判定，删除相互矛盾的判定锚点。' };
  if (!verdict) {
    return {
      ok: false,
      feedback: '回答缺少判定锚点。请在首行输出「判定：已定位|可能定位|证据不足|工具异常|信息查询」之一，再展开结论。',
    };
  }

  const navigationIssue = navigationReadbackIssue(verdict, context);
  if (navigationIssue) return { ok: false, feedback: navigationIssue, code: 'source_read_citation' };
  const searchCandidateIssue = searchCandidateReadbackIssue(cited, observations, verdict, context);
  if (searchCandidateIssue) return { ok: false, feedback: searchCandidateIssue, code: 'source_read_citation' };

  const called = context.calledTools
    ? context.calledTools instanceof Set
      ? context.calledTools
      : new Set(context.calledTools)
    : new Set<string>();

  const calledConsult = [...CONSULT_TOOL_NAMES].some((name) => called.has(name));
  if (context.serverClaim === true) {
    const hasRemoteEvidence = [...cited].some((id) => {
      const entry = observations.get(id);
      return !!entry && entry.kind === 'external' &&
        (entry.source === 'compass:consult_compass' || entry.source === 'compass:compass_followup') &&
        !entry.observation_context?.truncated && !entry.observation_context?.projection &&
        (!context.scope || isRelevantObservation(entry, context.scope));
    });
    if (!hasRemoteEvidence) {
      return {
        ok: false,
        code: 'server_claim_without_remote_evidence',
        feedback: '末尾 diagnosis-meta 契约块声明 server_claim=true（含服务端结论），但 evidence_ids 中缺少未截断的完成态服务端协查观测，服务端契约尚未核实。请调用 consult_compass / request_compass_followup 核实并把回执 ev-ID 写进 evidence_ids，或将 server_claim 改为 false。',
      };
    }
  }
  if (context.consultationRequested === true && !calledConsult) {
    return {
      ok: false,
      feedback: '末尾 diagnosis-meta 契约块声明 consultation_requested=true（本轮已发起协查），但机器记录本轮并未调用 request_compass_followup 或 consult_compass。要么现在真正调用协查工具后再收尾，要么把 consultation_requested 改为 false。',
    };
  }

  const bindingHistory = context.bindingHistory;
  if (bindingHistory) {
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
            `但你还没有尝试绑定 ${missing} 端的源码快照就结束了排查。请绑定或核实后再下结论；若该端确实无法绑定，在回答中如实写明该端缺口即可。`,
        };
      }
    }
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
            `${labels} 端源码已绑定，但缺少可核实的读取/搜索观测。请对 ${labels} 端实际调用 search_project_text / read_project_file 核实后再收尾，不能用已有绑定冒充已取证。`,
        };
      }
    }
    if (mentioned.size >= 2 && context.platformReferences && verdict !== 'tool_error') {
      const missingFiles: string[] = [];
      const unchecked: string[] = [];
      for (const platform of mentioned) {
        const ids = [...(context.platformReferences.get(platform) ?? [])];
        for (const path of context.sharedPaths ?? []) {
          const pages = ids.flatMap((id) => {
            const entry = observations.get(id);
            if (entry?.source !== 'mcp:read_project_file' || !entry.location) return [];
            return [{ id, path: entry.location.replace(/:\d+$/, '') }];
          });
          const reads = pages.filter((page) => page.path === path);
          const alternatives = pages.filter((page) => page.path.endsWith('/' + path));
          if (!reads.length && !(new Set(alternatives.map((page) => page.path)).size === 1 &&
              alternatives.some((page) => cited.has(page.id)))) unchecked.push(PLATFORM_LABEL[platform] + ' ' + path);
          if (reads.length && !reads.some((page) => cited.has(page.id))) {
            missingFiles.push(PLATFORM_LABEL[platform] + ' ' + path + '（' + reads.at(-1)!.id + '）');
          }
        }
      }
      if (missingFiles.length) {
        return { ok: false, feedback: '用户指定逐端核对的文件已读取，但漏引了 ' + missingFiles.join('、') +
          '。请把这些读页的真实 ev-ID 写进末尾 diagnosis-meta 契约块 evidence_ids，文件不相关时说明其范围。' };
      }
      if (unchecked.length && (verdict === 'located' || verdict === 'probable')) {
        return { ok: false, feedback: '仍有指定文件没有可引用的读取结果。请核实 ' + unchecked.join('、') +
          ' 的实际路径。无法核实时保留已读依据，标明缺口并判定证据不足。' };
      }
      const missing = [...mentioned].filter((platform) => {
        const ids = context.platformReferences!.get(platform);
        return ids?.size && ![...cited].some((id) => ids.has(id));
      });
      if (missing.length) {
        return {
          ok: false,
          feedback: `多端对比中，${missing.map((platform) => PLATFORM_LABEL[platform]).join('、')} 已有源码观测，但缺少对应引用。` +
            '请核对各端实现，在末尾 diagnosis-meta 契约块 evidence_ids 中补充该端真实读页 ev-ID（文件同名也要分端核实）。',
        };
      }
    }
  }

  const routeReadIssue = routeReadCitationIssue(cited, observations, context, verdict);
  if (routeReadIssue) return { ok: false, feedback: routeReadIssue, code: 'source_read_citation' };

  const requests = context.targetRequests ?? requestTargets([context.question ?? '']);
  const sources = [...cited].map((id) => observations.get(id)).filter((entry): entry is ObservationEntry => Boolean(entry));
  if (context.missingIncident === true &&
      !sources.some((entry) => (entry.kind === 'log' || entry.kind === 'external') &&
        !entry.observation_context?.truncated && !entry.observation_context?.projection) &&
      verdict === 'located') {
    return { ok: false, feedback: '当前引用缺少可核实的现场信息（缺少有效日志或完整协查回执），不能以已定位断言现场触发原因。请改判「证据不足」，保留已核实依据并说明最少缺哪条现场记录。' };
  }

  if (verdict === 'located' || verdict === 'probable') {
    if (sources.length > 0 && sources.every((entry) => entry.observation_context?.truncated === true)) {
      return { ok: false, feedback: '引用的观测均为截断/不完整回执，不能单独支撑确定结论。请基于完整读页或未截断回执回答，或改判「证据不足」并说明缺口。' };
    }
    if (context.ambiguousAttempt) {
      return { ok: false, feedback: '同一编号下不同 attempt 有不同分支，未指定目标尝试。请分别说明各次结果，判定证据不足并追问对应的 attempt 或准确时间。' };
    }
    // 用户明确问服务端实际结果时，located/probable 必须有未截断的现场日志或协查回执（查问题意图 + 观测元数据，不查模型措辞）。
    if (asksActualServerOutcome(context.question ?? '') && !sources.some(entry =>
      (entry.kind === 'log' || entry.kind === 'external') &&
      !entry.observation_context?.truncated && !entry.observation_context?.projection &&
      (!context.scope || isRelevantObservation(entry, context.scope)))) {
      return { ok: false, feedback: '问题要求确认服务端实际结果。当前引用只有客户端实现或不完整记录。请保留已核实的客户端链路并判定证据不足，或补充能直接证明结果的现场日志或完整协查回执。' };
    }
    const missing = requests.flatMap((target, i) => sources.some((entry) => matchesRequest(entry, target)) ? [] : [i + 1]);
    if (missing.length) {
      return { ok: false, feedback: '提问中第' + missing.join('、') + '个 ' + requests[0]!.field +
        ' 与引用的现场证据未精确对应。请核对同编号的日志或完整协查回执，把其 ev-ID 写进末尾 diagnosis-meta 契约块 evidence_ids。没有匹配证据请用「判定：证据不足」并保留源码依据。' };
    }
    const hasEvidence = [...cited].some((id) => {
      const entry = observations.get(id);
      return entry && (context.scope ? isRelevantObservation(entry, context.scope) : ['log', 'source', 'external'].includes(entry.kind));
    });
    if (!hasEvidence) {
      return {
        ok: false,
        feedback: '已定位或可能定位必须在末尾 diagnosis-meta 契约块 evidence_ids 中引用适用于当前范围的真实源码、日志或完成态协查 ev-ID（正文无需贴编号）。没有有效观测请改为「证据不足」。',
      };
    }
  }
  return { ok: true, verdict };
}
