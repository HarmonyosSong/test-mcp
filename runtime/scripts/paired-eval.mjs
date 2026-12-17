// Run the pre-workbench TS runtime and the worktree with one fixed evaluator,
// installed dependencies, skills, MCP services and isolated synthetic fixtures.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const legacy = '7e5b4c1f6360ff30cfc0222f05e325b95f1c8115';
const profiles = {
  general: ['investigation', 'request-trace', 'version-provenance', 'client-comparison',
    'claim-scope', 'client-callers', 'transfer'],
  imports: ['default-imports'],
  packages: ['package-routes'],
  stars: ['star-routes'],
  fanout: ['caller-fanout'],
  local: ['local-callers','caller-fanout'],
  namespace: ['namespace-callers'],
  hierarchy: ['inherited-callers'],
  components: ['component-pages'],
  upstream: ['upstream-pages'],
  budget: ['caller-budget'],
  flow: ['string-flow'],
  factory: ['factory-calls'],
  source: ['source-read-gaps', 'caller-pages', 'client-callers'],
  incident: ['incident-transfer', 'incident-fields', 'request-comparison', 'branch-recheck', 'incident-branch'],
};
const profile = process.argv[3] ?? 'general';
if (!Object.hasOwn(profiles,profile) || process.argv.length > 4) throw new Error('Choose '+Object.keys(profiles).join(', '));
const suites = profiles[profile];
const runtime = resolve(root,'runtime');
const output = process.argv[2];
if (!output || !/^[a-zA-Z0-9_-]+$/.test(output)) {
  throw new Error('Supply a new run name to write .data/evals/<name>');
}
const folder = resolve(root,'.data/evals',output);
await mkdir(resolve(root,'.data/evals'),{recursive:true});
await mkdir(folder);
const scratch = await mkdtemp(resolve(root,'.data/paired-'));
const dataset = resolve(folder,'cases.jsonl');

async function patch(path, before, after) {
  const code = await readFile(path,'utf8');
  if (code.split(before).length !== 2) throw new Error('Unexpected instrumentation site in ' + path);
  await writeFile(path,code.replace(before,after));
}

// The frozen registry emits the same ev-IDs but lacks delivery metadata.
// Collect its original tool bodies separately. Add coverage to snapshot copies
// only, never to a model-facing tool result or the agent's validation logic.
async function instrument(base) {
  const agent = resolve(base,'src/diagnosis/agent.ts');
  const observations = resolve(base,'src/diagnosis/observations.ts');
  await patch(agent,'      inputTexts: userTexts,','      inputTexts: userTexts, onFixtureObservation: input.onFixtureObservation,');
  await patch(observations, '    this.inputTexts =', '    this.onFixtureObservation = options.onFixtureObservation;\n    this.inputTexts =');
  await patch(observations, '  private add(entry:', '  private readonly delivery = new Map();\n  private add(entry:');
  await patch(observations, 'entries: [...this.entries.values()],', `entries: [...this.entries.values()].map(e => this.delivery.has(e.id)
    ? {...e, observation_context:{...e.observation_context,...this.delivery.get(e.id)}} : e),`);
  await patch(observations, '      evidenceRefs.push(entry);', String.raw`      if (name === 'parse_hilog') {
        const original = arguments_.log_text.split(/\r?\n/)[Number(line)-1]?.trim();
        if (original === text.trim() && this.inputTexts.some(t=>t.split(/\r?\n/).some(l=>l.trim()===original))) {
          this.delivery.set(entry.id,{line_sha256:sha256(original)});
          this.onFixtureObservation?.(entry.id,text);
        }
      } else {
        const lines = text.split('\n');
        if (name === 'read_project_file' && Number.isSafeInteger(line) && line > 0 &&
            Number.isSafeInteger(row.end_line) && lines.length === row.end_line-line+1 &&
            lines.every((l,i)=>l.startsWith((line+i)+': '))) this.delivery.set(entry.id,{delivered_end_line:row.end_line});
        this.onFixtureObservation?.(entry.id,text,name === 'read_project_file' ? row : undefined);
      }
      evidenceRefs.push(entry);`);
}

async function hashTree(base) {
  const hash = createHash('sha256');
  for (const name of (await readdir(base,{recursive:true})).sort()) {
    if (!name.endsWith('.ts')) continue;
    hash.update(name).update('\0').update(await readFile(resolve(base,name))).update('\0');
  }
  return hash.digest('hex');
}

// The frozen Runtime only supports text navigation. Keep the external engine
// disabled on both sides when comparing it with the current builtin mode.
const budget = profile==='budget';
const sameRuntime = budget || profile==='upstream' || profile==='fanout' || profile==='flow' || profile==='factory';
const modes = sameRuntime ? {legacy:'builtin',candidate:'builtin'} :
  ['imports','packages','stars','local','namespace','hierarchy','components'].includes(profile) ? {legacy:'fast',candidate:'builtin'} : undefined;
