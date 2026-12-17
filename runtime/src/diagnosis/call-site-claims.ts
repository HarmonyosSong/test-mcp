import { posix } from 'node:path';
import type { ObservationEntry } from './observations.js';
import type { Platform } from './source-binding.js';

type Read = {platform:Platform; path:string; start:number; code:string[]; complete:boolean};
type References = ReadonlyMap<Platform,ReadonlySet<string>>;

// Only complete, numbered source reads from CallerDiscovery enter this map.
// A navigation row, a search snippet or an answer cannot supply a declaration.
export class CallSiteClaims {
  private readonly reads = new Map<string,Read>();
  private readonly requests = new Map<string,{count:number;chars:number}>();

  add(platform:Platform, path:string, id:string, start:number, code:string, complete=false, request=id) {
    if (this.reads.has(id) || !/\.(?:ts|ets|kts?|swift|java|m|mm)$/.test(path)) return;
    // Distinct slices share one request's storage budget and remain separately citable.
    const used=this.requests.get(request);
    if (!used && this.requests.size>=48) return;
    const count=(used?.count??0)+1, chars=(used?.chars??0)+code.length;
    if (count>6 || chars>4000) return;
    this.requests.set(request,{count,chars});
    this.reads.set(id,{platform,path,start,code:code.split('\n'),complete});
  }

  // Compare the answer's own argument and result only for an unambiguous
  // pair of complete Kotlin files with a direct expression-body call.
  kotlinCallConflict(text:string, pages:ReadonlyMap<string,Read>, literal:string) {
    if (!literal.startsWith('/')) return;
    const files = [...pages].filter(([,p])=>p.platform==='android' && p.path.endsWith('.kt'));
    // A citation can cover the entire file while the prose assigns a quoted
    // import to the wrong line. Check the complete caller cited in that row.
    for (const row of text.split('\n')) {
      if (!/^\s*\|\s*(?:android|安卓)(?:端)?\s*\|/i.test(row) ||
          /假设|如果|并非|不是|示例|错误|是否|[?？]/.test(row)) continue;
      for (const match of row.matchAll(/第\s*(\d{1,7})\s*行\s*\x60(import [a-zA-Z_]\w*(?:\.\w+)+)\x60/g)) {
        const cited=files.filter(([id])=>row.includes(id));
        if (cited.some(([,p])=>!p.complete || p.start!==1)) continue;
        const hits=cited.flatMap(([id,p])=>p.code.flatMap((line,i)=>
          line.trim().replace(/;$/,'')===match[2] ? [{id,line:i+1}] : []));
        if (hits.length===1 && hits[0]!.line!==Number(match[1])) {
          return 'Android '+hits[0]!.id+' 中 '+match[2]+' 位于第 '+hits[0]!.line+' 行。请分开核对导入行与调用行。';
        }
      }
    }
    if (files.length!==2 || files.some(([,p])=>!p.complete)) return;
    const caller = files.find(([,p])=>p.code.length===3);
    const target = files.find(([,p])=>p.code.length===2);
    if (!caller || !target) return;
    const [use,entry] = caller, [def,body] = target;
    const pkg = body.code[0]!.match(/^package ([\w.]+)$/)?.[1];
    const fn = body.code[1]!.match(/^fun (\w+)\((\w+):\s*String\)\s*=\s*mapOf\("url" to "([^"]+)",\s*"data" to mapOf\("(\w+)" to \2\)\)$/);
    const call = entry.code[2]!.match(/^fun (\w+)\((\w+:\s*String(?:,\s*\w+:\s*String)*)\)\s*=\s*(\w+)\((\w+)\)$/);
    if (!pkg || !fn || fn[3]!==literal || !call || call[3]!==fn[1] || call[1]===fn[1] ||
        !/^package [\w.]+$/.test(entry.code[0]!) || entry.code[1]!=='import '+pkg+'.'+fn[1]) return;
    const params = call[2]!.split(/,\s*/).map(p=>p.split(':')[0]);
    if (!params.includes(call[4]) || params.includes(fn[1]) || fn[1]==='mapOf') return;
    const expression = fn[1]+'('+call[4]+')';
    const rows = text.split('\n').filter(line=>/^\s*\|/.test(line) && line.includes(use) &&
      line.includes('\x60'+expression+'\x60') && line.includes(call[1]!));
    if (rows.length!==1) return;
    const row = rows[0]!;
    const cell = row.split('|').map(s=>s.trim()).find(s=>s.startsWith(use));
    const span = cell?.slice(use.length).match(/^\s*[（(](\d+)(?:\s*[-–—至]\s*(\d+))?\s*行[）)](?:\s*$|[；;])/);
    if (span && !/导入|import|声明|包名/.test(row) && row.split(use).length===2 &&
        Number(span[2]??span[1])<entry.code.length) {
      return 'Android '+use+' 的 '+expression+' 在第 '+entry.code.length+' 行。请让调用表格的引用覆盖实际调用行。';
    }
    const input = row.match(/\x60(\w+)\("([a-zA-Z0-9_. -]{1,80})"\)\x60/);
    if (!input || input[1]!==fn[1] || /若|假设|如果|可能|示例|错误|并非|[?？]/.test(row)) return;
    for (const line of text.split('\n')) {
      if (!/^(?:Android|安卓)/i.test(line) || !line.includes(def) ||
          /鸿蒙|若|假设|如果|可能|示例|错误|并非|不是|[?？]/.test(line)) continue;
      const claim = line.replace(/[\x60*]/g,'').match(/(\w+)\s*的?取值与入参相同[，,]\s*为(?:字符串)?\s*"([a-zA-Z0-9_. -]{1,80})"/);
      if (claim && claim[1]===fn[4] && claim[2]!==input[2]) {
        return 'Android 表格 '+use+' 写入参为 "'+input[2]+'"，'+def+' 将该参数原样用于 '+fn[4]+
          '，正文却写为 "'+claim[2]+'"。请分别核对两端的大小写和最终值。';
      }
    }
  }

