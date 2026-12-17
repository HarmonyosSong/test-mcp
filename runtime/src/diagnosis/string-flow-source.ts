import ts from 'typescript';
import { posix } from 'node:path';
import { kotlinExpression, parseSource } from './string-expression.js';
import type { CompleteCallFile } from './call-site-references.js';

type Link = { target:string; symbol:string; binding:'instance'|'static'|'function'; method:string;
  evidence:CompleteCallFile[]; note:string; route?:string };
export type Stage = {
  file:CompleteCallFile; name:string; owner?:string; exported?:string; static?:boolean;
  params:string[]; expr:ts.Expression; line:number; call?:string; link?:Link; key?:string;
};
type Files = ReadonlyMap<string,CompleteCallFile>;
type Resolve = (from:string,specifier:string,imported:string)=>Pick<Link,'target'|'symbol'|'evidence'|'note'>|undefined;
const safeName = (s:string)=>/^[a-zA-Z_]\w{0,63}$/.test(s);
const modifier = (node:ts.HasModifiers,kind:ts.SyntaxKind)=>ts.getModifiers(node)?.some(m=>m.kind===kind);
const modifiersOnly = (node:ts.HasModifiers,kinds:ts.SyntaxKind[])=>
  (ts.getModifiers(node) ?? []).every(m=>kinds.includes(m.kind));
const relative = (files:Files,from:string,specifier:string)=>{
  if (!/^\.\.?\/[\w./-]+$/.test(specifier)) return;
  const base = posix.join(posix.dirname(from),specifier);
  const paths = /\.(ets|ts)$/.test(base) ? [base] : [base+'.ets',base+'.ts'];
  const matches = paths.filter(path=>files.has(path));
  return matches.length===1 ? matches[0] : undefined;
};

function properties(expr:ts.Expression) {
  if (!ts.isObjectLiteralExpression(expr)) return;
  const map = new Map<string,ts.Expression>();
  for (const p of expr.properties) {
    if (!ts.isPropertyAssignment(p) || !(ts.isStringLiteral(p.name) || ts.isIdentifier(p.name)) ||
        map.has(p.name.text) || p.name.text==='__proto__') return;
    map.set(p.name.text,p.initializer);
  }
  return map;
}
function manifest(file:CompleteCallFile) {
  const source = parseSource('('+file.code+'\n)');
  const statement = source?.statements[0];
  if (source?.statements.length!==1 || !statement || !ts.isExpressionStatement(statement) ||
      !ts.isParenthesizedExpression(statement.expression)) return;
  return properties(statement.expression.expression);
}

const string = (expr?:ts.Expression)=>expr && ts.isStringLiteral(expr) ? expr.text : undefined;

