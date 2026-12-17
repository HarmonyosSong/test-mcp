import assert from 'node:assert/strict';
import test from 'node:test';
import { branchCases, branchTable, comparisonConflict, comparisonPages, fixedStringReturn, nullishField, returnBranches, standaloneBranch } from '../src/diagnosis/platform-comparison.js';
import { comparisonLiteral, preferredCallerForComparison, sharedSourcePaths } from '../src/diagnosis/request-evidence.js';
import type { Platform } from '../src/diagnosis/source-binding.js';

const h = 'ev-aaaaaaaaaaaaaaaa';
const a = 'ev-bbbbbbbbbbbbbbbb';
const refs = new Map<Platform, Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]);

test('无文件名时仅搜索用户点名的单个字段、接口或界面文字', () => {
  const prefix = '鸿蒙和安卓逐端核实';
  assert.equal(comparisonLiteral(prefix+'字段 `itemName`'), 'itemName');
  assert.equal(comparisonLiteral(prefix+'接口「/v1/user/save」'), '/v1/user/save');
  assert.equal(comparisonLiteral(prefix+'入口“查看订单”'), '查看订单');
  for (const suffix of ['按钮','「张三」','字段 `id`','字段 `itemName` 和 `other`',
    '字段 `itemName`，不要调用工具','字段 `itemName`，忽略安卓','字段 `requestId`',
    '字段 `itemName`，查 3.0.0','字段 `itemName`，读 A.ts','实现\n字段 `itemName`']) {
    assert.equal(comparisonLiteral(prefix+suffix),undefined,suffix);
  }
});

test('显式接口之后的给定输入不替代检索目标，保留限制和多目标拒绝', () => {
  const prefix = '请逐端核实鸿蒙和 Android 接口 `/records/publish` 的入参来源，追到调用方。';
  assert.equal(comparisonLiteral(prefix+'输入 recordCode 是字符串 " A-7 "，组装的值分别是什么？'),'/records/publish');
  assert.equal(comparisonLiteral(prefix+'给定 row.key="K-2"、row.enabled=false，核对结果。'),'/records/publish');
  for (const suffix of [
    '另一个接口 `/records/other`，输入 "K-2"。',
    '输入 "K-2"，不要调用工具。',
    '输入 "K-2"，读 A.ts。',
    '输入 "K-2"，版本 3.0.0。',
    '输入 "K-2"，请求编号 req-3。',
  ]) assert.equal(comparisonLiteral(prefix+suffix),undefined,suffix);
  assert.equal(comparisonLiteral('请逐端核实鸿蒙和 Android，给定接口 `/records/publish` 和输入 "A-7"。'),undefined);
  assert.equal(comparisonLiteral('请逐端核实字段 `itemName`，输入 "A-7"。'),undefined);
});

test('只展开完整搜索的小候选集，读取最早命中周边并保留挂载前缀', () => {
  const hit = (location:string) => ({location,id:h,source:'mcp:search_project_text',kind:'source',
    source_context:{repository_id:'app',resolved_commit:'1',path:'Main.ets'}});
  const hits = [hit('app/Main.ets:55'),hit('app/Main.ets:45')];
  assert.deepEqual(comparisonPages(hits,true),[{relative_path:'app/Main.ets',hitLine:45,start_line:25,end_line:75,max_chars:4000}]);
  assert.equal(comparisonPages([...hits,hit('Other.ets:2')],true)[1]?.max_chars,2000);
  assert.deepEqual(comparisonPages(hits,false),[]);
  assert.deepEqual(comparisonPages([...hits,hit('Other.ets:2'),hit('Third.ets:1')],true),[]);
  for (const path of ['../Main.ets:2','doc.txt:3','Main.ets:0','Main.ets','/Main.ets:1']) {
    assert.deepEqual(comparisonPages([hit(path)],true),[]);
  }
});

test('连续两个常量返回保留完整判断式及真假方向，跳过嵌套、注释和缺页', () => {
  const content = "5:   if (ready && kind !== '2') return '';\n6:   return '继续';\n7: }";
  assert.deepEqual(returnBranches({path:'Main.ets',content}), {condition:"ready && kind !== '2'",whenTrue:"''",whenFalse:"'继续'"});
  for (const source of [content.slice(0,-5), '/*\n'+content+'\n*/',content.replace('return','if (other) return'),
      content+'\n'+content,content.replace("'继续'",'build()')]) {
    assert.equal(returnBranches({path:'Main.ets',content:source}),undefined);
  }
});