  citedPages(refs:References, cited:ReadonlySet<string>, get:(id:string)=>ObservationEntry|undefined) {
    const pages = new Map<string,Read>();
    for (const [id,read] of this.reads) {
      if (!cited.has(id) || !refs.get(read.platform)?.has(id)) continue;
      const entry = get(id);
      if (entry?.source==='mcp:read_project_file' && entry.location===read.path+':'+read.start &&
          entry.observation_context?.delivered_end_line===read.start+read.code.length-1 &&
          !read.code.some(line=>/\/\*|\*\/|\x60|"""/.test(line))) pages.set(id,read);
    }
    return pages;
  }

  // Check a numeric breakdown only for a fully matched set of distinct
  // table rows. Each row needs its own simple, cited entry function.
  argumentCountConflict(text:string, pages:ReadonlyMap<string,Read>) {
    const totals = text.replace(/[*\x60]/g,'').split(/[。；\n]/).filter(line=>
      /鸿蒙\s*\d+\s*个入口/.test(line) && !/若|可能|假设|是否|如果|并非|[?？]/.test(line));
    if (!totals.length) return;
    const rows = text.split('\n').filter(line=>/^\s*\|/.test(line));
    const calls = new Map<string,string>();
    for (const [id,page] of pages) {
      if (page.platform!=='harmony' || !/\.(ets|ts)$/.test(page.path)) continue;
      const match = page.code.join('\n').match(/(?:^|\n)export function (\w+)\([^()\n]*\)\s*\{\s*return\s+([a-zA-Z_]\w*(?:\.\w+)*\(([a-zA-Z_]\w*)\))\s*;?\s*\}\s*$/);
      if (!match) continue;
      const [,name,call,arg] = match;
      const found = rows.filter(row=>row.includes(id) && row.includes(call!) &&
        new RegExp('\\b'+name+'\\b').test(row));
      if (!found.length) continue;
      if (found.length!==1 || calls.has(name!)) return;
      calls.set(name!,arg!);
    }
    for (const summary of totals) {
      if (calls.size<2 || Number(summary.match(/鸿蒙\s*(\d+)\s*个入口/)?.[1])!==calls.size) continue;
      const groups = [...summary.matchAll(/(\d+)\s*个(?:入口)?(?:把|传入|传)\s*([a-zA-Z_]\w*)(?=\s|[，,]|$)/g)];
      if (groups.length<2 || new Set(groups.map(m=>m[2])).size!==groups.length ||
          groups.reduce((n,m)=>n+Number(m[1]),0)!==calls.size ||
          [...calls.values()].some(arg=>!groups.some(m=>m[2]===arg))) continue;
      for (const group of groups) {
        const names = [...calls].filter(([,arg])=>arg===group[2]).map(([name])=>name);
        if (names.length!==Number(group[1])) return '鸿蒙表格所引调用行中传入 '+group[2]+' 的有 '+
          names.length+' 个入口，与汇总的 '+group[1]+' 个不一致。请删除不必要的计数，或逐行核对后再汇总。';
      }
    }
  }

  // Compare a two-client summary only with calls quoted and cited on
  // their own table rows. Passing a value does not prove downstream use.
  ignoredArgumentConflict(text:string, pages:ReadonlyMap<string,Read>) {
    const rows = text.split('\n').filter(line=>/^\s*\|/.test(line));
    if (!rows.length) return;
    const calls = new Map<Platform,{id:string; expression:string; arg:string}>();
    for (const [id,page] of pages) {
      const label = page.platform==='harmony' ? /^\s*\|\s*(?:鸿蒙|HarmonyOS)\s*\|/i :
        page.platform==='android' ? /^\s*\|\s*(?:安卓|Android)\s*\|/i : undefined;
      if (!label) continue;
      const row = rows.find(line=>label.test(line) && line.includes(id));
      if (!row) continue;
      for (const line of page.code) {
        const match = line.match(/^\s*(?:return\s+|fun\s+\w+\([^()]*\)\s*=\s*)([a-zA-Z_]\w*(?:\.\w+)*\(([a-zA-Z_]\w*)\))\s*;?\s*$/);
        if (!match || !row.includes(match[1]!)) continue;
        if (calls.has(page.platform)) return;
        calls.set(page.platform,{id,expression:match[1]!,arg:match[2]!});
      }
    }
    if (calls.size!==2) return;
    for (const sentence of text.replace(/[*\x60]/g,'').split(/[。；\n]/)) {
      if (/如果|假设|若|是否|并非|不是|不能说|误称|可能|[?？]/.test(sentence)) continue;
      const claim = sentence.match(/(?:^|[，,])\s*(?:但|而)?(?:两端|两者|双方)(?:都|均)(?:忽略了?|未传入|没有传入|未使用)\s*([a-zA-Z_]\w*)\s*(?:参数|实参)?(?=[，,]|$)/);
      if (!claim) continue;
      for (const {id,expression,arg} of calls.values()) {
        if (claim[1]===arg) return '表格所引 '+id+' 中 '+expression+' 明确传入了 '+arg+
          '。请核对两端都忽略该参数的概括，区分调用点传参和下游是否使用。';
      }
    }
  }

  // Only compare Kotlin file headers when both the exact import and a
  // matching top-level function are visible in unambiguous, cited reads.
  packageConflict(text:string, pages:ReadonlyMap<string,Read>) {
    if (!/同包|包名?(?:一致|相同)/.test(text)) return;
    const headers = [...pages].flatMap(([id,page])=>{
      if (page.platform!=='android' || !page.path.endsWith('.kt') || page.start!==1) return [];
      const name = page.code[0]?.match(/^package\s+([a-zA-Z_]\w*(?:\.\w+)*)\s*;?\s*$/)?.[1];
      return name ? [{name,id,code:page.code}] : [];
    });
    for (const clause of text.split(/[。；|\n]/)) {
      if (/假设|如果|并非|是否|不是|并不|不可|不能|并未|没有|误称|未必|不属于|不算|若|可能|示例|[?？]/.test(clause)) continue;
      const same = clause.match(/\x60import ([a-zA-Z_]\w*(?:\.\w+)*)\.(\w+)\x60\s*(?:[（(][^（）(),，]{1,90}[，,]\s*|属于|是|为)?同包导入/) ??
        clause.match(/(?:由|通过|使用|是|为)同包(?:的|导入)?\s*\x60import ([a-zA-Z_]\w*(?:\.\w+)*)\.(\w+)\x60/);
      // A qualified import agrees with its target even across packages.
      // Only compare the files when both headers are quoted and cited.
      const comparison = !same && /(?:的|两者|文件)包名?(?:一致|相同)\s*$/.test(clause);
      const claim = same ?? (comparison ? clause.match(/\x60import ([a-zA-Z_]\w*(?:\.\w+)*)\.(\w+)\x60/) : null);
      if (!claim) continue;
      const callers = headers.filter(p=>p.code.some(line=>line.trim().replace(/;$/,'')==='import '+claim[1]+'.'+claim[2]));
      const targets = headers.filter(p=>p.name===claim[1] && p.code.some(line=>
        line.match(/^fun\s+(\w+)\s*\(/)?.[1]===claim[2]));
      if (callers.length!==1 || targets.length!==1 || callers[0]!.name===claim[1]) continue;
      if (comparison) {
        const names = [...clause.matchAll(/\x60package ([\w.]+)\x60/g)].map(match=>match[1]);
        if (names.length!==2 || names[0]!==callers[0]!.name || names[1]!==targets[0]!.name ||
            !clause.includes(callers[0]!.id) || !clause.includes(targets[0]!.id) ||
            !/与(?:定义|声明|目标)文件/.test(clause) || /导入路径|导入前缀|限定名/.test(clause)) continue;
      }
      return '调用文件 '+callers[0]!.id+' 声明 package '+callers[0]!.name+'，函数文件 '+targets[0]!.id+
        ' 声明 package '+claim[1]+'。请核对两份文件的包声明，区分导入指向的包与同包导入。';
    }
  }

  // A string argument is distinct from the key on the object constructed
  // from it. Require the named parameter and its use in the same declaration.
  scalarKeyConflict(text:string, pages:ReadonlyMap<string,Read>, literal:string) {
    if (!literal.startsWith('/')) return;
    for (const sentence of text.replace(/[*\x60]/g,'').split(/[。；\n]/)) {
      const claim=sentence.match(/(?:^|[，,])\s*(?:两者|两端|双方)(?:的)?(?:入参属性名|形参名|参数名)(?:与|和)请求键名(?:均为|都是|同为)\s*["']?(\w+)["']?(?=$|[，,])/);
      if (!claim || /假设|可能|误称|并非|[?？]/.test(sentence)) continue;
      for (const [id,page] of pages) {
        if (page.platform!=='harmony' || !page.complete) continue;
        const definitions=[...page.code.join('\n').matchAll(/^\s*static\s+\w+\((\w+):\s*string\)\s*\{\s*return\s*\{\s*url:\s*['"]([^'"]+)['"],\s*data:\s*\{\s*(\w+):\s*\1(?:\.to(?:Upper|Lower)Case\(\))?\s*\}\s*\}\s*;?\s*\}/gm)]
          .filter(m=>m[2]===literal && m[3]===claim[1]);
        if (definitions.length===1 && definitions[0]![1]!==claim[1]) {
          return id+' 的组装方法接收字符串形参 '+definitions[0]![1]+'，'+claim[1]+
            ' 是组装后的请求键名。请区分形参、实参和输出键，不要推断字符串入参有同名属性。';
        }
      }
    }
  }

  // A range covering only the return can miss the named method immediately
  // above it. Restrict this to a quoted method and call in one table row.
  methodRangeGap(text:string, pages:ReadonlyMap<string,Read>) {
    for (const row of text.split('\n')) {
      if (!/^\s*\|\s*(?:鸿蒙|HarmonyOS)(?:端)?\s*\|/i.test(row) ||
          /未核实|假设|例如|可能|是否|[?？]/.test(row)) continue;
      const labels=[...row.matchAll(/\b(ev-[a-f0-9]{16})\s*（(\d+)(?:[–-](\d+))? 行）/g)];
      for (const id of new Set(labels.map(m=>m[1]!))) {
        const page=pages.get(id);
        if (!page || page.platform!=='harmony' || !page.path.endsWith('.ets')) continue;
        const ranges=labels.filter(m=>pages.get(m[1]!)?.path===page.path &&
          pages.get(m[1]!)?.platform===page.platform);
        const covered=(line:number)=>ranges.some(m=>Number(m[2])<=line && line<=Number(m[3]??m[2]));
        for (let i=1;i<page.code.length;i++) {
          const declaration=page.code[i-1]!.match(/^\s*(\w+)\((?:\w+:\s*string)?\)\s*\{\s*$/);
          const call=page.code[i]!.match(/^\s*return\s+(\w+\.\w+\((?:\w+|['"][\w-]+['"])\))\s*;?\s*$/);
          if (!declaration || !call || !row.includes(call[1]!) ||
              !new RegExp('\\x60(?:\\w+\\.)?'+declaration[1]+'(?:\\(|\\x60)').test(row)) continue;
          const line=page.start+i;
          if (covered(line)===covered(line-1)) continue;
          return page.path+' 中 '+declaration[1]+' 的声明和调用分在第 '+(line-1)+'、'+line+
            ' 行。题目要求同时引用方法和调用，请在该行表格中引用 '+id+' 的 '+(line-1)+'–'+line+' 行。';
        }
      }
    }
  }

  // A quoted component declaration cannot be supported by the import
  // alone. Limit this check to explicit declaration claims and single hits.
  componentDeclarationConflict(text:string, pages:ReadonlyMap<string,Read>) {
    for (const clause of text.split(/[。；|\n]/)) {
      if (/假设|是否|并非|不是|不能|可能|误称|[?？]/.test(clause)) continue;
      // A page can contain both a decorator and the quoted signature.
      // Require an explicit declaration and a unique literal match in that page.
      const signature=clause.match(/声明(?:为)?\s*\x60(\w+\(\w+:\s*\w+\))\x60\s*(ev-[a-f0-9]{16})\s*（(?:第\s*)?(\d+)\s*行）/);
      if (signature && !/未声明|没有声明|不声明|错误/.test(clause)) {
        const [,name,id,number]=signature;
        const page=pages.get(id!);
        if (page?.platform==='harmony' && page.path.endsWith('.ets') &&
            /^\s*(?:@Component(?:V2)?\s*$|struct\s+\w+\s*\{|import\s)/.test(page.code[Number(number)-page.start]??'')) {
          const hits=page.code.flatMap((line,i)=>
            line.trim().replace(/^(?:private|public)\s+/,'').replace(/\s*\{$/,'')===name &&
            line.trimEnd().endsWith('{') ? [page.start+i] : []);
          if (hits.length===1) return id+' 的 '+name+' 声明在第 '+hits[0]+' 行。请核对组件、方法和调用各自的行号。';
        }
      }
      const claim=clause.match(/\x60([a-zA-Z_]\w*)\x60\s*(?:是|为|在)组件内声明的(?:中间)?方法\s*[（(]([^。；|\n]{1,240})/);
      if (!claim) continue;
      for (const [,id,number] of claim[2]!.matchAll(/(ev-[a-f0-9]{16})\s*[（(](\d+)\s*行[）)]/g)) {
        const page=pages.get(id!);
        if (!page || page.platform!=='harmony' || !page.path.endsWith('.ets') ||
            !/^\s*import\s/.test(page.code[Number(number)-page.start]??'')) continue;
        const hits=page.code.flatMap((line,i)=>
          line.match(/^\s*(?:private\s+|public\s+)?(\w+)\s*\([^()]*\)\s*\{/)?.[1]===claim[1] ? [page.start+i] : []);
        if (hits.length===1) return id+' 第 '+number+' 行是导入，'+claim[1]+' 的方法声明在第 '+hits[0]+
          ' 行。请逐文件核对方法声明与内部调用，分别引用导入和方法。';
      }
    }
  }

  // Compare only explicit names in an affirmative claim and single-key
  // literal data objects for the same URL. Do not infer values or execution.
  keyConflict(text:string, pages:ReadonlyMap<string,Read>, literal:string) {
    if (!literal.startsWith('/')) return;
    for (const sentence of text.replace(/[*\x60]/g,'').split(/[。；\n]/)) {
      const claim = sentence.match(/^\s*[-+]?\s*两端(?:最终|实际)?(?:组装|请求)的?键名(?:不同|不一致)[：:]\s*(?:鸿蒙|HarmonyOS)\s*(?:用|使用|为)\s*["']?([\w$]+)["']?(?![\w$])[^，,]{0,80}[，,]\s*(?:安卓|Android)\s*(?:用|使用|为)\s*["']?([\w$]+)["']?(?![\w$])/i);
      // A heading can label a difference while the following descriptions
      // name the exact same data key. Require both explicit platform names.
      const discrepancy = sentence.match(/^\s*[-+]?\s*两端(?:请求|组装)?键名(?:差异(?:的原因)?|不同|不一致)[：:]\s*(?:鸿蒙|HarmonyOS)\s+["']?([\w$]+)["']?\s*(?:对应|取值|为|是|=)[^。；\n]{1,100}[，,]\s*(?:安卓|Android)\s+["']?([\w$]+)["']?\s*(?:对应|取值|为|是|=)/i);
      const keys=claim??discrepancy;
      if (!keys || keys[1]!==keys[2] || /若|如果|假设|是否|误称|[？?]|并非|不成立|可能|无法确定|没有差异/.test(sentence)) continue;
      const found = new Set<Platform>();
      for (const page of pages.values()) {
        const pattern = page.platform==='harmony' && /\.(?:ets|ts)$/.test(page.path)
          ? /^\s*return\s*\{\s*url\s*:\s*['"]([^'"]+)['"]\s*,\s*data\s*:\s*\{\s*([\w$]+)\s*:\s*(?:['"][\w.-]{0,48}['"]\s*\+\s*)?[\w$.() ]+\}\s*\}\s*;?\s*$/
          : page.platform==='android' && page.path.endsWith('.kt')
            ? /^\s*(?:fun\s+\w+\([^)]*\)\s*=|return)\s*mapOf\(\s*"url"\s+to\s+"([^"]+)"\s*,\s*"data"\s+to\s+mapOf\(\s*"(\w+)"\s+to\s+[\w.() ]+\)\s*\)\s*$/
            : undefined;
        if (pattern && page.code.some(line=>{
          const match = pattern.exec(line);
          return match?.[1]===literal && match[2]===keys[1];
        })) found.add(page.platform);
      }
      if (found.size===2) return '两端引用的组装行在 data 下都写了 '+keys[1]+
        '，却概括为键名不同。请将字典或属性的写法、键名和实际取值分开核对。';
    }
  }

  check(prefix:string, id:string, location:string, end:number, range:string, refs:References,
      pages:ReadonlyMap<string,Read>) {
    const read = this.reads.get(id);
    if (!read || !refs.get(read.platform)?.has(id) || location!==read.path+':'+read.start ||
        read.start+read.code.length-1!==end) return;
    const span = range.match(/^(\d+)(?:\s*[-–—~至]\s*(\d+))?$/);
    if (!span) return;
    const first = Number(span[1]), last = Number(span[2]??span[1]);
    if (first>last) return;
    const statement = prefix.match(/\x60(import\s+[\w$.,{} '"@/-]{1,180})\x60[ \t]*$/)?.[1];
    if (statement && pages.has(id) && !/示例|例如|假设|若|如果|并非|不是|是否/.test(prefix.split(/[。；|\n]/).at(-1)!)) {
      const matches = [...pages].flatMap(([key,page])=>page.platform!==read.platform || page.start!==1 ? [] :
        page.code.flatMap((line,i)=>line.trim().replace(/;$/,'')===statement ? [{key,line:i+1}] : []));
      const hit = matches[0];
      if (hit && matches.length===1 && hit.key!==id && !read.code.some(line=>line.includes(statement))) {
        return '导入原文 '+statement+' 在 '+hit.key+' 第 '+hit.line+' 行，紧邻的 '+id+
          ' 未包含该语句。请分别引用调用文件的导入行和声明文件的定义行。';
      }
    }
    // Only an immediately preceding, verbatim inline call. A paraphrase,
    // unrelated clause or call split across lines cannot be checked this way.
    const quote = prefix.match(/\x60([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\([\w$. ,]{0,120}\))\x60\s*$/);
    if (quote) {
      const call = quote[1]!;
      const hits = read.code.flatMap((line,i)=>{
        const at = line.indexOf(call);
        if (at<0 || (at>0 && /[\w$.]/.test(line[at-1]!)) || /['"\x60]|\/\//.test(line.slice(0,at))) return [];
        return [read.start+i];
      });
      if (hits.length===1 && (hits[0]!<first || hits[0]!>last)) {
        return id+' 中原文 '+call+' 位于第 '+hits[0]+' 行，标注的范围未包含该行。请修正紧邻调用的行号或另引对应调用页。';
      }
    }
    if (first!==last || !/\.(?:ets|ts)$/.test(read.path)) return;
    // A static method directly below its default class header cannot be
    // declared by the caller class. Accept the actual local import alias.
    const index = first-read.start;
    const owner = read.code[index-1]?.match(/^\s*export\s+default\s+class\s+([\w$]+)\s*\{\s*$/)?.[1];
    const method = read.code[index]?.match(/^\s*(?:public\s+)?static\s+(?:async\s+)?([\w$]+)\s*\(/)?.[1];
    const claim = prefix.match(/\x60([\w$]+)\.([\w$]+)\x60\s*(?:接收形参|的形参|定义于|定义在)[^。；|\n]{0,72}$/);
    if (!owner || !method || !claim || claim[2]!==method || claim[1]===owner ||
        /若|假设|并非|不是|是否|如果/.test(prefix.split(/[。；|\n]/).at(-1)!)) return;
    for (const [otherId, page] of this.reads) {
      if (page.platform!==read.platform || page.path===read.path || !refs.get(page.platform)?.has(otherId)) continue;
      if (page.start!==1 || !page.code.some(line=>
        line.match(/^\s*(?:export\s+)?class\s+([\w$]+)\s*\{/)?.[1]===claim[1])) continue;
      const aliases = page.code.flatMap(line=>{
        const match = line.match(/^\s*import\s+([\w$]+)\s+from\s+['"](\.\.?\/[\w./-]+)['"]\s*;?\s*$/);
        if (!match) return [];
        const path = posix.join(posix.dirname(page.path),match[2]!);
        return path===read.path || path===read.path.replace(/\.(?:ets|ts)$/,'') ? [match[1]!] : [];
      });
      if (aliases.length===1 && aliases[0]!==claim[1] && page.code.some(line=>
        line.trimStart().startsWith('return '+aliases[0]+'.'+method+'('))) {
        return id+' 第 '+first+' 行的静态方法紧接 '+owner+' 类声明，回答却将它归在 '+claim[1]+
          ' 下。请核对调用端类、实际导入别名和声明类，按各自原文修正方法归属。';
      }
    }
  }
}
