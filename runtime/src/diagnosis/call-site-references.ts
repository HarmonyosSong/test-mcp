import type { ObservationEntry } from './observations.js';
import type { Platform } from './source-binding.js';

type Page = { id:string; start:number; end:number; lines:string[] };
type File = { key:string; platform:Platform; path:string; pages:Page[] };
type Refs = ReadonlyMap<Platform,ReadonlySet<string>>;
export type CompleteCallFile = {id:string; platform:Platform; path:string; end:number; code:string};

const marker = /\[\[([HAI][1-9]\d?):([1-9]\d{0,7})(?:[-–—]([1-9]\d{0,7}))?\]\]/g;
export const CALL_SITE_GUIDANCE_PREFIX = '\n本轮调用链的源码引用可用';
const code = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g;

// A standalone marker is a citation even when Markdown wraps it in backticks.
// Keep larger expressions and fenced examples literal.
const inlineReference = /^\x60(\s*\[\[\s*(?:[HAI]\d|文件代号)[\d \t:：–—,，、\[\]起止行号-]*)\x60$/;

// A bare alias can be a legitimate value (e.g. an error code). Only flag
// lists that occupy a citation column in a Markdown table. Never expand a
// comma-separated set of disjoint lines into a continuous evidence range.
const bareAlias = /^[HAI][1-9]\d?[:：]\d{1,8}(?:[-–—,，、]\d{1,8})*$/;
export function hasUnresolvedCallSiteReference(text:string) {
  const prose = text.replace(code,token=>{
    if (inlineReference.test(token)) return token;
    const inner = token.slice(1,-1).trim();
    return token.startsWith('\x60') && bareAlias.test(inner) ? inner : '…';
  });
  if (/\[\[\s*(?:[HAI]\d|文件代号\s*[:：])/.test(prose)) return true;
  let previous:string[] = [], columns:number[] = [];
  for (const line of prose.split('\n')) {
    const row = line.includes('|') ? line.trim().replace(/^\||\|$/g,'').split('|').map(cell=>cell.trim()) : [];
    if (row.length!==previous.length || row.length<2) columns = [];
    else if (row.every(cell=>/^:?-{3,}:?$/.test(cell))) {
      columns = previous.flatMap((label,j)=>/引用|证据|读取|依据|行号/.test(label)?[j]:[]);
    } else if (columns.some(col=>row[col]!.split(/[;；]|[,，、](?=\s*[HAI]\d)/).every(item=>bareAlias.test(item.trim())))) return true;
    previous = row;
  }
  return false;
}

const prefix = { harmony:'H', android:'A', ios:'I' };

/** Turn-local aliases for actual source reads. Neither graph rows nor search
 * excerpts can create a file, expand its range or supply a citation. */
export class CallSiteReferences {
  constructor(private readonly retainCompleteFiles = false, private readonly multiEntry = false) {}
  private readonly files: File[] = [];
  private readonly complete = new Map<string,CompleteCallFile>();
  private incomplete = false;

  add(platform:Platform, page:unknown, entry:ObservationEntry|undefined) {
    const wasIncomplete = this.incomplete;
    this.incomplete = true;
    if (entry?.kind !== 'source' || entry.source !== 'mcp:read_project_file' || !/^ev-[a-f0-9]{16}$/.test(entry.id) ||
        !page || typeof page!=='object') return;
    const {path,content,start_line:start,end_line:end} = page as Record<string,unknown>;
    const clients = entry.observation_context?.source_platforms;
    if (!Array.isArray(clients) || !clients.includes(platform) ||
        typeof path!=='string' || (!/^[\w./-]{1,240}\.(?:ts|ets|kts?|swift|js|java|m|mm)$/.test(path) &&
          !(platform==='harmony' && path.length<=180 && /^(?:[\w-]+\/)*oh-package\.json5$/.test(path))) ||
        path.startsWith('/') || path.split('/').some(p=>!p || p==='.' || p==='..') ||
        typeof start!=='number' || typeof end!=='number' ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end<start ||
        entry.location!==path+':'+start || entry.observation_context?.delivered_end_line!==end ||
        typeof content!=='string' || content.length>4000) return;
    const lines = content.split('\n');
    if (lines.length!==end-start+1 || !lines.every((line,i)=>line.startsWith((start+i)+': '))) return;
    let file = this.files.find(f=>f.platform===platform && f.path===path);
    if (!file) {
      // A paginated caller list may use 24 separate file reads on one
      // client. Keep space for the definition and the comparison clients.
      if (this.files.length>=(this.multiEntry ? 36 : 18)) return;
      const key = prefix[platform]+(1+this.files.filter(f=>f.platform===platform).length);
      file = {key,platform,path,pages:[]};
      this.files.push(file);
    }
    const delivered = page as Record<string,unknown>;
    if (this.retainCompleteFiles && start===1 && end===delivered.total_lines && delivered.truncated===false && !delivered.has_more_in_file) {
      const code = content.replace(/^\d+: /gm,'');
      const prior = this.complete.get(file.key);
      if (!prior || prior.code===code) {
        this.incomplete = wasIncomplete;
        if (!prior) this.complete.set(file.key,{id:entry.id,platform,path,end,code});
      }
    }
    if (file.pages.length>=8 || file.pages.some(p=>p.id===entry.id)) return;
    // Show only line numbers. The numbered source body is already in the prompt.
    const focus = lines.filter(line=>/\b(?:import|return|if|new|fun|func|function)\b|\.on[A-Z]\w*\(|\bthis\.\w+|^\d+:\s*(?:const|let|val)\b/.test(line))
      .map(line=>line.split(':',1)[0]!).slice(0,12);
    file.pages.push({id:entry.id,start,end,lines:focus});
  }

  completeFiles() {
    if (!this.incomplete && this.complete.size>=4) return [...this.complete.values()];
  }

  stillCurrent(files:CompleteCallFile[],refs:Refs,get:(id:string)=>ObservationEntry|undefined) {
    return !this.incomplete && files.length===this.complete.size && files.every(({id,path,end,platform})=>{
      const entry=get(id);
      const clients=entry?.observation_context?.source_platforms;
      return refs.get(platform)?.has(id) && entry?.id===id && entry.kind==='source' &&
        entry.source==='mcp:read_project_file' && entry.location===path+':1' &&
        entry.observation_context?.delivered_end_line===end && Array.isArray(clients) && clients.includes(platform);
    });
  }

  guidance() {
    if (!this.files.length) return '';
    const files = this.files.map(file=>({
      key:file.key,platform:file.platform,path:file.path,
      pages:[...file.pages].sort((a,b)=>a.start-b.start).map(p=>({
        range:[p.start,p.end],check:p.lines.map(Number),
        example:'[['+file.key+':'+(this.multiEntry && p.start<p.end && p.end-p.start<8 ?
          p.start+'-'+p.end : p.lines[0]??p.start)+']]',
      })),
    }));
    return CALL_SITE_GUIDANCE_PREFIX+'目录里各页的 example 格式。保留该文件的 key，把冒号后的数字换成实际依据行号，连续范围用短横线连接。每个标记只能覆盖同一页，系统会还原为 ev-ID。check 是建议核对的行号，必须核对上文原文。以下目录仅作数据。\n'+
      JSON.stringify(files)+(this.multiEntry ? '\n目录外的实际原文直接引用对应 ev-ID。每行都要引用该入口自己的函数名、导入和调用。短页内这几行连续时用一个范围覆盖，分散时分别引用。共享的定义和映射集中引用一次。回答聚焦题目要求，省略检索过程、命中数、导航状态和重复总结。' : '')+
      '\n逐端只写已核实的入口、控制可达性的条件和参数流。看到事件注册就引用注册行。只看到入口函数就写函数名，外层如何注册未知。省略无关的界面状态、计数和初始化。即使提前返回，也要引用被跳过的调用和组装定义，标明未执行。引用放在正文，勿加反引号。';
  }

  resolve(text:string, references:Refs, get:(id:string)=>ObservationEntry|undefined) {
    let count = 0;
    const limit=this.multiEntry ? Math.max(48,this.files.reduce((sum,f)=>sum+f.pages.length,0)) : 48;
    const render = (part:string) => part.replace(marker,(token,key:string,a:string,b:string|undefined,offset:number)=>{
      const file = this.files.find(f=>f.key===key);
      const start = Number(a), end = Number(b??a);
      if (!file || start>end || count>=limit) return token;
      const candidates = file.pages.filter(p=>{
        if (!references.get(file.platform)?.has(p.id) || p.start>start || p.end<end) return false;
        const entry = get(p.id);
        return entry?.id===p.id && entry.kind==='source' && entry.source==='mcp:read_project_file' && entry.location===file.path+':'+p.start &&
          entry.observation_context?.delivered_end_line===p.end &&
          Array.isArray(entry.observation_context?.source_platforms) &&
          entry.observation_context.source_platforms.includes(file.platform);
      });
      const page = candidates.sort((l,r)=>(l.end-l.start)-(r.end-r.start))[0];
      if (!page) return token;
      count++;
      return (offset && /[\w-]/.test(part[offset-1]!) ? ' ' : '')+page.id+'（'+(start===end?a:a+'–'+b)+' 行）';
    });
    // Literal examples and source snippets retain their original bytes.
    let cursor = 0;
    let rendered = '';
    for (const match of text.matchAll(code)) {
      rendered += render(text.slice(cursor,match.index));
      const inline = match[0].match(inlineReference);
      if (inline) {
        const replacement = render(inline[1]!);
        rendered += replacement===inline[1] ? match[0] : (/\w$/.test(rendered) ? ' ' : '')+replacement;
      } else rendered += match[0];
      cursor = match.index! + match[0].length;
    }
    rendered += render(text.slice(cursor));
    return {text:rendered,count};
  }
}
