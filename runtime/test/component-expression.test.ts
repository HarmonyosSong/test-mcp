import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { componentExpressionNote } from '../src/diagnosis/component-expression.js';

const widget='view/Card.ets';
function page(start:number,code:string,path=widget,complete=false) {
  return {start,path,code:code.split('\n'),complete,platform:'harmony'};
}
const open=`openItem() {
  const row = { id: ' first ', suffix: '-old' }
  let code = ' aB'
  code = ' cD'
  row.id = code
  row.suffix = '-z '
  this.submit((row.id + row.suffix).trim())
}`;
const submit=`submit(arg: string) {
  const block = 'stop'
  if (arg.startsWith(block)) return
  return Service.make(arg + '-x')
}`;
function source() {
  return new Map([
    ['imp',page(1,"import { Shop as Service } from '../net/Shop'")],
    ['open',page(103,open)],
    ['submit',page(6,submit)],
    ['api',page(1,`export class Shop {
  static make(code: string) {
    return { url: '/shop', data: { key: code.toUpperCase() } }
  }
}`,'net/Shop.ets',true)],
  ]);
}
const hint=(reads:ReturnType<typeof source>,question='从 openItem 追踪组装')=>
  componentExpressionNote(question,'/shop',reads);

test('在已读的独立方法内计算改写、拼接和返回条件，保留每段行号与原始编号',()=>{
  const pages=source();
  const value=JSON.parse(hint(pages)!.split('\n').at(-1)!);
  assert.deepEqual(value,{entry:'openItem',source:'open',lines:[103,104,105,106,107,108,109],
    input:'cD-z',method:'submit',methodSource:'submit',methodLines:[6,7,8,9],
    conditions:[{line:8,input:'cD-z',prefix:'stop',startsWith:false}],
    importSource:'imp',sourceOfKey:'api',keyLine:3,key:'key',inputToAssembly:'cD-z-x',result:'CD-Z-X'});
  pages.set('submit',page(6,submit.replace("'stop'","'cD'")));
  assert.match(hint(pages)!,/提前返回/);
  assert.doesNotMatch(hint(pages)!,/result|CD-Z-X/);
});

test('缺少绑定、不同平台、重名方法和页内截断时均放弃推演',()=>{
  for (const key of source().keys()) {
    const pages=source();
    pages.delete(key);
    assert.equal(hint(pages),undefined);
    pages.set(key,{...source().get(key)!,platform:'android'});
    assert.equal(hint(pages),undefined);
  }
  assert.equal(hint(source(),'reopenItem'),undefined);
  for (const [key,replacement] of [
    ['dup',page(20,submit)],['submit',page(6,submit,'view/Other.ets')],
    ['open',page(103,open.slice(0,-1))],['dup',page(1,"import { Other as Service } from '../net/Shop'")],
    ['api',{...source().get('api')!,complete:false}],['imp',page(1,"import { Shop } from '../net/Shop'")],
  ] as const) assert.equal(hint(source().set(key,replacement)),undefined);
});

test('存在别名、未知副作用、非法赋值和动态属性时不猜值',()=>{
  for (const body of [
    open.replace('let code','const code'),open.replace('row.id = code','row.id = transform(code)'),
    open.replace('row.id = code','const alias = row; alias.id = code'),
    open.replace('row.id = code','if (this.ready) row.id = code'),
    open.replace('row.id = code','row["id"] = code'),open.replace('row.id = code','mutate(row)'),
    open.replace('row.id = code','row.other = code'),open.replace('row.id = code','row.id = this.code'),
    open.replace("suffix: '-old'","suffix: row.id"),open.replace('this.submit','this.submit?.'),
    open.replace("suffix: '-old'","get suffix() { return '-x' }"),
  ]) assert.equal(hint(source().set('open',page(103,body))),undefined,body);
});
