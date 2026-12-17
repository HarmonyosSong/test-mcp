import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadRuntimeConfig } from '../src/config.ts';
import { ModelConfiguration } from '../src/model/configuration.ts';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { instructions, reviewIncidents } from '../src/evaluation/incident-review.ts';

const dir = resolve(process.argv[2]);
const read = async name => JSON.parse(await readFile(resolve(dir,name+'.json'),'utf8'));
const raw = await readFile(resolve(dir,'cases.jsonl'),'utf8');
const {profile} = await read('manifest');
const suites = ['incident-transfer','incident-fields','request-comparison','branch-recheck','incident-branch'];
const fixture = (await Promise.all(suites.map(async name =>
  (await readFile(new URL('../src/evaluation/datasets/'+name+'.jsonl',import.meta.url),'utf8')).trim()))).join('\n')+'\n';
if (profile !== 'incident' || fixture !== raw) throw new Error('Expected the fixed synthetic incident profile');
const names = process.argv.includes('--retest') ? ['legacy','candidate','retest'] : ['legacy','candidate'];
const runs = await Promise.all(names.map(read));
for (const run of runs.slice(1)) pairedSummary(raw,runs[0],run);
const config = new ModelConfiguration({filePath:loadRuntimeConfig().modelConfigFile});
await config.initialize();
const model = await config.languageModel();
const status = config.status();
if (Object.entries(runs[0].model).some(([key,value])=>status[key] !== value)) throw new Error('Model mismatch');
const result = await reviewIncidents(raw,runs,async body=>{
  const response = await model.doGenerate({
    prompt:[{role:'system',content:instructions},{role:'user',content:[{type:'text',text:body}]}],
    temperature:0,maxOutputTokens:2000,abortSignal:AbortSignal.timeout(60000),
  });
  return {text:response.content.flatMap(p=>p.type==='text'?[p.text]:[]).join(''),
    input:response.usage.inputTokens.total,output:response.usage.outputTokens.total};
});
const output = names.length===3?'content-retest.json':'content.json';
await writeFile(resolve(dir,output),JSON.stringify({...result,names,model:runs[0].model},null,2)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify({...result,runs:result.runs.map(({rows,...rest})=>rest)}));
if (result.runs.some(run=>run.unknown)) process.exitCode=1;
