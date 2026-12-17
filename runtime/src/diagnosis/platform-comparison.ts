import { citationIds } from './investigation.js';
import { mentionedPlatforms, type Platform } from './source-binding.js';
import type { ObservationEntry } from './observations.js';

type References = ReadonlyMap<Platform,ReadonlySet<string>>;

// Describe a pair of consecutive literal returns, without executing source.
// This is local control flow only. It says nothing about callers or UI state.
export function returnBranches(page:unknown) {
  if (!page || typeof page !== 'object' || !('content' in page) || typeof page.content !== 'string'
      || !('path' in page) || typeof page.path !== 'string' || !/\.(?:ets|ts|js|kt)$/.test(page.path)
      || page.content.length > 4000) return;
  const code = page.content.replace(/^\d+: /gm,'');
  if (/\/\*|\*\/|\x60|"""|\\\n/.test(code)) return;
  const rule = /^\s*if\s*\(([^{};\n/]{1,160})\)\s*return[ \t]+("[^"$\\\n]*"|'[^'\\\n]*'|true|false|null|-?\d+);?[ \t]*\r?\n\s*return[ \t]+("[^"$\\\n]*"|'[^'\\\n]*'|true|false|null|-?\d+);?[ \t]*\r?\n\s*}/gm;
  const matches = [...code.matchAll(rule)];
  if (matches.length !== 1) return;
  const [,condition,whenTrue,whenFalse] = matches[0]!;
  if (!condition || /\b(?:if|return)\b/.test(condition) || whenTrue === whenFalse) return;
  if (page.path.endsWith('.kt') && (/===|!==|'/u.test(condition) || /'/.test(whenTrue!+whenFalse!))) return;
  return {condition,whenTrue,whenFalse};
}

// Enumerate a tiny, explicit grammar without executing any source. The two
// right-hand comparisons support JS strict equality or a string conversion.
export function branchCases(branch:ReturnType<typeof returnBranches>) {
  if (!branch) return;
  const match = branch.condition.match(/^(!?)([a-zA-Z_]\w*)\s*(&&|\|\|)\s*([a-zA-Z_]\w*)(\.toString\(\))?\s*(===?|!==?)\s*(["'])(-?\d+)\7$/);
  if (!match || match[2] === match[4] || (!match[5] && match[6]!.length !== 3)) return;
  const number = Number(match[8]);
  if (!Number.isSafeInteger(number) || String(number) !== match[8]) return;
  const rows = [false,true].flatMap(flag => [number,String(number)].map(value => {
    const left = match[1] ? !flag : flag;
    const equal = (match[5] ? String(value) : value) === match[8];
    const right = match[6]!.startsWith('=') ? equal : !equal;
    const condition = match[3] === '&&' ? left && right : left || right;
    return {flag,value,condition,result:condition ? branch.whenTrue : branch.whenFalse};
  }));
  return {flagName:match[2]!,variable:match[4]!,rows};
}

export function fixedStringReturn(branch:ReturnType<typeof returnBranches>) {
  const cases = branchCases(branch);
  if (!cases) return;
  const [first,last] = cases.rows.filter(row => typeof row.value === 'string');
  const output = first?.result;
  if (!output || output !== last?.result || !/^(['"]).*\1$/.test(output)) return;
  return {variable:cases.variable,input:String(first.value),output:output.slice(1,-1)};
}

export type StringReturn = NonNullable<ReturnType<typeof fixedStringReturn>> & {platform:Platform; id:string};

export type BranchSource = {platform:Platform; id:string; path:string; branch: NonNullable<ReturnType<typeof returnBranches>>};

export function standaloneBranch(page:unknown) {
  if (!page || typeof page !== 'object' || !('start_line' in page) || page.start_line !== 1 ||
      !('end_line' in page) || !('total_lines' in page) || page.end_line !== page.total_lines ||
      !('truncated' in page) || page.truncated !== false ||
      !('content' in page) || typeof page.content !== 'string' || page.content.length > 4000) return;
  const code = page.content.replace(/^\d+: /gm,'').trim();
  const fn = code.match(/^(?:export function|function|fun) \w+\(([^()]+)\)[^{}]*\{\s*if\b[^{}]*\}$/);
  if (!fn) return;
  const branch = returnBranches(page);
  const cases = branchCases(branch);
  if (!cases || !branch) return;
  const params = fn[1]!.split(',').map(p=>p.trim().split(/\s*:\s*/));
  if (params.length !== 2 || !params.some(([name,type])=>name === cases.flagName && /^(boolean|Boolean)$/.test(type ?? '')) ||
      !params.some(([name,type])=>name === cases.variable && /^(unknown|any|Any\??)$/.test(type ?? ''))) return;
  return branch;
}

/** Use one complete, unambiguous function per client. Show both boolean
 * values unless the question explicitly selects one. Never run project code. */
export function branchTable(question:string, literal:string, clients:Platform[], sources:BranchSource[]) {
  const requested = inputKey(question);
  if (!requested || sources.length !== clients.length || clients.length < 2 ||
      !/^[\p{Script=Han}]+$/u.test(literal) || !/显示|按钮|文案|可见/.test(question)) return;
  const labels = {harmony:'鸿蒙',android:'安卓',ios:'iOS'};
  const rows:string[] = [];
  for (const platform of clients) {
    const source = sources.find(entry => entry.platform === platform);
    if (!source) return;
    const cases = branchCases(source.branch);
    if (!cases || ![source.branch.whenTrue,source.branch.whenFalse].every(value =>
        value && (value === "''" || value === '""' || value === JSON.stringify(literal) || value === "'" + literal + "'"))) return;
    const selected = cases.rows.filter(row => (typeof row.value === 'number' ? 'n:' : 's:') + row.value === requested.key);
    if (selected.length !== 2) return;
    const paid = cases.flagName === 'paid' && /已缴费|已付款|已支付/.test(question) &&
      !/未缴费|未付款|未支付|没有|并非|不是|是否/.test(question.split(/[，。]/).find(part=>/已缴费|已付款|已支付/.test(part)) ?? '') &&
      !/未缴费|未付款|未支付|paid\s*=/.test(question);
    for (const row of selected) {
      if (paid && !row.flag) continue;
      const condition = source.branch.condition.replaceAll('|','\\|');
      rows.push('| '+labels[platform]+' | `'+cases.flagName+'='+row.flag+', '+cases.variable+'='+JSON.stringify(row.value)+
        '` | `'+condition+'` → '+(row.condition?'真':'假')+' | `'+row.result+'`'+
        (row.result!.length===2?'（空字符串）':'')+' | `'+source.path+'` '+source.id+' |');
    }
  }
  return ['按给定输入代入各端函数，得到以下返回值。','',
    '| 平台 | 输入 | 条件 | 返回文案 | 依据 |','|---|---|---|---|---|',...rows,'',
    '空字符串表示函数未返回「'+literal+'」文案。页面是否隐藏整个控件还需核实调用方。'].join('\n');
}

/** A direct property assignment preserves the empty string under ??.
 * Require a literal or a local constant. Don't infer caller-side inputs. */
export function nullishField(page:unknown) {
  if (!page || typeof page !== 'object' || !('content' in page) || typeof page.content !== 'string'
      || !('path' in page) || typeof page.path !== 'string' || !/\.(?:ets|ts|js)$/.test(page.path)
      || page.content.length > 4000) return;
  const code = page.content.replace(/^\d+: /gm,'');
  const match = code.match(/^\s*(?:export\s+)?function\s+\w+\((\w+)(?:\??:\s*string)?\)\s*\{\s*(?:const\s+(\w+)\s*=\s*['"]([\w-]{1,48})['"];?\s*)?return\s*\{\s*(\w+)\s*:\s*\1\s*\?\?\s*(\w+|['"][\w-]{1,48}['"])\s*\};?\s*}\s*$/);
  if (!match) return;
  const literal = match[5]!;
  const fallback = literal === match[2] ? match[3] : /^['"]/.test(literal) ? literal.slice(1,-1) : undefined;
  if (fallback) return {field:match[4]!,emptyString:'',missing:fallback};
}

export type NullishField = NonNullable<ReturnType<typeof nullishField>> & {platform:Platform; id:string};

/** Expand only small pages with verified locations, even if more files remain. Use the mounted path in the
 * location, since source_context.path is relative to a component repository. */
export function comparisonPages(hits: ObservationEntry[], verifiedPage: boolean) {
  if (!verifiedPage || !hits.length || hits.length > 6) return [];
  const files = new Map<string, number>();
  for (const hit of hits) {
    const match = hit.location?.match(/^(.+):(\d+)$/);
    if (hit.source !== 'mcp:search_project_text' || !hit.source_context || !match) return [];
    const path = match[1]!;
    const line = Number(match[2]);
    if (!Number.isSafeInteger(line) || line < 1 || path.length > 300 ||
        !/^(?:[\w@.-]+\/)*[\w@.-]+\.(?:ets|ts|js|kt|swift|java|cpp|mm|m)$/.test(path) ||
        path.split('/').some(part => part === '.' || part === '..')) return [];
    files.set(path, Math.min(line,files.get(path) ?? line));
  }
  if (files.size > 2) return [];
  return [...files].map(([relative_path,line]) => ({
    relative_path, hitLine:line, start_line: Math.max(1,line-20), end_line:line+30,
    max_chars:files.size === 1 ? 4000 : 2000,
  }));
}

function singlePlatform(text: string): Platform | undefined {
  const platforms = [...mentionedPlatforms(text)];
  return platforms.length === 1 ? platforms[0] : undefined;
}

// Only attribute individual rows with an explicit leading client. In a
// horizontal comparison, use the platform in each column heading instead.
function rowPlatform(text: string) {
  const label = text.replace(/^[\s|#>*\x60_-]+/, '');
  return /^(?:鸿蒙|安卓|Android|iOS|Harmony|苹果)/i.test(label) ? singlePlatform(label) : undefined;
}

function cells(line: string) {
  // Keep inline source expressions such as `a || b` within their column.
  return line.trim().replace(/^\||\|$/g,'')
    .replace(/\x60[^\x60]*\x60/g, code => code.replaceAll('|','\\|'))
    .split(/(?<!\\)\|/).map(cell => cell.trim());
}

function misplaced(text:string, platform:Platform, refs: References) {
  for (const id of citationIds(text)) {
    if (!refs.get(platform)?.has(id) && [...refs.values()].some(ids => ids.has(id))) return id;
  }
}

// An explicitly quoted numeric string and an unquoted number are different
// inputs. Check only simple visibility comparisons with unambiguous labels.
function inputKey(text:string) {
  const clean = text.replace(/[*\x60]/g,'');
  const literal = clean.matchAll(/(?:字符串\s*)?["'“](-?\d+)["'”]|(?:数字|数值)\s*(-?\d+)/g);
  const matches = [...literal];
  if (matches.length !== 1) return;
  const match = matches[0]!;
  return { key:match[1] ? 's:'+match[1] : 'n:'+match[2], end:match.index+match[0].length, clean };
}

function visible(text:string) {
  const match = text.match(/^\s*(?:时|则|会|为|判定为|按钮|该按钮|[，,:：→\s*]){0,10}(不可见|不显示|不展示|隐藏|可见|显示|展示)(?=$|[\s（(。，；、*])/);
  if (match) return /^(可见|显示|展示)$/.test(match[1]!);
}

// "Only X returns a string for Y" conflicts with another client returning
// a string for that exact input. Don't compare input types or unlabeled values.
function exclusiveTypeConflict(before: string, headers:string[], row:string[]) {
  const input = inputKey(row[0]!);
  if (!input || !/^(?:字符串\s*)?["“']-?\d+["”']$/.test(input.clean)) return false;
  const columns = headers.map(singlePlatform);
  if (columns.filter(Boolean).length < 2) return false;
  for (const statement of before.split(/[。；，\n]/)) {
    const parts = statement.replace(/[*\x60]/g,'').match(/只有\s*(鸿蒙|安卓|HarmonyOS|Android|iOS)(?:端)?\s*在输入\s*(["“']-?\d+["”'])\s*时(?:得到|返回|传入|传)(字符串|数字)/i);
    if (!parts || inputKey(parts[2]!)?.key !== input.key) continue;
    const only = singlePlatform(parts[1]!);
    if (!only || !columns.includes(only)) continue;
    const type = parts[3] === '字符串' ? /类型\s*(?:为|是)?\s*(?:string\b|字符串)/i : /类型\s*(?:为|是)?\s*(?:number\b|数字)/i;
    if (row.some((cell,i) => columns[i] && columns[i] !== only && type.test(cell.replace(/[*\x60]/g,'')))) return true;
  }
  return false;
}

/** Compare only single-client statements to a table with one explicit input
 * per column. Multiple tables can describe different scenarios. */
export function comparisonConflict(text:string,refs:References,question = '',returns:readonly StringReturn[] = [],fields:readonly NullishField[] = []) {
  for (const field of fields) {
    if (!refs.get(field.platform)?.has(field.id) || !citationIds(text).has(field.id)) continue;
    for (const line of text.split('\n')) {
      if (rowPlatform(line) !== field.platform || !line.includes(field.missing)) continue;
      if (cells(line).some(cell => /(?:空串|空字符串|''|"").{0,14}(?:或|和|与|、).{0,6}(?:缺省|未传|undefined)/.test(cell)
          && !/区别|分别|不同|不一致|区分/.test(cell))) {
        return field.id + ' 的 ?? 会保留空字符串，缺省才回落到 ' + JSON.stringify(field.missing) +
          '。请分列写明 ' + field.field + ' 的两种结果并核实概括。';
      }
    }
  }
  if (returns.length) {
    const cited = citationIds(text);
    for (const line of text.split('\n')) {
      const client = rowPlatform(line);
      if (!client || !returns.some(fact => fact.platform === client && cited.has(fact.id) && refs.get(client)?.has(fact.id))) continue;
      if (/!==[^，。；|\n]{0,30}为真(?:意味着|表示|说明)[^，。；|\n]{0,20}严格等于/.test(line)) {
        return '请修正 ' + client + ' 的比较运算符解释。!== 为真表示严格不相等。依据实际输入、条件真假与对应返回值说明，省略无关推测。';
      }
      if (/条件(?:为真|成立|为\s*true)[，,\s]*(?:因此|所以|故|则|却)?(?:不走|不会走|未进入|不执行|跳过)\s*return/i.test(line.replace(/[*\x60]/g,''))) {
        return '请检查 ' + client + ' 的 if 条件和紧随其后的 return。正文说条件为真却跳过该返回。请按输入逐项核实，并同步修正结果与概括。';
      }
    }
    for (const clause of text.split(/[。；\n]/)) {
      const phrase = clause.replace(/[*\x60]/g,'');
      const hypothetical = phrase.match(/(?:若|如果|假如|只要|只有|当)[^。；]{0,26}字符串\s*["'“](-?\d+)["'”]([^。；]{0,75})(?:不显示|隐藏|返回空串|返回空字符串)/);
      if (!hypothetical || /尚未|未必|不一定|无法|不能|不代表|可能|不能据此|不意味着|渲染|[？?]/.test(phrase)) continue;
      const platform = singlePlatform(phrase);
      const facts = returns.filter(item => item.input === hypothetical[1] && cited.has(item.id) &&
        refs.get(item.platform)?.has(item.id) && (item.platform === platform ||
          (!platform && /两端都|三端都|各端都/.test(phrase))));
      const fact = facts.find(item => item.output.length > 0 && question.includes(item.output));
      if (fact && facts.every(item => item.output === fact.output && item.variable === fact.variable)) {
        return fact.id + ' 中当 ' + fact.variable + ' 为字符串 ' + JSON.stringify(fact.input) +
          ' 时，该条件对应的返回值为 ' + JSON.stringify(fact.output) + '。请复核该分支，区分返回文案和页面是否渲染。';
      }
    }
  }
  if (/(?:无法|不能)(?:从现有证据|据此)?确认|含义仍?待核实/.test(text) &&
      /(?:字段名|键名)(?:和|与)(?:业务)?含义(?:都|均)?不同/.test(text) && /调用方|接口契约/.test(text)) {
    return '字段名有据可查，但正文又说明业务含义尚未确认。请勿把名称不同概括为含义不同。';
  }
  if (/(?:没有|缺少|未见|未提供)[^。\n]{0,22}(?:调用方|调用点|接口契约)/.test(text) &&
      /(?:只能|仅能|只可)(?:依据|根据|通过|按)字段名/.test(text) &&
      text.split(/[。；\n|]/).some(phrase => !/无法|不确定|能否|是否|是不是|未必|可能|不代表|不能|假设|不一定|[？?]/.test(phrase) &&
        /(?:实际是|确定是|就是|不是|确实是)[\p{Script=Han}]{1,10}编号/u.test(phrase))) {
    return '正文承认编号含义只能从字段名推测，却又给出了肯定或否定的业务判断。请区分已证实的参数键名与尚未核实的编号含义，没有调用方或契约时不要断言。';
  }
  const lines = text.split('\n');
  const summary = new Map<string,boolean>();
  const before = text.split(/^\s*\|/m,1)[0]!.slice(0,800);
  let headers:string[] | undefined;
  let tables = 0;
  for (const [i,line] of lines.entries()) {
    if (/^\s*\|/.test(line)) {
      const row = cells(line);
      if (/^\s*\|\s*:?-{2}/.test(lines[i+1] ?? '')) {
        headers = row;
        tables++;
        for (const label of row) {
          const platform = singlePlatform(label);
          if (platform) {
            const id = misplaced(label,platform,refs);
            if (id) return platformError(platform,id);
          }
        }
        continue;
      }
      if (!headers || row.length !== headers.length) continue;
      if (tables === 1 && exclusiveTypeConflict(before, headers, row)) {
        return '开头声称只有一端返回该类型，但表格中其他端在相同输入下也返回该类型。请逐端核实，修正概括。';
      }
      const client = rowPlatform(row[0]!);
      for (const [column,cell] of row.entries()) {
        const platform = client ?? singlePlatform(headers[column]!);
        if (!platform) continue;
        const other = singlePlatform(cell);
        if (other && other !== platform) continue;
        const id = misplaced(cell,platform,refs);
        if (id) return '表格中 ' + platform + ' 的引用 ' + id + ' 属于其他端，请按文件与平台核对每列依据。';
        if (client && tables === 1) {
          const input = inputKey(headers[column]!);
          const value = visible(cell);
          if (input && value !== undefined && summary.get(client+input.key) === !value) {
            return '开头的结论与 ' + client + ' 表格中的可见性结果相反。请逐项核对输入类型、其他前提和分支，统一正文与表格。';
          }
        }
      }
    } else {
      headers = undefined;
      const client = rowPlatform(line);
      if (client && !/对照|参照|相反|相比|对比/.test(line)) {
        const id = misplaced(line,client,refs);
        if (id) return platformError(client,id);
      }
      if (tables) continue;
      for (const phrase of line.split(/[，；。]/)) {
        const client = singlePlatform(phrase);
        if (!client || /如果|假设|可能|据说|有人|原以为|误以为|并非|不是|未缴|未付/.test(phrase)) continue;
        const input = inputKey(phrase);
        if (!input) continue;
        const value = visible(input.clean.slice(input.end));
        if (value !== undefined) summary.set(client+input.key,value);
      }
    }
  }
}

function platformError(client: Platform, id: string) {
  return client + ' 的行内引用 ' + id + ' 属于其他端，请按文件和实际平台逐项核对。';
}
