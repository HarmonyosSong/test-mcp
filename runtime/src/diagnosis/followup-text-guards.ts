import { citationIds } from "./investigation.js";
import type { ObservationEntry } from "./observations.js";
import type { InvestigationScopeAssessment } from "./investigation-scope.js";
import type { VerdictMarker } from "./final-answer-validator.js";

// 供 followup-analysis 综合轮自身的输出规范使用的文本启发式函数；
// 主诊断终稿校验 validateFinalAnswer 不再调用它们（主链路只跑机器硬规则）。

const SERVER_UNCERTAIN = /未核实|未验证|无法|没有发起|不能确认|不能判断|不能给出|不能仅凭|不能回答|不足以|尚未|未知|待核实|待确认|缺口|证据不足|未提供|未返回|没有返回|没有拿到|没有给出|未能|未发现|没有查到|无命中|超时|协查.{0,12}(?:失败|超时)|(?:远端|外部).{0,8}(?:失败|超时)|未发起|未协查|不会调用|不调用|不构成|不做结论|转交.{0,8}确认|确认后|需要.{0,10}(?:协查|核实|确认)|需(?:要)?服务端(?:侧)?确认|建议.{0,10}协查|不代表|不能证明|仅.{0,8}(?:客户端|线索)|只(?:能|可)?(?:确认|说明|看到).{0,8}客户端|缺少.{0,10}(?:服务端|远端|协查|证据|信息)|没有.{0,24}(?:支撑|结论|证据|观测)|不能当作|不能视为|不做此表述|不做此结论|只是猜测|仅(?:是)?猜测|仅.{0,8}(?:线索|知识)|未取得|未取到|未拿到|未获取|未取证|未获得|均未|无证据|无结论|无支撑|无观测|可由.{0,12}提供|稍后重试|重试协查|重新发起.{0,8}协查|我可以核实|我可以继续|我先核实|拿到.{0,30}(?:可以|我)|以下任一项|任一项|需要以下|提供.{0,12}(?:工作区|快照|文档|样本|抓包)|实现位置与规则|实现位置或入口|校验入口（|仓库的访问|所在仓库|文件位置$|并不表示|不表示|不等同于|不能代表|不给出|不会给出|未执行|已达上限|没有取得|最小缺失|仍需补充|补含|补上|我先读出|属于服务端规则|属于服务端契约|如需结论|可再发起|在此之前|只能作为.{0,12}(?:客户端|事实)|不能用作.{0,12}(?:服务端|依据)|提供.{0,24}(?:服务端|接口|代码|位置|说明)|接口文档或服务端契约|接口文档|字段列表|后端定义或接口文档|服务端接口定义（|接口定义（字段|契约说明：|属于(?:服务端|后端).{0,8}(?:契约|规则|口径)|由服务端.{0,16}(?:确认|佐证|支撑|提供)|需要.{0,6}服务端(?:口径|确认|证据|结论|实现|源码|代码|文档)|实现位置或规则|实现位置或说明|不在其中|不在当前|不在本次|只有.{0,20}客户端|仅.{0,10}客户端|处理策略|校验策略|验签策略|签名策略|处理方式|校验方式|处理逻辑|校验逻辑|处理机制|校验机制|没有服务端.{0,12}(?:实现|代码|验签|结论|证据|契约|接口)|不含服务端|只包含.{0,40}客户端|只含.{0,20}客户端|(?:请求|抓包|失败)样本|错误码定义$|错误码\/文案/;
const SERVER_QUESTION_OR_PLAN = /[?？]|是否|可能|删除.*表述|只是一般性描述|有没有|能否|能不能|如何|怎样|什么|哪些|哪个|为什么|若|如果|假如|假设|例如|示例|比如|伪代码|补充后|补齐.*后|拿到.*后|我会|我将|可以再|建议|请提供|请补充|需要您/;
const MIXED_SERVER_ACTION = /(?:服务端|后端|服务器|服务侧)[^。；！？\n]{0,60}(?:是否|会不会|会|接受|拒绝|校验(?!规则|逻辑|策略|代码|实现|方式|集合|范围|入口|位置|说明|机制|流程|字段|参数|失败|、|，|）|\)|的)|处理(?!策略|方式|逻辑|规则|代码|机制|流程|位置|入口|、|，|）|\)|的)|返回|响应|需要|要求|必须|限制|支持|不支持|判断|把|将)/;

