import { asksActualServerOutcome, asksServerOutcome } from './request-evidence.js';

/**
 * 可修正的调查范围纯函数。
 * 只作为规划上下文与终稿边界提示，不强制工具路由；新观测可重新调用本函数更新需求满足状态。
 */
export type InvestigationScope =
  | 'client_source'
  | 'server_contract'
  | 'incident'
  | 'mixed'
  | 'ordinary'
  | 'unknown';

export type EvidenceNeedSource = 'source' | 'logs' | 'compass' | 'knowledge' | 'user_input';

export type EvidenceNeed = {
  source: EvidenceNeedSource;
  reason: string;
  satisfied: boolean;
};

export type EvidenceSnapshot = Partial<Record<EvidenceNeedSource, boolean>>;

export type InvestigationScopeAssessment = {
  scope: InvestigationScope;
  confidence: 'high' | 'medium' | 'low';
  needs: EvidenceNeed[];
  reason: string;
  /** 高置信度服务端契约或混合问题需要远端 Compass 证据支持服务端主张。 */
  a2aRequired: boolean;
  /** 规划提示可被后续问题更正或新观测修正。 */
  adjustable: boolean;
};

type ScopeSpec = {
  scope: InvestigationScope;
  confidence: InvestigationScopeAssessment['confidence'];
  reason: string;
  needs: Array<{ source: EvidenceNeedSource; reason: string }>;
};

const SERVER_WORD = /后端|服务端|服务器|服务侧/;
const CLIENT_WORD = /客户端|前端/;
const SOURCE_CUE =
  /源码|代码|实现|调用链|调用点|调用方|调用者|谁调用|被谁调用|调用了谁|调用到|跨文件|静态导入|导入来源|来自哪个类|下一跳|分支|判断条件|显隐|约束|执行过程|执行流程|持久化|序列化|请求体|参数如何透传|如何透传|如何组装|怎么组装|组装|在哪里拼|哪里拼|方法|函数/;
const CONTINUATION = /^(?:继续|那|然后|所以|刚才|再看|补充|还有|另外|换个)/;
const EXPLICIT_CLIENT_CORRECTION = /不是(?:后端|服务端|服务器|服务侧)|只看(?:客户端|源码)|只问(?:客户端|源码)|仅看(?:客户端|源码)/;

function need(source: EvidenceNeedSource, reason: string, evidence: EvidenceSnapshot): EvidenceNeed {
  return { source, reason, satisfied: evidence[source] === true };
}

function assessNeeds(scope: InvestigationScope, question: string, evidence: EvidenceSnapshot): EvidenceNeed[] {
  switch (scope) {
    case 'client_source':
      return [need('source', '客户端实现/调用/分支需引用当前快照的源码读取页', evidence)];
    case 'server_contract':
      return [need('compass', '服务端契约、参数、字段或规则需完成态服务端协查证据', evidence)];
    case 'mixed':
      return [
        need('source', '客户端实现部分需源码读取页', evidence),
        need('compass', '服务端契约/规则部分需完成态服务端协查证据', evidence),
      ];
    case 'incident': {
      const needs: EvidenceNeed[] = [need('logs', '线上故障/实际结果需匹配请求的日志或回执证据', evidence)];
      if (/接口报错|报错.*原因|直接原因|客户端/.test(question)) {
        needs.push(need('source', '涉及客户端链路或接口报错原因，需要源码核实', evidence));
      }
      if (/服务端.*处理成功|处理成功|没有结果|已经发包/.test(question)) {
        needs.push(need('compass', '涉及服务端实际处理结果，需要远端协查结论', evidence));
      }
      return needs;
    }
    case 'ordinary': {
      if (/学员|登录|设备/.test(question)) {
        return [need('logs', '普通信息查询按需读取设备/登录日志', evidence)];
      }
      if (/面向.*用户|哪些用户|功能.*用户/.test(question)) {
        return [need('knowledge', '业务规则查询可使用知识库材料', evidence)];
      }
      if (/说明.*意思|什么意思|解释/.test(question)) {
        return [need('user_input', '解释用户提供的说明以用户输入为准', evidence)];
      }
      return [];
    }
    default:
      return [];
  }
}