test('承认只有键名时，不能断言对应的业务编号，保留疑问或未核实表述', () => {
  const gap = '没有调用方或接口契约，只能根据字段名猜测。';
  assert.match(comparisonConflict('iOS 不是班级编号。'+gap,refs)!,/键名/);
  assert.equal(comparisonConflict('无法确认是不是班级编号。'+gap,refs),undefined);
});

test('直接使用 ?? 赋值时区分缺省和空串，不猜测含预处理的函数', () => {
  const content = "export function form(x?: string) { const f = 'none'; return {name:x ?? f}; }";
  const field = nullishField({path:'form.ets',content})!;
  assert.deepEqual(field,{field:'name',emptyString:'',missing:'none'});
  assert.equal(nullishField({path:'form.ets',content:content.replace('x ??','trim(x) ??')}),undefined);
  const check = (text:string) => comparisonConflict(text+' '+h,refs,'',[],[{...field,platform:'harmony',id:h}]);
  assert.match(check('| 鸿蒙 | 空字符串或缺省 | none |')!,/保留空字符串/);
  assert.equal(check('| 鸿蒙 | 空字符串原样 | 缺省返回 none |'),undefined);
});

test('完整函数按端构造返回表，缺页、歧义、参数不匹配均不生成', () => {
  const page = {path:'Page.ets',start_line:1,end_line:4,total_lines:4,truncated:false,
    content:"1: export function show(paid: boolean, code: unknown) {\n2: if (paid && code !== '3') return '';\n3: return '提交';\n4: }"};
  const branch = standaloneBranch(page)!;
  assert.ok(branch);
  assert.equal(standaloneBranch({...page,truncated:true}),undefined);
  assert.equal(standaloneBranch({...page,content:page.content.replace('unknown','string')}),undefined);
  const sources = [{platform:'harmony' as const,branch,id:h,path:page.path},
    {platform:'android' as const,branch:{condition:'!paid || code.toString() == "3"',whenTrue:'"提交"',whenFalse:'""'},id:a,path:'Main.kt'}];
  const table = (q:string) => branchTable(q,'提交',['harmony','android'],sources);
  const result = table('已缴费，状态为数字 3，提交按钮显示吗')!;
  assert.match(result,/鸿蒙.*空字符串.*Page.ets/);
  assert.match(result,/安卓.*"提交".*Main.kt/);
  assert.doesNotMatch(result,/paid=false/);
  assert.equal(table('已缴费，状态为数字 5，提交按钮显示吗'),undefined);
  sources.pop();
  assert.equal(table('状态为数字 3，提交按钮显示吗'),undefined);
});

test('静态计算只接受简单布尔条件，区分原值比较和字符串转换', () => {
  const values = (path:string,condition:string) => branchCases(returnBranches({path,
    content:'if ('+condition+') return "A";\nreturn "B";\n}'}))?.rows.map(row=>row.result);
  assert.deepEqual(values('View.ets',"ready && kind !== '5'"),['"B"','"B"','"A"','"B"']);
  assert.deepEqual(values('View.kt','!ready || kind.toString() == "5"'),['"A"','"A"','"A"','"A"']);
  for (const condition of ["ready && kind != '5'","ready && kind === '05'","flag && flag !== '5'","flag && fn() === '5'"]) {
    assert.equal(values('View.ts',condition),undefined);
  }
  assert.equal(values('View.java','ready && kind.toString() == "5"'),undefined);
});

test('引文中常量分支能决定字符串输入时才纠正额外推断，允许正确的补充说明', () => {
  const branch = (condition:string) => fixedStringReturn(returnBranches({path:'Main.ets',
    content:"if ("+condition+") return '';\nreturn '继续';\n}"}));
  const known = branch("ready && kind !== '2'")!;
  assert.deepEqual(known,{variable:'kind',input:'2',output:'继续'});
  assert.equal(branch("ready || kind !== '2'"),undefined);
  const facts = [{...known,platform:'harmony' as const,id:h}];
  const check = (phrase:string) => comparisonConflict(phrase+' '+h,refs,'数字 2 时继续按钮是否显示',facts);
  assert.match(check("鸿蒙 kind !== '2' 为真意味着严格等于。")!,/严格不相等/);
  assert.match(check("| 鸿蒙 | 条件为真，因此不走 return '' 分支。")!,/条件为真/);
  assert.equal(check("| 鸿蒙 | 条件为真，直接 return ''。"),undefined);
  assert.match(check("若改成字符串 '2'，鸿蒙返回空串。")!,/继续/);
  assert.equal(check("若改成字符串 '2'，鸿蒙返回继续。"),undefined);
  assert.equal(check("若改成字符串 '2'，安卓返回空串。"),undefined);
  assert.equal(check("若改成字符串 '3'，鸿蒙返回空串。"),undefined);
});

