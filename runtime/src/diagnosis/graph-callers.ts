import { preferredCallerForComparison } from './request-evidence.js';

type Row = Record<string, unknown>;
function identifier(value:unknown) {
  return typeof value==='string' && /^[a-zA-Z_$][\w$]{0,79}$/.test(value);
}
function object(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}
function envelope(value: unknown) {
  const outer = object(value);
  const body = object(outer?.result) ?? outer;
  if (body?.adapter_truncated !== false || typeof body.snapshot_id !== 'string' || !body.snapshot_id) return;
  const navigation = object(body.navigation);
  return navigation && {navigation, snapshot:body.snapshot_id};
}
function rows(value: Row): Row[] {
  if (!Array.isArray(value.cols) || !value.cols.every(col=>typeof col === 'string') ||
      !Array.isArray(value.rows)) return [];
  const columns = value.cols as string[];
  return value.rows.filter(Array.isArray).map(row=>Object.fromEntries(columns.map((col,i)=>[col,row[i]])));
}

export function graphUsedPartialSyntax(result:unknown) {
  return Number(object(envelope(result)?.navigation.scan)?.recovered_files)>0;
}

export function graphHasUnresolvedComponents(result:unknown) {
  const count=object(envelope(result)?.navigation.scan)?.unresolved_component_calls;
  return typeof count==='number' && Number.isSafeInteger(count) && count>0;
}

export function graphOmittedMethodCallers(result:unknown) {
  return object(envelope(result)?.navigation.scan)?.method_bridge_limited===true;
}

/** A limited trace may still suggest reads, but cannot authorize an automatic table. */
export function graphHasGaps(result: unknown, plannedPaths?:ReadonlySet<string>) {
  const nav = envelope(result)?.navigation;
  if (!nav) return true;
  if (nav.has_more===true || graphHasUnresolvedComponents(result) || graphOmittedMethodCallers(result) || [nav.scan,nav.import_navigation,nav.receiver_navigation,nav.method_navigation]
    .some(part=>object(part)?.limited===true || Number(object(part)?.parse_errors)>0 ||
      Number(object(part)?.recovered_files)>0)) return true;
  // A star export can have a competing definition in an omitted module.
  // The value tracer also cannot bind direct package subpaths.
  if ([nav.import_navigation,nav.receiver_navigation].some(part=>{
    const locations = object(part)?.locations;
    return Array.isArray(locations) && locations.some(location=>{
      const route=object(object(location)?.package_route);
      return object(location)?.binding==='inherited_static' || route?.reexport_kind!==undefined || route?.subpath!==undefined;
    });
  })) return true;
  if (!plannedPaths) return false;
  // Whole-file checks run after reads. For a multi-entry question, first
  // ensure the plan itself has not dropped a reported caller file.
  return [nav,nav.import_navigation,nav.receiver_navigation,nav.method_navigation].some(part=>{
    if (part===undefined) return false;
    const sites = object(part)?.locations;
    return !Array.isArray(sites) || sites.some(site=>{
      const path = object(site)?.path;
      return typeof path!=='string' || !plannedPaths.has(path);
    });
  });
}

/** Pick a callable that contains an actually delivered literal line. Graph
 * labels and spans supply navigation only. Source reads remain authoritative. */
export function graphEnclosingFunction(result: unknown, path:string, content:string, literal:string) {
  const graph = envelope(result);
  if (!graph || graph.navigation.file_path !== path) return;
  const hitLines = content.split('\n').flatMap(line=> {
    const match = line.match(/^(\d+): (.*)$/);
    return match?.[2]?.includes(literal) ? [Number(match[1])] : [];
  });
  const candidates = rows(graph.navigation).flatMap(row=> {
    const span = typeof row.lines === 'string' && row.lines.match(/^([1-9]\d*)-([1-9]\d*)$/);
    if (!span || !Number.isSafeInteger(Number(span[1])) || !Number.isSafeInteger(Number(span[2])) ||
        Number(span[2])<Number(span[1]) || !['Function','Method','Constructor'].includes(String(row.label)) ||
        typeof row.qn !== 'string' || !row.qn.startsWith(graph.snapshot+'.') || row.qn.length>300 ||
        !hitLines.some(line=>Number(span[1])<=line && line<=Number(span[2]))) return [];
    return [{symbol:row.qn, snapshot:graph.snapshot, size:Number(span[2])-Number(span[1])}];
  }).sort((a,b)=>a.size-b.size);
  if (!candidates.length || (candidates[1] && candidates[0]!.size===candidates[1].size)) return;
  return candidates[0];
}

function validLocation(row:Row): row is Row & {path:string} {
  return typeof row.path==='string' && !row.path.startsWith('/') && !/[\\:\x00-\x1f]/.test(row.path) &&
    !row.path.split('/').some(part=>!part || part==='..' || part==='.') &&
    /\.(?:ets|ts|tsx|js|jsx|kts?|java|swift|m|mm|cpp|h)$/.test(row.path) &&
    Number.isSafeInteger(row.start_line) && Number.isSafeInteger(row.end_line) &&
    Number(row.start_line)>=1 && Number(row.end_line)>=Number(row.start_line) &&
    Number(row.end_line)<=Number.MAX_SAFE_INTEGER-100;
}

// The package exports the derived class. The method belongs to a
// separately imported base class. Require both identities before reading.
function inheritedWindows(row:Row, symbol:unknown, origin?:string) {
  // A call on a class declared in the current file has no child import.
  // Its import span must identify the base, with no package indirection.
  if (row.derived_local===true) {
    if (row.path!==row.derived_path || row.package_route!==undefined || row.resolution!==undefined ||
        row.derived_class!==row.local || row.imported!==row.base_class || row.base_local===row.local ||
        row.import_line!==row.base_import_line || row.import_end_line!==row.base_import_end_line) return;
  } else if (row.derived_local!==undefined || row.derived_class!==undefined || row.path===row.derived_path) return;
  if (row.hop!==1 || row.target_path!==origin || typeof symbol!=='string' ||
      ![row.base_local,row.base_class,row.local,row.imported,row.name,row.method].every(identifier) ||
      !symbol.endsWith('.'+row.base_class+'.'+row.method) || row.import_kind!==undefined ||
      row.derived_path===origin ||
      ![row.path,row.derived_path,origin].every(p=>typeof p==='string' && /\.(ets|ts)$/.test(p)) ||
      !validLocation({path:origin,start_line:row.base_line,end_line:row.base_method_line}) ||
      !validLocation({path:row.derived_path,start_line:row.base_import_line,end_line:row.base_import_end_line}) ||
      !validLocation({path:row.derived_path,start_line:row.derived_line,end_line:row.derived_end_line}) ||
      Number(row.base_import_end_line)-Number(row.base_import_line)>50 ||
      Number(row.base_import_end_line)>Number(row.derived_line) ||
      Number(row.derived_end_line)-Number(row.derived_line)>159 ||
      !Number.isSafeInteger(row.extends_line) || Number(row.extends_line)<Number(row.derived_line) ||
      Number(row.extends_line)>Number(row.derived_end_line)) return;
  const path=String(row.derived_path);
  const span=(path:string,start:number,end:number)=>({path,start,end,hit:start,requiredEnd:end});
  const windows=[span(path,Number(row.base_import_line),Number(row.base_import_end_line))];
  const first=Number(row.derived_line),last=Number(row.derived_end_line);
  for(let line=first;line<=last;line+=40) windows.push(span(path,line,Math.min(line+39,last)));
  const declaration=Number(row.base_line),method=Number(row.base_method_line);
  if (method-declaration<=30) windows.push(span(String(origin),declaration,method));
  else windows.push(span(String(origin),declaration,declaration),span(String(origin),method,method));
  return windows;
}

