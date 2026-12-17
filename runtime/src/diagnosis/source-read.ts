type SourceReadPage = {
  path?: unknown;
  start_line?: unknown;
  end_line?: unknown;
  requested_end_line?: unknown;
  content?: unknown;
  truncated?: unknown;
  truncation_reason?: unknown;
  next_line?: unknown;
  skipped_lines?: unknown;
};

function pageOf(value: unknown): SourceReadPage | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

type SourceSpan = {start_line:number; end_line:number};
type SourceSlice = SourceSpan & {path:string; content:string; total_lines:number; truncated:false};

/** Validate the entire request and response before registering any slice.
 * Never convert a list of numbered ranges into a continuous source page. */
export function sourceBatch(args:Record<string,unknown>, value:unknown):SourceSlice[]|undefined {
  const ranges=args.additional_ranges;
  const first=pageOf(value) as Record<string,unknown>|undefined;
  if (!first || typeof args.relative_path!=='string' || /[\\:\x00-\x1f]/.test(args.relative_path) ||
      args.relative_path.split('/').some(part=>!part || part==='.' || part==='..') || !Array.isArray(ranges) ||
      !ranges.length || ranges.length>5 || !Array.isArray(first.additional_pages) ||
      first.additional_pages.length!==ranges.length || !Number.isSafeInteger(first.total_lines)) return;
  const {additional_pages,...primary}=first;
  const requests=[args,...ranges];
  const pages=[primary,...additional_pages];
  const budget=args.max_chars??6000;
  if (!Number.isSafeInteger(budget)) return;
  let previous=0, lines=0, chars=0;
  for (const [i,page] of pages.entries()) {
    const request=requests[i];
    if (!pageOf(page) || !pageOf(request) || page.line!==undefined || page.additional_pages!==undefined ||
        (i>0 && Object.keys(request).some(k=>k!=='start_line' && k!=='end_line')) ||
        page.path!==args.relative_path || page.total_lines!==first.total_lines ||
        page.truncated!==false || page.next_line!=null || page.truncation_reason!=null ||
        !Array.isArray(page.skipped_lines) || page.skipped_lines.length ||
        !Number.isSafeInteger(page.start_line) || !Number.isSafeInteger(page.requested_end_line) ||
        page.start_line!==(request.start_line??(i===0?1:undefined)) ||
        page.requested_end_line!==(request.end_line??(i===0?200:undefined)) ||
        page.start_line<=previous || page.end_line!==Math.min(page.total_lines,page.requested_end_line) ||
        page.end_line<page.start_line || typeof page.content!=='string') return;
    previous=page.requested_end_line;
    lines+=previous-page.start_line+1;
    chars+=page.content.length+1;
    if (lines>400 || chars>Math.min(12000,Number(budget))) return;
    const content=page.content.split('\n');
    if (content.length!==page.end_line-page.start_line+1 ||
        content.some((line:string,j:number)=>!line.startsWith((page.start_line+j)+': '))) return;
  }
  return pages;
}

export function sourceReadHint(value: unknown): string | undefined {
  const page = pageOf(value);
  if (!page || page.truncated !== true) return;
  if (page.truncation_reason === 'line_too_long') {
    return 'skipped_lines 所列行超过硬上限，续读会越过这些行。缩小行范围或提高预算仍无法读取整行，勿将更窄的行范围当成解决方式。可查其他实现和调用点，不能从缺页推断逻辑一定存在或仅存在于该行。描述已读内容时列明实际交付的起止行，不将局部读取概括为文件其余部分。';
  }
  if (Number.isSafeInteger(page.next_line) && Number.isSafeInteger(page.end_line)
      && Number(page.next_line) === Number(page.end_line) + 1) {
    return '请求的源码范围尚未完整交付。保持 target、relative_path 和 end_line 不变，将 start_line 设为 next_line 续读。仅已返回的完整行可以作为依据。';
  }
  return '请求的源码范围尚未完整交付，续读位置无法确认。请核对实际返回行与截断原因，再调整读取范围。';
}

export function skippedSearchHit(args: Record<string, unknown>, value: unknown, hit: number | undefined) {
  const page = pageOf(value);
  return !!page && page.path === args.relative_path && page.start_line === args.start_line &&
    page.requested_end_line === args.end_line && page.truncated === true &&
    page.truncation_reason === 'line_too_long' && Array.isArray(page.skipped_lines) &&
    Number.isSafeInteger(hit) && page.skipped_lines.includes(hit);
}

/** Continue only to an observed search location inside the original request.
 * Validate actual delivered lines. A cursor or a requested end is not evidence.
 * Oversized or skipped lines require inspection instead of automatic retries. */
export function continueToSearchHit(args: Record<string, unknown>, value: unknown, hit: number | undefined) {
  const page = pageOf(value);
  if (!page || !Number.isSafeInteger(hit) || !Number.isSafeInteger(args.start_line) ||
      !Number.isSafeInteger(args.end_line) || page.path !== args.relative_path ||
      page.start_line !== args.start_line || page.requested_end_line !== args.end_line ||
      page.truncated !== true || !['character_budget', 'line_range_limit'].includes(String(page.truncation_reason)) ||
      !Array.isArray(page.skipped_lines) || page.skipped_lines.length ||
      !Number.isSafeInteger(page.end_line) || !Number.isSafeInteger(page.next_line) ||
      typeof page.content !== 'string') return;
  const start = Number(page.start_line), end = Number(page.end_line), next = Number(page.next_line);
  if (start < 1 || end < start || next !== end + 1 || Number(hit) < next || Number(hit) > Number(args.end_line)) return;
  const lines = page.content.split('\n');
  if (lines.length !== end - start + 1 || lines.some((line, i) => !line.startsWith((start + i) + ': '))) return;
  return { ...args, start_line: next };
}