function classify(question: string): ScopeSpec {
  const text = question.trim();
  if (!text) return { scope: 'unknown', confidence: 'low', reason: '问题为空，等待用户补充', needs: [] };
  const lead = text.split('\n', 1)[0]!;

  if (asksActualServerOutcome(text) || asksServerOutcome(text)
      || /接口报错|报错的?直接原因|直接原因是什么|线上.*(?:为什么|没有结果|失败)|已经发包.*(?:没有结果|线上)|这次.*(?:请求|故障|报错|失败|白屏|崩溃|闪退)/.test(lead)) {
    return { scope: 'incident', confidence: 'high', reason: '问题询问本次线上故障或服务端实际结果', needs: [] };
  }

  const clientIndex = lead.search(CLIENT_WORD);
  const serverIndex = lead.search(SERVER_WORD);
  if (clientIndex >= 0 && serverIndex > clientIndex
      && /(?:后端|服务端|服务器|服务侧)[^。；！？\n]{0,60}(?:是否|会不会|会|能不能|能否|又|怎样|如何|怎么|按什么|接受|处理|校验|返回|响应|规则|需要|支持|默认|代表|对应|拒绝|限制)/.test(lead.slice(serverIndex))) {
    return { scope: 'mixed', confidence: 'high', reason: '问题同时询问客户端行为与服务端契约/处理', needs: [] };
  }

  const startsServer = /^(?:请问|请)?\s*(?:这个|该)?(?:后端|服务端|服务器|服务侧)/.test(lead);
  const serverAction = /(?:后端|服务端|服务器|服务侧)[^。；！？\n]{0,80}(?:需要|如何|怎么|怎样|校验|处理|返回|响应|字段|参数|请求体|契约|规则|默认值|实现|代表|接受|支持|限制|定义|含义|会|是|为)/.test(lead);
  if (startsServer && serverAction) {
    return { scope: 'server_contract', confidence: 'high', reason: '问题询问后端接口参数、字段、校验或规则', needs: [] };
  }

  const explicitClient = /^(?:请问|请)?\s*(?:只看|仅看|仅限|只问|阅读|基于)?\s*(?:当前仓库快照|仓库快照|客户端|前端|源码)/.test(lead)
    || /源码里|客户端(?:调用|收到|实际|传了|把|如何|发送|传给|传给后端)|客户端[^。；！？\n]{0,50}(?:如何|怎么|收集|生成|处理|计算|组装|读取|拼)|调用方|下一跳|分支|只看客户端|仅看客户端|只问客户端/.test(lead)
    || SOURCE_CUE.test(lead);
  if (explicitClient && !(startsServer || (serverIndex >= 0 && serverAction && clientIndex < 0))) {
    return { scope: 'client_source', confidence: 'high', reason: '问题询问客户端源码实现、调用点、调用链或分支', needs: [] };
  }

  if (serverAction) {
    return { scope: 'server_contract', confidence: 'high', reason: '问题询问后端接口参数、字段、校验或规则', needs: [] };
  }

  if (CLIENT_WORD.test(lead) || SOURCE_CUE.test(lead)) {
    return { scope: 'client_source', confidence: 'medium', reason: '问题含客户端/源码线索，范围可由后续证据修正', needs: [] };
  }

  if (/学员|登录设备|设备|绑定|平台|版本|面向.*用户|哪些用户|功能|说明|什么意思|解释/.test(lead)) {
    return { scope: 'ordinary', confidence: 'high', reason: '普通信息或业务说明查询，不要求源码或服务端契约证据', needs: [] };
  }

  return { scope: 'unknown', confidence: 'low', reason: '问题范围不明确，待模型低成本取证或追问', needs: [] };
}

/**
 * 纯函数：根据问题与当前证据快照评估调查范围；可传入前一次评估用于追问继承和纠正。
 * 不读写会话、不调用工具、不修改传入对象。
 */
export function assessInvestigationScope(
  question: string,
  evidence: EvidenceSnapshot = {},
  previous?: InvestigationScopeAssessment,
): InvestigationScopeAssessment {
  const text = question.trim();
  const fresh = classify(text);
  const inherit = !!previous && !EXPLICIT_CLIENT_CORRECTION.test(text)
    && (CONTINUATION.test(text) || !text || fresh.scope === 'unknown');
  const chosen = inherit ? previous! : fresh;
  const needs = assessNeeds(chosen.scope, text || question, evidence);
  const a2aRequired = chosen.confidence === 'high'
    && (chosen.scope === 'server_contract' || chosen.scope === 'mixed');
  return {
    scope: chosen.scope,
    confidence: chosen.confidence,
    needs,
    reason: chosen.reason,
    a2aRequired,
    adjustable: true,
  };
}

/** 供系统提示注入的简短可修正范围说明；不构成工具硬门禁。 */
export function investigationScopeHint(assessment: InvestigationScopeAssessment): string {
  if (assessment.confidence !== 'high') return '';
  switch (assessment.scope) {
    case 'server_contract':
      return '当前问题范围提示（可修正）：服务端契约/规则。服务端参数、字段、校验或规则需要完成态服务端协查证据；仅有客户端源码或知识线索时不要给出确定服务端结论，请调用服务端协查或说明服务端缺口。';
    case 'mixed':
      return '当前问题范围提示（可修正）：客户端与服务端混合问题。客户端事实需引用源码读取页，服务端契约/规则需完成态服务端协查证据；缺少远端证据时分别标注客户端事实与服务端缺口。';
    case 'client_source':
      return '当前问题范围提示（可修正）：客户端源码问题。优先用源码读取页取证；未询问服务端契约时不需要服务端协查。';
    case 'incident':
      return '当前问题范围提示（可修正）：线上故障/实际结果。优先核对匹配请求的日志、源码或远端回执，客户端发送标记不能证明服务端结果。';
    default:
      return '';
  }
}
