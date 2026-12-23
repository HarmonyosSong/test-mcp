import type { InvestigationScope } from './investigation-scope.js';
import type { ResponseContext, ResponseIntent, ResponseStage } from '../domain/schemas.js';

export type { ResponseContext, ResponseIntent, ResponseStage } from '../domain/schemas.js';

const EXPLICIT_CORRECTION = /(?:不是|没有|没(?:有)?遇到?|并未).{0,8}(?:故障|报错|异常(?!日志|记录|信息|堆栈|截图|样本)|线上问题)|只是问(?:一下)?(?:逻辑|实现|规则)|只问(?:逻辑|实现|源码|规则)|仅问(?:逻辑|实现|规则|源码)|只是(?:想)?(?:了解|问).{0,10}(?:逻辑|实现|规则)|没有故障/;
const FAILURE_RULE = /(?:失败|报错|异常|错误)(?:时|后|的时候)|(?:失败|报错|异常)(?:会|将|如何|怎么|返回什么|怎么处理|是什么意思)/;
const EXPLANATION_CUE = /(?:逻辑|实现|规则|参数|字段|必填|默认值|返回值|调用关系|方法|条件|分支|流程)[^。；！？\n]{0,24}(?:是什么|有哪些|怎么|如何|是否|会不会|什么|哪些|吗|呢|区别|含义|用途)|(?:怎么|如何|怎样)(?:实现|处理|生成|收集|校验|计算|判断|返回|传|给|调用|工作)|(?:是否|会不会)(?:校验|检查|过滤|处理|返回|接受)|(?:有哪些|哪些)(?:参数|字段|必填|校验|规则)|什么意思|含义|解释|什么情况下|什么时候|何时|哪些条件|哪些情况|什么条件/;
const LOOKUP_CUE = /(?:查|查询|看看|看一下|核对).{0,18}(?:学员|用户|账号|uid|信息|设备|登录)|(?:学员|用户|账号)(?:信息|资料|档案|最近.{0,4}登录|登录设备)|最近.{0,4}登录.{0,4}设备/;
const INCIDENT_EVENT = /(?:今天|昨天|刚才|刚刚|现在|目前|这次|某位|这位|有(?:个|位)?(?:学员|用户|老师)|学员|用户|老师)[^。；！？\n]{0,30}(?:报错|失败|异常|崩溃|闪退|白屏|黑屏|卡顿|卡住|打不开|无法登录|有问题|反馈|提示[^。；！？\n]{0,8}(?:错误|失败|异常))|(?:报错|失败|异常|崩溃|闪退|白屏|黑屏|卡顿|打不开|无法登录)[^。；！？\n]{0,16}(?:帮忙排查|帮忙看|排查一下|怎么回事|什么原因|为什么)|(?:支付|登录|下单|报名|提交|请求|页面|启动|播放|调用|接口)失败[，,\s]*(?:提示|报错|是什么意思|什么意思|怎么回事|为什么)|(?:应该|本应|预期|按预期|按理)[^。；！？\n]{0,30}(?:展示|显示|出现|成功|生效|返回|可用|看到)[^。；！？\n]{0,24}(?:实际|但是?|却|结果)[^。；！？\n]{0,12}(?:没有|没|未|不)(?:展示|显示|出现|成功|生效|返回|看到|可用)?|(?:实际|但是?|却)[^。；！？\n]{0,12}(?:没有|没|未|不)(?:展示|显示|出现|成功|生效|返回|看到)[^。；！？\n]{0,16}(?:预期|应该|本该|本应)/;
const INCIDENT_CUE = INCIDENT_EVENT;
const CONTINUATION = /^(?:那|然后|所以|继续|再看|补充|还有|另外|它|这个|那个)/;

function cleanQuestion(text: string): string {
  return text.trim();
}

/**
 * 提问意图纯函数：与调查范围分开判断，复用范围仅作兜底线索。
 * 明确更正优先；规则/失败语义优先于现场异常，避免把“失败时返回什么”误判为故障。
 */
export function classifyResponseIntent(
  question: string,
  options: {
    scope?: InvestigationScope;
    previous?: ResponseIntent | null;
  } = {},
): ResponseIntent {
  const text = cleanQuestion(question);
  if (!text) return options.previous ?? 'unknown';
  if (EXPLICIT_CORRECTION.test(text)) return 'explanation';
  // 真实事件描述（含错误码询问、排查请求）优先于通用解释词，避免把实际故障归为规则解释。
  if (INCIDENT_EVENT.test(text)) return 'incident';
  if (FAILURE_RULE.test(text) || EXPLANATION_CUE.test(text)) return 'explanation';
  if (LOOKUP_CUE.test(text)) return 'lookup';
  if (options.scope === 'incident') return 'incident';
  if (options.scope === 'client_source' || options.scope === 'server_contract' || options.scope === 'mixed') {
    return 'explanation';
  }
  if (options.scope === 'ordinary' && /(?:学员|设备|登录)/.test(text)) return 'lookup';
  if (options.previous && options.previous !== 'unknown' && CONTINUATION.test(text)) {
    return options.previous;
  }
  return 'unknown';
}

export function answerResponseContext(input: {
  intent: ResponseIntent;
  questionMessageId: string;
  stage?: ResponseStage;
}): ResponseContext {
  return {
    intent: input.intent,
    stage: input.stage ?? 'answer',
    question_message_id: input.questionMessageId,
  };
}

export function followupResponseContext(input: {
  intent: ResponseIntent;
  questionMessageId: string;
  parentMessageId: string;
}): ResponseContext {
  return {
    intent: input.intent,
    stage: 'supplement',
    question_message_id: input.questionMessageId,
    parent_message_id: input.parentMessageId,
  };
}

/** 旧消息缺失 response_context 时返回 undefined，调用方据此回退旧判定兼容逻辑。 */
export function storedResponseIntent(message: { response_context?: ResponseContext }): ResponseIntent | undefined {
  return message.response_context?.intent;
}

export function isPreliminaryResponse(message: { response_context?: ResponseContext }): boolean {
  return message.response_context?.stage === 'preliminary';
}
