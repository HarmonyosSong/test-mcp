import assert from 'node:assert/strict';
import test from 'node:test';
import { KotlinDependencies } from '../src/diagnosis/kotlin-dependencies.js';

const page = (content:string,path='view/Screen.kt') => ({path,
  content:content.split('\n').map((line,index)=>`${index+1}: ${line}`).join('\n')});

test('explicit invoked aliases navigate by original name and remain candidates',()=>{
  const queue = new KotlinDependencies();
  assert.deepEqual(queue.next('android',page('import sample.net.normalize as prepare\nfun show() = prepare(input)')),
    [{symbol:'normalize',path:'view/Screen.kt',depth:0,dependency:true}]);
  assert.deepEqual(queue.next('android',page('import sample.net.normalize as prepare\nprepare(input)')),[]);
});

test('import pages can precede calls and unused imports do not spend the bound',()=>{
  const queue = new KotlinDependencies();
  assert.deepEqual(queue.next('android',page('import a.unused\nimport a.encode as convert')),[]);
  assert.equal(queue.next('android',page('convert(value)'))[0]?.symbol,'encode');
  assert.equal(queue.next('android',page('import b.second\nsecond(value)'))[0]?.symbol,'second');
  assert.deepEqual(queue.next('android',page('import c.third\nthird(value)')),[]);
  assert.equal(queue.next('harmony',page('import c.third\nthird(value)')).length,1);
});

test('comments, literal text, wildcard imports and member calls do not navigate',()=>{
  const queue = new KotlinDependencies();
  assert.deepEqual(queue.next('android',page('import a.clean\nimport a.*\n// clean(x)\nval text = "clean(x)"\nobjectValue.clean(x)')),[]);
  assert.deepEqual(queue.next('android',page('/* import a.fake\nfake(x) */')),[]);
  assert.deepEqual(queue.next('android',page('import a.clean\nclean(x)','Screen.ts')),[]);
});

test('colliding aliases preserve both imported symbol candidates',()=>{
  const queue=new KotlinDependencies();
  const hints=queue.next('android',page('import alpha.first as runIt\nimport beta.second as runIt\nrunIt(value)'));
  assert.deepEqual(hints.map(hint=>hint.symbol),['first','second']);
});
