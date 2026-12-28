import { citationIds, isRelevantObservation } from './investigation.js';
import { matchesRequest, requestTargets, type RequestTarget } from './request-evidence.js';
import type { ObservationEntry, ObservationRegistry } from './observations.js';
import type { Platform } from './source-binding.js';
import type { NavigationObservationState } from './source-navigation-plan.js';
import type { SearchCandidateObservationState } from './search-navigation-candidates.js';

/**
 * 终稿硬规则校验器（Ontology 主干版）：
 * 只做机器可验证的协议/ID/元数据硬规则，不再用多端绑定完整性、正则猜测服务端意图或读页比例去整段打回：
 * 1. 非空、无伪工具调用协议标签/未渲染占位符、判定锚点唯一且为合法枚举；
 * 2. 引用 ID（正文内联 ev- ∪ 契约块 evidence_ids ∪ claims[].evidence_ids）真实存在且与当前 scope 匹配；
 * 3. 契约块 consultation_requested / server_claim 与真实工具调用、未截断协收回执交叉核验；
 * 4. 源码实现结论引用底线（routeReadCitationIssue：引用源码证据时必须有真实读页 ev-ID）；
 * 5. 定位判定（located/probable）保留 incident 现场观测硬规则：有效非截断观测、缺现场不可断言 located、目标请求哈希匹配。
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
  bindingHistory?: import('./source-binding.js').BindingHistory;
  evidencedPlatforms?: ReadonlySet<Platform>;
  comparisonTargets?: ReadonlySet<Platform>;
  platformReferences?: ReadonlyMap<Platform, ReadonlySet<string>>;
  sharedPaths?: readonly string[];
  navigation?: Pick<NavigationObservationState, 'suggested' | 'called' | 'resultNonempty' | 'followedByRead' | 'paths' | 'tokens'>;
  searchCandidates?: Pick<SearchCandidateObservationState, 'eligible' | 'attached' | 'followedByRead' | 'paths' | 'tokens'>;
  requireReadPageCitation?: boolean;
  structuredEvidenceIds?: readonly string[];
  structuredClaimEvidenceIds?: readonly string[];
  consultationRequested?: boolean;
  serverClaim?: boolean;
  readHandleCatalog?: string;
};

export { answerStrengthIssue, fabricatedComparisonPageIssue, hasDefinitiveServerClaim } from './followup-text-guards.js';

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
  if (citedReadCount > 0) return null;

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

  const readPages = allEntries.filter((entry) => isReadPage(entry) && entry.location).slice(-12).reverse();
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
  if (body.includes('[[BRANCH_TABLE]]') || body.includes('[[STRING_FLOW_TABLE]]')) {
    return { ok: false, feedback: '目前无法生成这张对照表。请直接按各端已读取的源码回答，不使用占位符。' };
  }
  if (TEXTUAL_TOOL_MARKUP.test(withoutCode)) {
    return {
      ok: false,
      feedback: '回答中包含文本形式的工具调用标记。请使用结构化工具调用；工具不可用时基于已有证据回答，并说明证据缺口。',
    };
  }

  const cited = new Set<string>([...citationIds(withoutCode), ...(context.structuredEvidenceIds ?? []), ...(context.structuredClaimEvidenceIds ?? [])]);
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
