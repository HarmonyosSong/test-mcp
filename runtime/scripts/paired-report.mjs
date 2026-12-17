import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { packets, version } from '../src/evaluation/incident-review.ts';
import { createHash } from 'node:crypto';

const dir = resolve(process.argv[2]);
const read = async file => JSON.parse(await readFile(resolve(dir,file),'utf8'));
const raw = await readFile(resolve(dir,'cases.jsonl'),'utf8');
const manifest = await read('manifest.json');
const budget = manifest.profile==='budget';
const flow = manifest.profile==='flow';
const factory = manifest.profile==='factory';
const stars = manifest.profile==='stars';
const upstream = manifest.profile==='upstream';
const fanout = manifest.profile==='fanout';
const namespace = ['namespace','hierarchy'].includes(manifest.profile);
const labels = upstream ? ['只续查直接调用','跨页追踪组件上游'] : fanout ? ['只预查首页','自动续查'] : factory ? ['跳过工厂候选','回读工厂候选'] :
  flow ? ['模型自行推演','提供静态推演表'] : budget ? ['固定六页','按余量回读'] : ['旧版','工作区快照'];
const legacy = await read('legacy.json');
const candidate = await read('candidate.json');
const summary = pairedSummary(raw,legacy,candidate);
const retest = process.argv.includes('--retest') ? await read('retest.json') : null;
const check = retest ? pairedSummary(raw,candidate,retest) : null;
if (manifest.dataset_sha256 !== summary.dataset_sha256) throw new Error('Dataset changed after launch');
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const num = x => x == null ? '—' : x.toLocaleString('zh-CN');
const time = x => x == null ? '—' : (x/1000).toFixed(1)+' 秒';
const names = {improved:'改善',regressed:'退步',both_pass:'均通过',both_fail:'均未通过'};
const scores = {
  expected_verdict_pass:'判定',required_terms_pass:'关键项',source_coverage_pass:'源码引用',correct_location:'定位位置',
  log_line_coverage_pass:'日志行',platform_coverage_pass:'平台覆盖',platform_source_coverage_pass:'各端源码',platform_line_coverage_pass:'指定行引用页覆盖',
  unsupported_conclusion:'结论缺证或矛盾',execution:'运行中断',review:'缺复核',verdict:'无判定',
};
const verdicts = {located:'已定位',probable:'可能定位',insufficient_evidence:'证据不足',tool_error:'工具异常',info_lookup:'信息查询'};
let content = '';
if (process.argv.includes('--content')) {
  const audit = await read(retest ? 'content-retest.json' : 'content.json');
  const runs = retest ? [legacy,candidate,retest] : [legacy,candidate];
  const labels = ['旧版','新版首轮','修正后复测'].slice(0,runs.length);
  const outcomes = {correct:'回答正确',incorrect:'关键错误',incomplete:'未答全',unknown:'未复核'};
  if (audit.version !== version || audit.dataset_sha256 !== summary.dataset_sha256 ||
      JSON.stringify(audit.model)!==JSON.stringify(candidate.model) || audit.runs.length!==runs.length) {
    throw new Error('Wrong content audit version, model or dataset');
  }
  const expected = packets(raw,legacy);
  const totals = runs.map((run,i)=>{
    const result = audit.runs[i];
    if (result.rows_sha256!==createHash('sha256').update(JSON.stringify(run.rows)).digest('hex') ||
        result.rows.length!==expected.length || result.rows.some((row,j)=>row.id!==expected[j].id ||
          row.expected!==expected[j].expected || !Object.hasOwn(outcomes,row.outcome))) {
      throw new Error('Content review does not match diagnosis run');
    }
    const correct = kind => result.rows.filter(row=>row.expected===kind && row.outcome==='correct').length;
    const ratio = kind => correct(kind)+' / '+expected.filter(row=>row.expected===kind).length;
    const tokens = run.rows.every(row=>Number.isFinite(row.input_tokens)&&Number.isFinite(row.output_tokens))
      ? run.rows.reduce((sum,row)=>sum+row.input_tokens+row.output_tokens,0) : null;
    const count = outcome => result.rows.filter(row=>row.outcome===outcome).length;
    return [ratio('resolved'),ratio('limited'),count('incorrect'),count('incomplete'),count('unknown'),
      num(tokens),num(tokens!=null && count('correct') ? Math.round(tokens/count('correct')) : null)];
  });
  const metrics = ['直接原因或本地结果正确','证据不足时准确回答','关键错误','未答全','未复核','诊断总 Token','每答对一轮的 Token'];
  content = `<h2>回答内容盲审</h2>
  <p>逐轮隐藏版本、判定和引用编号，用本轮及之前的问题、完整合成源码和日志核对回答。盲审与下方引用检查分开计分。共 ${num(audit.calls)} 次复核，使用 ${num(audit.tokens)} Token。诊断和复核使用同一模型，判断可能有共同偏差。</p>
  <table><thead><tr><th>检查项</th>${labels.map(label=>'<th>'+label+'</th>').join('')}</tr></thead>
  <tbody>${metrics.map((metric,i)=>'<tr><td>'+metric+'</td>'+totals.map(values=>'<td>'+values[i]+'</td>').join('')+'</tr>').join('')}</tbody></table>
  <h2>逐轮盲审意见</h2>${expected.map(({id},j)=>`<details><summary>${esc(id)} · ${audit.runs.map(run=>outcomes[run.rows[j].outcome]).join(' / ')}</summary>
    ${labels.map((label,i)=>'<aside>'+label+'　'+esc(audit.runs[i].rows[j].reason??'未完成复核')+'</aside>').join('')}</details>`).join('')}`;
}
const coverage = value=>value.required ? value.passed+' / '+value.required : '—';
const columns = [
  ['全部检查通过',x=>x.passed+' / '+x.turns],['题目要求通过',x=>x.hard_passed+' / '+x.turns],
  ['判定符合预期',x=>x.verdict_passed+' / '+x.turns],
  ['指定源码引用齐全',x=>coverage(x.source_citations)],['指定日志行引用齐全',x=>coverage(x.log_citations)],
  ['引用页覆盖各端指定行',x=>coverage(x.platform_line_citations)],
  ['完成调用链索引查询的轮次',x=>num(x.trace_turns)],['工具尝试',x=>num(x.tool_attempts)],
  ['缺证时误报已定位',x=>x.located_without_basis+' / '+x.abstention_cases],
  ['正向结论完成复核',x=>x.reviewed+' / '+x.positive],['被判缺证或矛盾',x=>x.unsupported+' / '+x.reviewed],
  ['证据不足且有工具引用的复核',x=>x.limited_reviewed+' / '+x.limited],['其中缺证或矛盾',x=>x.limited_unsupported+' / '+x.limited_reviewed],
  ['模型请求',x=>num(x.model_requests)],['输入 Token',x=>num(x.input_tokens)],['输出 Token',x=>num(x.output_tokens)],
  ['每通过一轮的 Token',x=>num(x.tokens_per_pass)],['耗时中位数',x=>time(x.median_ms)],['耗时 P90',x=>time(x.p90_ms)],
  ['额外复核请求',x=>num(x.review_calls)],['复核输入 / 输出 Token',x=>num(x.review_input_tokens)+' / '+num(x.review_output_tokens)],
];
function answer(row,score,title) {
  const audit = row.evidence_review;
  const issues = [...score.failed,...score.missing].map(k=>
    k==='review' && audit.status==='invalid_response' ? '复核格式无效' : scores[k]??k).join('、');
  return `<section><b>${title} · ${verdicts[row.verdict]??'无判定'}</b>
    <p>${esc(issues||'通过')} · ${time(row.elapsed_ms)} · ${num(row.model_requests)} 次请求</p>
${audit.reason?`<aside>复核意见　${esc(audit.reason)}</aside>`:''}
${audit.references?.length?`<details><summary>复核引用 · ${audit.references.length} 行</summary><pre>${esc(audit.references.map(ref=>ref.id+'  '+ref.text).join('\n'))}</pre></details>`:''}
    <pre>${esc(row.response)}</pre></section>`;
}
const declines = summary.comparison.paired.turns.filter(t => t.regressions.length);
const firstRun = upstream ? '跨页追踪首轮' : fanout ? '自动续查首轮' : stars ? '内置索引首轮' : factory ? '工厂回读首轮' : flow ? '提供静态推演表首轮' : budget ? '按余量回读首轮' : '首次工作区';
const followup = check ? `<h2>单独复测</h2>
<p>使用${firstRun}结果为基线，复测全部 ${check.candidate.turns} 轮。首次对照保留原分数，复测时的运行负载与首轮不同。</p>
<table><thead><tr><th>复测检查项</th><th>${firstRun}</th><th>复测</th></tr></thead><tbody>
${columns.map(([label,f])=>`<tr><td>${label}</td><td>${f(check.legacy)}</td><td>${f(check.candidate)}</td></tr>`).join('')}
</tbody></table>
<h2>${upstream||budget||flow||factory||stars||fanout||namespace ? '全部复测轮次' : '复测中变化或未通过的轮次'}</h2>
${check.pairs.flatMap((pair,i)=>!upstream && !budget && !flow && !factory && !stars && !fanout && !namespace && pair.change === 'both_pass' ? [] : [
  `<details><summary><span class="${pair.change}">${names[pair.change]}</span>${esc(pair.case_id)}</summary><pre>${esc(retest.rows[i].input)}</pre><div>${answer(candidate.rows[i],pair.legacy,firstRun)}${answer(retest.rows[i],pair.candidate,'复测')}</div></details>`
]).join('') || '无'}` : '';
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>诊断 Agent 逐轮对比</title><style>
body{overflow-wrap:anywhere;margin:auto;padding:32px 5vw 60px;max-width:1080px;background:#f5f6f4;color:#172c30;font:15px/1.6 system-ui;font-variant-numeric:tabular-nums}
h1{font-size:clamp(24px,4vw,34px);margin:.35em 0}h2{font-size:19px}small,p{color:#50666a}table,details{width:100%;background:white;border:1px solid #dbe2df;border-radius:12px;border-spacing:0}
td,th{text-align:right;padding:7px 16px;border-bottom:1px solid #edf1ee}th:first-child,td:first-child{text-align:left}th{background:#17383b;color:white}td:last-child{color:#006851;font-weight:600}
table{overflow:hidden}tr:nth-child(7) td,tr:nth-child(13) td{border-top:2px solid #cbdbd6}
details{margin-bottom:10px}summary{cursor:pointer;padding:13px;font-weight:600;overflow-wrap:anywhere}
.improved{color:#00795e}.regressed,.both_fail{color:#b34227}summary span{margin-right:12px}div{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;padding:14px}aside{padding:12px;background:#eaf4ef;border-radius:9px}
pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere;margin:12px 14px}section pre{margin:10px 0}
@media(max-width:640px){div{grid-template-columns:minmax(0,1fr)}section{min-width:0;overflow-wrap:anywhere}body{padding:18px 12px;font-size:13px}td,th{padding:6px}}
</style>
<small>RUNTIME　/　${esc(summary.model)}　·　${summary.cases} 个合成案例　·　${summary.pairs.length} 轮</small>
<h1>诊断 Agent 逐轮对比</h1>
<p>${upstream||budget||flow||factory||fanout?labels[0]:'冻结版本'} ${esc(manifest.legacy.slice(0,7))} 与${labels[1]} ${esc(manifest.candidate_ts_sha256.slice(0,10))} 共用同一模型、工具服务、题目与计分器。两版同时运行，耗时受并发负载影响。</p>
${upstream ? '<p>两组都使用工作区内置索引。仅切换预查在直接调用跨页时是否继续查询组件上游。模型仍可自行补查。</p>' : fanout ? '<p>两组使用相同的内置索引和分页接口。自动续查组在多入口问题中按需获取后续候选并合并源码窗口。两组均允许模型自行补查。</p>' : factory ? '<p>两组使用同一内置索引，仅切换预查是否采纳工厂返回值上的实例调用候选。两组均关闭字符串静态推演，保留自主查证。</p>' : flow ? '<p>两组都启用内置索引和按余量回读，仅切换是否提供基于完整源码的静态推演表。模型可以放弃填表。</p>' : budget ? '<p>两组均使用同一工作区的内置索引，仅切换调用方读取策略。命中候选仍须核对实际交付的源码。</p>' : manifest.modes ? '<p>冻结版使用文本导航，工作区启用内置索引。完成索引查询只表示工具返回成功，调用关系仍需回读源码核实。</p>' : ''}
<table><thead><tr><th>检查项</th><th>${labels[0]}</th><th>${labels[1]}</th></tr></thead><tbody>
${columns.map(([label,f])=>`<tr><td>${label}</td><td>${f(summary.legacy)}</td><td>${f(summary.candidate)}</td></tr>`).join('')}
</tbody></table>
<p>题目要求包含判定、关键词和指定引用。全部检查还要求正向判断和纳入复核的证据不足回答均有完整复核，且未被判缺证。模型复核可能误判，合成题通过率不能推算线上正确率。摊销用量按全部诊断输入与输出之和除以通过轮数，复核开销另计。</p>
${content}
${followup}
<h2>首次对照　${summary.improved} 轮转为通过 · ${summary.regressed} 轮转为未通过</h2>
${declines.length ? '<aside>单项退步　'+esc(declines.map(t=>t.case_id+'（'+t.regressions.map(k=>scores[k]??k).join('、')+'）').join('，'))+'</aside>' : ''}
${summary.pairs.map((pair,i)=>`<details><summary><span class="${pair.change}">${names[pair.change]}</span>${esc(pair.case_id)}</summary><pre>${esc(candidate.rows[i].input)}</pre><div>${answer(legacy.rows[i],pair.legacy,labels[0])}${answer(candidate.rows[i],pair.candidate,labels[1])}</div></details>`).join('')}
</html>`;
await writeFile(resolve(dir,'paired.json'),JSON.stringify(summary,null,2)+'\n',{mode:0o600});
if (check) await writeFile(resolve(dir,'retest-paired.json'),JSON.stringify(check,null,2)+'\n',{mode:0o600});
await writeFile(resolve(dir,'index.html'),html+'\n',{mode:0o600});
console.log(JSON.stringify({legacy:summary.legacy,candidate:summary.candidate,improved:summary.improved,regressed:summary.regressed},null,2));
