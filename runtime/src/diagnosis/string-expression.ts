import ts from 'typescript';

// Shared string-only subset of TS/ArkTS and Kotlin. Never load project code,
// evaluate JS, resolve modules from disk or invoke a method supplied in source.
export type StringValue = { value:string; origins:string[] };
export type Environment = ReadonlyMap<string,StringValue>;

export function parseSource(code:string) {
  const file = ts.createSourceFile('input.ts',code,ts.ScriptTarget.ESNext,true,ts.ScriptKind.TS);
  if ((file as ts.SourceFile & {parseDiagnostics:ts.Diagnostic[]}).parseDiagnostics.length) return;
  return file;
}

export function stringInputs(question:string) {
  const given = question.match(/(?:给定|假设|输入(?:为)?)(?![。？！，、；])(.+)/)?.[1];
  if (!given || given.length>1000 || /[\r\n]|分别为|或者|两组|第二组/.test(question)) return;
  if (!/^\s*(?:(?:两端|各入口|每个入口)\s*)?[a-zA-Z_]\w{0,63}\s*(?:=(?!=)|为)/.test(given)) return;
  const values = new Map<string,StringValue>();
  let end = 0;
  for (const match of given.matchAll(/(?<![\w.])([a-zA-Z_]\w{0,63})\s*(?:=(?!=)|为)\s*/g)) {
    const name = match[1]!;
    const value = given.slice(match.index+match[0].length).match(/^"([ a-zA-Z0-9_.-]{0,80})"\s*(?=$|[，。；、（,;])/);
    if (!value || values.has(name) || (end && !/^[，,、]\s*$/.test(given.slice(end,match.index)))) return;
    values.set(name,{value:value[1]!,origins:[name]});
    end = match.index+match[0].length+value[0].trimEnd().length;
  }
  return values.size && values.size<=8 ? values : undefined;
}

export function evaluateString(node:ts.Expression, env:Environment, kotlin=false, depth=0):StringValue|undefined {
  if (depth>10 || node.getWidth()>200) return;
  const child = (expr:ts.Expression)=>evaluateString(expr,env,kotlin,depth+1);
  if (ts.isIdentifier(node)) return env.get(node.text);
  // Only the local component interpreter supplies dotted bindings. It
  // creates them for own data properties of fresh object literals.
  if (!kotlin && ts.isPropertyAccessExpression(node) && !node.questionDotToken &&
      ts.isIdentifier(node.expression) && ts.isIdentifier(node.name)) {
    return env.get(node.expression.text+'.'+node.name.text);
  }
  if (ts.isParenthesizedExpression(node)) return child(node.expression);
  if (ts.isStringLiteral(node) && /^[ a-zA-Z0-9_.-]{0,80}$/.test(node.text) &&
      (!kotlin || node.getText().startsWith('"'))) return {value:node.text,origins:[]};
  if (ts.isBinaryExpression(node) && node.operatorToken.kind===ts.SyntaxKind.PlusToken) {
    const l=child(node.left), r=child(node.right);
    if (!l || !r || l.value.length+r.value.length>160) return;
    return {value:l.value+r.value,origins:[...new Set([...l.origins,...r.origins])]};
  }
  if (!ts.isCallExpression(node) || node.questionDotToken || node.arguments.length || node.typeArguments ||
      !ts.isPropertyAccessExpression(node.expression) || node.expression.questionDotToken) return;
  const input = child(node.expression.expression);
  if (!input) return;
  const op = node.expression.name.text;
  if (op==='trim') return {...input,value:input.value.trim()};
  if (op===(kotlin?'uppercase':'toUpperCase')) return {...input,value:input.value.toUpperCase()};
  if (op===(kotlin?'lowercase':'toLowerCase')) return {...input,value:input.value.toLowerCase()};
}

// The surrounding Kotlin declaration is matched separately. Require the
// *entire* argument to parse as one expression in the shared syntax.
export function kotlinExpression(text:string) {
  if (!/^[\w. ()"+-]{1,200}$/.test(text)) return;
  const file = parseSource('('+text+')');
  const statement = file?.statements[0];
  if (file?.statements.length===1 && statement && ts.isExpressionStatement(statement) &&
      ts.isParenthesizedExpression(statement.expression) && statement.expression.getText()==='('+text+')') {
    return statement.expression.expression;
  }
}