function resolver(files:Files):Resolve {
  // Cross-check observed manifest and export text, independently of navigation.
  const root = files.get('oh-package.json5');
  const overrides = root && manifest(root)?.get('overrides');
  const local = overrides && properties(overrides);
  return (from,specifier,imported)=>{
    if (specifier.startsWith('.')) {
      const target = relative(files,from,specifier);
      return target ? {target,symbol:imported,evidence:[],note:''} : undefined;
    }
    const pkg = specifier.match(/^(@[\w-]+\/[\w.-]+)(?:\/([\w./-]+))?$/);
    const dir = pkg && string(local?.get(pkg[1]!))?.match(/^file:\.\/([\w-]+(?:\/[\w-]+)*)\/?$/)?.[1];
    if (!root || !pkg || !dir) return;
    const module = files.get(dir+'/oh-package.json5');
    const fields = module && manifest(module);
    const main = string(fields?.get('main'))?.replace(/^\.\//,'');
    if (!module || !main || !/^[\w/-]+\.(ts|ets)$/.test(main) || string(fields?.get('name'))!==pkg[1] ||
        (pkg[2] && pkg[2]!==main && pkg[2]!==main.replace(/\.(ets|ts)$/,''))) return;
    const entry = files.get(dir+'/'+main);
    if (!entry) return;
    const source = parseSource(entry.code);
    const re = source?.statements[0];
    if (source?.statements.length!==1 || !re || !ts.isExportDeclaration(re) || re.isTypeOnly ||
        !re.exportClause || !ts.isNamedExports(re.exportClause) || !re.moduleSpecifier ||
        !ts.isStringLiteral(re.moduleSpecifier) || re.attributes) return;
    const matches = re.exportClause.elements.filter(item=>item.name.text===imported);
    const item = matches[0];
    if (!item || matches.length!==1 || item.isTypeOnly) return;
    const symbol = item.propertyName?.text ?? item.name.text;
    const target = relative(files,entry.path,re.moduleSpecifier.text);
    if (!target || !target.startsWith(dir+'/') || !safeName(symbol)) return;
    return {target,symbol,evidence:[root,module,entry],
      note:pkg[1]+' → file:./'+dir+' → '+main+' → '+symbol+' as '+imported};
  };
}

function stage(file:CompleteCallFile,url:string,resolve:Resolve):Stage|undefined {
  const source = parseSource(file.code);
  if (!source || source.statements.length>2) return;
  const outer = source.statements.at(-1);
  const space = outer && ts.isModuleDeclaration(outer) ? outer : undefined;
  if (space && (!(space.flags & ts.NodeFlags.Namespace) || !ts.isIdentifier(space.name) ||
      !safeName(space.name.text) || !modifier(space,ts.SyntaxKind.ExportKeyword) ||
      !modifiersOnly(space,[ts.SyntaxKind.ExportKeyword]) || !space.body ||
      !ts.isModuleBlock(space.body) || space.body.statements.length!==1)) return;
  const def = space && space.body && ts.isModuleBlock(space.body) ? space.body.statements[0] : outer;
  if (space && (!def || !ts.isFunctionDeclaration(def) || !modifier(def,ts.SyntaxKind.ExportKeyword) ||
      !modifiersOnly(def,[ts.SyntaxKind.ExportKeyword]))) return;
  if (!def || !(ts.isClassDeclaration(def) || ts.isFunctionDeclaration(def)) || !def.name ||
      !safeName(def.name.text) || def.typeParameters ||
      !modifiersOnly(def,[ts.SyntaxKind.ExportKeyword,ts.SyntaxKind.DefaultKeyword]) ||
      (ts.isClassDeclaration(def) && ts.getDecorators(def)?.length)) return;
  const cls = ts.isClassDeclaration(def) ? def : undefined;
  if (cls?.heritageClauses || (cls && cls.members.length>2)) return;
  const methods = cls?.members.filter(ts.isMethodDeclaration);
  const fn = ts.isFunctionDeclaration(def) ? def : methods?.length===1 ? methods[0] : undefined;
  if (!fn?.body || !fn.name || !ts.isIdentifier(fn.name) || !safeName(fn.name.text) ||
      fn.typeParameters || fn.asteriskToken || modifier(fn,ts.SyntaxKind.AsyncKeyword) ||
      (ts.isMethodDeclaration(fn) && (fn.questionToken ||
        !modifiersOnly(fn,[ts.SyntaxKind.PublicKeyword,ts.SyntaxKind.StaticKeyword]))) ||
      fn.body.statements.length!==1 || (ts.isMethodDeclaration(fn) && ts.getDecorators(fn)?.length)) return;
  const params:string[] = [];
  for (const p of fn.parameters) {
    if (!ts.isIdentifier(p.name) || !safeName(p.name.text) || p.type?.kind!==ts.SyntaxKind.StringKeyword ||
        p.modifiers || p.initializer || p.dotDotDotToken || p.questionToken || params.includes(p.name.text)) return;
    params.push(p.name.text);
  }
  const ret = fn.body.statements[0]!;
  if (!ts.isReturnStatement(ret) || !ret.expression || !params.length || params.length>8) return;
  const expr = ret.expression;
  const info = {file,name:fn.name.text,owner:space?.name.text??cls?.name?.text,params,
    static:!!space || modifier(fn,ts.SyntaxKind.StaticKeyword),
    exported:space ? space.name.text : modifier(def,ts.SyntaxKind.DefaultKeyword) ? 'default' :
      modifier(def,ts.SyntaxKind.ExportKeyword) ? def.name.text : undefined,
    line:source.getLineAndCharacterOfPosition(expr.getStart()).line+1};
  const object = properties(expr);
  if (object && object.size===2 && string(object.get('url'))===url && object.has('data')) {
    const data = properties(object.get('data')!);
    if (!data || data.size!==1 || params.length!==1 || source.statements.length!==1 ||
        (cls && cls.members.length!==1)) return;
    const [key,value] = [...data][0]!;
    if (safeName(key)) return {...info,expr:value,key};
    return;
  }
  if (!ts.isCallExpression(expr) || expr.questionDotToken || expr.typeArguments ||
      expr.arguments.length!==1 || expr.getWidth()>220) return;
  const imp = source.statements[0]!;
  if (!ts.isImportDeclaration(imp) || !imp.importClause || imp.importClause.isTypeOnly || imp.attributes ||
      !ts.isStringLiteral(imp.moduleSpecifier)) return;
  const clause = imp.importClause;
  const names = clause.namedBindings;
  const item = names && ts.isNamedImports(names) && names.elements.length===1 ? names.elements[0] : undefined;
  if ((names && (!item || item.isTypeOnly || clause.name)) || (!item && !clause.name)) return;
  const local = item?.name.text ?? clause.name!.text;
  const imported = item ? item.propertyName?.text ?? local : 'default';
  if (!safeName(imported) || !safeName(local) || params.includes(local) || def.name.text===local ||
      space?.name.text===local) return;
  const route = resolve(file.path,imp.moduleSpecifier.text,imported);
  if (!route) return;
  const called = expr.expression;
  let binding:Link['binding'], method:string, field='';
  if (ts.isIdentifier(called) && called.text===local) {
    binding='function';
    method=route.symbol;
  } else if (ts.isPropertyAccessExpression(called) && !called.questionDotToken && safeName(called.name.text)) {
    method=called.name.text;
    if (ts.isIdentifier(called.expression) && called.expression.text===local) binding='static';
    else {
      const receiver = called.expression;
      const prop = cls?.members.find(ts.isPropertyDeclaration);
      if (!prop || info.static || !ts.isIdentifier(prop.name) || !safeName(prop.name.text) ||
          !ts.isPropertyAccessExpression(receiver) || receiver.questionDotToken ||
          receiver.expression.kind!==ts.SyntaxKind.ThisKeyword || receiver.name.text!==prop.name.text ||
          modifier(prop,ts.SyntaxKind.StaticKeyword) || ts.getDecorators(prop)?.length ||
          prop.questionToken || prop.exclamationToken ||
          !modifiersOnly(prop,[ts.SyntaxKind.PrivateKeyword,ts.SyntaxKind.ProtectedKeyword,
            ts.SyntaxKind.PublicKeyword,ts.SyntaxKind.ReadonlyKeyword]) ||
          !prop.initializer || !ts.isNewExpression(prop.initializer) ||
          !ts.isIdentifier(prop.initializer.expression) || prop.initializer.expression.text!==local ||
          prop.initializer.arguments?.length || prop.initializer.typeArguments ||
          (prop.type && prop.type.getText()!==local)) return;
      binding='instance';
      field=' · '+prop.name.text+' = '+prop.initializer.getText().replace(/\s+/g,' ');
    }
  } else return;
  if (cls && cls.members.length!==(binding==='instance'?2:1)) return;
  const note = imp.getText().replace(/\s+/g,' ')+field;
  return {...info,expr:expr.arguments[0]!,call:expr.getText().replace(/[\r\n]+/g,' '),
    link:{...route,method,binding,route:route.note,note}};
}

// Independently check a complete derived file before following a static
// inherited call. Reject initializers, decorators and every possible override.
// Only the calculation draft can use this binding, never the generated table.
function inheritedTarget(files:Files, link:Link, stages:Stage[]) {
  const derived=files.get(link.target);
  const source=derived && parseSource(derived.code);
  if (!derived || !source || source.statements.length!==2) return;
  const [imp,cls]=source.statements;
  if (!imp || !ts.isImportDeclaration(imp) || imp.attributes || !ts.isStringLiteral(imp.moduleSpecifier) ||
      !imp.importClause || imp.importClause.isTypeOnly || imp.importClause.name ||
      !cls || !ts.isClassDeclaration(cls) || cls.name?.text!==link.symbol || cls.typeParameters ||
      ts.getDecorators(cls)?.length || !modifier(cls,ts.SyntaxKind.ExportKeyword) ||
      !modifiersOnly(cls,[ts.SyntaxKind.ExportKeyword]) || cls.heritageClauses?.length!==1) return;
  const names=imp.importClause.namedBindings;
  const item=names && ts.isNamedImports(names) && names.elements.length===1 ? names.elements[0] : undefined;
  const heritage=cls.heritageClauses[0]!;
  const base=heritage.types[0];
  if (!item || item.isTypeOnly || !safeName(item.name.text) || item.name.text===link.symbol ||
      heritage.token!==ts.SyntaxKind.ExtendsKeyword || heritage.types.length!==1 ||
      !base || base.typeArguments || !ts.isIdentifier(base.expression) ||
      base.expression.text!==item.name.text || cls.members.some(m=>!ts.isMethodDeclaration(m) ||
        !ts.isIdentifier(m.name) || m.name.text===link.method || ts.getDecorators(m)?.length ||
        m.parameters.some(p=>ts.getDecorators(p)?.length))) return;
  const target=relative(files,derived.path,imp.moduleSpecifier.text);
  const symbol=item.propertyName?.text??item.name.text;
  const parent=stages.find(s=>s.file.path===target && s.exported===symbol);
  if (!parent || !parent.static || !parent.key || parent.name!==link.method ||
      !parseSource(parent.file.code)?.statements.some(ts.isClassDeclaration)) return;
  return {...link,target:parent.file.path,symbol,evidence:[...link.evidence,derived]};
}

export function harmonyStages(files:Files,url:string,allowInheritance=false) {
  const resolve=resolver(files);
  const stages:Stage[] = [];
  for (const file of files.values()) {
    if (file.path.endsWith('oh-package.json5')) continue;
    if (!/\.(ets|ts)$/.test(file.path) || /[^\x20-\x7e\r\n\t]|[\\\x60|]|\/\*|\/\//.test(file.code)) return;
    const value=stage(file,url,resolve);
    if (value) stages.push(value);
  }
  if (allowInheritance) {
    for (const s of stages) {
      if (s.link?.binding!=='static' || stages.some(other=>other.file.path===s.link!.target)) continue;
      const resolved=inheritedTarget(files,s.link,stages);
      if (!resolved) return;
      s.link=resolved;
    }
  }
  // Every read must be explained by a method or a resolved package route.
  const used = new Set(stages.flatMap(s=>[s.file,...(s.link?.evidence ?? [])]));
  if (used.size===files.size) return stages;
}