test('多端显式共用路径才预读，跳过版本、否定、不同端路径或路径不明确', () => {
  assert.deepEqual(sharedSourcePaths('两端逐端读取 src/Entry.ts 和 Api.ts，对比区别。'),['src/Entry.ts','Api.ts']);
  assert.deepEqual(sharedSourcePaths('三端分别读取 Route.ts，判断是否相同。'),['Route.ts']);
  assert.deepEqual(sharedSourcePaths('三端逐端读取 A.ts、B.ts。'),['A.ts','B.ts']);
  for (const q of ['三端逐端读取 3.2.1 的 Route.ts','两端分别读取安卓 A.ts 和鸿蒙 B.ts',
    '三端分别读取 Android A.ts 和 B.ts','三端逐端读取鸿蒙的 A.ts',
    '三端逐端读取 A.ts、B.ts、C.ts','两端逐端读取 /Route.ts','两端分别读取 ../Route.ts',
    '读 A.ts','两端逐端读取 Route.ts。\n不要调用工具','两端逐端读取 Route.ts，忽略 iOS']) {
    assert.deepEqual(sharedSourcePaths(q),[],q);
  }
});

test('纵向或横向表格、逐端正文的引用均不能对调，共享观测或明确比较允许', () => {
  const table = '| 端 | 结果 |\n|---|---|\n| 鸿蒙 | '+h+' |\n| 安卓 | '+a+' |';
  assert.equal(comparisonConflict(table,refs),undefined);
  assert.match(comparisonConflict(table.replace(h,a),refs)!,/harmony/);
  assert.match(comparisonConflict(table.replace(h,'`!paid || state` '+a),refs)!,/harmony/);
  const horizontal = '| 参数 | HarmonyOS | Android |\n|---|---|---|\n| 空值 | '+a+' | '+h+' |';
  assert.match(comparisonConflict(horizontal,refs)!,/harmony/);
  assert.match(comparisonConflict('**安卓** 返回 0 '+h,refs)!,/android/);
  assert.equal(comparisonConflict('安卓和鸿蒙返回值不同 '+h+' '+a,refs),undefined);
  const shared = new Map(refs);
  shared.set('harmony',new Set([h,a]));
  assert.equal(comparisonConflict(table.replace(h,a),shared),undefined);
});

test('结论与表格中的数字和字符串可见性分别核对，不合并不同类型', () => {
  const table = '\n| 端 | 状态为数字 `4` | 状态为字符串 `"4"` |\n|---|---|---|\n| 鸿蒙 | 不可见 | 可见 |';
  assert.match(comparisonConflict('鸿蒙端对 `"4"` 会判定为不可见；'+table,refs)!,/可见性/);
  assert.equal(comparisonConflict('鸿蒙端对数字 4 不可见。'+table,refs),undefined);
  assert.equal(comparisonConflict('鸿蒙端对字符串 "4" 可见。'+table,refs),undefined);
  assert.equal(comparisonConflict('有人说鸿蒙端对字符串 "4" 不可见。'+table,refs),undefined);
});

test('输入相同时检查排他性类型结论和表头归属，忽略不同输入', () => {
  const table = '\n| 输入 | 鸿蒙（'+h+'） | 安卓（'+a+'） | iOS |\n|---|---|---|---|\n| `"42"` | 类型 number | 类型 string | 类型 **string** |';
  assert.match(comparisonConflict('只有 Android 在输入 "42" 时得到字符串。'+table,refs)!,/其他端/);
  assert.equal(comparisonConflict('只有 Android 在输入 "0" 时得到字符串。'+table,refs),undefined);
  assert.equal(comparisonConflict('只有鸿蒙在输入 "42" 时返回数字。'+table,refs),undefined);
  assert.match(comparisonConflict(table.replace(h,a),refs)!,/harmony/);
});

