import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

import { CapabilityMcp } from '../src/capabilities/mcp.js';
import { loadRuntimeConfig } from '../src/config.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';

type SearchPage = {
  matches: Array<{ path: string; line: number; excerpt: string }>;
  next_cursor: string | null;
};

test('实际源码 MCP 的长行命中逐字交付并登记对应行的观测', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'source-excerpt-'));
  const lines = ['x'.repeat(800) + 'actualNeedle()' + 'y'.repeat(800), '  actualNeedle()  '];
  await writeFile(resolve(directory, 'long.js'), lines.join('\n'));
  try {
    const config = loadRuntimeConfig({ HARMONY_AGENT_CODE_INDEX_COMMAND: '' });
    const session = await new CapabilityMcp(config).createRepositorySession('excerpt-test', directory);
    try {
      const tool = session.toolsets.repository?.search_project_text as unknown as {
        execute: (args: Record<string, unknown>, context: unknown) => Promise<SearchPage>;
      };
      assert.ok(tool?.execute);
      const args = { query: 'actualNeedle()', limit: 1 };
      const first = await tool.execute(args, {});
      assert.equal(first.matches.length, 1);
      assert.equal(first.matches[0]?.line, 1);
      assert.equal(first.matches[0]?.excerpt.length, 500);
      assert.ok(first.matches[0]?.excerpt.includes(args.query));
      assert.ok(lines[0]!.includes(first.matches[0]!.excerpt));
      assert.ok(first.next_cursor);
      const raw = new Map<string, string>();
      const registry = new ObservationRegistry({ onFixtureObservation: (id, text) => raw.set(id, text) });
      const captured = registry.capture('search_project_text', args, first) as {
        evidence_refs: Array<{ id: string; location: string }>;
      };
      assert.equal(captured.evidence_refs.length, 1);
      const reference = captured.evidence_refs[0]!;
      assert.equal(reference.location, 'long.js:1');
      assert.equal(raw.get(reference.id), first.matches[0]!.excerpt);
      const second = await tool.execute({ query: args.query, cursor: first.next_cursor }, {});
      assert.deepEqual(second.matches, [{ path: 'long.js', line: 2, excerpt: 'actualNeedle()' }]);
      assert.equal(second.next_cursor, null);
    } finally {
      await session.client.disconnect();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('真实 MCP 截断页按游标续读搜索行，登记行范围不提前覆盖目标', async () => {
  const { continueToSearchHit } = await import('../src/diagnosis/source-read.js');
  const { RoundGuard } = await import('../src/diagnosis/round-guard.js');
  const directory = await mkdtemp(resolve(tmpdir(), 'source-read-'));
  const lines = Array.from({length:100},(_,i)=>i===49?'return actualNeedle();':'// '+'x'.repeat(120));
  await writeFile(resolve(directory,'Call.ts'),lines.join('\n'));
  try {
    const session = await new CapabilityMcp(loadRuntimeConfig({HARMONY_AGENT_CODE_INDEX_COMMAND:''}))
      .createRepositorySession('read-continuation-test',directory);
    try {
      const search = session.toolsets.repository?.search_project_text as unknown as {
        execute:(args:Record<string,unknown>,context:unknown)=>Promise<SearchPage>;
      };
      const found = await search.execute({query:'actualNeedle'},{});
      assert.equal(found.matches[0]?.line,50);
      const registry = new ObservationRegistry();
      const guard = new RoundGuard({observations:registry});
      const read = guard.wrap(session.toolsets.repository!.read_project_file!, 'repository','read_project_file');
      assert.ok(read.execute);
      const args = {relative_path:'Call.ts',start_line:30,end_line:80,max_chars:2000};
      type Page = {start_line:number;end_line:number;content:string;coverage_hint?:string};
      type Result = {result:Page;evidence_refs:Array<{id:string}>};
      const first = await read.execute(args,{}) as Result;
      assert.ok(first.result.end_line < 50);
      assert.match(first.result.coverage_hint!,/next_line/);
      const firstRef = registry.get(first.evidence_refs[0]!.id)!;
      assert.ok(Number(firstRef.observation_context?.delivered_end_line) < 50);
      const next = continueToSearchHit(args,first.result,found.matches[0]?.line);
      assert.ok(next);
      const second = await read.execute(next,{}) as Result;
      assert.ok(second.result.start_line<=50 && second.result.end_line>=50);
      assert.match(second.result.content,/50: return actualNeedle\(\);/);
      assert.equal(registry.get(second.evidence_refs[0]!.id)?.observation_context?.delivered_end_line,second.result.end_line);
      assert.equal(guard.stats.attempts,2);
    } finally {
      await session.client.disconnect();
    }
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});

test('真实内置索引从大纲追到长方法调用并回读，导航本身没有证据编号', async () => {
  const { graphCallerPages, graphEnclosingFunction } = await import('../src/diagnosis/graph-callers.js');
  const directory = await mkdtemp(resolve(tmpdir(), 'source-builtin-'));
  const path = 'Api.ts';
  await writeFile(resolve(directory,path), 'function send(){ return "/api" }\nfunction run(){'+'\n'.repeat(200)+'  send()\n}');
  try {
    const config = loadRuntimeConfig({ HARMONY_AGENT_CODE_INDEX_MODE:'builtin' });
    const session = await new CapabilityMcp(config).createRepositorySession('builtin-test', directory);
    try {
      const tools = session.toolsets.repository as unknown as Record<string,{
        execute:(args:Record<string,unknown>,context:unknown)=>Promise<{content:string}>;
      }>;
      const registry = new ObservationRegistry();
      const invoke = async (name:string, args:Record<string,unknown>)=>{
        const result = await tools[name]!.execute(args,{});
        registry.capture(name,args,result);
        return result;
      };
      const definition = await invoke('read_project_file',{relative_path:path,start_line:1,end_line:2});
      const outline = await invoke('get_code_outline',{relative_path:path});
      const target = graphEnclosingFunction(outline,path,definition.content,'/api');
      assert.ok(target);
      const trace = await invoke('trace_code_path',{function_name:target.symbol,direction:'inbound'});
      const pages = graphCallerPages(trace,target.snapshot,target.symbol,path);
      assert.equal(registry.entries.size,1);
      assert.equal(pages[0]?.hitLine,202);
      const {hitLine,...args} = pages[0]!;
      const call = await invoke('read_project_file',args);
      assert.ok(call.content.includes(hitLine+':   send()'));
      assert.equal(registry.entries.size,2);
    } finally {
      await session.client.disconnect();
    }
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
});
