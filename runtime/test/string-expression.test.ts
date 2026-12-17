import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateString, kotlinExpression, parseSource, stringInputs } from '../src/diagnosis/string-expression.js';
import ts from 'typescript';
const env = new Map([['x',{value:' aB ',origins:['query']}],['y',{value:'Z4',origins:['code']}]]);
const evalText = (text:string,kotlin=false)=>{
  const expr = kotlinExpression(text);
  return expr && evaluateString(expr,env,kotlin);
};
test('受限字符串表达式保留来源、空格、顺序和重复变量',()=>{
  assert.deepEqual(evalText('("P-" + x.trim()).toUpperCase() + y'),{value:'P-ABZ4',origins:['query','code']});
  assert.deepEqual(evalText('y + x + y'),{value:'Z4 aB Z4',origins:['code','query']});
  assert.deepEqual(evalText('x.trim().lowercase()',true),{value:'ab',origins:['query']});
  for (const text of ['x.slice()', 'x.trim(y)','x?.trim()','x.trim?.()','x + z','x + 7','x - y',
    'x.toString()','this.x','"";run()','"Z".constructor()','"Z" + dangerous()','"Z".repeat()']) assert.equal(evalText(text),undefined,text);
  assert.equal(evalText('x.toUpperCase()',true),undefined);
  const file=parseSource("'P-' + x");
  assert.ok(file && ts.isExpressionStatement(file.statements[0]!));
  const exp=(file!.statements[0] as ts.ExpressionStatement).expression;
  assert.equal(evaluateString(exp,env)?.value,'P- aB ');
  assert.equal(evaluateString(exp,env,true),undefined);
});
test('输入必须明确、唯一且在可解释字符范围内',()=>{
  assert.equal(stringInputs('核对参数来自哪个输入。给定两端 query 为 " Lz "，code 为 "u3"。')?.get('query')?.value,' Lz ');
  assert.deepEqual([...stringInputs('给定 query 为 " aB "，code = "Z4"。')!.values()],
    [{value:' aB ',origins:['query']},{value:'Z4',origins:['code']}]);
  for (const question of ['给定 x 为 null。','给定 x 为 "a"，x 为 "b"。','给定 x 为 "a" + x。','给定 x 为 "a"\n另一题',
    '给定 x 为 "a$"。','给定 x 为 "a"，y 为 false。','分别为 "a"、"b"',
    '给定鸿蒙 x 为 "a"。','给定 x 为 "a"，Android y 为 "b"。',
    '给定 x 为 "a"。另一入口 y 为 "b"。']) assert.equal(stringInputs(question),undefined);
});