export function hasDefinitiveServerClaim(text: string, scope: InvestigationScopeAssessment['scope']): boolean {
  for (const raw of text.split(/[。！？；\n]/)) {
    const sentence = raw.replace(/^[\s#>*\-|]+/, '').replace(/\*\*/g, '').trim();
    if (!sentence || SERVER_QUESTION_OR_PLAN.test(sentence) || SERVER_UNCERTAIN.test(sentence)) continue;
    const serverSubject = /(?:服务端|后端|服务器|服务侧)/.test(sentence);
    if (scope === 'mixed') {
      if (MIXED_SERVER_ACTION.test(sentence)) return true;
      continue;
    }
    const nearbyServerClaim = /(?:服务端|后端|服务器|服务侧)[^。；！？\n]{0,24}(?:需要|必须|要求|接收|接受|校验(?!规则|逻辑|策略|代码|实现|方式|集合|范围|入口|位置|说明|机制|流程|字段|参数|失败|、|，|）|\)|的)|处理(?!策略|方式|逻辑|规则|代码|机制|流程|位置|入口|、|，|）|\)|的)|返回|响应|默认|支持|不支持|拒绝|限制|判断|包含|等于|必填|会|把|将)/.test(sentence);
    const contractClaim = /(?:请求体|响应字段|接口参数|接口契约|服务端规则|后端规则)[^。；！？\n]{0,20}(?:需要|必须|是|为|包括|包含|校验|返回|默认|规则)/.test(sentence)
      || (!serverSubject && /(?<![不未没无])(?:需要|必须|要求)[^。；！？\n]{0,16}(?:参数|字段|请求体|校验|规则|契约)/.test(sentence));
    if (nearbyServerClaim || contractClaim) return true;
  }
  return false;
}

const DECISIVE_LINK_UNCERTAIN = /(?:未核实|未确认|尚未确认|不能确认|无法确认|尚未核实|未验证|尚未验证|尚未核对|未核对|未取得)[^。；！？\n]{0,40}(?:根因|原因|类型|解析|反序列化|模型|响应|日志|现场|请求|链路|数据)|(?:根因|直接原因|类型不匹配|解析|反序列化|模型|响应|日志|现场|请求|链路|数据)[^。；！？\n]{0,40}(?:未核实|未确认|尚未确认|不能确认|无法确认|尚未核实|未验证|尚未验证|尚未核对|未核对|未取得)/;
const DEFINITE_CAUSE = /(?:根因|直接原因)(?:是|为|[:：])|已定位(?:为|成|是|[:：])/;

export function answerStrengthIssue(text: string, verdict: VerdictMarker): string | null {
  if (verdict === 'probable') {
    const definiteSentences = text.split(/[。；！？\n]/).filter((sentence) => DEFINITE_CAUSE.test(sentence));
    if (definiteSentences.some((sentence) => !/(?:可能|优先怀疑|推测|推断|候选|疑似|怀疑)/.test(sentence))) {
      return '当前判定为可能定位，但正文把原因写成了确定根因。请保持候选表达（如“优先怀疑/可能/推断”），或补充决定性证据后再用已定位。';
    }
  }
  const hasRootClaim = /(?:根因|直接原因)(?:是|为|[:：])/.test(text);
  if (verdict === 'located' && hasRootClaim && DECISIVE_LINK_UNCERTAIN.test(text)) {
    return '当前判定为已定位，但正文同时承认决定性因果链或现场数据尚未确认。请将判定改为可能定位/证据不足，或用候选表达说明尚未确认的环节并补充决定性证据。';
  }
  return null;
}

const OTHER_PAGE_ACTUAL = /(?:普通|另一|其他|对照)[^。；！？\n]{0,14}(?:列表|页面|页)[^。；！？\n]{0,24}(?:能看到|看不到|看得到|显示|展示|不显示|没展示|未展示)|(?:同一笔|同一|该)(?:记录|数据|请求)[^。；！？\n]{0,32}(?:在|从)[^。；！？\n]{0,24}(?:列表|页面|页)[^。；！？\n]{0,24}(?:能看到|看不到|看得到|显示|展示|不显示|没展示|未展示)/;

export function fabricatedComparisonPageIssue(
  text: string,
  getObservation: (id: string) => Pick<ObservationEntry, 'kind'> | undefined,
): string | null {
  for (const raw of text.split(/[。；！？\n]/)) {
    const sentence = raw.trim();
    if (!sentence || !OTHER_PAGE_ACTUAL.test(sentence)) continue;
    if (/(?:可能|通常|如果|若|理论上|也许|或许|不一定|未必|取决于|是否)/.test(sentence)) continue;
    const hasRuntime = [...citationIds(sentence)].some((id) => getObservation(id)?.kind === 'log');
    if (!hasRuntime) {
      return '源码只能说明不同页面的判据不同，不能证明某条记录在未报告的另一个页面实际展示。请改为条件/可能性表述，或补充该页面的现场观测。';
    }
  }
  return null;
}
