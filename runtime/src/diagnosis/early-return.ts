// Restrict inference to one complete typed function with direct boolean guards.
// No source execution, assumptions about callers, or dynamic log interpolation.
type Path = { marker:string; line:number; requires:Record<string,boolean>; result:string };

const PRINT_RETURN = /^console\.(?:error|warn|info|log)\(\s*(['"])([a-zA-Z0-9_=.-]{2,96})\1\s*\);\s*return\s+(['"])([^'"\\]{0,100})\3;?$/;

export function earlyReturns(page:unknown): Path[] {
  if (!page || typeof page !== 'object' || !('content' in page) || typeof page.content !== 'string' ||
      !('path' in page) || typeof page.path !== 'string' || !/\.(?:ets|ts)$/.test(page.path) ||
      !('start_line' in page) || page.start_line !== 1 || !('end_line' in page) ||
      !('total_lines' in page) || page.end_line !== page.total_lines || !('truncated' in page) ||
      page.truncated !== false || page.content.length > 4000) return [];
  const lines = page.content.split('\n');
  if (lines.length !== page.total_lines || lines.some((line,i)=>!line.startsWith((i+1)+': '))) return [];
  const code = lines.map(line=>line.replace(/^\d+: /,'').trim());
  const signature = code[0]?.match(/^(?:export\s+)?function\s+\w+\s*\(([^()]+)\)\s*(?::\s*string\s*)?\{$/);
  if (!signature || code.at(-1) !== '}') return [];
  const params = signature[1]!.split(',').map(p=>p.trim().match(/^([a-zA-Z_]\w*)\s*:\s*boolean$/)?.[1]);
  if (params.some(p=>!p || p==='console' || p==='__proto__') || new Set(params).size !== params.length) return [];
  const remaining:Record<string,boolean> = {};
  const paths:Path[] = [];
  for (let i=1;i<code.length-1;i++) {
    const statement = code[i]!;
    if (!statement) continue;
    const guard = statement.match(/^if\s*\(\s*(!?)([a-zA-Z_]\w*)\s*\)\s*\{\s*(.+?)\s*\}$/);
    const body = guard?.[3] ?? statement;
    const branch = body.match(PRINT_RETURN);
    if (guard && branch) {
      const name = guard[2]!;
      if (!params.includes(name) || Object.hasOwn(remaining,name)) return [];
      paths.push({marker:branch[2]!,line:i+1,requires:{...remaining,[name]:!guard[1]},result:branch[4]!});
      remaining[name] = !!guard[1];
      continue;
    }
    if (guard) return [];
    const tail = statement + (i===code.length-3 ? ' '+code[i+1] : '');
    const logged = tail.match(PRINT_RETURN);
    if (logged && i>=code.length-3) {
      paths.push({marker:logged[2]!,line:i+1,requires:{...remaining},result:logged[4]!});
      return paths;
    }
    if (i!==code.length-2 || !/^return\s+(['"])[^'"\\]{0,100}\1;?$/.test(statement)) return [];
  }
  return paths;
}

export function traceReturns(paths:Path[], observations: {id:string;request:number;line?:string}[]) {
  if (!paths.length) return [];
  return observations.flatMap(({id,request,line})=>{
    if (!request || !line) return [];
    const marker = line.trim().match(/(?:^|\s)(?:ERROR|INFO|WARN|WARNING|E|I|W)\s+(?:(?:(?:request|trace)[_-]?id=[\w.-]+|attempt=\d+)\s+){1,3}([\w=.-]+)$/i)?.[1];
    const candidates = paths.filter(path=>path.marker===marker);
    if (!candidates.length) return [];
    return [{id,request,marker,candidates:candidates.map(({line,requires})=>({line,requires}))}];
  });
}
