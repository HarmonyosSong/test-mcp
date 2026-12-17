import { evaluateString, kotlinExpression, stringInputs, type Environment } from './string-expression.js';
import { harmonyStages, type Stage } from './string-flow-source.js';
import type { CompleteCallFile } from './call-site-references.js';

// Kotlin expression-body functions only. Match package, import, parameters,
// call and the complete map construction before interpreting any expression.
function kotlinStages(files:CompleteCallFile[],url:string) {
  const stages:Stage[] = [];
  const packages = new Map<string,string>();
  for (const file of files) {
    const lines = file.code.split('\n').map(s=>s.trim());
    const pkg = lines[0]?.match(/^package ([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)$/)?.[1];
    const fn = lines.at(-1)?.match(/^fun ([a-zA-Z_]\w*)\(([^()]{1,300})\)\s*=\s*(.+)$/);
    if (!file.path.endsWith('.kt') || !pkg || !fn || fn[1]==='mapOf') return;
    const params:string[] = [];
    for (const part of fn[2]!.split(',')) {
      const name = part.trim().match(/^([a-zA-Z_]\w*)\s*:\s*String$/)?.[1];
      if (!name || params.includes(name)) return;
      params.push(name);
    }
    const info = {file,name:fn[1]!,exported:fn[1]!,params,line:lines.length};
    const symbol = pkg+'.'+info.name;
    if (packages.has(symbol)) return;
    packages.set(symbol,file.path);
    const body = fn[3]!;
    if (lines.length===2) {
      const map = body.match(/^mapOf\(\s*"url"\s+to\s+"(\/[\w./-]+)"\s*,\s*"data"\s+to\s+mapOf\(\s*"([a-zA-Z_]\w*)"\s+to\s+(.+)\)\s*\)$/);
      const expr = map && kotlinExpression(map[3]!.trim());
      if (!map || map[1]!==url || !expr || params.length!==1 || params.includes('mapOf')) return;
      stages.push({...info,expr,key:map[2]});
    } else {
      const imported = lines[1]?.match(/^import ([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\.([a-zA-Z_]\w*)$/);
      const call = body.match(/^([a-zA-Z_]\w*)\((.+)\)$/);
      const expr = call && kotlinExpression(call[2]!.trim());
      if (lines.length!==3 || !imported || !call || !expr || params.includes(call[1]!) ||
          call[1]===info.name || imported[2]!==call[1]) return;
      stages.push({...info,expr,call:body,link:{symbol:call[1]!,method:call[1]!,binding:'function',
        target:imported[1]+'.'+imported[2],note:lines[1]!,evidence:[]}});
    }
  }
  for (const s of stages) {
    if (!s.link) continue;
    const target=packages.get(s.link.target);
    if (!target) return;
    s.link.target=target;
  }
  return stages;
}

const quote = (s:string)=>'\x60'+s+'\x60';
const cite = (file:CompleteCallFile)=>file.id+'（'+(file.end===1?'1':'1–'+file.end)+' 行）';
const signature = (s:Stage)=>(s.owner?s.owner+'.':'')+s.name;
const value = (text:string)=>quote(JSON.stringify(text));
const source = (s:Stage)=>quote(s.file.path)+' '+cite(s.file);

function trace(stages:Stage[],inputs:Environment,maxEntries=6) {
  const targets = new Set(stages.flatMap(s=>s.link?[s.link.target]:[]));
  const entries = stages.filter(s=>!targets.has(s.file.path));
  const leaves=stages.filter(s=>s.key);
  if (leaves.length!==1 || !entries.length || entries.length>maxEntries) return;
  const leaf = leaves[0]!;
  const kotlin=leaf.file.platform==='android';
  const rows:string[] = [];
  const values: Array<{entry:string; id:string; call:string; key:string; result:string}> = [];
  const notes = new Set<string>();
  const visited = new Set<Stage>();
  for (const entry of entries) {
    let current:Stage = entry;
    let env:Environment = new Map(entry.params.flatMap(name=>inputs.has(name)?[[name,inputs.get(name)!]]:[]));
    const transitions:string[] = [];
    const bindings:string[] = [];
    while (current.link) {
      if (transitions.length>=2) return;
      visited.add(current);
      const link = current.link;
      const next = stages.find(s=>s.file.path===link.target);
      if (!next || next.params.length!==1 || next.exported!==link.symbol ||
          (link.binding==='function' ? !!next.owner :
            !next.owner || next.name!==link.method || !!next.static!==(link.binding==='static'))) return;
      const argument = evaluateString(current.expr,env,kotlin);
      if (!argument || !argument.origins.length) return;
      if (link.route) notes.add('鸿蒙按已读清单的本地映射假设推演 '+quote(link.route)+'。'+
        ['根清单 overrides','模块 name/main','入口转导出'].map((label,i)=>
          label+' 见 '+quote(link.evidence[i]!.path)+' '+cite(link.evidence[i]!)).join('，')+'。');
      bindings.push(quote(link.note)+' '+source(current));
      transitions.push('第 '+current.line+' 行 '+quote(current.call!)+' → '+
        (next.exported==='default'?'默认导出 ':'')+quote(signature(next)+'('+next.params[0]+')')+
        '，'+quote(next.params[0]!)+' = '+value(argument.value));
      env=new Map([[next.params[0]!,argument]]);
      current=next;
    }
    if (current!==leaf || !transitions.length) return;
    visited.add(leaf);
    const result=evaluateString(leaf.expr,env,kotlin);
    if (!result || !result.origins.length) return;
    values.push({entry:signature(entry),id:entry.file.id,call:entry.call!,key:leaf.key!,result:result.value});
    const origins=result.origins.map(n=>quote(n)+' = '+value(inputs.get(n)!.value)).join('、');
    rows.push('| '+(kotlin?'Android':'鸿蒙')+' | '+quote(signature(entry))+' | '+origins+' | '+
      bindings.join(' → ')+' | '+transitions.join(' → ')+' | '+quote(leaf.expr.getText().replace(/[\r\n]+/g,' '))+
      ' → '+quote('data.'+leaf.key!)+' = '+value(result.value)+' '+source(leaf)+'（组装从第 '+leaf.line+' 行开始） |');
  }
  if (visited.size!==stages.length) return;
  return {rows,values,notes:[...notes],instance:stages.some(s=>s.link?.binding==='instance')};
}

function evaluateFiles(question:string,url:string,files:CompleteCallFile[],limit:number,allowInheritance=false) {
  const inputs=stringInputs(question);
  if (!inputs || !/^\/[\w./-]{1,140}$/.test(url) || files.length>18 ||
      new Set(files.map(f=>f.platform+'/'+f.path)).size!==files.length ||
      files.some(f=>f.platform==='ios' || f.code.length>4000 || /[\x60|\\]/.test(f.code) ||
        f.code.split('\n').length!==f.end || !/^ev-[a-f0-9]{16}$/.test(f.id))) return;
  try {
    const harmony=harmonyStages(new Map(files.filter(f=>f.platform==='harmony').map(f=>[f.path,f])),url,allowInheritance);
    const android=kotlinStages(files.filter(f=>f.platform==='android'),url);
    const h=harmony && trace(harmony,inputs,limit), a=android && trace(android,inputs);
    if (h && a) return {h,a};
  } catch {
    // Parser failure leaves normal diagnosis available. Never return partial rows.
    return;
  }
}

// A per-entry calculation for the model to check against source. It cannot
// supply citations, assert execution, or replace the model's final answer.
export function entryValueNote(question:string,url:string,files:CompleteCallFile[]) {
  if (!/精确|最终值|组装结果/.test(question) || /未执行|提前返回|不进入|触发|若|如果/.test(question)) return;
  const normalized=question.replace(/(?:^|(?<=[。；]))两端(?=\s+\w+\s*(?:为|=))/,'给定两端');
  const pair=evaluateFiles(normalized,url,files,12,true);
  if (!pair || pair.h.instance) return;
  const note=JSON.stringify({harmony:pair.h.values,android:pair.a.values});
  if (note.length<=2400) return '\n逐入口计算草稿。按题设进入入口、采用所读导入映射时，result 是组装后的最终字符串。逐行核对源码、绑定及条件，实参和最终值分列，逐跳写在同一入口行。草稿不证明执行或覆盖范围，引用仍用读取页。\n'+note;
}

/** The model can use this table after checking relevance and scope. A
 * partial chain never yields a table. No graph row is a source citation. */
export function stringFlowTable(question:string,url:string,files:CompleteCallFile[]) {
  const pair=evaluateFiles(question,url,files,6);
  if (!pair) return;
  const {h,a}=pair;
  const table = [
    '按题设进入下列入口，在已读实现中静态推演 '+quote('url = '+JSON.stringify(url))+' 的参数组装。'+
      (h.instance?'实例调用按所示字段初始化推演，运行时对象仍需核实。':''),
    ...h.notes,'',
    '| 端 | 入口 | 题设来源 | 导入、绑定与调用依据 | 调用与传参 | 转换与 data 下的结果 |',
    '|---|---|---|---|---|---|',...h.rows,...a.rows,'',
    '以上仅覆盖本轮核实的调用点，其他入口可能漏检。现场触发、HTTP 方法、网络发送和服务端结果均未核实。',
  ].join('\n');
  if (table.length<=4800) return table;
}
