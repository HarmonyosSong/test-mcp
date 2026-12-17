import { posix } from 'node:path';
import ts from 'typescript';
import { evaluateString, parseSource, type StringValue } from './string-expression.js';
import { harmonyStages } from './string-flow-source.js';

type Page = {path:string; start:number; code:string[]; complete:boolean; platform:string};
type Method = {path:string; id:string; start:number; name:string; param?:string; body:ts.Block};

// Parse only a complete, standalone method window. Never splice disjoint
// observations into a synthetic body or evaluate code from the repository.
function method(id:string,page:Page):Method|undefined {
  const code=page.code.join('\n');
  if (!/^\s*(?:(?:private|public)\s+)?[a-zA-Z_]\w*\s*\(/.test(code) ||
      /[^\x20-\x7e\n\r\t]|[\\\x60]|\/\*|\/\//.test(code) ||
      (code.match(/[^\w\s]/g)?.length??0)>180) return;
  const source=parseSource('class Container {\n'+code+'\n}');
  const owner=source?.statements[0];
  if (!source || source.statements.length!==1 || !owner || !ts.isClassDeclaration(owner) ||
      owner.members.length!==1) return;
  const fn=owner.members[0]!;
  if (!ts.isMethodDeclaration(fn) || !fn.body || !ts.isIdentifier(fn.name) ||
      fn.modifiers?.some(m=>m.kind!==ts.SyntaxKind.PrivateKeyword && m.kind!==ts.SyntaxKind.PublicKeyword) ||
      fn.asteriskToken || fn.questionToken || fn.typeParameters || fn.parameters.length>1 ||
      fn.body.statements.length>12 || fn.getText()!==code.trim()) return;
  const p=fn.parameters[0];
  if (p && (!ts.isIdentifier(p.name) || p.type?.kind!==ts.SyntaxKind.StringKeyword ||
      p.initializer || p.questionToken || p.dotDotDotToken || p.modifiers)) return;
  return {id,path:page.path,start:page.start,name:fn.name.text,param:p?.name.getText(),body:fn.body};
}

function substitute(fn:Method,input?:StringValue) {
  const env=new Map<string,StringValue>();
  const mutable=new Set<string>();
  if (fn.param && input) env.set(fn.param,input);
  const line=(node:ts.Node)=>fn.start+node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line-1;
  const steps=[line(fn.body.parent)];
  const conditions=[];
  let stop:number|undefined;
  const list=fn.body.statements;
  for(const s of list.slice(0,-1)) {
    steps.push(line(s));
    if (ts.isVariableStatement(s) && !s.modifiers && s.declarationList.declarations.length===1 &&
        (s.declarationList.flags & (ts.NodeFlags.Const|ts.NodeFlags.Let))) {
      const d=s.declarationList.declarations[0]!;
      if (!ts.isIdentifier(d.name) || !d.initializer || d.type || d.exclamationToken) return;
      const name=d.name.text;
      if (env.has(name) || [...env.keys()].some(k=>k.startsWith(name+'.'))) return;
      if (ts.isObjectLiteralExpression(d.initializer)) {
        if (!d.initializer.properties.length || d.initializer.properties.length>8) return;
        const initial=new Map(env);
        for (const prop of d.initializer.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) ||
              prop.name.text==='__proto__') return;
          const key=name+'.'+prop.name.text;
          const value=evaluateString(prop.initializer,initial);
          if (!value || env.has(key)) return;
          env.set(key,value);
          mutable.add(key);
        }
      } else {
        const value=evaluateString(d.initializer,env);
        if (!value) return;
        env.set(name,value);
        if (s.declarationList.flags & ts.NodeFlags.Let) mutable.add(name);
      }
    } else if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) &&
        s.expression.operatorToken.kind===ts.SyntaxKind.EqualsToken) {
      const key=s.expression.left.getText();
      const value=evaluateString(s.expression.right,env);
      if (!mutable.has(key) || !value) return;
      env.set(key,value);
    } else if (ts.isIfStatement(s) && !s.elseStatement && ts.isReturnStatement(s.thenStatement) &&
        !s.thenStatement.expression && ts.isCallExpression(s.expression)) {
      const test=s.expression, op=test.expression;
      if (!ts.isPropertyAccessExpression(op) || op.questionDotToken || test.questionDotToken ||
          test.typeArguments || test.arguments.length!==1 || op.name.text!=='startsWith') return;
      const left=evaluateString(op.expression,env), right=evaluateString(test.arguments[0]!,env);
      if (!left || !right) return;
      const matched=left.value.startsWith(right.value);
      conditions.push({line:line(s),input:left.value,prefix:right.value,startsWith:matched});
      if (matched) {
        if (s!==list.at(-2)) return;
        stop=line(s);
      }
    } else return;
  }
  const last=list.at(-1);
  if (!last || !(ts.isReturnStatement(last) || ts.isExpressionStatement(last))) return;
  const call=last.expression;
  if (!call || !ts.isCallExpression(call) || call.questionDotToken || call.typeArguments ||
      !ts.isPropertyAccessExpression(call.expression) || call.expression.questionDotToken ||
      call.arguments.length!==1) return;
  const value=evaluateString(call.arguments[0]!,env);
  const receiver=call.expression.expression.getText();
  if (!value || [...env.keys()].some(key=>key.split('.')[0]===receiver)) return;
  steps.push(line(last));
  return {steps,conditions,value,receiver,callee:call.expression.name.text,stop};
}

