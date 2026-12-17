import { createHash } from 'node:crypto';
import type { ObservationEntry } from './observations.js';

type Field = 'requestId' | 'traceId';
type Identifier = { field: Field; hash: string };
type BaseTarget = Identifier | {
  field: 'requestId+traceId'; hash: string; members: [Identifier, Identifier];
};
type AttemptTarget = {
  field: `${BaseTarget['field']}+attempt`; hash:string; base:BaseTarget;
};
export type RequestTarget = BaseTarget | AttemptTarget;

// A separate digest records co-occurrence. Two single-field observations,
// including snapshots created before this invariant, cannot satisfy it.
function jointTarget(ids: Identifier[]): BaseTarget | undefined {
  if (ids.length !== 2) return;
  const request = ids.find(id => id.field === 'requestId');
  const trace = ids.find(id => id.field === 'traceId');
  if (!request || !trace) return;
  const hash = createHash('sha256').update('pair:' + request.hash + ':' + trace.hash).digest('hex').slice(0,32);
  return { field: 'requestId+traceId', hash, members: [request, trace] };
}

// An attempt counter has meaning only within its parent request or trace.
// Preserve the exact digits, including zero and leading zeroes.
const ATTEMPT = /(?<![\w.-])["']?attempt["']?\s*[:=：]\s*["'\x60]?(\d{1,12})(?=$|[\s"',\x60;|}\])，。；、！？：）\p{Script=Han}]|[.](?:\s|$))/giu;
function attempts(text:string) {
  return [...new Set([...text.matchAll(ATTEMPT)].map(match =>
    createHash('sha256').update('attempt='+match[1]).digest('hex').slice(0,32)))];
}
function atAttempt(base:BaseTarget, attemptHash:string):AttemptTarget {
  const hash = createHash('sha256').update('attempt:'+base.hash+':'+attemptHash).digest('hex').slice(0,32);
  return {field:`${base.field}+attempt`,base,hash};
}

function selectAttempts(base:BaseTarget, values:string[], lead:string):RequestTarget[] {
  if (values.length > 6 || (values.length > 1 && !/对比|比较|分别|各自|逐[个条次]/.test(lead))) return [];
  return values.map(value => atAttempt(base,value));
}

// Treat IDs as opaque, case-sensitive values. Aliases only normalize the field name.
// No prefix, numeric or fuzzy matching. Don't retain a copy of an ID in the registry.
const FIELD = /(?<![\w-])["']?(request|trace)[_-]?id["']?\s*[:=：]\s*["'\x60]?([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)(?=$|[\s"',\x60;}\])，。；、！？：）\p{Script=Han}]|[.](?:\s|$))/giu;
function *targets(text: string): Generator<Identifier> {
  for (const match of text.matchAll(FIELD)) {
    const value = match[2]!;
    if (value.length > 128 || /^(null|undefined|unknown|none|[-_]+)$/i.test(value)) continue;
    const field = match[1]!.toLowerCase() === 'request' ? 'requestId' : 'traceId';
    const hash = createHash('sha256').update(field + '=' + value).digest('hex').slice(0, 32);
    yield { field, hash };
  }
}

/** Only the question selects targets. Subsequent log lines are evidence. */
export function requestTargets(questions: readonly string[]): RequestTarget[] {
  let correction: {values:string[]; lead:string} | undefined;
  for (let i = questions.length - 1; i >= 0; i--) {
    const lead = questions[i]!.trim().split('\n',1)[0]!;
    if (/本地复现|最小复现|只问实现|只看实现|如何实现|怎么实现|只问源码|只问逻辑/.test(lead)
        || /^(ERROR|FATAL|WARN|INFO)\b/i.test(lead)) return [];
    const ids = [...new Map([...targets(lead)].map(target => [target.hash, target])).values()];
    const corrected = lead.match(/不是\s*attempt\s*[:=：].*?而是\s*(attempt\s*[:=：].*)/i);
    const values = attempts(corrected?.[1] ?? lead);
    if (!corrected && /(?:排除|忽略|不是)\s*attempt\s*[:=：]/i.test(lead)) return [];
    if (ids.length) {
      if (!/线上|现场|故障|失败|报错|崩溃|闪退|白屏|根因|排查|更正|重试|继续|只看|补充/.test(lead)) return [];
      if (/不是\s*(?:request|trace)[_-]?id/i.test(lead)) {
        const fix = lead.match(/而是\s*((?:request|trace)[_-]?id\s*[:=：].*)/i);
        const replacement = fix ? [...targets(fix[1]!)] : [];
        if (replacement.length !== 1) return [];
        const selected = correction ?? {values:attempts(fix?.[1] ?? ''),lead};
        return selected.values.length ? selectAttempts(replacement[0]!,selected.values,selected.lead) : replacement;
      }
      if (/(?:排除|忽略)\s*(?:request|trace)[_-]?id|仅作对照/i.test(lead)) return [];
      const joint = jointTarget(ids);
      if (correction || values.length) {
        const base = ids.length === 1 ? ids[0] : joint;
        if (!base || (joint && /不同请求|另一次|另一条|二选一|或(?:者|是)?\s*(?:request|trace)[_-]?id/i.test(lead))) return [];
        return selectAttempts(base,correction?.values ?? values,correction?.lead ?? lead);
      }
      if (ids.length === 1) return ids;
      if (joint && !/对比|比较|分别|各自|另外|另一次|另一条|不同请求|二选一|或(?:者|是)?\s*(?:request|trace)[_-]?id/i.test(lead)) return [joint];
      // Comparisons still require distinct values within one namespace.
      return ids.length <= 6 && ids.every(id => id.field === ids[0]!.field) &&
        /对比|比较|分别|各自|逐[个条次]|重试/.test(lead) ? ids : [];
    }
    if (values.length && /^(更正|只看|继续|补充|改看|那|本次|这次|对比|比较|请继续|attempt\s*[:=：])/i.test(lead)) {
      correction ??= {values,lead};
      continue;
    }
    if (!/^(继续|再查|补充|那|所以|能否|能确定|请继续|还是|刚才|这次|本次|为什么|原因|根因)/.test(lead)) return [];
  }
  return [];
}

export function requestTarget(questions: readonly string[]): RequestTarget | undefined {
  const ids = requestTargets(questions);
  return ids.length === 1 ? ids[0] : undefined;
}

// Check one record at a time. A DSL hit can wrap its actual row in _source.
// Never combine separate messages, nested events, or an array of log records.
function* recordTexts(row: Record<string, unknown>) {
  const source = row._source;
  const fields = source && typeof source === 'object' && !Array.isArray(source) ? source : row;
  const direct = Object.entries(fields).filter(([key, value]) =>
    /^(?:(?:request|trace)[_-]?id|attempt)$/i.test(key) && (typeof value === 'string' || typeof value === 'number'));
  if (direct.length >= 2) yield JSON.stringify(Object.fromEntries(direct));
  for (const value of Object.values(fields)) if (typeof value === 'string') yield value;
}

/** Only index actual rows, never query arguments, source literals or a model note. */
export function requestMetadata(input: string | Record<string, unknown>): {
  request_hashes?: string[]; attempt_keys?: Record<string,string>;
} {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  const unique = new Map<Field, string | null>();
  for (const {field,hash} of targets(text)) {
    if (!unique.has(field)) unique.set(field,hash);
    else if (unique.get(field) !== hash) unique.set(field,null);
  }
  const hashes = [...unique.values()].filter((hash): hash is string => !!hash);
  const request = unique.get('requestId');
  const trace = unique.get('traceId');
  const counters = attempts(text);
  const attemptKeys: Record<string,string> = {};
  if ((request && trace) || (hashes.length && counters.length === 1)) {
    const records = typeof input === 'string' ? input.split(/\r?\n/) : recordTexts(input);
    for (const record of records) {
      if (/[\r\n]|}\s*,\s*{|\{[^{}]*\{/.test(record)) continue;
      const ids = [...targets(record)];
      const pair = jointTarget(ids);
      const bases: BaseTarget[] = ids.filter(id=>unique.get(id.field)===id.hash);
      if (pair?.field === 'requestId+traceId' && pair.members[0].hash === request && pair.members[1].hash === trace) {
        hashes.push(pair.hash);
        bases.push(pair);
      }
      if (counters.length === 1 && attempts(record).includes(counters[0]!)) {
        for (const base of bases) {
          const key = atAttempt(base,counters[0]!).hash;
          hashes.push(key);
          attemptKeys[base.hash] = key;
        }
      }
    }
  }
  return hashes.length ? { request_hashes: [...new Set(hashes)],
    ...(Object.keys(attemptKeys).length ? {attempt_keys:attemptKeys} : {}) } : {};
}

// A missing attempt counter is not proof of a different attempt. Even a
// matched row may appear here if it fell outside the prompt's per-target cap.
export function comparisonRelation(line: string | undefined, selected: readonly RequestTarget[]) {
  const metadata = line ? requestMetadata(line) : {};
  if (selected.some(target => metadata.request_hashes?.includes(target.hash))) return 'additional_match';
  for (const target of selected) {
    if (!('base' in target) || !metadata.request_hashes?.includes(target.base.hash)) continue;
    return metadata.attempt_keys?.[target.base.hash] ? 'same_request_other_attempt' : 'same_request_attempt_unknown';
  }
  return 'comparison_only';
}

/** Count only differing causal markers for distinct attempts within one
 * target. HTTP/status changes alone can be ordinary progress events. */
export function ambiguousAttempts(selected:readonly RequestTarget[], entries:Iterable<ObservationEntry>) {
  const target = selected[0];
  if (!target || selected.length !== 1 || 'base' in target) return false;
  const seen = new Map<string,{attempt:string; value:string; multipleAttempts:boolean; multipleValues:boolean}>();
  for (const entry of entries) {
    if (entry.kind !== 'log' || !matchesRequest(entry,target)) continue;
    const rows = entry.observation_context?.attempt_markers;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const {parent,attempt,field,value} = row;
      if (![attempt,field,value].every(part=>typeof part==='string')) continue;
      if (parent !== target.hash) continue;
      // Two distinct values and two distinct attempts imply a conflicting
      // pair, even if one attempt produced more than one value.
      const first = seen.get(field) ?? {attempt,value,multipleAttempts:false,multipleValues:false};
      first.multipleAttempts ||= first.attempt !== attempt;
      first.multipleValues ||= first.value !== value;
      if (first.multipleAttempts && first.multipleValues) return true;
      seen.set(field,first);
    }
  }
  return false;
}

export function asksForOneAttempt(question:string) {
  const lead = question.split('\n',1)[0]!;
  return /本次|此次|这次|这一次|唯一|具体哪次|哪一次|结案|关单/.test(lead) &&
    !/分别|对比|逐次|各自|首次|最后一次|第\s*[一二三四五六七八九十\d]+\s*次|\d\d:\d\d/.test(lead);
}

export function matchesRequest(entry: ObservationEntry | undefined, target: RequestTarget): boolean {
  if (!entry || !['log','external'].includes(entry.kind) || entry.observation_context?.truncated) return false;
  const hashes = entry.observation_context?.request_hashes;
  return Array.isArray(hashes) && hashes.includes(target.hash);
}

/** Notes keep evidence IDs separately from their text. Check the association
 * before a fact or hypothesis can become part of the next checkpoint. */
export function requestNoteSupported(
  item: { text: string; status?: 'pending' | 'supported' | 'rejected'; evidence_ids: string[] },
  selected: readonly RequestTarget[],
  get: (id: string) => ObservationEntry | undefined,
): boolean {
  if (!selected.length || item.status === 'pending') return true;
  const named = [...targets(item.text)];
  const entries = item.evidence_ids.map(get);
  const covered = (target: RequestTarget) => entries.some(entry => matchesRequest(entry,target));
  const target = selected[0]!;
  const counters = attempts(item.text);
  if ('base' in target || (selected.length === 1 && counters.length)) {
    const base = 'base' in target ? target.base : target;
    if (counters.length) {
      const required = counters.map(counter=>atAttempt(base,counter));
      if (!required.every(covered)) return false;
      if ('base' in target && item.status==='supported' && !required.every(id=>selected.some(target=>target.hash===id.hash))) return false;
    } else if (item.status==='supported' || named.length) {
      if (!selected.some(covered)) return false;
    }
    return named.every(covered);
  }
  const paired = selected.find(target => target.field === 'requestId+traceId');
  const explicit = jointTarget(named);
  if (paired && explicit) {
    // A true observation about another attempt is a useful counterexample,
    // but it cannot become a supported explanation of the selected attempt.
    return (item.status !== 'supported' || paired.hash === explicit.hash) && covered(explicit);
  }
  if (paired && (item.status === 'supported' || named.some(id => paired.members.some(m => m.hash === id.hash)))) {
    if (!covered(paired)) return false;
    if (item.status === 'supported' && named.some(id => !paired.members.some(m => m.hash === id.hash))) return false;
    return named.every(covered);
  }
  if (!named.length) return item.status !== 'supported' || selected.some(covered);
  if (item.status === 'supported' && !named.some(id => selected.some(target => target.hash === id.hash))) return false;
  return named.every(covered);
}

/** A single explicit ID and its inline citations should agree. Ambiguous
 * comparisons, headings and lines without a log citation are checked globally. */
export function conflictingReference(text: string, get: (id: string) => ObservationEntry | undefined, checkPairs = false, selected:readonly RequestTarget[] = []) {
  const target = selected[0];
  const base = target && ('base' in target ? target.base : selected.length===1 ? target : undefined);
  for (const line of text.split('\n')) {
    const ids = [...targets(line)];
    const hashes = new Set(ids.map(target => target.hash));
    const pair = checkPairs && jointTarget(ids);
    if (/对照|不属于|不同请求|其他请求|另一次请求|编号不匹配/.test(line)) continue;
    const logs = [...line.matchAll(/\bev-[a-f0-9]{16}\b/g)].map(m => get(m[0]))
      .filter(entry => entry?.kind === 'log' && Array.isArray(entry.observation_context?.request_hashes));
    const counters = attempts(line);
    if (base && counters.length === 1 && logs.length === 1 && matchesRequest(logs[0],base) &&
        !matchesRequest(logs[0],atAttempt(base,counters[0]!)) &&
        !/缺少|没有|未提供|无法|未见|缺失|不能/.test(line)) return logs[0]!.id;
    if (!pair && hashes.size !== 1) continue;
    // With multiple citations the line may itself describe a mismatch.
    // Global coverage still requires an actual joint observation.
    if (pair) {
      if (logs.length === 1 && !matchesRequest(logs[0], pair)) return logs[0]!.id;
      continue;
    }
    const conflict = logs.find(entry =>
      !(entry?.observation_context?.request_hashes as string[]).some(hash => hashes.has(hash)));
    if (conflict) return conflict.id;
  }
}

const NO_PRECHECK = /(?:不|不要|禁止|(?<!分)别|无需|不允许|不用|请勿|勿)\s*(?:(?:再|自动|主动|直接|额外|任何|帮我|替我|去|用|擅自|自行)\s*){0,3}(?:调用|使用|解析|查|调|工具|读|看|访问|搜索|打开)|仅凭描述|只看描述/;

/** Preserve original line boundaries. A correction may supply only a counterexample. */
export function suppliedLogBlock(question: string, selected: readonly RequestTarget[]): string | undefined {
  if (!selected.length || NO_PRECHECK.test(question)) return;
  const lines = question.split('\n');
  const rows = lines.map((line,i) => i && line.length <= 600 &&
    /(?:^|\s)(?:ERROR|FATAL|INFO|WARN|WARNING|[EIW]|TypeError|ReferenceError)\b/.test(line)
    ? requestMetadata(line).request_hashes ?? [] : []);
  const relevant = rows.map(hashes => selected.some(target => hashes.includes(target.hash)));
  let first = relevant.indexOf(true);
  if (first < 0) first = rows.findIndex(hashes => hashes.length > 0);
  if (first < 0) return;
  // Include preceding retries for a later correction, without displacing the
  // selected row or exceeding the existing eight-line limit.
  if (selected.some(target => target.field === 'requestId+traceId' || 'base' in target)) {
    const earliest = Math.max(1, first - 7);
    while (first > earliest && rows[first - 1]!.length) first--;
  }
  let end = first + 1;
  while (end < lines.length && end < first + 8 && rows[end]!.length) end++;
  return lines.slice(first,end).join('\n').trim();
}

export function comparisonHint(count: number, matched: number): string {
  return '逐次核对' + count + '个请求，已有' + matched + '个编号匹配。工作区可用且题中指定文件时先 read_project_file 直接读相对路径，找不到再检索。复用已读依据。每个请求单独一行，写明编号、对应日志引用、分支与结果。' +
    '只问直接分支时，若各请求现场标记与版本源码唯一对应则已定位，上游缺口另列。提交标记不能证明已经发包或服务端处理成功。缺少某次记录时整体判定证据不足，保留其他已核实的结论。';
}

function sourceLead(question: string) {
  const lead = question.split('\n',1)[0]!.replace(FIELD, ' ');
  if (NO_PRECHECK.test(question) || /不要|不用|不必|不许|不能|不允许|(?<!分|区)别(?!名)|禁止|无需|勿|只看日志|[\\:]\/|[0-9]+\.[0-9]+/.test(lead)) return;
  return lead;
}

function explicitPaths(lead: string) {
  return [...new Set([...lead.matchAll(/(?:^|[\s\x60"'（(，。、])([a-zA-Z0-9_@-]+(?:\/[a-zA-Z0-9_@-]+)*\.(?:ets|ts|js|kt|swift|java|cpp|mm|m))(?=$|[\s\x60"'）)，。！？、])/g)].map(m=>m[1]!))];
}

// Only a standalone instruction about runtime outcomes can be ignored
// for routing. Keep the original question intact for reasoning and review.
export function comparisonScope(question:string) {
  if (!/调用链/.test(question)) return question;
  return question.replace(
    /(?<=[。！？])[ \t]*请?不要(?:假设|推断|猜测)[ \t]*(?:Promise|回调|请求|事件)?[ \t]*(?:在)?现场(?:的)?(?:执行|触发|发送)?(?:结果|状态|情况)(?=[。！？]|$)/gi,
    ' ');
}

function comparisonLead(question: string) {
  question = comparisonScope(question);
  // A condition on the verdict can include 不能 and 别. Leave any
  // restriction on reading, searching or invoking tools intact.
  // A question about what a callback registration proves is local to
  // that clause. Preserve all other scope and tool restrictions.
  const scope = /调用链/.test(question) ? question.replace(
    /(?<=[。！？])仅凭[ \t]+[a-zA-Z_$][\w$]{0,79}[ \t]*源码(?:能否|是否能)(?:确定|判断|证明)[ \t]+[a-zA-Z_$][\w$]{0,79}[ \t]*(?:同步|异步)?(?:触发|执行|调用)(?:该)?(?:回调)?[?？]/g, ' ') : question;
  const lead = sourceLead(question.replace(
    /(?:若|如果)不能(?:唯一确定|判断|确定)?[，,][ \t]*请?判定(?:为)?证据不足(?:[，,][ \t]*别(?:猜测?|任选|随便选)(?:一个)?(?:值|结果|实现|候选)?)?(?=[。！？\n]|$)/g, ' '));
  if (!lead || /版本|构建|仅看|只看|只查|只读|忽略|排除|不用|无需|各自的文件|\.\.\/|[\\:]|请勿|不要|禁止|只根据|仅凭|\d+\.\d+/.test(scope)) return;
  return lead;
}

/** An explicit Harmony caller may prioritize an existing snapshot path.
 * Never read a user-supplied path on the strength of this hint alone. */
export function preferredCallerForComparison(question:string) {
  const lead = comparisonLead(question);
  if (!lead || !/调用链|调用方/.test(lead)) return;
  const match = lead.match(/(?:^|[\s，。])鸿蒙(?:端)?(?:调用方(?:为|是)?|从)\s+([\w@-]+(?:\/[\w@-]+)+\.(?:ets|ts))(?=$|[\s，。])/);
  if (!match || match[1]!.length>320 || explicitPaths(lead).length!==1) return;
  const path = match[1]!;
  const prefix = lead.slice(0,match.index);
  if (/[\x60"“']/.test(prefix.replace(/[\x60][^\x60]*[\x60]|"[^"]*"|“[^”]*”|'[^']*'/g,''))) return;
  const literal = comparisonLiteral(question.replace(path,''));
  return literal?.startsWith('/') ? {path,literal} : undefined;
}

/** Use only one literal in a request for an implementation comparison.
 * Never derive a search query from pasted logs, values or previous answers. */
export function comparisonLiteral(question: string) {
  const lead = comparisonLead(question);
  if (!lead || !/核实|实现|源码|对比|比较|核对/.test(lead)
      || explicitPaths(lead).length || /\.(?:ets|ts|js|kt|swift|java|cpp|mm|m)\b|请求编号|用户编号|学员编号|(?:request|trace)[_-]?id|\buid\b/i.test(question)) return;
  const quoted = [...lead.matchAll(/[\x60「“"]([^\x60」”"\n]+)[\x60」”"]/g)];
  const match = quoted[0];
  if (!match) return;
  const text = match[1]!;
  const prefix = lead.slice(0,match.index).trimEnd();
  const suffix = lead.slice(match.index + match[0].length);
  const perClient = /逐端|分别核实|逐一对比/.test(lead);
  // The caller separately requires all named platforms to be bound. A quoted
  // endpoint can also be the explicit subject of a cross-client call-chain question.
  const chain = /调用链/.test(lead) && /核实|对比|比较|核对|对照/.test(lead) &&
    /两端|双端|三端|逐端|分别/.test(lead);
  // An endpoint can introduce the next clause after the call-chain request.
  // Do not promote quoted payloads, examples or paths in a pasted log.
  const subject = chain && /调用链[。，,]\s*(?:针对|对于)$/.test(prefix) &&
    /^\s*[，,]/.test(suffix) && !/示例|例如|日志|路径参数|举例|假设/.test(lead);
  if ((perClient || chain) && (/接口$/.test(prefix) || subject || (chain && /^\s*(?:的)?调用链/.test(suffix))) &&
      text.length <= 100 && /^(?:\/[\w-]+){2,}$/.test(text)) {
    if (/输入|给定|传入/.test(prefix) || quoted.slice(1).some(q=>q[1]!.startsWith('/'))) return;
    if (quoted.length>1) {
      const beforeValue = lead.slice(match.index+match[0].length, quoted[1]!.index);
      if (!/输入|给定|传入/.test(beforeValue) &&
          !(chain && /[a-zA-Z_$][\w$]*\s*(?:为|是|=)\s*$/.test(beforeValue))) return;
    }
    return text;
  }
  if (!perClient || quoted.length!==1) return;
  if (/字段$/.test(prefix) && /^[a-zA-Z_][\w]{2,63}$/.test(text)) return text;
  if (/按钮|文案|底部|入口/.test(lead) && /^[\p{Script=Han}]{2,16}$/u.test(text)) return text;
}

/** Only fan out an explicit request to read the same files on each client. */
export function sharedSourcePaths(question: string): string[] {
  const lead = comparisonLead(question);
  if (!lead || !/(?:逐端|分别|每端|各端|两端|三端)\s*(?:都|各自)?\s*(?:读取|读|查看|核对)|文件都叫/.test(lead)) return [];
  const paths = explicitPaths(lead);
  if (!paths.length || !/(?:读取|读|查看|核对|文件都叫)\s*(?:(?:三端|两端|各端|每端|相同)的?\s*)?[\x60"'（(]?$/.test(lead.slice(0,lead.indexOf(paths[0]!)))) return [];
  if (paths.length > 1 && !lead.includes(paths.join(' 和 ')) && !lead.includes(paths.join('、'))) return [];
  const count = lead.match(/\.(?:ets|ts|js|kt|swift|java|cpp|mm|m)\b/g)?.length;
  return paths.length <= 2 && paths.length === count ? paths : [];
}

/** Direct reads without an attached log must name exactly one file and explicitly
 * ask to read it. Do not derive paths from pasted data, examples or exclusions. */
export function directSourceRead(question: string): string | undefined {
  const path = requestedSourcePath(question);
  if (!path) return;
  const lead = sourceLead(question)!;
  if (/不要|无需|只根据|仅凭|别读|排除|忽略|假设|举例|如果|版本|构建|只看日志/.test(question)) return;
  return /(?:读取|读|查看|核对)\s*[`"'（(]?$/.test(lead.slice(0,lead.indexOf(path))) ? path : undefined;
}

/** A single explicit relative path may be read ahead for a request investigation. */
export function requestedSourcePath(question: string, priorReads: readonly ObservationEntry[] = []): string | undefined {
  const lead = sourceLead(question);
  if (!lead) return;
  // A correction can change the relevant branch. Reopen only a previously
  // cited first page in the same snapshot, never a path from answer prose.
  if (priorReads.length && /更正|补充|重试/.test(lead) && /源码|分支|根因/.test(lead)
      && !/版本|构建|\.\w+|[\/\\]/.test(lead)) {
    const paths = new Set(priorReads.map(entry => entry.source_context?.path));
    const [path] = paths;
    if (paths.size === 1 && path && priorReads.some(entry => entry.source === 'mcp:read_project_file'
        && entry.location === path + ':1' && entry.observation_context?.delivered_end_line)
        && RELATIVE_SOURCE.test(path)) return path;
  }
  if (!/读|结合|看|核对/.test(lead)) return;
  const paths = explicitPaths(lead);
  return paths.length === 1 ? paths[0] : undefined;
}

const RELATIVE_SOURCE = /^[a-zA-Z0-9_@-]+(?:\/[a-zA-Z0-9_@-]+)*\.(?:ets|ts|js|kt|swift|java|cpp|mm|m)$/;

/** A concrete remote outcome can be requested even without a request ID.
 * Keep hypothetical API behaviour and questions about client code separate. */
export function asksActualServerOutcome(question: string): boolean {
  const lead = question.split('\n', 1)[0]!;
  return lead.split(/[，。；！？,;!?]/).some(part => {
    if (/不问|不查|不用|不必|无需|不要|只看|只问|假设|如果|假如|如何|怎么|是否支持|能否支持/.test(part)) return false;
    const match = part.match(/(?:服务端|服务器|后端|服务侧)(?:是否|有没有|到底|真的|已经|已|实际|成功|完成|了|这次|本次|的|\s){0,6}(?:保存|写入|入库|落库|持久化|收到|接收|受理|处理|创建|到账|生效)/);
    return !!match && /是否|有没有|能否|能不能|确认|确定|证明|了吗|了没/.test(part) &&
      /已|实际|这次|本次|有没有|了没|了吗|成功/.test(part) &&
      !/(?:函数|实现|方法|接口|回调|逻辑|条件|支持|字段|参数|策略|代码|流程)/.test(part.slice(match.index! + match[0].length, match.index! + match[0].length + 5));
  });
}

export function asksServerOutcome(question: string): boolean {
  const lead = question.split('\n',1)[0]!;
  return asksActualServerOutcome(question) || /服务端|后台|后端|服务侧/.test(lead) &&
    /能否|是否|有没有|断言|确认|确定|成功了吗|到了吗/.test(lead) &&
    /成功|创建|受理|处理|落库|收到|到账|完成|生效|到达|接收/.test(lead);
}

export function requestHint(target: RequestTarget, match: boolean): string {
  if ('base' in target) return match
    ? '已找到同一记录中编号和 attempt 都相符的日志。其他 attempt 即使 requestId/traceId 相同，也属于同一请求的另一尝试；可作对照，但不得称为另一请求，也不能代替目标 attempt。按目标尝试引用原行和源码。只问直接原因且已唯一确定分支时判定已定位。'
    : '必须在同一条现场记录上匹配 '+target.field+'。其他尝试或未注明 attempt 的记录仅供对照，不可拼接。同编号且序号明确不同才是同一请求的另一尝试，未注明序号时须保留未知。缺失时引用对照记录与源码，判定证据不足。';
  if (target.field === 'requestId+traceId') return match
    ? '已找到 requestId 和 traceId 同时匹配的记录。按同一条原始记录中的标记核对源码并引用两种依据。同链路其他尝试只作对照。'
    : 'requestId 和 traceId 须在同一条现场记录同时匹配。不能拼接不同记录或以同一秒、相同标记代替。没有匹配时判定证据不足，引用已核实的源码和对照日志，追问同一请求的完整记录。';
  return match
    ? '已见目标' + target.field + '。仅引用同编号的对应记录，核对触发标记与分支顺序。若已唯一确定直接失败分支，按此范围判定，另列上游缺口，不重复搜索。'
    : '目标' + target.field + '尚无精确匹配的现场观测。若可用，用 parse_hilog 原样解析所附错误日志。其他请求只作对照，不能假定是笔误。不要在源码搜索请求编号。若已核实实现且无法补查现场，重引源码依据，判定证据不足并追问同编号日志。';
}