function execute(base, report, mode) {
  const env = {...process.env,HARMONY_AGENT_STRING_FLOW_ENABLED:profile==='flow'?'true':'false',
    ...(mode ? {HARMONY_AGENT_CODE_INDEX_MODE:mode,HARMONY_AGENT_CODE_INDEX_COMMAND:''} : {})};
  return new Promise((done,fail) => {
    const child = spawn(process.execPath,['--import','tsx','src/evaluation/cli.ts','--live',dataset,
      '--output',report,'--review-evidence'],{cwd:base,env,stdio:['ignore','ignore','inherit']});
    child.once('error',fail);
    child.once('close',async code=>{
      try {
        const run = JSON.parse(await readFile(report,'utf8'));
        if (![0,1].includes(code) || !run.complete || run.expected_turns !== run.rows.length) throw new Error('Incomplete run ' + report);
        done(code);
      } catch (error) { fail(error); }
    });
  });
}

async function frozenRuntime(old,current) {
  const archive = execFileSync('git',['archive',legacy,'runtime/src','runtime/package.json','runtime/tsconfig.json','runtime/contracts'],
    {cwd:root,maxBuffer:32*1024*1024});
  execFileSync('tar',['-xf','-','-C',scratch],{input:archive});
  await instrument(old);
  for (const file of ['evaluation/live.ts','evaluation/cli.ts','evaluation/evidence-review.ts']) {
    await cp(resolve(current,'src',file),resolve(old,'src',file));
  }
  // Scoring helpers come from the candidate. They operate on returned data
  // and are not imported into the legacy diagnosis implementation.
  for (const file of ['active-topic.ts','investigation.ts']) {
    await symlink(resolve(current,'src/diagnosis',file),resolve(old,'src/diagnosis',file));
  }
}

try {
  const old = resolve(scratch,'runtime');
  const current = resolve(scratch,'candidate');
  for (const file of ['src','package.json','tsconfig.json','contracts']) {
    await cp(resolve(runtime,file),resolve(current,file),{recursive:true});
  }
  if (sameRuntime) {
    // Keep the two copies identical except for the feature under test.
    await cp(current,old,{recursive:true});
    if (profile==='upstream') await patch(resolve(old,'src/diagnosis/agent.ts'),
      '? {expand_components:true} : {}', '? {} : {}');
    else if (profile==='fanout') await patch(resolve(old,'src/diagnosis/agent.ts'),
      "const plan = graph.plan ?? (enumerateCallers &&", "const plan = graph.plan ?? (false && enumerateCallers &&");
    else if (profile==='factory') await patch(resolve(old,'src/diagnosis/graph-callers.ts'),
      "if (receiver && row.binding==='factory_return') {",
      "if (receiver && row.binding==='factory_return') return [];\n    if (receiver && row.binding==='factory_return') {");
    else if (!budget) await patch(resolve(old,'src/diagnosis/agent.ts'),'const flowTable = flowFiles &&','const flowTable = false &&');
    else await patch(resolve(old,'src/diagnosis/agent.ts'),"currentQuestion,args.target,'adaptive')",
      "currentQuestion,args.target,'fixed')");
  } else await frozenRuntime(old,current);
  for (const base of [old,current]) await symlink(resolve(runtime,'node_modules'),resolve(base,'node_modules'),'dir');
  const raw = (await Promise.all(suites.map(async name =>
    (await readFile(resolve(current,'src/evaluation/datasets',name+'.jsonl'),'utf8')).trim()))).join('\n')+'\n';
  await writeFile(dataset,raw,{mode:0o600});
  const manifest = {legacy:sameRuntime ? await hashTree(resolve(old,'src')) : legacy,
    candidate_ts_sha256:await hashTree(resolve(current,'src')),
    dataset_sha256:createHash('sha256').update(raw).digest('hex'), profile, suites, modes};
  await writeFile(resolve(folder,'manifest.json'), JSON.stringify(manifest,null,2)+'\n');
  console.log(JSON.stringify(manifest));
  const results = await Promise.allSettled([
    execute(old,resolve(folder,'legacy.json'),modes?.legacy),
    execute(current,resolve(folder,'candidate.json'),modes?.candidate),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  execFileSync(process.execPath,['--import','tsx','scripts/paired-report.mjs',folder],{cwd:runtime,stdio:'inherit'});
  if (results[1].value !== 0) process.exitCode = 1;
} finally {
  await rm(scratch,{recursive:true,force:true});
}