export function componentExpressionNote(question:string,url:string,reads:ReadonlyMap<string,Page>) {
  const pages=[...reads].filter(([,p])=>p.platform==='harmony' && p.path.endsWith('.ets'));
  if (pages.length>12 || pages.some(([,p])=>p.code.join('\n').length>4000)) return;
  const methods=pages.flatMap(([id,p])=>method(id,p)??[]);
  const names=new Set(question.match(/[a-zA-Z_$][\w$]*/g));
  const entries=methods.filter(m=>!m.param && names.has(m.name));
  if (entries.length!==1) return;
  const entry=entries[0]!, a=substitute(entry);
  if (!a || a.stop || a.receiver!=='this') return;
  const targets=methods.filter(m=>m.path===entry.path && m.name===a.callee && m.param);
  if (targets.length!==1) return;
  const target=targets[0]!, b=substitute(target,a.value);
  if (!b) return;
  const base={entry:entry.name,source:entry.id,lines:a.steps,input:a.value.value,
    method:target.name,methodSource:target.id,methodLines:b.steps,conditions:b.conditions};
  const lead='\n以下是鸿蒙已读方法单独代入的推演。先核对同一组件、导入与调用绑定，引用原文，保留未核实的前提。';
  const imports=pages.filter(([,p])=>p.path===entry.path && p.start===1);
  if (!imports.length || new Set(imports.map(([,p])=>p.code[0])).size!==1) return;
  const imp=imports[0]![1].code[0]?.match(/^import\s+\{\s*(\w+)(?:\s+as\s+(\w+))?\s*\}\s+from\s+(['"])(\.\.?\/[\w./-]+)\3\s*;?$/);
  if (!imp || (imp[2]??imp[1])!==b.receiver) return;
  const path=posix.join(posix.dirname(entry.path),imp[4]!).replace(/\.ets$/,'')+'.ets';
  const defs=pages.filter(([,p])=>p.path===path && p.complete && p.start===1);
  if (defs.length!==1) return;
  const [id,p]=defs[0]!;
  const file={id,path,platform:'harmony' as const,end:p.code.length,code:p.code.join('\n')};
  const leaf=harmonyStages(new Map([[path,file]]),url)?.[0];
  if (!leaf?.static || !leaf.key || leaf.exported!==imp[1] || leaf.name!==b.callee) return;
  const binding={...base,importSource:imports[0]![0],sourceOfKey:id,keyLine:leaf.line,key:leaf.key};
  if (b.stop) return lead+'按此代入会提前返回，后续调用未执行，未组装。\n'+JSON.stringify(binding);
  const result=evaluateString(leaf.expr,new Map([[leaf.params[0]!,b.value]]));
  if (result) return lead+'按此代入的字符串转换如下。\n'+JSON.stringify({...binding,
    inputToAssembly:b.value.value,result:result.value});
}