// A package mapping may only suggest reads of two exact manifest names and
// an entry point under the same directory as the declaration.
function packageWindows(row:Row, symbol:unknown, origin?:string, compareExports=false) {
  const route = object(row.package_route);
  const pathToExport = row.binding==='inherited_static' ? row.derived_path : row.target_path;
  if (!route || typeof route.package!=='string' || route.package.length>100 ||
      !/^@[\w-]+\/[\w-][\w.-]*$/.test(route.package) ||
      ![route.public_name,row.imported,row.local,row.name].every(identifier) ||
      (row.method!==undefined && !identifier(row.method)) ||
      row.import_kind!==undefined || (row.hop!==1 && row.hop!==2) ||
      typeof pathToExport!=='string' || typeof symbol!=='string' ||
      (row.hop===1 && (row.target_path!==origin || !symbol.endsWith('.'+(row.binding==='inherited_static'?row.base_class:row.imported)+
        (row.method===undefined ? '' : '.'+row.method)))) ||
      typeof route.manifest!=='string' || route.manifest.length>180 ||
      !/^(?:[\w-]+\/)+oh-package\.json5$/.test(route.manifest)) return;
  if (route.reexport_kind!==undefined || route.unresolved_stars!==undefined) {
    if (route.reexport_kind!=='star' || route.public_name!==row.imported || row.imported==='default' ||
        !Number.isSafeInteger(route.unresolved_stars) || Number(route.unresolved_stars)<0 ||
        Number(route.unresolved_stars)>=12) return;
  }
  const directory = route.manifest.slice(0,-'oh-package.json5'.length);
  const entry = route.entry;
  if (typeof entry!=='string' || entry.length>322 || !entry.startsWith(directory) ||
      !/^(?:[\w-]+\/)+[\w-]+\.(?:ets|ts)$/.test(entry) ||
      !pathToExport.startsWith(directory) || entry===pathToExport ||
      !validLocation({path:pathToExport,start_line:1,end_line:1}) ||
      !/\.(?:ets|ts)$/.test(pathToExport) ||
      ![route.overrides_line,route.override_line,route.name_line,route.main_line].every(n=>
        Number.isSafeInteger(n) && Number(n)>0 && Number(n)<=Number.MAX_SAFE_INTEGER-100)) return;
  const block = Number(route.overrides_line), mapping = Number(route.override_line);
  const name = Number(route.name_line), main = Number(route.main_line);
  if (block>mapping || Math.abs(name-main)>30) return;
  const span = (path:string,first:number,last:number)=>({path,start:first,end:last,hit:first});
  const manifests = [
    span('oh-package.json5',mapping-block<=40 ? block : mapping,mapping),
    ...(mapping-block>40 ? [span('oh-package.json5',block,block)] : []),
    span(route.manifest,Math.min(name,main),Math.max(name,main)),
  ];
  if (route.subpath!==undefined) {
    if (typeof route.subpath!=='string' || route.subpath.length>160 ||
        !/^(?:[\w-]+\/)*[\w-]+(?:\.(?:ets|ts))?$/.test(route.subpath) ||
        route.public_name!==row.imported || row.imported==='default' ||
        route.reexport_line!==undefined || route.reexport_end_line!==undefined ||
        route.reexport_kind!==undefined || route.unresolved_stars!==undefined) return;
    const path = directory+route.subpath;
    if (/\.(ets|ts)$/.test(path) ? pathToExport!==path :
        pathToExport!==path+'.ets' && pathToExport!==path+'.ts') return;
    return manifests;
  }
  const start = Number(route.reexport_line), end = Number(route.reexport_end_line);
  if (!Number.isSafeInteger(route.reexport_line) || !Number.isSafeInteger(route.reexport_end_line) ||
      start<1 || end>Number.MAX_SAFE_INTEGER-100 || end<start || end-start>30) return;
  const margin = compareExports ? 12 : Number(route.unresolved_stars)>0 ? 4 : 0;
  return [
    ...manifests,
    // Short context around a conditional star often exposes the other
    // re-exports. Only the matched statement is a required continuation.
    {path:entry,start:Math.max(1,start-margin),end:end+margin,hit:start,requiredEnd:end},
  ];
}

export const BASE_GRAPH_PAGES = 6;
const MAX_GRAPH_PAGES = 12;
const MAX_CALLER_READS = 24;
const PAGE_CHARS = 4000;

export function asksForMultipleCallers(question:string) {
  return requestsCallerList(question) ||
    /全部|所有|各个|逐个|各自的入口|其他|其它|哪些|另外|其余|\ball\b/i.test(question.split('\n',1)[0]!);
}

/** Only enumerate when the user asks about the set of callers. "所有输入"
 * or "其他参数" alone must not trigger additional trace requests. */