export type SkippedHit = { platform:string; path:string; line:number };

/** Check only explicit, locally decidable claims. A skipped line in one
 * client must never invalidate an observation made in a different file. */
export function sourceClaimConflict(text:string, skipped:readonly SkippedHit[] = []) {
  for (const line of text.split('\n')) {
    const simple = line.replace(/\x60/g,'');
    // Restrict length checks to unescaped ASCII literals with a direct count.
    const lengths = /[？]|(?<!\?)\?(?!\?)|误称|错误示例|并非|不是|假设|反例/.test(simple) ? [] : simple.matchAll(/(["'])([a-zA-Z0-9_.-]{1,128})\1\s*(?:\|\s*)?(?:字符串\s*)?[（(]\s*(?:非空\s*[,，]\s*)?(\d{1,5})\s*个?字符\s*[）)]/g);
    for (const [, ,value,count] of lengths) {
      if (value!.length !== Number(count)) {
        return '答复中字符串 '+JSON.stringify(value)+' 的长度为 '+value!.length+' 个字符，与所标长度不符。请更正或删去无关的长度说明。';
      }
    }
    if (!skipped.length || /[？?]/.test(simple)) continue;
    for (const clause of simple.split(/[。！？；，\n]/)) {
      if (/未必|不一定|能否|是否|无法|不能|没有|并非|可能是|假如|假设|如果|若|请提供|尚未|不确定|看不到|不代表|未能|还需|待核实|猜测|假定|有人说|可能包含|不应|并不|不能确认/.test(clause)) continue;
      const match = clause.match(/(?:真正|实际|确实|必然)?包含.{0,60}(?:逻辑|赋值|实现)的第\s*(\d+)\s*行|(?:逻辑|赋值|实现)(?:只可能|只能|一定|肯定)在第\s*(\d+)\s*行|第\s*(\d+)\s*行(?:就是|一定是|确实包含|必然包含).{0,32}(?:逻辑|赋值|实现)/);
      if (!match) continue;
      const n = Number(match[1] ?? match[2] ?? match[3]);
      const affected = skipped.filter(hit => hit.line === n);
      if (!affected.length || new Set(affected.map(hit => hit.platform)).size < 2 ||
          new Set(affected.map(hit => hit.path)).size !== 1) continue;
      const paths = simple.match(/[\w./-]+\.(?:ts|ets|js|kt|swift|java)\b/g);
      if (paths?.some(path => path !== affected[0]!.path)) continue;
      return '多端 '+affected[0]!.path+' 第 '+n+' 行均因超长而未读取。搜索命中不能确认该行含有业务逻辑，可能只是注释。请只说明未交付的范围及需要补充的实际赋值或调用点。';
    }
  }
}

/** Reject explicit descriptions of missing lines between delivered pages.
 * A basename shared by several paths or platforms is ambiguous. */
export function unreadRangeConflict(text:string, references:ReadonlyMap<string,ReadonlySet<string>>,
    lookup:(id:string)=>{source:string;location?:string|null;observation_context?:Record<string,unknown>}|undefined) {
  const claims = text.replace(/`/g,'').matchAll(/([\w./-]+\.(?:ts|ets|js|kt|swift|java))\s*第\s*(\d{1,8})\s*[-–—至]\s*(\d{1,8})\s*行\s*(?:仅含|只有|全是|仅包含|均为|全部为|都是)/g);
  for (const match of claims) {
    const before = text.replace(/\x60/g,'').slice(Math.max(0,match.index-32),match.index).split(/[。！？\n]/).at(-1)!;
    if (/如果|假如|假设|是否|无法|不能|假定|若|未确认|不确定/.test(before)) continue;
    const [,path,first,last] = match;
    if (!path || Number(first)<1 || Number(last)<Number(first)) continue;
    const files = new Map<string,Array<[number,number]>>();
    for (const [platform,ids] of references) for (const id of ids) {
      const entry = lookup(id);
      const location = entry?.location?.match(/^(.+):(\d+)$/);
      const end = entry?.observation_context?.delivered_end_line;
      if (entry?.source!=='mcp:read_project_file' || !location ||
          (location[1]!==path && !location[1]!.endsWith('/'+path)) || !Number.isSafeInteger(end)) continue;
      const key = JSON.stringify([platform,location[1]]);
      const pages = files.get(key) ?? [];
      pages.push([Number(location[2]),Number(end)]);
      files.set(key,pages);
    }
    if (files.size!==1) continue;
    const pages = files.values().next().value!;
    if (pages.some(([,end])=>end<Number(first)) && pages.some(([start])=>start>Number(last)) &&
        !pages.some(([start,end])=>start<=Number(last) && end>=Number(first))) {
      return path+' 第 '+first+'–'+last+' 行位于实际读取页之间，不能确认其中的内容。请删除该描述，若结论依赖此段则先回读。';
    }
  }
}
