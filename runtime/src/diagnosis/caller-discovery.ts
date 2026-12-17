import { CallSiteClaims } from './call-site-claims.js';
import { callerInputs, caseConversions } from './caller-inputs.js';
import { posix } from 'node:path';
import { citationIds } from './investigation.js';
import type { ObservationEntry } from './observations.js';
import { comparisonPages } from './platform-comparison.js';
import { comparisonScope } from './request-evidence.js';
import type { Platform } from './source-binding.js';

export type CallerStep = { symbol: string; path: string; depth: number; local?: boolean; classHint?: boolean; dependency?: boolean };
type ArgumentRead = { platform:Platform; id:string; expression:string; path:string; line:number };

/** Require an explicit request for upstream data. The literal comes from
 * comparisonLiteral, which checks user restrictions and the current scope. */
export function asksForCallers(question: string, literal: string | undefined) {
  return !!literal && /^(?:\/|[a-zA-Z_])/.test(literal) &&
    /调用方|调用点|调用链|实参|入参来源|取值来源|源字段|上游来源/.test(question.split('\n', 1)[0]!) &&
    !/不要|不必|不用|禁止|无需|别查|不查|不追|只看|仅看|只需|仅需|仅限|只允许|勿/.test(comparisonScope(question));
}

// These names are search hints only. Search in the same client and read the
// actual candidate file before drawing conclusions about the symbol binding.
function enclosingFunction(code: string, needle: string, caller?: CallerStep) {
  if (/\/\*|\*\/|\x60|"""/.test(code)) return;
  const declarations = [...code.matchAll(/^[ \t]*(?:(?:export|public|private|internal|async|suspend|open|override|static)\s+)*(?:function|fun|func)\s+([a-zA-Z_]\w{2,79})\s*\(/gm)];
  const names: string[] = [];
  for (const [index, declaration] of declarations.entries()) {
    const body = code.slice(declaration.index + declaration[0].length, declarations[index+1]?.index);
    const name = declaration[1]!;
    if (!caller) {
      if (body.split('\n').some(line => line.split('//',1)[0]!.includes(needle))) names.push(name);
      continue;
    }
    // This schedules an upstream search only. A transformed argument or a
    // conditional call still supplies a useful navigation hint. The delivered
    // source remains necessary to resolve bindings and evaluate the branch.
    const first = body.match(/^(?:_\s+)?([a-zA-Z_]\w*)\s*:[^(),\n]+(?:,|\))/);
    if (!first || name === caller.symbol) continue;
    const shadow = new RegExp('\\b(?:const|let|var|function|fun|func|class)\\s+'+caller.symbol+'\\b|\\b'+caller.symbol+'\\s*:');
    if (shadow.test(body)) continue;
    const call = new RegExp('(?:^|\\s)(?:return\\s+|=\\s*)'+caller.symbol+'\\s*\\(\\s*'+first[1]+
      '(?=\\s*[,)]|\\s*\\.\\s*[a-zA-Z_]\\w*\\s*\\()');
    if (body.split('\n').some(line => {
      const statement = line.split('//',1)[0]!;
      const match = statement.match(call);
      return match && !/['"]/.test(statement.slice(0,match.index));
    })) names.push(name);
  }
  return names.length === 1 ? names[0] : undefined;
}

function localImport(code:string, path:string, caller:CallerStep) {
  if (!/\.(?:ts|ets|js)$/.test(path) || /\/\*|\*\/|\x60/.test(code)) return;
  const imports = [...code.matchAll(/^\s*import\s+\{\s*(\w+)\s+as\s+([a-zA-Z_]\w{2,79})\s*\}\s+from\s+['"](\.\.?\/[\w./-]+)['"]\s*;?\s*$/gm)]
    .filter(match => match[1] === caller.symbol);
  if (imports.length !== 1) return;
  const resolved = posix.join(posix.dirname(path),imports[0]![3]!);
  if (resolved === caller.path || resolved === caller.path.replace(/\.(?:ts|ets|js)$/,'')) return imports[0]![2];
}

// On a complete single-class page, the exported class name is usually a
// better search term than a common method such as "get" or "start". This
// only selects files to read. The import and call still need source review.
function classSearchHint(code:string, path:string, literal:string, caller?:CallerStep) {
  if (!/\.(?:ets|ts)$/.test(path) || /\/\*|\*\/|\x60/.test(code)) return;
  const declarations = [...code.matchAll(/^export class ([a-zA-Z_]\w{2,79})[ \t]*\{/gm)];
  if (declarations.length!==1) return;
  const declaration = declarations[0]!;
  const prefix = code.slice(0,declaration.index);
  if (prefix.split('\n').some(line=>line.trim() && !/^import\s+/.test(line))) return;
  const body = code.slice(declaration.index+declaration[0].length).trimEnd();
  if (!body.endsWith('}') || /^\}[ \t]*\n/m.test(body)) return;
  if (caller) {
    if (!caller.classHint || caller.path===path) return;
    const imports = [...prefix.matchAll(/^import\s+\{\s*(\w+)(?:\s+as\s+(\w+))?\s*\}\s+from\s+['"](\.\.?\/[\w./-]+)['"]\s*;?\s*$/gm)]
      .filter(match=>match[1]===caller.symbol);
    if (imports.length!==1) return;
    const match = imports[0]!;
    const resolved = posix.join(posix.dirname(path),match[3]!);
    if (resolved!==caller.path && resolved!==caller.path.replace(/\.(?:ets|ts)$/,'')) return;
    const alias = match[2] ?? caller.symbol;
    const fields = [...body.matchAll(/^\s*(?:(?:readonly|public|private|protected)\s+)*(\w+)\??\s*(?::\s*(\w+))?\s*(?:=\s*new\s+(\w+)\s*\(|;?\s*$)/gm)];
    if (!fields.some(([,name,type,ctor])=> (type ?? ctor)===alias && (!ctor || ctor===alias) &&
        new RegExp('\\bthis\\.'+name+'\\??\\.\\w+\\s*\\(').test(body))) return;
  } else if (!body.split('\n').some(line=>line.split('//',1)[0]!.includes(literal))) return;
  return declaration[1];
}

/** A small per-round work queue. Never cross client routes, follow a cycle,
 * or treat a missing/truncated search as proof that a caller does not exist. */
export class CallerDiscovery {
  private readonly claims = new CallSiteClaims();
  private readonly visited = new Map<Platform, Set<string>>();
  private readonly delivered = new Map<string, Array<[number,number]>>();
  private readonly scheduled = new Set<string>();
  private readonly arguments: (ArgumentRead & {symbol:string})[] = [];
  private readonly instanceCalls: ArgumentRead[] = [];
  private componentTrace = false;

  recordComponentTrace() {
    this.componentTrace = true;
  }

  private callerWindows: Array<{path:string; start:number; last:number}> = [];

  recordCallerWindows(windows:ReadonlyArray<{relative_path:string;start_line:number;hitLine:number;exportEndLine?:number;
      additional_ranges?:{start_line:number;end_line:number}[]}>) {
    this.callerWindows = windows.flatMap(page=>[{
      path:page.relative_path,start:page.start_line,last:Math.max(page.hitLine,page.exportEndLine??0),
    },...(page.additional_ranges??[]).map(range=>({
      path:page.relative_path,start:range.start_line,last:range.end_line,
    }))]);
  }

  private readonly hints: Array<{platform:Platform; id:string; steps:ReturnType<typeof callerInputs>}> = [];
  private readonly conversions = new Map<string,ReturnType<typeof caseConversions>[number]>();

  conversionNote() {
    if (this.conversions.size!==1) return '';
    const [id,conversion] = [...this.conversions][0]!;
    return '\n鸿蒙已读行中，分别把题设字符串代入该表达式可得以下结果。请逐入口核对实参、改写和可达性，再选择适用的结果。其他端需按各自源码计算。\n'+
      JSON.stringify({id,...conversion});
  }

  constructor(private readonly literal: string, private readonly question = '') {}

  async componentNote(refs:ReadonlyMap<Platform,ReadonlySet<string>>,get:(id:string)=>ObservationEntry|undefined) {
    const ids=refs.get('harmony');
    if (!ids?.size) return;
    const pages=this.claims.citedPages(refs,ids,get);
    if (pages.size<2) return;
    const {componentExpressionNote}=await import('./component-expression.js');
    return componentExpressionNote(this.question,this.literal,pages);
  }

  inputNote() {
    if (!this.hints.length) return '';
    return '\n以下是按题设同名输入对已读行做的局部代入。先核实对象归属、是否被改写和执行顺序。条件结果为 true 时进入 if。若已返回或可选链短路，后续只列源码表达式并标明未执行，不列假设计算值。保留引号内空格与大小写。判定行后直接逐端列结果，避免另写重复总结。\n' +
      JSON.stringify(this.hints);
  }

  // Ask for reconciliation only when the answer itself cites both expressions
  // and includes their distinct outputs in client rows for the same input.
  private valueConflict(text:string, refs:ReadonlyMap<Platform,ReadonlySet<string>>) {
    if (refs.size!==2 || this.hints.length<2) return;
    const lines = text.split('\n');
    const table = lines.findIndex(line=>/^\s*\|/.test(line));
    if (table<1) return;
    const lead = lines.slice(0,table).join('\n');
    const claims = lead.split(/[。！？\n]/).filter(line=>
      /(?:均为|都为|都是|值相同|值一致)/.test(line) &&
      !/未必|不一定|不能|并非|假设|如果|可能|是否|输入值|初值/.test(line));
    if (!claims.length) return;
    const values = new Map<Platform,Set<string>>();
    const inputs = new Set<string>();
    for (const {id,steps,platform} of this.hints) {
      if (!refs.get(platform)?.has(id)) continue;
      for (const {expression,input,result,skippedMethod} of steps) {
        if (typeof input!=='string' || typeof result!=='string' || skippedMethod || !result.trim()) continue;
        if (!lines.some(line=>/^\s*\|/.test(line) && citationIds(line).has(id) &&
            line.includes(expression) && ['"', "'", '\x60'].some(q=>line.includes(q+result+q)))) continue;
        inputs.add(input);
        const results = values.get(platform) ?? new Set<string>();
        results.add(result);
        values.set(platform,results);
      }
    }
    const outputs = [...values.values()].flatMap(results=>[...results]);
    if (inputs.size===1 && values.size===2 && outputs.length===2 && new Set(outputs).size===2 &&
        claims.some(claim=>outputs.some(value=>claim.includes(value)))) {
      return '概括写了相同的值，但所引两端调用表达式代入同一输入后分别为 ' +
        outputs.map(value=>JSON.stringify(value)).join(' 和 ') +
        '。请核实可达性及后续转换。若无进一步转换，请删去错误概括，在每端对应行给出保留空格和大小写的精确值。';
    }
  }

  next(platform: Platform, page: unknown, id: string, caller?: CallerStep, request=id): CallerStep | undefined {
    if (!page || typeof page !== 'object' || !('path' in page) || typeof page.path !== 'string' ||
        !/\.(?:ets|ts|js|kts?|swift|java|m|mm)$/.test(page.path) || !('content' in page) || typeof page.content !== 'string' ||
        page.content.length > 4000 || !('truncated' in page) || page.truncated !== false ||
        !('start_line' in page) || typeof page.start_line !== 'number' || !('end_line' in page)) return;
    const lines = page.content.split('\n');
    const start = page.start_line;
    if (start + lines.length - 1 !== page.end_line ||
        !lines.every((line,i) => line.startsWith((start+i)+': '))) return;
    const key = platform + '/' + page.path;
    const ranges = this.delivered.get(key) ?? [];
    ranges.push([start, start + lines.length - 1]);
    this.delivered.set(key,ranges);
    const code = page.content.replace(/^\d+: /gm,'');
    this.claims.add(platform,page.path,id,start,code,start===1 && 'total_lines' in page && page.total_lines===page.end_line,request);
    if (platform==='harmony' && /\.(?:ets|ts)$/.test(page.path) && this.conversions.size<2) {
      const [conversion] = caseConversions(this.question,this.literal,code,start);
      if (conversion) this.conversions.set(id,conversion);
    }
    // A callback can be on a different page than the method it invokes.
    // Record only standalone direct calls in numbered, fully delivered source.
    if (page.path.endsWith('.ets') && !/\/\*|\*\/|\x60|"""/.test(code)) {
      for (const [offset,line] of code.split('\n').entries()) {
        const call = line.match(/^\s*(?:return\s+)?(this\.[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)?\(this\.[a-zA-Z_$][\w$]*\))\s*;?\s*$/);
        if (call && this.instanceCalls.length<64) {
          this.instanceCalls.push({platform,id,expression:call[1]!,path:page.path,line:start+offset});
        }
      }
    }
    if (caller && this.hints.length<6) {
      const steps = callerInputs(this.question,code,start,page.path);
      if (steps.length) this.hints.push({platform,id,steps});
    }
    if (caller && !/\/\*|\*\/|\x60|"""/.test(code)) {
      const call = new RegExp('(?:^|\\s)(?:return\\s+|=\\s*)'+caller.symbol+'\\s*\\(\\s*([a-zA-Z_]\\w*\\.[a-zA-Z_]\\w*)\\s*\\)');
      for (const [offset,line] of code.split('\n').entries()) {
        const match = line.split('//',1)[0]!.match(call);
        if (match && !/['"]/.test(line.slice(0,match.index))) {
          this.arguments.push({platform,id,symbol:caller.symbol,expression:match[1]!,path:page.path,line:start+offset});
        }
      }
    }
    if (caller?.dependency || (caller && caller.depth >= 2)) return;
    const classHint = start===1 && 'total_lines' in page && page.total_lines===page.end_line
      ? classSearchHint(code,page.path,this.literal,caller) : undefined;
    const alias = caller && !caller.classHint && localImport(code,page.path,caller);
    const symbol = classHint ?? alias ?? (caller?.classHint ? undefined : enclosingFunction(code, this.literal, caller));
    if (!symbol) return;
    const seen = this.visited.get(platform) ?? new Set<string>();
    if (seen.size >= 2 || seen.has(symbol)) return;
    seen.add(symbol);
    this.visited.set(platform,seen);
    return {symbol, path:page.path, depth:(caller?.depth ?? 0)+1,...(alias ? {local:true} : {}),...(classHint ? {classHint:true} : {})};
  }

  // Direct property reads are candidates, not a proof of binding. Only compare
  // what the answer itself names and cites from the current platform routes.
  conflict(text:string, refs:ReadonlyMap<Platform,ReadonlySet<string>>, sourceOnly = true,
      get?:(id:string)=>ObservationEntry|undefined) {
    const cited = citationIds(text);
    if (get && this.literal.startsWith('/') && /调用链/.test(this.question)) {
      for (const clause of text.replace(/[*\x60]/g,'').split(/[。！？；\n]/)) {
        if (!clause.includes(this.literal) || !/(?:快照|全仓|整个项目)中.{0,120}(?:仅|只)出现(?:在|于)/.test(clause) ||
            /已读|本次读取|所读|无法|不能|不代表|是否|并非|假设|[?？]/.test(clause)) continue;
        if ([...citationIds(clause)].some(id=>get(id)?.source==='mcp:search_project_text')) {
          return '搜索命中只能定位候选。请删除接口在快照中只出现于某处的判断，保留已读源码支持的调用、条件与计算结果。';
        }
      }
    }
    // A component trace enumerates bounded static sites. Even all four pages
    // together cannot establish repository-wide exclusivity or event timing.
    if (this.componentTrace && sourceOnly && refs.has('harmony')) {
      const clauses=text.replace(/[*\x60]/g,'').split(/[。！？；\n]/);
      if (clauses.some(s=>/全仓(?:库)?.{0,48}(?:仅|只)(?:命中|有|找到|存在)?\s*[一二三四五六七八九十两\d]+\s*[个处]/.test(s) &&
          /入口|调用方|调用点/.test(s) && !/不能|无法|不代表|未必|是否|并非|假设|[?？]/.test(s))) {
        return '检索命中数不能证明全仓入口总数。请限定为已读取并核实的入口，删除全仓排他结论。';
      }
      if (clauses.some(s=>/^\s*(?:[-#]+\s*)?(?:鸿蒙(?:端)?|HarmonyOS)\s*(?:的)?(?:全部|所有)(?:的)?(?:上游)?(?:入口|调用方)(?:如下|为|是|共|仅|都已|[：:])/i.test(s) &&
          !/已读|所读|可见|核实到|范围内|可能|无法|不能|未必|[?？]/.test(s))) {
        return '组件导航只定位有限的静态候选。把入口列表限定为“本次已读源码中核实到的入口”，删除查全断言。保留逐项调用、实参和行号，未读派发实现时不要推断回调触发方式。';
      }
      if (/未(?:读取|读到|见到|见)[^。\n]{0,40}(?:派发|分发|触发)(?:的)?(?:实现|逻辑)/.test(text) &&
          clauses.some(s=>/只有.{0,45}事件.{0,12}(?:派发|分发).{0,12}才(?:会|能)执行/.test(s) &&
            !/无法|不能|不代表|未必|是否|假设|题设|[?？]/.test(s))) {
        return '未读到派发实现，无法确定事件派发是回调执行的必要条件。只区分注册与进入回调，并按题设推演进入后的结果。';
      }
    }
    // Only explicit, immediate line annotations on one read ID. A correct
    // citation elsewhere cannot validate a wrong page-to-line association.
    if (get) {
      // A merged read can satisfy multiple candidates. Compare against
      // delivered ranges only, never against the count of calls or files.
      if (this.callerWindows.length && text.split(/[。；\n]/).some(line=>
        /鸿蒙.{0,16}[1-9]\d*\s*个(?:静态导航)?候选窗口未读/.test(line) &&
        !/可能|是否|若|如果|假设|并非|[?？]/.test(line))) {
        const reads = [...(refs.get('harmony')??[])].map(get).filter(entry=>entry?.source==='mcp:read_project_file');
        if (this.callerWindows.every(({path,start,last})=>reads.some(entry=>
          entry?.location===path+':'+start && Number(entry.observation_context?.delivered_end_line)>=last))) {
          return '已安排的鸿蒙静态导航窗口均有对应读取，清单、导入和声明页也会计入窗口。请删除推算的未读窗口数，只列有引用的入口并保留静态分析可能漏检的说明。';
        }
      }
      const pages = this.claims.citedPages(refs,cited,get);
      if (sourceOnly && this.componentTrace && /引用.{0,28}(?:方法|声明).{0,10}调用行/.test(this.question)) {
        const gap=this.claims.methodRangeGap(text,pages);
        if (gap) return gap;
      }
      if (sourceOnly && pages.size && /调用链/.test(this.question)) {
        for (const sentence of text.split(/[。；\n]/)) {
          if (/可能|无法|不能|是否|并非|假设|不代表|不确定|误称|[？?]/.test(sentence)) continue;
          const proof=sentence.match(/(?:另有|已有|可见|记录在|记录于)\s*(ev-[a-f0-9]{16})\s*(?:的|中有)(?:行级|实际|完整)?(?:推演|代入|计算)(?:结果|记录)?/);
          if (proof && pages.has(proof[1]!)) {
            return '请把源码原文和按题设代入得到的结果分开。读取编号 '+proof[1]+' 只用于核对源码，不能说该页另有推演记录。保留逐入口的表达式、输入、结果和对应引用。';
          }
          if (!/本轮|当前|已读|已核实|可见|该文件|此文件|范围内|片段|示例/.test(sentence) &&
              /(?:鸿蒙|安卓|Android|Harmony(?:OS)?|iOS)(?:端|侧)?.{0,36}入口(?:只有|仅有|仅为|一共只有)(?:[一二三四五六七八九十两\d]+)个/i.test(sentence)) {
            return '源码引用能说明已核实的入口。请列出这些调用及其条件，移除没有范围限定的入口总数或唯一性结论。';
          }
        }
      }
      const kotlin = this.claims.kotlinCallConflict(text,pages,this.literal);
      if (kotlin) return kotlin;
      // Check only an explicit input/output claim about the expression itself.
      // Neither a table's argument nor an inferred receiver proves dispatch.
      for (const [id,{line,expression,results}] of this.conversions) {
        if (!pages.has(id)) continue;
        for (const sentence of text.split(/[。；\n]/)) {
          if (/若|可能|假设|如果|是否|并非|错误|不是|不成立|误称|举例|示例|安卓|Android|iOS|[?？]/i.test(sentence)) continue;
          const claim = sentence.match(/\x60(\w+\.(?:toLowerCase|toUpperCase)\(\))\x60\s*对(?:字符串)?\s*"([^"]{0,80})"\s*(?:的)?结果(?:为|是)\s*"([^"]{0,80})"(?=\s*$|[，,）)])/);
          if (!claim || claim[1]!==expression) continue;
          const expected = results.find(r=>r.input===claim[2]);
          if (expected && expected.result!==claim[3]) return '鸿蒙 '+id+' 第 '+line+' 行的 '+expression+
            ' 对字符串 "'+expected.input+'" 的结果为 "'+expected.result+'"。请逐行复核实参及大小写，区分输入和组装结果。';
        }
      }
      const count = this.claims.argumentCountConflict(text,pages);
      if (count) return count;
      const ignored = this.claims.ignoredArgumentConflict(text,pages);
      if (ignored) return ignored;
      const keyConflict = this.claims.keyConflict(text,pages,this.literal) ??
        this.claims.scalarKeyConflict(text,pages,this.literal) ??
        this.claims.componentDeclarationConflict(text,pages);
      if (keyConflict) return keyConflict;
      const labels = text.matchAll(/\b(ev-[a-f0-9]{16})\b[\x60*\]]{0,3}\s*[（(](?:同页|注册于)?第?\s*(\d{1,8}(?:\s*[-–—~至、,，]\s*\d{1,8}){0,10})(?:\s*行|\s+行?(?:条件|调用点?|注册|导入|声明|提前返回)(?:与\s*return)?)[）)]/g);
      for (const match of labels) {
        const entry = get(match[1]!);
        const location = entry?.location?.match(/^(.+):(\d+)$/);
        const end = entry?.observation_context?.delivered_end_line;
        if (entry?.source!=='mcp:read_project_file' || !location || typeof end!=='number' ||
            !Number.isSafeInteger(end) || ![...refs.values()].some(ids=>ids.has(match[1]!))) continue;
        const start = Number(location[2]);
        const conflict = this.claims.check(text.slice(Math.max(0,match.index-240),match.index),
          match[1]!,entry.location!,end,match[2]!,refs,pages);
        if (conflict) return conflict;
        if (match[2]!.match(/\d+/g)!.some(n=>Number(n)<start || Number(n)>end)) {
          return match[1] + ' 只覆盖 ' + location[1] + ' 第 ' + start + ' 至 ' + end +
            ' 行。请将超出该页的行号改引对应读取页，未实际读到的部分请补读或保留缺口。';
        }
      }
      const packageConflict = this.claims.packageConflict(text,pages);
      if (packageConflict) return packageConflict;
    }
    // Reject an affirmative invocation only when the same cited row
    // explicitly claims a short circuit at this exact optional call.
    for (const {platform,id,steps} of this.hints) {
      if (!refs.get(platform)?.has(id) || !cited.has(id)) continue;
      for (const {expression,skippedMethod} of steps) {
        if (!skippedMethod) continue;
        const affirmative = new RegExp('(?:^|[，,。；|])\\s*(?:本次|实际|随后)?(?:调用|执行|进入)了?\\s*'+
          skippedMethod+'(?![\\w$])');
        for (const row of text.replace(/[*\x60]/g,'').split('\n')) {
          if (!row.includes(expression) || !citationIds(row).has(id) ||
              !/可选链(?:即停止|短路)|短路，未/.test(row) || !affirmative.test(row) ||
              /假设|如果|假如|是否|不短路|没有短路|未短路|不会短路|？|\?(?![.:])/.test(row)) continue;
          return expression+' 所在行既写可选链短路，又写调用了 '+skippedMethod+
            '。请核对题设接收者与 '+id+'。若在此短路，方法没有被调用，不能写成进入方法后提前返回。';
        }
      }
    }
    const mismatch = this.valueConflict(text,refs);
    if (mismatch) return mismatch;
    const clauses = text.replace(/[*\x60]/g,'').split(/[。！？；，：\n]/);
    if (refs.size >= 2 && this.visited.size >= 2 &&
        clauses.some(part => /(?:两端|三端|各端).{0,48}(?:已逐端核实到|均已确认|都已查到|均已找到|都找到了|都已核实).{0,15}(?:调用点|调用方)/.test(part)
          && !/未|无法|没有|是否|并非|假设|有人/.test(part)) &&
        clauses.some(part => /(?:未找到|未查到|没有查到|未能核实|未能确认|未发现)(?:真实|实际|对应|直接|任何|相关|的){0,3}(?:调用点|调用方)/.test(part))) {
      return '概括声称各端都已核实调用点，但逐端说明中有调用点未找到。请分别说明哪些端只读到了组装函数，哪些端有实参来源。缺少调用点时不能把函数形参当作实际传入的属性。';
    }
    if (refs.size>=2 && /给定|假设|输入为/.test(this.question) &&
        text.replace(/[*\x60]/g,'').split(/[。！？\n]/).some(line =>
          /(?:两端|三端|各端)[^。！？]{0,26}(?:都|均)(?:会|已|能|将)?(?:走到|进入|执行|完成)了?(?:请求|参数)?组装/.test(line) &&
          /(?:鸿蒙|安卓|HarmonyOS|Android|iOS)[^。！？]{0,32}(?:未|没有|不会|不)(?:走到|进入|执行|完成)(?:请求|参数)?组装/i.test(line) &&
          !/若|如果|假如|假设|是否|能否|并非|并不|未必|不能说|可能|原以为|不是/.test(line))) {
      return '同一句中既声称各端均已组装，又说明一端未走到组装。请按给定输入逐端核实，删除矛盾概括，提前返回的端没有本次组装值。';
    }
    // A schema can declare the same key on both clients even when only
    // one executed the assembly. Check explicit result claims, not schemas.
    if (refs.size===2 && /给定|假设|输入|代入/.test(this.question)) {
      const lines = text.replace(/[*\x60]/g,'').split('\n');
      const conditional = /若|如果|假设|假如|倘若|可能|未必|并非|不能说|不代表|不是|是否|能否|原以为|误称|[？?]/;
      const assertsBoth = lines.flatMap(line=>line.split(/[。；！]/)).some(line=>!conditional.test(line) &&
        /两端(?:本次|实际|最终|都|均|已){0,4}组装(?:出|得到)的(?:请求|参数|字段)?键名?(?:都|均)?(?:是|为|相同|一致)/.test(line));
      if (assertsBoth) {
        const labels = {harmony:/^\s*\|\s*(?:鸿蒙|Harmony(?:OS)?)\s*\|/i,
          android:/^\s*\|\s*(?:安卓|Android)\s*\|/i,ios:/^\s*\|\s*iOS\s*\|/i};
        for (const [platform,ids] of refs) {
          const stopped = lines.some(row=>labels[platform].test(row) && !conditional.test(row) &&
            /提前返回|已返回|可选链短路/.test(row) &&
            /未组装|没有组装|未执行组装|未走到组装|不产生请求键/.test(row) &&
            [...citationIds(row)].some(id=>ids.has(id)));
          if (stopped) return platform+' 行已引用提前返回或短路且未组装，但概括又称两端组装出了键。'+
            '请区分源码中声明的键与本次实际组装结果。停止的端没有本次组装值，逐端回答即可。';
        }
      }
    }
    const named = this.arguments.filter(read => refs.get(read.platform)?.has(read.id) &&
      new RegExp('(?<![\\w.])'+read.expression.replace('.', '\\.')+'(?![\\w.])').test(text));
    const direct = this.instanceCalls.filter(read=>refs.get(read.platform)?.has(read.id) &&
      text.includes(read.expression));
    const mentions = [...named,...direct];
    for (const read of mentions) {
      if (!get || cited.has(read.id) || mentions.filter(other => other.platform === read.platform &&
          other.expression === read.expression).length !== 1) continue;
      const ids = refs.get(read.platform)!;
      // A second read of the same call site may have a different page ID.
      if ([...ids].some(id => {
        if (!cited.has(id)) return false;
        const page = get(id);
        const location = page?.location?.match(/^(.+):(\d+)$/);
        const end = page?.observation_context?.delivered_end_line;
        return page?.source === 'mcp:read_project_file' && location?.[1] === read.path &&
          Number(location[2]) <= read.line && typeof end === 'number' && end >= read.line;
      })) continue;
      return '正文列出了 ' + read.platform + ' 的实参 ' + read.expression +
        '，请核实该调用是否属于当前链路。如属于，请在调用点旁引用 ' +
        JSON.stringify(read.path) + ' 第 ' + read.line + ' 行的读取页 ' + read.id +
        '，不要只引组装处。如与问题无关，请删去该表达式。请直接给出完整修订稿。';
    }
    const reads = named.filter(read => cited.has(read.id));
    // Compare only explicit, affirmative table rows with a categorical
    // denial. A call found in dead code cannot prove an argument was used.
    if (refs.size>=2 && reads.length) {
      const lines = text.replace(/[*\x60]/g,'').split('\n');
      const labels = {harmony:/^\s*\|\s*(?:鸿蒙|HarmonyOS)\s*\|/i,
        android:/^\s*\|\s*(?:安卓|Android)\s*\|/i,ios:/^\s*\|\s*iOS\s*\|/i};
      for (const line of lines) {
        const deny = line.match(/^\s*(?:[-+]\s*)?(?:两端|三端|各端)\s*(\w+)\s*字段(?:均|都)未参与(?:本场景的|本次的?)?(?:组装|传参)(?=[。！：，\s]|$)/);
        if (!deny || /[?？]|假设|误称|并非/.test(line)) continue;
        const used = reads.find(read => {
          if (read.expression.split('.')[1] !== deny[1]) return false;
          const call = new RegExp('(?<![\\w$.])'+read.symbol.replaceAll('$','\\$')+
            '\\s*\\(\\s*'+read.expression.replace('.', '\\.')+'\\s*\\)');
          return lines.some(row => labels[read.platform].test(row) && citationIds(row).has(read.id) &&
            call.test(row) && /[|，,。；：]\s*(?:直接调用|直接执行|原样传入)/.test(row) &&
            !/[?？]|未|没有|不会|不参与|不执行|不调用|并非|若|假如|如果|假设|可能|无法|跳过|提前返回|\breturn\b|仅当|是否|才会/.test(row));
        });
        if (used) return '概括称各端均未使用 '+deny[1]+' 字段，但 '+used.platform+' 行明确写了传入 '+
          used.expression+' 并引用 '+used.id+'。请核实调用是否执行，逐端说明，删除冲突的概括。';
      }
    }
    const clients = new Set(reads.map(read=>read.platform));
    if (clients.size < 2 || clients.size !== reads.length || clients.size !== refs.size) return;
    const properties = new Set(reads.map(read=>read.expression.split('.')[1]));
    if (properties.size < 2) return;
    const claims = text.replace(/[*\x60]/g,'').split(/[。！？；：\n]/);
    if (sourceOnly && claims.some(clause => /(?:业务值|实际值|实际传值|运行时取值)(?:也|就|一定|必然|肯定|必定|都)*(?:不同|不一致|不相同)/.test(clause)
        && !/未必|是否|不代表|不意味|无法|不一定|可能|假设|若|不能(?:由此|据此)?(?:证明|确认|推断)(?:两端)?(?:业务值|实际值)|给定|示例|样例|日志|报文|用户提供/.test(clause))) {
      return '源码只确认取值属性不同，不能据此断定两端传入的实际值必然不同。若没有具体输入或报文，请将结论限定在属性和请求键名。';
    }
    if (claims.some(clause => !/不|未|否|吗|能否|如果|假设|可能|无法|业务|类型|语义|声称|有人|以为/.test(clause) &&
        /(?:两端|三端|各端|双方).{0,10}(?:实参来源|取值来源|来源属性|源字段|属性名|取值属性)(?:和请求键名|和键名|与请求键名)?(?:都|均|完全|是|为){0,3}(?:一致|相同)/.test(clause))) {
      return '正文所引调用点的属性名不同，概括却说来源一致。请核对 ' +
        reads.map(read=>read.platform+' '+read.expression+' '+read.id).join('、') +
        '。分别说明代码属性名、最终请求键名及业务含义的证据边界。';
    }
  }

  covers(platform: Platform, path: string, line: number, last = line) {
    return this.delivered.get(platform + '/' + path)?.some(([start,end]) => start <= line && last <= end) ?? false;
  }

  candidates(platform: Platform, caller: CallerStep, hits: ObservationEntry[], verifiedPage: boolean) {
    const candidates = hits.filter(hit => {
      const match = hit.location?.match(/^(.+):(\d+)$/);
      if (!match || (caller.local && match[1] !== caller.path)) return false;
      return !this.covers(platform,match[1]!,Number(match[2]));
    });
    const windows = comparisonPages(candidates, verifiedPage);
    return windows.filter(window => {
      const key = platform + '/' + window.relative_path + ':' + window.start_line;
      if (this.scheduled.has(key)) return false;
      this.scheduled.add(key);
      return true;
    }).map(window => {
      // A single class-name hit near the top is often just an import.
      // Let short/sparse component files use the remaining character budget.
      const extend=platform==='harmony' && caller.classHint && windows.length===1 &&
        window.start_line===1 && window.relative_path.endsWith('.ets') && /调用链/.test(this.question);
      return {...window,end_line:extend?200:window.end_line,max_chars:Math.min(2000,window.max_chars)};
    });
  }
}