export function requestsCallerList(question:string) {
  const lead = question.split('\n',1)[0]!.replace(/[\x60"“][^\x60"”]*[\x60"”]/g,' ');
  return /(?:全部|所有|各个|每个|每一个|逐个|各自的|其他|其它|哪些|另外|其余|多个)(?:的|可见|直接|相关|实际|已知|页面|函数|调用){0,4}(?:入口|调用方|调用点|调用者|调用链|上游入口)|(?:入口|调用方|调用点|调用者|调用链|上游入口)(?:都)?有哪些|\ball\s+(?:direct\s+)?callers\b/i.test(lead);
}

export function requestsUpstream(question:string) {
  const lead = question.split('\n',1)[0]!.replace(/[\x60"“][^\x60"”]*[\x60"”]/g,' ');
  return /上游|第二跳|两跳|间接调用/.test(lead) ||
    (!/直接(?:调用)?(?:入口|调用方|调用点|调用者)/.test(lead) && /入口|调用链/.test(lead));
}

type MethodContext = {parents:Set<string>; accepted:Set<Row>; multiPage:boolean; attached:Row[]};
function methodKey(path:unknown, owner:unknown, name:unknown, line:unknown) {
  return JSON.stringify([path,owner,name,line]);
}

// An inline edge has no independent path or binding. Its owner must be
// accepted as a component parent before the site's windows are admitted.
const componentSiteFields=new Set([
  'name','start_line','end_line','call_line','call_byte_column','guard_spans','callable_kind',
  'argument_spans','argument_context_incomplete','argument_body_fits',
  'event','event_line','builder','builder_line','callback_line','callback_kind',
  'callback_registration_line','outer_registration_lines','outer_callback_lines',
  'registration_line','callback_property','property_line','parent_property','parent_property_line',
  'option_item_line','option_callback_line',
]);
function componentSite(parent:Row) {
  const site=object(parent.component_site);
  if (!site || !identifier(parent.struct_name) || !identifier(parent.name) ||
      (site.callable_kind!==undefined && site.callable_kind!=='arrow_field') ||
      parent.event!==undefined || parent.event_line!==undefined || parent.callback_line!==undefined ||
      parent.caller_kind!==undefined || parent.class_name!==undefined || parent.namespace_name!==undefined ||
      Object.keys(site).some(key=>!componentSiteFields.has(key)) ||
      site.name===parent.name || site.start_line===parent.start_line) return;
  return {...site,path:parent.path,struct_name:parent.struct_name,callee:parent.name,
    callee_line:parent.start_line,hop:2};
}

// A short read frees space for another whole page. Keep the initial reads
// independent of opportunistic ones. Pagination has its own round-wide cap.
export class GraphReadBudget {
  constructor(private readonly enumerate = false) {}
  private remaining = BASE_GRAPH_PAGES * PAGE_CHARS;
  private extra = 0;
  private pending = false;
  private continuationOnly = false;

  charge(page:unknown, verified:boolean, validContinuation=false) {
    this.pending = false;
    const result = object(page);
    if (!verified || typeof result?.content!=='string' || !result.content ||
        (result.truncated!==false && !validContinuation) || result.content.length>PAGE_CHARS) {
      this.remaining = 0;
      return;
    }
    this.continuationOnly ||= result.truncated===true;
    let used=result.content.length;
    if (result.additional_pages!==undefined) {
      if (!Array.isArray(result.additional_pages) || result.additional_pages.length>5) {
        this.remaining=0;
        return;
      }
      for (const value of result.additional_pages) {
        const part=object(value);
        if (!part || part.truncated!==false || typeof part.content!=='string' || !part.content) {
          this.remaining=0;
          return;
        }
        used+=1+part.content.length;
      }
    }
    this.remaining=used>PAGE_CHARS ? 0 : this.remaining-used;
  }

  admit(callsLeft:number, stalled:boolean, continuation=false, reserved=0) {
    // Retain space for follow-up checks after automatic discovery.
    if (this.pending || stalled || callsLeft<=4 || (this.continuationOnly && !continuation) ||
        this.remaining<PAGE_CHARS*(1+reserved) ||
        this.extra>=(this.enumerate ? MAX_CALLER_READS : MAX_GRAPH_PAGES)-BASE_GRAPH_PAGES) return false;
    this.extra++;
    this.pending = true;
    return true;
  }
}

// A shared source window may cover a plain call and a callback. Preserve
// both hints when deduplicating reads within or across navigation pages.
function mergeHints(into:Row, from:Row) {
  for (const [key,value] of Object.entries(from)) {
    if (value===true || into[key]===undefined) into[key]=value;
  }
  for (const key of ['hitLine','exportEndLine']) {
    if (typeof from[key]==='number') into[key]=Math.max(Number(into[key]),from[key]);
  }
}

// Only accept complete, ordered statement ranges within this method or callback.
// Treat a malformed list as a gap, while retaining the call and its import.
function argumentContext(row:Row) {
  if (row.argument_spans===undefined && row.argument_context_incomplete===undefined) return;
  const spans:LineRange[]=[];
  const invalid={spans:[] as LineRange[],partial:true};
  if (!identifier(row.struct_name) || !Number.isSafeInteger(row.call_line) ||
      !Array.isArray(row.argument_spans) || !row.argument_spans.length || row.argument_spans.length>6) return invalid;
  let lower=Math.max(Number(row.start_line),Number(row.callback_line??0),Number(row.event_line??0));
  let lines=0;
  for (const value of row.argument_spans) {
    const span=object(value);
    if (!span || !Number.isSafeInteger(span.start_line) || !Number.isSafeInteger(span.end_line)) return invalid;
    const first=Number(span.start_line), last=Number(span.end_line);
    lines+=last-first+1;
    if (!Number.isSafeInteger(lower) || first<lower || last<first || last-first>=8 ||
        last>Number(row.call_line) || lines>24) return invalid;
    spans.push({start_line:first,end_line:last});
    lower=last;
  }
  return {spans,partial:row.argument_context_incomplete!==undefined};
}

type Span = {relative_path:string; start_line:number; end_line:number};
function mergeAdjacent(selected:Span[],page:Span,wide=false) {
  const near=selected.find(p=>p.relative_path===page.relative_path &&
    Math.max(p.end_line,page.end_line)-Math.min(p.start_line,page.start_line)<=(wide ? 76 : 50) &&
    Math.max(p.start_line,page.start_line)<=Math.min(p.end_line,page.end_line)+(wide ? 22 : 4));
  if (!near) return false;
  near.start_line=Math.min(near.start_line,page.start_line);
  near.end_line=Math.max(near.end_line,page.end_line);
  mergeHints(near,page);
  return true;
}

// Fixed mode is the six-window reference for offline comparisons. In
// adaptive mode the caller must check GraphReadBudget before each extra read.
export function graphCallerPages(result:unknown, snapshot:string, requestedSymbol?:unknown, originPath?:string,
    question = '', platform?:unknown, mode:'fixed'|'adaptive'|'enumerate'='fixed', onOverflow?:()=>void,
    context?:MethodContext) {
  const graph = envelope(result);
  if (!graph || graph.snapshot!==snapshot || !Array.isArray(graph.navigation.locations)) return [];
  const imports = object(graph.navigation.import_navigation);
  const imported = Array.isArray(imports?.locations) ? imports.locations : [];
  const receivers = object(graph.navigation.receiver_navigation);
  const receiverRows = receivers && typeof originPath==='string' && receivers.target_path===originPath &&
    receivers.target===requestedSymbol && typeof requestedSymbol==='string' && requestedSymbol.startsWith(snapshot+'.') &&
    requestedSymbol.length<=300 && [receivers.target_class,receivers.method].every(identifier) &&
    requestedSymbol.endsWith('.'+receivers.target_class+'.'+receivers.method) &&
    Array.isArray(receivers.locations) && receivers.locations.length<=6 ? receivers.locations : [];
  const edges = [...imported.map(value=>({value,receiver:false})),...receiverRows.map(value=>({value,receiver:true}))];
  const routes = new Map<Row,NonNullable<ReturnType<typeof packageWindows>>>();
  const inherited = new Map<Row,NonNullable<ReturnType<typeof inheritedWindows>>>();
  const compareExports = /星号(?:转)?导出|export\s*\*/.test(question.split('\n',1)[0]!);
  const checked = edges.flatMap(({value,receiver}) => {
    const row = object(value);
    if (!row || !validLocation(row) || (!receiver && (typeof imports?.target!=='string' || !imports.target.startsWith(snapshot+'.') ||
        imports.target!==requestedSymbol || imports.target.length>300)) ||
        !Number.isSafeInteger(row.call_line) || !Number.isSafeInteger(row.import_line) ||
        !Number.isSafeInteger(row.import_end_line) || Number(row.import_line)<1 ||
        Number(row.import_end_line)<Number(row.import_line) ||
        Number(row.import_end_line)-Number(row.import_line)>50 ||
        Number(row.import_end_line)>Number.MAX_SAFE_INTEGER-100 ||
        Number(row.call_line)<Number(row.start_line) ||
        Number(row.call_line)>Number(row.end_line)) return [];
    if (row.method!==undefined && !identifier(row.method)) return [];
    if (row.caller_kind!==undefined || row.owner_line!==undefined) {
      if (row.caller_kind!=='field_initializer' || receiver ||
          !['static_method','namespace_function','inherited_static'].includes(String(row.binding)) ||
          !identifier(row.struct_name??row.class_name) ||
          (row.struct_name!==undefined && (row.class_name!==undefined || !row.path.endsWith('.ets'))) ||
          row.namespace_name!==undefined || row.callback_line!==undefined || row.event!==undefined ||
          !Number.isSafeInteger(row.owner_line) || Number(row.owner_line)<1 ||
          Number(row.owner_line)>Number(row.start_line) || Number(row.end_line)-Number(row.start_line)>20) return [];
    }
    if ((row.derived_local!==undefined || row.derived_class!==undefined) && row.binding!=='inherited_static') return [];
    if (row.binding==='inherited_static') {
      if (receiver || platform!=='harmony') return [];
      const anchors=inheritedWindows(row,requestedSymbol,originPath);
      if (!anchors) return [];
      inherited.set(row,anchors);
    }
    if (row.package_route!==undefined) {
      if (platform!=='harmony') return [];
      const route = packageWindows(row,requestedSymbol,originPath,compareExports);
      const member = inherited.has(row) || row.binding==='static_method' || row.binding==='namespace_function';
      if (!route || !/\.(?:ets|ts)$/.test(row.path) ||
          (!receiver && row.binding!==undefined && !member) ||
          (receiver || member ? !identifier(row.method) : row.method!==undefined)) return [];
      routes.set(row,route);
    }
    if (row.import_kind!==undefined) {
      if (row.import_kind!=='default' || (!receiver && row.binding!=='static_method') ||
          !identifier(row.imported) || typeof row.target_path!=='string' ||
          !validLocation({path:row.target_path,start_line:row.export_line,end_line:row.export_end_line}) ||
          !/\.(?:ets|ts)$/.test(row.target_path) ||
          Number(row.export_end_line)-Number(row.export_line)>15 ||
          (row.hop===1 && (row.target_path!==originPath ||
            (receiver && row.imported!==receivers?.target_class)))) return [];
    }
    if (row.namespace_name!==undefined || row.namespace_line!==undefined) {
      if (!identifier(row.namespace_name) || !identifier(row.name) || row.class_name!==undefined || row.struct_name!==undefined ||
          !Number.isSafeInteger(row.namespace_line) || Number(row.namespace_line)<1 ||
          Number(row.namespace_line)>Number(row.start_line) || !/\.(?:ets|ts)$/.test(row.path)) return [];
    }
    if (row.binding==='namespace_function') {
      if (row.import_kind!==undefined || row.path===row.target_path ||
          !validLocation({path:row.target_path,start_line:row.target_namespace_line,end_line:row.target_function_line}) ||
          !/\.(?:ets|ts)$/.test(String(row.target_path))) return [];
    } else if (row.target_namespace_line!==undefined || row.target_function_line!==undefined) return [];
    if (row.binding==='static_method' || row.binding==='namespace_function') {
      if (receiver || ![row.name,row.local,row.imported,row.method].every(identifier) ||
          typeof row.path!=='string' || !/\.(?:ets|ts)$/.test(row.path) ||
          typeof row.target_path!=='string' || typeof requestedSymbol!=='string') return [];
      if (row.hop===1) {
        if (row.target_path!==originPath || !requestedSymbol.endsWith('.'+row.imported+'.'+row.method)) return [];
      } else if (row.hop!==2) return [];
    }
    if (receiver && row.binding==='factory_return') {
      const owner = row.struct_name ?? row.class_name;
      if ((row.hop!==1 && row.hop!==2) || (owner!==undefined && !identifier(owner)) ||
          (row.struct_name!==undefined && row.class_name!==undefined) ||
          ![row.local,row.imported,row.factory,row.method,row.name].every(identifier) ||
          !/\.(ets|ts)$/.test(row.path) || typeof row.target_path!=='string' ||
          !/\.(ets|ts)$/.test(row.target_path) || row.path===row.target_path ||
          !validLocation({path:row.target_path,start_line:row.factory_line,end_line:row.factory_end_line}) ||
          Number(row.factory_end_line)-Number(row.factory_line)>40 ||
          !validLocation({path:row.target_path,start_line:row.export_line,end_line:row.export_end_line}) ||
          Number(row.export_end_line)-Number(row.export_line)>15 ||
          Number(row.export_end_line)>Number(row.factory_line) ||
          !Number.isSafeInteger(row.receiver_line) || Number(row.receiver_line)<Number(row.start_line) ||
          Number(row.receiver_line)>Number(row.call_line) || Number(row.call_line)-Number(row.receiver_line)>15 ||
          row.optional_receiver!==undefined || row.receiver!==undefined || row.field_line!==undefined ||
          row.field_end_line!==undefined || row.assignment_lines!==undefined ||
          (row.hop===1 && (row.target_path!==originPath || row.imported!==receivers?.target_class ||
            row.method!==receivers?.method))) return [];
    } else if (receiver && ((row.hop!==1 && row.hop!==2) ||
        (row.optional_receiver!==undefined && row.optional_receiver!==true) ||
        (row.hop===1 && row.target_path!==undefined && row.target_path!==originPath) ||
        (row.struct_name!==undefined && row.class_name!==undefined) || !/\.(?:ets|ts)$/.test(row.path) ||
        ![row.receiver,row.local,row.name,row.struct_name??row.class_name].every(identifier) ||
        !Number.isSafeInteger(row.field_line) || Number(row.field_line)<1 ||
        !Number.isSafeInteger(row.field_end_line) || Number(row.field_end_line)<Number(row.field_line) ||
        Number(row.field_end_line)>Number.MAX_SAFE_INTEGER-100 || Number(row.field_end_line)-Number(row.field_line)>40 ||
        typeof row.binding!=='string' || !['constructor','declared_type','reassigned_type'].includes(row.binding) ||
        (row.binding==='reassigned_type' && (!Array.isArray(row.assignment_lines) ||
          !row.assignment_lines.length || row.assignment_lines.length>2 ||
          !row.assignment_lines.every(n=>Number.isSafeInteger(n) && n>0 && n<=Number.MAX_SAFE_INTEGER-100))))) return [];
    return [{row, supplement:true,method:false,receiver}];
  });
  // A second receiver edge must point to an accepted direct call in an
  // exported class. A callback registration cannot establish this link.
  const supplement = checked.filter(({row,receiver})=>{
    if (row.hop===1) return true;
    if (!receiver) {
      if (row.binding==='namespace_function') return checked.some(({row:parent,receiver:fromReceiver})=>
        !fromReceiver && parent.hop===1 && parent.path===row.target_path && parent.target_path===originPath &&
        parent.namespace_name===row.imported && parent.namespace_line===row.target_namespace_line &&
        parent.name===row.method && parent.start_line===row.target_function_line &&
        parent.event===undefined && parent.callback_line===undefined);
      if (row.package_route!==undefined && row.binding===undefined) {
        return checked.some(({row:parent,receiver:fromReceiver})=>!fromReceiver &&
          parent.hop===1 && parent.path===row.target_path && parent.name===row.imported &&
          parent.target_path===originPath && parent.class_name===undefined && parent.struct_name===undefined &&
          parent.event===undefined && parent.callback_line===undefined);
      }
      return row.binding!=='static_method' || checked.some(({row:parent,receiver:fromReceiver})=>
        !fromReceiver && parent.hop===1 && parent.path===row.target_path && parent.target_path===originPath &&
        parent.class_name===row.imported && parent.name===row.method && !parent.caller_kind &&
        parent.event===undefined && parent.callback_line===undefined);
    }
    return identifier(row.imported) && identifier(row.method) && row.target_path!==row.path &&
      checked.some(({row:parent,receiver:fromReceiver})=>fromReceiver &&
        parent.hop===1 && parent.path===row.target_path && parent.class_name===row.imported &&
        parent.name===row.method && parent.start_line===row.callee_line &&
        parent.event===undefined && parent.event_line===undefined && parent.callback_line===undefined);
  });
  const methods = object(graph.navigation.method_navigation);
  const methodRows = Array.isArray(methods?.locations) && methods.locations.length<=6 &&
    typeof methods.target==='string' && methods.target===requestedSymbol &&
    methods.target.startsWith(snapshot+'.') && methods.target.length<=300 ? methods.locations : [];
  const sites: Array<{row:Row; supplement:boolean; method:boolean; receiver:boolean}> = [];
  for (const entry of [...methodRows,...(context?.attached??[])]) {
    const row = object(entry);
    if (!row || typeof row.path!=='string' || !row.path.endsWith('.ets') ||
        ![row.struct_name,row.name,row.callee].every(v=>typeof v==='string' && /^[a-zA-Z_$][\w$]{0,79}$/.test(v)) ||
        !Number.isSafeInteger(row.callee_line) || Number(row.callee_line)<1 ||
        !Number.isSafeInteger(row.call_line) || Number(row.call_line)<Number(row.start_line) ||
        Number(row.call_line)>Number(row.end_line)) continue;
    if (row.hop===1) {
      if (row.path!==originPath || !String(requestedSymbol).endsWith('.'+row.struct_name+'.'+row.callee)) continue;
    } else if (row.hop!==2 || (!context && ![...supplement,...sites].some(({row:parent})=>
        parent.hop===1 && parent.path===row.path && parent.struct_name===row.struct_name &&
        parent.name===row.callee && parent.start_line===row.callee_line && parent.caller_kind===undefined &&
        parent.event===undefined && parent.event_line===undefined && parent.callback_line===undefined))) continue;
    sites.push({row,supplement:true,method:true,receiver:false});
  }
  const nativeRows = graph.navigation.locations.flatMap(value => {
    const row = object(value);
    if (!row || typeof row.qualified_name!=='string' ||
        !row.qualified_name.startsWith(snapshot+'.')) return [];
    return [row];
  });
  const nativeBinding = (row:Row)=>typeof row.binding==='string' &&
    /^(?:swift_|objc_|java_|kotlin_direct)/.test(row.binding);
  const nativeParents = new Set(nativeRows.filter(row=>nativeBinding(row) && row.hop===1 &&
    typeof requestedSymbol==='string' && row.callee===requestedSymbol)
    .map(row=>row.qualified_name));
  const native = nativeRows.flatMap(row=>{
    const matchesTarget = !nativeBinding(row) || typeof requestedSymbol!=='string' ||
      (row.hop===1 && row.callee===requestedSymbol) ||
      (row.hop===2 && typeof row.callee==='string' && nativeParents.has(row.callee));
    return matchesTarget ? [{row,supplement:false,method:false,receiver:false}] : [];
  });
  const firstHop = [...supplement,...sites].filter(({row})=>row.hop===1);
  const supplementRows = supplement.filter(entry=>entry.receiver).map(entry=>entry.row);
  const seen = new Map<string,Row>();
  // Use only whole identifiers from the question to rank validated callers.
  // An input value or log line cannot introduce a new path or expand the cap.
  const words = new Set(question.split('\n',1)[0]!.slice(0,2000)
    .replace(/"[^"]*"|'[^']*'|“[^”]*”/g,' ').match(/[a-zA-Z_$][\w$]*/g));
  const rank = ({row}: {row:Row}) => {
    if (row.hop!==1 || typeof row.path!=='string') return 0;
    const file = row.path.split('/').at(-1)!.replace(/\.[^.]*$/,'');
    const owner = row.struct_name ?? row.class_name ?? row.namespace_name;
    const named = (name:unknown) => typeof name==='string' && name.length>=3 && words.has(name);
    return (named(file) || named(owner) ? 2 : 0) + Number(named(row.name));
  };
  let ordered = [...supplement,...sites,...native];
  if (words.size) ordered.sort((a,b)=>rank(b)-rank(a));
  const adaptive = mode!=='fixed' && platform==='harmony' && ordered.length<=6+(context?.attached.length??0);
  // The same function can be imported by relative path from its own
  // package and by package name from the pages that use it.
  const directFunctions = new Set<Row>(checked.filter(({row,receiver})=>
    !receiver && row.hop===1 && row.package_route===undefined && row.binding===undefined &&
    row.resolution===undefined && row.import_kind===undefined && row.method===undefined &&
    [row.local,row.name,row.imported].every(identifier) && row.imported!=='default' &&
    typeof row.path==='string' && /\.(?:ets|ts)$/.test(row.path) && row.path!==originPath &&
    typeof originPath==='string' && row.target_path===originPath &&
    typeof requestedSymbol==='string' && requestedSymbol.endsWith('.'+row.imported)
  ).map(({row})=>row));
  const paged = !!graph.navigation.caller_page || !!context;
  const compact = adaptive && mode==='enumerate' && requestsCallerList(question) &&
    (paged || ordered.some(({row})=>inherited.has(row) || row.binding==='namespace_function' || row.callback_property!==undefined) ||
    (firstHop.length>=4 && ordered.every(({row,method})=>
      row.hop===1 && (routes.has(row) || directFunctions.has(row)) || method && row.hop===2)));
  const preferred = adaptive && preferredCallerForComparison(question);
  if (preferred && !asksForMultipleCallers(question) && ordered.every(({row})=>row.hop===1 && routes.has(row))) {
    const exact = ordered.filter(({row})=>row.path===preferred.path);
    if (exact.length) ordered = exact;
  }
  const top = ordered[0] ? rank(ordered[0]) : 0;
  // For an explicitly named entry, avoid reading unrelated sibling pages.
  // Never remove an intermediate hop or pick a winner among multiple files.
  if (adaptive && top>=2 && ordered.every(({row,method})=>row.hop===1 && routes.has(row) ||
        method && row.hop===2 && !words.has(String(row.name))) &&
      ordered.filter(candidate=>rank(candidate)>=2).every(({row})=>row.path===ordered[0]!.row.path) &&
      !asksForMultipleCallers(question)) {
    const matches = ordered.filter(candidate=>rank(candidate)===top);
    // Keep the matching callers' component bridges for a file-only query.
    ordered = ordered.filter(candidate=>matches.includes(candidate) || (top===2 && candidate.method &&
      matches.some(({row})=>row.path===candidate.row.path && row.struct_name===candidate.row.struct_name &&
        row.start_line===candidate.row.callee_line && row.name===candidate.row.callee)));
  }
  const expandable = new Set<object>();
  const candidates = ordered.flatMap(({row,supplement,method,receiver})=> {
    if (!validLocation(row)) return [];
    const kotlin = row.binding==='kotlin_direct';
    if (kotlin && (!/\.kts?$/.test(row.path) || row.call_line===undefined ||
        (row.import_line!==undefined && (!Number.isSafeInteger(row.import_line) ||
          Number(row.import_line)<1 || Number(row.import_line)>Number(row.call_line))) ||
        (row.import_end_line!==undefined && (!Number.isSafeInteger(row.import_end_line) ||
          row.import_line===undefined || Number(row.import_end_line)<Number(row.import_line) ||
          Number(row.import_end_line)>Number(row.call_line) ||
          Number(row.import_end_line)-Number(row.import_line)>50)))) return [];
    // Direct rows sort before component sites. Admit a bridge only after
    // the matching parent has passed all binding and callback checks.
    if (context && method && !context.parents.has(methodKey(row.path,row.struct_name,row.callee,row.callee_line))) return [];
    const hasCall = row.call_line !== undefined;
    if (hasCall && (!Number.isSafeInteger(row.call_line) ||
        Number(row.call_line)<Number(row.start_line) || Number(row.call_line)>Number(row.end_line))) return [];
    const start = Number(hasCall ? row.call_line : row.start_line);
    const route = routes.get(row);
    const star = route && object(row.package_route)?.reexport_kind==='star';
    // Many entries often share a package and a factory but live in
    // different files. Preserve receiver, callback and guard anchors, and
    // spend fewer characters on unrelated lines after the call.
    const short = compact && (row.hop===1 || !!context);
    const startLine = short ? Math.max(1,Math.min(start-8,
      receiver && row.binding==='factory_return' ? Number(row.receiver_line) : start,
      start-Number(row.start_line)<=20 ? Number(row.start_line) : start)) : Math.max(1,start-20);
    const endLine = Math.min(Number(row.end_line)+10,start+(short ? 8 : 60));
    const preceding=argumentContext(row);
    // Prefer a continuous method for small traces. A statement list cannot
    // prove absence of a rewrite. Keep a real read and continuation target.
    const fullBody=adaptive && !paged && !graph.navigation.method_page && ordered.length<=2 &&
      preceding && (preceding.spans.length>0 || row.argument_context_incomplete===true) &&
      row.argument_body_fits===true && identifier(row.struct_name) &&
      !receiver && !row.event && !row.callback_line && row.caller_kind===undefined &&
      Number(row.end_line)-Number(row.start_line)<400;
    const spans = [fullBody ? {start:Number(row.start_line),end:Number(row.end_line),hit:Number(row.end_line)}
      : {start:startLine,end:endLine,hit:start}];
    if (!fullBody && hasCall && Number(row.start_line)<startLine && (!supplement ||
        (receiver && row.hop===1 && supplementRows.some(child=>child.hop===2 &&
          child.target_path===row.path && child.callee_line===row.start_line)))) {
      const line = Number(row.start_line);
      spans.push({start:Math.max(1,line-2),end:line+5,hit:line});
    }
    const importLine = Number(row.import_line);
    if (kotlin && row.import_line!==undefined) {
      const last = Number(row.import_end_line ?? row.import_line);
      if (!spans.some(span=>span.start<=importLine && last<=span.end)) {
        spans.push({start:Math.max(1,importLine-2),end:last+4,hit:importLine});
      }
    }
    const eventLine = Number(row.event_line);
    const event = hasCall && (row.event !== undefined || row.event_line !== undefined);
    if (event) {
      if (!Number.isSafeInteger(row.event_line) || eventLine<Number(row.start_line) ||
          eventLine>start || !row.path.endsWith('.ets') || typeof row.event!=='string' ||
          !/^on(?:Click|Change|Touch|Appear|DisAppear|Submit|PageBegin|PageEnd|BackPressed)$/.test(row.event)) return [];
      // For a bounded callback with a guard, read the intervening statements
      // too. The call stays the continuation target if the reader paginates.
      const contiguous = start-eventLine<=160 && Array.isArray(row.guard_spans) &&
        row.guard_spans.length<=3 && row.guard_spans.some(value=>{
          const guard = object(value);
          return guard && Number.isSafeInteger(guard.start_line) && Number.isSafeInteger(guard.end_line) &&
            eventLine<=Number(guard.start_line) && Number(guard.start_line)<=Number(guard.end_line) &&
            Number(guard.end_line)<=start && Number(guard.end_line)-Number(guard.start_line)<=40;
        });
      if (eventLine<startLine && contiguous) {
        spans[0] = {start:Math.max(1,eventLine-4),end:Math.min(endLine,start+8),hit:start};
      } else if (eventLine<startLine) {
        spans.push({start:Math.max(1,eventLine-4),end:eventLine+8,hit:eventLine});
      }
    }
    const builderEvent = row.builder!==undefined || row.builder_line!==undefined;
    if (builderEvent) {
      const line=Number(row.builder_line);
      if (!event || !method || (row.builder!=='ForEach' && row.builder!=='LazyForEach') ||
          !Number.isSafeInteger(row.builder_line) || line<Number(row.start_line) || line>eventLine) return [];
      if (!spans.some(s=>s.start<=line && line<=s.end)) {
        spans.push({start:Math.max(1,line-2),end:line+5,hit:line});
      }
    }
    const callback = row.callback_line !== undefined;
    const outer = row.outer_callback_lines;
    const outerOption = row.option_callback_line!==undefined;
    const option = outerOption || row.callback_property!==undefined || row.property_line!==undefined || row.registration_line!==undefined;
    const parentOption = row.parent_property!==undefined || row.parent_property_line!==undefined;
    // A callback stored in an option array has a declaration but no observed
    // registration. Do not synthesize a call from the field initializer.
    const stored = row.callback_kind==='field_options' && (method || (supplement && !receiver &&
      row.hop===1 && row.binding==='static_method' && identifier(row.struct_name) &&
      row.class_name===undefined && row.namespace_name===undefined && row.path.endsWith('.ets')));
    const item = row.option_item_line!==undefined;
    const registration = stored ? row.start_line : row.registration_line;
    const outerStarts = row.outer_registration_lines;
    const componentOption = (stored || (method && row.callback_kind==='options')) && option && !outerOption;
    if (row.callback_kind==='field_options' && (!stored || !item || !componentOption ||
        row.registration_line!==undefined || outer!==undefined || row.callable_kind!==undefined ||
        row.caller_kind!==undefined)) return [];
    if (item && (!componentOption || !parentOption || !Number.isSafeInteger(row.option_item_line) ||
        Number(row.option_item_line)<Number(row.parent_property_line) ||
        Number(row.option_item_line)>Number(row.property_line))) return [];
    const continuation = method && (row.callback_kind==='then' || row.callback_kind==='setTimeout' ||
      row.callback_kind==='on' || row.callback_kind==='hasDefaultNet' || row.callback_kind==='animateTo' ||
      row.callback_kind==='authorizeNotification' ||
      row.callback_kind==='catch' || row.callback_kind==='throttle' || row.callback_kind==='setInterval');
    const layered = outerStarts!==undefined;
    if (layered) {
      const promise = method && (row.callback_kind==='then' || row.callback_kind==='catch');
      if ((!componentOption && !promise) || !Array.isArray(outer) || !Array.isArray(outerStarts) ||
          outerStarts.length!==outer.length || (promise && outer.length!==1) ||
          !outerStarts.every((line,i)=>Number.isSafeInteger(line) && line>=Number(row.start_line) &&
            line<=outer[i] && (!i || line>outer[i-1]))) return [];
    }
    if (method && ((option && !componentOption) || (row.callback_kind!==undefined && !callback) ||
        (componentOption && outer!==undefined && !layered))) return [];
    if (parentOption && (!componentOption || !identifier(row.parent_property) ||
        !Number.isSafeInteger(row.parent_property_line) ||
        Number(row.parent_property_line)<Number(registration) ||
        Number(row.parent_property_line)>Number(row.property_line))) return [];
    if (continuation || row.callback_registration_line!==undefined) {
      if (!continuation || option || !callback || !Number.isSafeInteger(row.callback_registration_line) ||
          Number(row.callback_registration_line)<Number(row.start_line) ||
          Number(row.callback_registration_line)>Number(row.callback_line) ||
          (outer!==undefined && ((!layered && row.callback_kind!=='setTimeout' && row.callback_kind!=='throttle') || !Array.isArray(outer) ||
            outer.length!==1 || Number(outer[0])>=Number(row.callback_registration_line)))) return [];
    }
    if (option && (!callback || !identifier(row.callback_property) ||
        !Number.isSafeInteger(registration) || !Number.isSafeInteger(row.property_line) ||
        Number(registration)<Number(row.start_line) ||
        Number(registration)>Number(row.property_line) ||
        Number(row.property_line)>Number(row.callback_line) ||
        (outerOption ? !Array.isArray(outer) || row.option_callback_line!==outer[0] ||
          Number(row.property_line)>Number(row.option_callback_line) :
          Array.isArray(outer) && (layered ? Number(outer.at(-1))>=Number(registration) :
            Number(outer.at(-1))>Number(registration))))) return [];
    if (outer!==undefined && (!callback || !Array.isArray(outer) || !outer.length || outer.length>2 ||
        !outer.every((n,i)=>Number.isSafeInteger(n) && n>=Number(row.start_line) &&
          n<Number(row.callback_line) && (!i || n>outer[i-1])))) return [];
    if (callback) {
      const line = Number(row.callback_line);
      const itemBuilder = method && (row.callback_kind==='ForEach' || row.callback_kind==='LazyForEach') &&
        outer===undefined;
      if (event || !hasCall || (!receiver && !itemBuilder && !componentOption && !continuation && !inherited.has(row) && row.binding!=='static_method' &&
          row.binding!=='namespace_function') || !Number.isSafeInteger(row.callback_line) ||
          line<Number(row.start_line) || line>start) return [];
      for (const anchor of [line,...(option ? [Number(row.property_line),Number(registration)] : []),
          ...(item ? [Number(row.option_item_line)] : []),
          ...(Array.isArray(outerStarts) ? outerStarts : []),
          ...(parentOption ? [Number(row.parent_property_line)] : []),
          ...(continuation ? [Number(row.callback_registration_line)] : []),
          ...(Array.isArray(outer) ? [...outer].reverse() : [])]) {
        if (context && (stored || layered || (continuation &&
            (row.callback_kind==='on' || row.callback_kind==='hasDefaultNet'))) &&
            start-anchor<=48) {
          spans[0]!.start=Math.min(spans[0]!.start,Math.max(1,anchor-2));
        } else if (!spans.some(s=>s.start<=anchor && anchor<=s.end)) {
          spans.push({start:Math.max(1,anchor-4),end:anchor+8,hit:anchor});
        }
      }
    }
    if (supplement && (row.namespace_name!==undefined || option)) {
      for (const line of [Number(row.start_line),Number(row.namespace_line)]) {
        if (line && !spans.some(s=>s.start<=line && line<=s.end)) {
          spans.push({start:Math.max(1,line-1),end:line+3,hit:line});
        }
      }
    }
    if (row.caller_kind==='field_initializer') {
      const owner=Number(row.owner_line);
      spans[0]!.start=Math.min(spans[0]!.start,Number(row.start_line));
      spans[0]!.end=Math.max(spans[0]!.end,Number(row.end_line));
      if (owner<spans[0]!.start) spans.push({start:owner,end:owner+2,hit:owner});
    }
    if (!fullBody && route && importLine<startLine && start-importLine<=32) {
      spans[0]!.start = importLine;
    }
    if (supplement && !method && (importLine<spans[0]!.start || Number(row.import_end_line)>endLine)) {
      spans.push({start:Math.max(1,importLine-2),end:Number(row.import_end_line)+(compact ? 2 : receiver ? 12 : 4),hit:importLine});
    }
    const factory = receiver && row.binding==='factory_return';
    if (receiver && !factory) {
      const first = Number(row.field_line);
      const last = Number(row.field_end_line);
      const nearby = spans.find(span=>span.hit===importLine && first>=importLine && last-importLine<=32);
      if (nearby) nearby.end = Math.max(nearby.end,last+4);
      if (!spans.some(s=>s.start<=first && last<=s.end)) {
        spans.push({start:Math.max(1,first-2),end:last+5,hit:last});
      }
      if (row.binding==='reassigned_type' && Array.isArray(row.assignment_lines)) {
        for (const line of row.assignment_lines) {
          if (spans.some(s=>s.start<=line && line<=s.end)) continue;
          // Keep nearby assignments with their field, leaving room for the next caller.
          const adjacent = spans.find(s=>s.start<=first && last<=s.end && line>s.end &&
            line-s.end<=5 && line-s.start<=40);
          if (adjacent) adjacent.end = line+3;
          else spans.push({start:Math.max(1,line-3),end:line+3,hit:line});
        }
      }
    }
    // A long method may separate its signature from both the incoming and
    // outgoing call. Keep the parameter binding available for source review.
    if (method && row.hop===2 && !context && Number(row.callee_line)<=Number.MAX_SAFE_INTEGER-100 &&
        !firstHop.some(({row:parent})=>
          parent.path===row.path && parent.start_line===row.callee_line &&
          Number(parent.call_line)-Number(row.callee_line)<=20) &&
        !spans.some(s=>s.start<=Number(row.callee_line) && Number(row.callee_line)<=s.end)) {
      const line = Number(row.callee_line);
      spans.push({start:Math.max(1,line-2),end:line+5,hit:line});
    }
    if (context && row.hop===1 && supplement && identifier(row.struct_name) &&
        identifier(row.name) && row.caller_kind===undefined && !event && !callback &&
        row.class_name===undefined && row.namespace_name===undefined &&
        (receiver || (row.target_path===originPath && (row.binding==='static_method' ||
          (row.binding===undefined && identifier(row.imported) && identifier(row.local) &&
            String(requestedSymbol).endsWith('.'+row.imported)))))) {
      context.parents.add(methodKey(row.path,row.struct_name,row.name,row.start_line));
      const line=Number(row.start_line);
      if (!spans.some(s=>s.start<=line && line<=s.end)) {
        spans.push({start:Math.max(1,line-2),end:line+5,hit:line});
      }
    }
    const guardStart = spans.length;
    const boundary = event ? eventLine : Number(row.start_line);
    if (hasCall && (event || typeof row.struct_name==='string') && Array.isArray(row.guard_spans) && row.guard_spans.length<=3) {
      for (const value of row.guard_spans) {
        const guard = object(value);
        if (!guard || !Number.isSafeInteger(guard.start_line) || !Number.isSafeInteger(guard.end_line)) continue;
        const first = Number(guard.start_line);
        const last = Number(guard.end_line);
        if (first<boundary || last<first || last>start || last-first>40 ||
            spans.some(span=>span.start<=first && last<=span.end)) continue;
        if (adaptive && route && !event && start-first<=36) {
          spans[0]!.start = Math.min(spans[0]!.start,Math.max(1,first-2));
          continue;
        }
        const previous = spans.at(-1);
        if (route && spans.length>guardStart && previous && first>=previous.start && last-previous.start<=48) {
          previous.end = Math.max(previous.end,last+2);
          previous.hit = Math.max(previous.hit,last);
        } else spans.push({start:Math.max(1,first-2),end:last+2,hit:last});
      }
    }
    if (preceding && !spans.some(s=>s.start<=Number(row.start_line) && Number(row.start_line)<=s.end)) {
      const line=Number(row.start_line);
      spans.push({start:line,end:line+1,hit:line});
    }
    for (const {start_line:start,end_line:end} of preceding?.spans??[]) {
      if (!spans.some(s=>s.start<=start && end<=s.end)) spans.push({start,end,hit:end});
    }
    const defaultImport = supplement && !method && row.import_kind==='default';
    type Window = typeof spans[number] & {path:string; requiredEnd?:number};
    const windows:Window[] = spans.map(span=>({...span,path:row.path}));
    if (inherited.has(row)) windows.push(...inherited.get(row)!);
    if (supplement && row.binding==='namespace_function') {
      const first = Number(row.target_namespace_line), last = Number(row.target_function_line);
      const path = String(row.target_path);
      if (last-first<=30) windows.push({path,start:first,end:last+3,hit:first,requiredEnd:last});
      else for (const line of [first,last]) windows.push({path,start:line,end:line+3,hit:line});
    }
    if (route) windows.splice(guardStart,0,...route.map(span=>({
      requiredEnd:span.end,...span,
      // Include the opening object when verifying a top-level mapping at
      // the start of a manifest. Keep the original mandatory anchor.
      ...(mode==='enumerate' && span.path.endsWith('oh-package.json5') && span.start===2 ? {start:1} : {}),
    })));
    // Include the class export with a nearby factory. When they are far
    // apart, verify both ranges independently, even for a named import.
    const mergeExport = factory && Number(row.factory_end_line)-Number(row.export_line)<=40;
    if (factory) {
      const first = Number(mergeExport ? row.export_line : row.factory_line);
      const last = Number(row.factory_end_line);
      windows.push({path:String(row.target_path),start:first,end:last,hit:first,requiredEnd:last});
    }
    if ((defaultImport || factory) && !mergeExport) {
      const line = Number(row.export_line);
      windows.push({path:String(row.target_path),start:Math.max(1,line-2),
        end:Number(row.export_end_line)+3,hit:line,requiredEnd:Number(row.export_end_line)});
    }
    context?.accepted.add(row);
    return windows.flatMap(span => {
      const key = JSON.stringify([span.path,span.start,span.end]);
      const page = {relative_path:span.path,start_line:span.start,
        end_line:span.end,max_chars:PAGE_CHARS,hitLine:span.hit,
        ...(preceding ? {argumentContext:true,partialArgumentContext:preceding.partial} : {}),
        ...(inherited.has(row) ? {inheritedStatic:true} : {}),
        ...(route ? {packageImport:true} : {}),
        ...(route && object(row.package_route)?.subpath ? {packageSubpath:true} : {}),
        ...(star ? {starImport:true,partialStar:Number(object(row.package_route)?.unresolved_stars)>0} : {}),
        ...(defaultImport ? {defaultImport:true} : {}),
        ...(span.requiredEnd ? {exportEndLine:span.requiredEnd} : {}),
        ...(event ? {eventCallback:true} : {}),
        ...(callback ? {arrowCallback:true} : {}),
        ...(stored ? {storedCallback:true} : {}),
        ...(option && !stored ? {optionCallback:true} : {}),
        ...(row.caller_kind==='field_initializer' ? {fieldInitializer:true} : {}),
        ...(row.binding==='namespace_function' || row.namespace_name!==undefined ? {namespaceFunction:true} : {}),
        ...(typeof row.binding==='string' && /^(?:swift_|objc_|java_)/.test(row.binding)
          ? {nativeCallCandidate:true} : {}),
        ...(row.dispatch==='virtual_candidate' ? {virtualDispatchCandidate:true} : {}),
        ...(row.supertype_resolution==='unknown' ? {unknownSupertype:true} : {}),
        ...(outer || builderEvent ? {nestedCallback:true} : {}),
        ...(receiver && row.hop===2 ? {secondReceiverHop:true} : {}),
        ...(receiver && row.optional_receiver===true ? {optionalReceiver:true} : {}),
        ...(receiver ? {receiverBinding:String(row.binding)} : {}),
        ...(supplement && !method && row.resolution==='js_to_ts_candidate' ? {jsToTs:true} : {})};
      const existing = seen.get(key);
      if (existing) {
        mergeHints(existing,page);
        return [];
      }
      seen.set(key,page);
      if (adaptive && ((compact && paged) || (supplement &&
          (route || defaultImport || receiver || method || inherited.has(row) || row.binding==='static_method' || row.binding==='namespace_function' ||
           (compact && directFunctions.has(row)))))) {
        expandable.add(page);
      }
      return [page];
    });
  });
  // A requested span may be truncated by the reader. Prefer uncovered lines
  // but keep overlapping hints when there is room. Only reads prove delivery.
  const selected: typeof candidates = [];
  const overlap: typeof candidates = [];
  for (const page of candidates) {
    if (compact && mergeAdjacent(selected,page,context?.multiPage)) continue;
    const covered = selected.some(other => other.relative_path===page.relative_path &&
      other.start_line<=page.hitLine && Math.max(page.exportEndLine??0,page.hitLine)<=other.end_line);
    if (selected.length>=BASE_GRAPH_PAGES && !expandable.has(page)) {
      if (!covered) onOverflow?.();
      continue;
    }
    // An exact fit is valid. Only signal a gap for an uncovered span.
    if (selected.length>=(compact ? MAX_CALLER_READS : MAX_GRAPH_PAGES)) {
      if (!covered) { onOverflow?.(); break; }
      continue;
    }
    (covered ? overlap : selected).push(page);
  }
  if (compact) return selected;
  return selected.length>=BASE_GRAPH_PAGES ? selected : [...selected,...overlap].slice(0,BASE_GRAPH_PAGES);
}

type LineRange={start_line:number;end_line:number};
type CallerWindow=ReturnType<typeof graphCallerPages>[number] & {additional_ranges?:LineRange[]};

// When the normal plan runs out of reads, keep the already validated bindings
// and replace large stretches of unrelated context with distinct source slices.
function groupCallerReads(rows:Row[], windows:CallerWindow[]) {
  const files=new Map<string,LineRange[]>();
  for (const row of rows) {
    if (!validLocation(row) || (row.hop===1 && row.binding!=='static_method') ||
        row.caller_kind!==undefined || row.import_kind!==undefined) return;
    const spans=files.get(row.path)??[];
    files.set(row.path,spans);
    const anchor=(value:unknown,before=1,after=1)=>{
      if (!Number.isSafeInteger(value)) return;
      const line=Number(value);
      if (line<Number(row.start_line) || line>Number(row.end_line)) return;
      spans.push({start_line:Math.max(1,line-before),end_line:line+after});
    };
    anchor(row.start_line,0,1);
    anchor(row.call_line,2,4);
    spans.push(...argumentContext(row)?.spans??[]);
    if (row.import_line!==undefined && row.qualified_name===undefined) {
      spans.push({start_line:Number(row.import_line),end_line:Number(row.import_end_line)});
    }
    for (const key of ['event_line','builder_line','callback_line','callback_registration_line',
      'registration_line','option_item_line','parent_property_line','property_line','option_callback_line']) {
      anchor(row[key]);
    }
    for (const list of [row.outer_callback_lines,row.outer_registration_lines]) {
      if (Array.isArray(list)) for (const line of list) anchor(line);
    }
    // Never remove intervening statements between a guard and its call.
    if (row.guard_spans!==undefined) {
      if (!Array.isArray(row.guard_spans) || row.guard_spans.length>3) return;
      for (const value of row.guard_spans) {
        const guard=object(value);
        if (!guard || !Number.isSafeInteger(guard.start_line) || !Number.isSafeInteger(guard.end_line) ||
            Number(guard.start_line)<Number(row.event_line??row.start_line) ||
            Number(guard.end_line)<Number(guard.start_line) || Number(guard.end_line)>Number(row.call_line)) return;
        const first=Number(row.event_line??guard.start_line);
        if (Number(row.call_line)-first>40) return;
        spans.push({start_line:first,end_line:Number(row.call_line)});
      }
    }
  }
  const grouped:CallerWindow[]=[];
  for (const page of windows) {
    if (files.has(page.relative_path)) {
      if (page.exportEndLine!==undefined) return;
      continue;
    }
    if (!mergeAdjacent(grouped,page,true)) grouped.push({...page});
  }
  for (const [path,spans] of files) {
    const hints=windows.filter(page=>page.relative_path===path);
    if (!hints.length) return;
    const template={...hints[0]!};
    for (const hint of hints.slice(1)) mergeHints(template,hint);
    const ranges:LineRange[]=[];
    for (const span of spans.sort((a,b)=>a.start_line-b.start_line)) {
      const last=ranges.at(-1);
      if (last && span.start_line<=last.end_line+4 && span.end_line-last.start_line<42) {
        last.end_line=Math.max(last.end_line,span.end_line);
      }
      else if (last && span.start_line<=last.end_line) return;
      else ranges.push(span);
    }
    while (ranges.length) {
      const first=ranges.shift()!;
      let lines=first.end_line-first.start_line+1;
      const extra:LineRange[]=[];
      while (ranges.length && extra.length<5) {
        const next=ranges[0]!;
        lines+=next.end_line-next.start_line+1;
        if (lines>54) break;
        extra.push(ranges.shift()!);
      }
      grouped.push({...template,...first,hitLine:first.end_line,
        ...(extra.length?{additional_ranges:extra}:{})});
    }
  }
  return grouped;
}

/** Accumulate only validated source windows across pages. The whole trace
 * shares one read budget. No raw graph rows enter the evidence registry. */
export class CallerReadPlan {
  readonly windows: CallerWindow[] = [];
  private readonly accepted:Row[]=[];
  private readonly ordinary:CallerWindow[]=[];
  private grouped=false;
  readonly budget = new GraphReadBudget(true);
  private readonly cursors = new Set<string>();
  get continued() { return this.cursors.size>0; }
  private page = 0;
  private section?: string;
  private readonly parents = new Set<string>();
  private readonly attachedParents = new Set<string>();
  private readonly callerFiles = new Set<string>();
  private readonly upstreamFiles = new Set<string>();
  private readonly callSites = new Set<string>();
  private readonly declarations = new Map<string,{path:string; line:number}>();
  omittedDeclarations = false;
  private layout?: {direct:number; total:number; size:number; group:string};
  get hasDirectContinuation() { return !!this.layout && this.page*this.layout.size<this.layout.direct; }
  get upstream() { return this.section==='method_page'; }
  incomplete = false;
  pending?: string;

  constructor(private readonly snapshot:string, private readonly symbol:string,
    private readonly origin:string, private readonly question:string) {}

  append(result:unknown, cursor?:unknown) {
    const graph = envelope(result);
    const nav = graph?.navigation;
    const methodPage = nav?.method_page!==undefined;
    const meta = object(methodPage ? nav?.method_page : nav?.caller_page);
    const groups = ['receiver_navigation','import_navigation','method_navigation']
      .filter(key=>nav?.[key]!==undefined);
    const group = groups[0] ?? 'local';
    const detail = object(nav?.[group]);
    const rows = group==='local' ? [] : detail?.locations;
    const invalid = () => {
      this.pending = undefined;
      this.incomplete = true;
      return undefined;
    };
    if (!graph || !nav || graph.snapshot!==this.snapshot || !requestsCallerList(this.question) ||
        (this.page>0 && (!this.pending || cursor!==this.pending || !meta)) ||
        (!this.page && cursor!==undefined)) return invalid();
    const scan=object(nav.scan);
    this.incomplete ||= graphHasUnresolvedComponents(result) || Number(scan?.parse_errors)>0 || Number(scan?.recovered_files)>0 ||
      (!methodPage && scan?.method_bridge_limited===true) || (!meta && scan?.limited===true);
    const multiPage=meta?.direct_count!==undefined || meta?.total_count!==undefined || meta?.page_size!==undefined;
    if (!methodPage && multiPage) return invalid();
    if (!multiPage && [nav,...groups.map(key=>object(nav[key]))].some(part=>
      Array.isArray(part?.locations) && part.locations.some(r=>object(r)?.component_site!==undefined))) return invalid();
    const attached:Row[]=[];
    const context:MethodContext|undefined = methodPage ? {parents:this.parents,accepted:new Set(),multiPage,attached} : undefined;
    let expected=0;
    if (methodPage || nav.caller_page!==undefined) {
      if (!meta || meta.number!==this.page+1 || meta.direct_only!==(!methodPage) || this.page>=4 ||
          typeof meta.scan_incomplete!=='boolean' || nav.function!==this.symbol ||
          !this.symbol.startsWith(this.snapshot+'.') || !Array.isArray(nav.locations) ||
          (this.page>0 && this.upstream!==methodPage) ||
          (typeof meta.next_cursor==='string' && this.cursors.has(meta.next_cursor)) ||
          (group!=='local' && detail?.target!==this.symbol) || !Array.isArray(rows)) return invalid();
      if (methodPage) {
        const methods=object(nav.method_navigation);
        const sites=methods?.locations??[];
        if (nav.caller_page!==undefined || nav.callee_page!==undefined ||
            (nav.callees!==undefined && (!Array.isArray(nav.callees) || nav.callees.length)) ||
            scan?.method_bridge_limited!==true || scan.limited!==true ||
            !Array.isArray(sites) || (nav.method_navigation!==undefined &&
              (methods?.target!==this.symbol || !Array.isArray(methods.locations) || !sites.length)) ||
            (nav.import_navigation!==undefined && nav.receiver_navigation!==undefined) ||
            (this.page>0 && multiPage!==!!this.layout)) return invalid();
        const external=group==='method_navigation' ? [] : rows;
        const direct=[...external,...nav.locations];
        expected=direct.length+sites.length;
        if (expected>6 || !expected) return invalid();
        if (multiPage) {
          // Bind each page to one layout. Only the boundary page may mix
          // direct parents and component sites. A late page cannot add parents.
          const {direct_count:count,total_count:total,page_size:size}=meta;
          if (typeof count!=='number' || typeof total!=='number' || typeof size!=='number' ||
              ![count,total,size].every(Number.isSafeInteger)) return invalid();
          const offset=this.page*size;
          if (size<1 || size>6 || count<=size || count>=total || total>4*size ||
              expected!==Math.min(size,total-offset) ||
              direct.length!==Math.max(0,Math.min(size,count-offset)) ||
              (meta.next_cursor!==undefined)!==(total>offset+expected) ||
              (this.layout && (this.layout.direct!==count || this.layout.total!==total ||
                this.layout.size!==size)) || !requestsUpstream(this.question)) return invalid();
          this.layout??={direct:count,total,size,group:''};
          if (external.length) {
            if (this.layout.group && this.layout.group!==group) return invalid();
            this.layout.group=group;
          }
          for(const value of direct) {
            const row=object(value);
            if (!row || row.hop!==1 || !validLocation(row) || !Number.isSafeInteger(row.call_line) ||
                !Number.isSafeInteger(row.call_byte_column) || Number(row.call_byte_column)<1) return invalid();
            const key=JSON.stringify([row.path,row.call_line,row.call_byte_column]);
            if (this.callSites.has(key)) return invalid();
            this.callSites.add(key);
            if (row.component_site!==undefined) {
              const site=componentSite(row);
              const parent=methodKey(row.path,row.struct_name,row.name,row.start_line);
              if (!site || total!==4*size || !external.includes(value) ||
                  this.attachedParents.has(parent)) return invalid();
              this.attachedParents.add(parent);
              attached.push(site);
            }
          }
        } else if (this.page===0 ? (!external.some(r=>object(r)?.hop===1) ||
            external.some(r=>object(r)?.hop!==1 && object(r)?.hop!==2) || meta.next_cursor===undefined)
          : (groups.length!==1 || group!=='method_navigation' || !sites.length || nav.locations.length)) return invalid();
        expected+=attached.length;
        for (const value of [...sites,...attached]) {
          const row=object(value);
          if (!row || row.hop!==2 || !validLocation(row) || !Number.isSafeInteger(row.call_byte_column) ||
              Number(row.call_byte_column)<1 || row.caller_kind!==undefined ||
              row.component_site!==undefined || (!attached.includes(row) &&
                this.attachedParents.has(methodKey(row.path,row.struct_name,row.callee,row.callee_line))) ||
              row.target_path!==undefined || row.binding!==undefined || row.import_line!==undefined ||
              row.namespace_name!==undefined || row.class_name!==undefined) return invalid();
          const key=JSON.stringify([row.path,row.call_line,row.call_byte_column]);
          if (this.callSites.has(key)) return invalid();
          this.callSites.add(key);
        }
        this.section='method_page';
      } else {
        if (groups.length>1 || (this.section && this.section!==group) ||
            (!rows.length && !nav.locations.length) || rows.length+nav.locations.length>6 ||
            rows.some(row=>object(row)?.hop!==1) || (group==='method_navigation' && nav.locations.length)) return invalid();
        this.section=group;
      }
      // Native local callers must belong to the same module and exact target.
      // A cross-file page may end with local rows under the shared cap.
      const moduleName=this.symbol.slice(this.snapshot.length+1).split('.')[0];
      const localParents=new Set<string>();
      for(const value of nav.locations) {
        const row=object(value);
        const linked=row?.hop===1 ? row.callee===this.symbol :
          methodPage && row?.hop===2 && typeof row.callee==='string' && localParents.has(row.callee);
        if (!row || !validLocation(row) || !linked || row.path!==this.origin ||
            row.caller_path!==this.origin ||
            typeof row.qualified_name!=='string' || !identifier(row.name) ||
            !row.qualified_name.startsWith(this.snapshot+'.'+moduleName+'.') ||
            !row.qualified_name.endsWith('.'+row.name) || row.qualified_name===this.symbol ||
            !Number.isSafeInteger(row.call_line) || Number(row.call_line)<Number(row.start_line) ||
            Number(row.call_line)>Number(row.end_line)) return invalid();
        if (row.hop===1 && row.event===undefined && row.callback_line===undefined &&
            row.caller_kind===undefined) localParents.add(row.qualified_name);
      }
      this.incomplete ||= meta.scan_incomplete;
    }
    let overflow = false;
    const pages = graphCallerPages(result,this.snapshot,this.symbol,this.origin,this.question,'harmony','enumerate',
      ()=>{ overflow = true; },context);
    if (!pages.length) return invalid();
    if (context && ((!multiPage && !context.parents.size) || context.accepted.size!==expected)) {
      if (this.page || attached.length) return invalid();
      overflow = true;
    }
    // Keep distant signatures for the final page. When sites travel with
    // a parent, prioritize their declarations along with the two calls.
    if (context) for (const row of context.accepted) {
      if (typeof row.path==='string') {
        this.callerFiles.add(row.path);
        if (row.hop===2) this.upstreamFiles.add(row.path);
      }
      if (!validLocation(row) || row.caller_kind!==undefined ||
          (row.hop!==2 && row.callback_line===undefined && row.event_line===undefined)) continue;
      const line=Number(row.start_line);
      this.declarations.set(JSON.stringify([row.path,line]),{path:row.path,line});
    }
    this.page++;
    this.pending = undefined;
    if (multiPage && context && !overflow) {
      this.accepted.push(...context.accepted);
      this.ordinary.push(...pages.map(p=>({...p})));
    }
    if (!this.grouped) for (const page of pages) {
      if (context && mergeAdjacent(this.windows,page,context.multiPage)) continue;
      const existing=this.windows.find(w=>w.relative_path===page.relative_path &&
        w.start_line===page.start_line && w.end_line===page.end_line);
      if (existing) {
        mergeHints(existing,page);
        continue;
      }
      if (!multiPage && this.windows.length>=MAX_CALLER_READS) return invalid();
      this.windows.push(page);
    }
    if (multiPage && !overflow && (this.grouped || this.windows.length>=MAX_CALLER_READS)) {
      const grouped=groupCallerReads(this.accepted,this.ordinary);
      if (grouped) {
        this.grouped=true;
        this.windows.splice(0,this.windows.length,...grouped);
        this.declarations.clear();
      } else if (this.grouped) return invalid();
    }
    if (this.grouped || this.attachedParents.size) {
      // In a dense trace, prioritize shared package bindings and files
      // containing both hops. Later pages can still supply a complete chain.
      for (const [key,{path,line}] of this.declarations) {
        if (!this.windows.some(w=>w.relative_path===path && w.start_line<=line && line<=w.end_line)) {
          const declaration={relative_path:path,start_line:Math.max(1,line-1),end_line:line+2,
            max_chars:PAGE_CHARS,hitLine:line};
          if (!mergeAdjacent(this.windows,declaration,true)) this.windows.push(declaration);
        }
        this.declarations.delete(key);
      }
      const priority=(path:string)=>Number(this.callerFiles.has(path) && !this.upstreamFiles.has(path));
      this.windows.sort((a,b)=>priority(a.relative_path)-priority(b.relative_path));
      if (this.windows.length>MAX_CALLER_READS) {
        this.windows.length=MAX_CALLER_READS;
        this.incomplete=true;
      }
    } else if (this.windows.length>MAX_CALLER_READS) {
      this.windows.length=MAX_CALLER_READS;
      return invalid();
    }
    if (overflow || (methodPage && !requestsUpstream(this.question))) return invalid();
    const next = meta?.next_cursor;
    if (next===undefined) {
      for (const {path,line} of this.declarations.values()) {
        if (this.windows.some(w=>w.relative_path===path && w.start_line<=line && line<=w.end_line)) continue;
        if (this.windows.length>=MAX_CALLER_READS) {
          this.omittedDeclarations = true;
          break;
        }
        this.windows.push({relative_path:path,start_line:Math.max(1,line-1),end_line:line+2,
          max_chars:PAGE_CHARS,hitLine:line});
      }
      return;
    }
    if (this.page>=4 || typeof next!=='string' || !/^[a-f0-9]{32}$/.test(next) ||
        (!this.attachedParents.size && this.windows.length>=MAX_CALLER_READS)) return invalid();
    this.cursors.add(next);
    this.pending = next;
    return next;
  }
}
