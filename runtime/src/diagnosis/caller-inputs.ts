function suppliedInputs(given:string) {
  const inputs = new Map<string,string|boolean>();
  const nullish = new Map<string,string>();
  const seen = new Set<string>();
  for (const m of given.matchAll(/(?<![\w.])([a-zA-Z_]\w{0,63})\s*(?:=(?!=)|为)\s*/g)) {
    const key = m[1]!;
    if (seen.has(key)) {
      inputs.delete(key);
      nullish.delete(key);
      continue;
    }
    seen.add(key);
    const rest = given.slice(m.index+m[0].length);
    const empty = rest.match(/^(null|undefined)(?=$|[，。；、,;\s])/);
    if (empty) nullish.set(key,empty[1]!);
    const value = rest.match(/^(?:"([ a-zA-Z0-9_.-]{0,80})"|(true|false))(?=$|[，。；、（,;\s])/);
    if (value) inputs.set(key,value[1] ?? value[2]==='true');
  }
  return {inputs,nullish};
}

// Substitute each supplied string separately. A partial file cannot establish
// which caller reaches the expression or which argument binds its parameter.
export function caseConversions(question:string, literal:string, code:string, start:number) {
  if (!literal.startsWith('/') || !code.includes(literal) || /\/\*|\*\/|\x60|"""/.test(code)) return [];
  const given = question.split('\n',1)[0]!.match(/(?:给定|假设|输入为|两端(?=\s+\w+\s*(?:为|=)))(.+)/)?.[1];
  if (!given || given.length>1000) return [];
  const values = [...suppliedInputs(given).inputs.values()].filter((v):v is string=>typeof v==='string');
  if (!values.length || values.length>4) return [];
  const matches = code.split('\n').flatMap((source,offset)=>{
    const m = source.match(/^\s*return\s*\{\s*url\s*:\s*(['"])(\/[^'"\\]+)\1\s*,\s*data\s*:\s*\{\s*(\w+)\s*:\s*([a-zA-Z_]\w*\.(toLowerCase|toUpperCase)\(\))\s*\}\s*\}\s*;?\s*$/);
    if (!m || m[2]!==literal) return [];
    const results = [...new Set(values)].map(input=>({
      input,result:m[5]==='toLowerCase' ? input.toLowerCase() : input.toUpperCase(),
    }));
    return [{line:start+offset,key:m[3]!,expression:m[4]!,results}];
  });
  return matches.length===1 ? matches : [];
}

/** Local substitutions for explicitly supplied values. They say nothing about
 * whether the line runs, the input's provenance, or a downstream request. */
export function callerInputs(question:string, code:string, start:number, path:string) {
  const given = question.split('\n',1)[0]!.match(/(?:给定|假设|输入为)(.+)/)?.[1];
  if (!given || given.length>1000 || !/\.(?:ets|ts|kt)$/.test(path) ||
      /\/\*|\*\/|\x60|"""/.test(code)) return [];
  const {inputs,nullish} = suppliedInputs(given);
  if (!inputs.size && !nullish.size) return [];
  const steps: Array<{line:number; expression:string; input:boolean|string; result:boolean|string; skippedMethod?:string}> = [];
  for (const [offset,source] of code.split('\n').entries()) {
    const line = start+offset;
    // Only an explicit bare nullish input can short-circuit a receiver.
    // A quoted "undefined", an optional method or a different owner cannot.
    if (nullish.size && !path.endsWith('.kt')) {
      const call = source.match(/^\s*(?:return\s+)?(?:await\s+)?(this\.([a-zA-Z_]\w*)\?\.([a-zA-Z_]\w*)\((?:this\.\w+)?\))\s*;?\s*$/);
      const input = call && nullish.get(call[2]!);
      if (call && input) steps.push({line,expression:call[1]!,input,result:'可选链短路，未调用',skippedMethod:call[3]!});
    }
    const guard = source.match(/^\s*if\s*\(\s*(!?)(this\.([a-zA-Z_]\w*))\s*\)\s*(?:\{|return\b)/);
    if (guard && !path.endsWith('.kt')) {
      const input = inputs.get(guard[3]!);
      if (typeof input==='boolean') steps.push({line,expression:guard[1]+guard[2]!,input,result:guard[1] ? !input : input});
    }
    const call = source.match(/^\s*(?:(?:const|let|val)\s+\w+\s*=\s*|return\s+|fun\s+\w+\([^()]*\)\s*=\s*)?(?:await\s+)?\w+\(\s*((?:this|[a-zA-Z_]\w*)\.([a-zA-Z_]\w*)((?:\.(?:trim|toUpperCase|toLowerCase)\(\)){0,3}))\s*\)\s*;?\s*$/);
    if (!call || (path.endsWith('.kt') && call[3])) continue;
    const input = inputs.get(call[2]!);
    if (typeof input!=='string') continue;
    let result = input;
    for (const op of call[3]!.matchAll(/\.(\w+)\(\)/g)) {
      if (op[1]==='trim') result = result.trim();
      if (op[1]==='toUpperCase') result = result.toUpperCase();
      if (op[1]==='toLowerCase') result = result.toLowerCase();
    }
    steps.push({line,expression:call[1]!,input,result});
    if (steps.length>=6) break;
  }
  return steps.slice(0,6);
}