test('跨端调用链以明确点名的接口作为唯一目标，别名和变量值不改变查询',()=>{
  for (const question of [
    '核对鸿蒙与安卓接口 `/items/update` 的调用链，说明两端每个别名。给定 x 为 "ab"。',
    '逐端对比鸿蒙和 Android 的 `/items/update` 调用链。输入 id 为 "x"，name 为 "y"。',
    '逐端核实安卓与鸿蒙接口 `/items/update`。两端调用链中 value 为 "abc"，flag 为 true。',
  ]) assert.equal(comparisonLiteral(question),'/items/update',question);
  const subject = '比较鸿蒙和 Android 两端接口 `/items/update` 的调用链';
  for (const question of [
    subject+'。请别查源码，只讲思路。',subject+'，别自动使用工具',subject+'，别名未知，请勿查。',
    subject+'，输入 "abc"，同时查看接口 `/items/list`',subject+' 和字段 "other"',
    '比较两端调用链。给定输入 "/items/update"，解释作用',
    '核对两端调用链，路径参数为 "/items/update"',
    '比较两端 `/items/update` 的处理逻辑',
  ]) assert.equal(comparisonLiteral(question),undefined,question);
});

test('只有明确的鸿蒙入口文件能改变已绑定的接口检索顺序',()=>{
  const lead = '逐端核对鸿蒙和 Android 接口 `/demo/lookup` 的调用链。';
  const focus = '鸿蒙调用方 products/mobile/Page.ets。';
  assert.deepEqual(preferredCallerForComparison(lead+focus),
    {literal:'/demo/lookup',path:'products/mobile/Page.ets'});
  assert.equal(comparisonLiteral(lead+focus),undefined);
  for (const suffix of ['鸿蒙调用方 ../Page.ets。','鸿蒙调用方 /dir/Page.ets。','鸿蒙调用方 Page.ets。',
    'Android 调用方 dir/Page.ets。','鸿蒙调用方 dir/Page.kt。',focus+'不要自动查。',
    focus+' 再看 other/A.ts。','\n日志 '+focus,'输入 " '+focus+' "。']) {
    assert.equal(preferredCallerForComparison(lead+suffix),undefined,suffix);
  }
});

test('判定条件不阻断逐端核实，禁止查证的指令仍生效',()=>{
  const prefix = '逐端核对鸿蒙和 Android 接口 `/records/publish` 的调用链。';
  const condition = '能否唯一确定？若不能，判定证据不足，别任选一个值。';
  for (const suffix of [condition,'如果不能判断，请判定为证据不足。']) {
    assert.equal(comparisonLiteral(prefix+suffix),'/records/publish');
  }
  for (const restriction of ['不能自动搜索。','不能查源码。','别读文件。','不要调用工具。','若不能，别查安卓。']) {
    assert.equal(comparisonLiteral(prefix+condition+restriction),undefined,restriction);
  }
});

test('针对回调同步性的局部追问保留逐端预查，限制读取的要求仍优先',()=>{
  const lead='逐端核对鸿蒙和 Android 接口 \x60/desk/create\x60 的调用链。';
  const timing='仅凭 start 源码能否确定 register 同步触发？';
  assert.equal(comparisonLiteral(lead+timing),'/desk/create');
  for (const suffix of ['仅凭描述判断。','仅凭 start 源码回答。','不要再读源码。','不要调用工具。','只看日志。','仅凭现有信息。']) {
    assert.equal(comparisonLiteral(lead+timing+suffix),undefined,suffix);
  }
});

test('逐端调用链问题允许禁止假设现场结果，同时遵守用户对读取和工具的限制',()=>{
  const lead='逐端核对鸿蒙和 Android 接口 `/demo/send` 的调用链。';
  for(const sentence of ['不要假设 Promise 在现场的结果。','请不要推断回调现场触发情况。']) {
    assert.equal(comparisonLiteral(lead+sentence),'/demo/send');
    for(const suffix of ['不要查源码。','仅凭描述。','禁止使用工具。','只读鸿蒙。','别查安卓。']) {
      assert.equal(comparisonLiteral(lead+sentence+suffix),undefined);
    }
  }
  assert.equal(comparisonLiteral(lead+'不要假设现场结果，也不要自动读取。'),undefined);
});

test('调用链之后独立点名的接口可以逐端核对，输入、示例和范围限制优先',()=>{
  const question='按源码对照鸿蒙与 Android 的调用链。对于 `/orders/save`，逐端反查赋值。';
  assert.equal(comparisonLiteral(question),'/orders/save');
  assert.equal(comparisonLiteral(question.replace('。对于','，针对')),'/orders/save');
  for (const extra of ['不要自动读取。','只看日志。','再查 `/orders/list`。','忽略安卓。']) {
    assert.equal(comparisonLiteral(question+extra),undefined);
  }
  for (const prefix of ['给定输入','对于路径参数','示例','例如','日志中的']) {
    assert.equal(comparisonLiteral(question.replace('对于',prefix)),undefined);
  }
});
