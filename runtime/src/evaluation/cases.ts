import { updateCaseReference } from '../diagnosis/reviewed-cases.js';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { MCPClient } from '@mastra/mcp';

import { loadRuntimeConfig } from '../config.js';
import { createRuntimeDatabase } from '../migration/legacy.js';
import { archiveDiagnosisCase } from '../observability/cases.js';
import { atomicJson, withCaseEdit } from './case-review.js';
export { reviewCase } from './case-review.js';
import { reviewFingerprint, reviewedPlatform } from './reviewed-turn.js';
import { firstUserQuestion } from '../eval-lab/badcases.js';
import { ProductStore } from '../product/store.js';

type CaseFile = Record<string, any>;

async function readCase(path: string): Promise<CaseFile> {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.message) throw new Error('invalid diagnosis case file');
  return value;
}

function casePath(path: string, directory: string): string {
  const resolved = resolve(directory, path);
  const relativePath = relative(resolve(directory), resolved);
  if (!relativePath || relativePath.startsWith('..') || relativePath.includes('/')) throw new Error('case must be a JSON file directly inside the case directory');
  return resolved;
}

async function knowledgeSearch(config: ReturnType<typeof loadRuntimeConfig>, query: string): Promise<string[]> {
  const client = new MCPClient({
    id: `mastra-case-search-${Date.now()}`,
    registerProcessHooks: false,
    servers: {
      knowledge: {
        command: config.mcpCommand,
        args: ['run', '--project', resolve(config.projectRoot, 'mcp_server'), 'harmony-knowledge-mcp'],
        cwd: config.projectRoot,
        stderr: 'pipe',
        env: {
          HARMONY_AGENT_KNOWLEDGE_ROOT: resolve(config.projectRoot, config.knowledgeRoot),
          // 与 capabilities/mcp.ts 保持一致：查询遥测写入配置指定路径，
          // 缺省时知识服务会回落到生产 .data/knowledge-queries.jsonl，测试也会污染生产日志。
          HARMONY_AGENT_KNOWLEDGE_QUERY_LOG: resolve(config.projectRoot, config.knowledgeQueryLog),
        },
      },
    },
  });
  try {
    const tools = await client.listToolsets();
    const search = (tools.knowledge as Record<string, { execute?: (args: Record<string, unknown>, context: unknown) => Promise<unknown> }> | undefined)?.search_knowledge;
    if (!search?.execute) return [];
    const result: any = await search.execute({ query, scope: 'all', limit: 5 }, {});
    const outer = result?.result ?? result;
    const matches = Array.isArray(outer) ? outer : outer?.matches ?? outer?.results ?? [];
    return Array.isArray(matches) ? matches.flatMap((item) => typeof item?.name === 'string' ? [item.name] : []) : [];
  } finally {
    await client.disconnect();
  }
}

function locateEntry(root: string, name: string): string | null {
  const base = resolve(root);
  const facts = resolve(base, 'facts');
  const symptoms = resolve(base, 'symptoms');
  const candidates = [resolve(symptoms, `${name}.md`)];
  // Business domains are directory names; recursively enumerate only two levels.
  for (const domain of readdirSyncSafe(facts)) candidates.push(resolve(facts, domain, `${name}.md`));
  const found = candidates.filter((path) => existsSyncSafe(path));
  if (found.length > 1) throw new Error(`duplicate knowledge ID: ${name}`);
  return found[0] ?? null;
}

function readdirSyncSafe(path: string): string[] {
  try { return readdirSync(path).filter((name) => statSync(join(path, name)).isDirectory()); }
  catch { return []; }
}

function existsSyncSafe(path: string): boolean {
  try { return existsSync(path) && statSync(path).isFile(); } catch { return false; }
}

async function validateKnowledge(config: ReturnType<typeof loadRuntimeConfig>, root: string): Promise<number> {
  return await new Promise<number>((resolvePromise, reject) => {
    let output = '';
    let errors = '';
    const child = spawn(config.mcpCommand, ['run', '--project', resolve(config.projectRoot, 'mcp_server'), 'harmony-knowledge-validate', root], { cwd: config.projectRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) return reject(new Error(`knowledge validation failed (${code ?? 'signal'}) at ${root}: ${errors || output}`));
      const match = output.match(/现象未覆盖事实：(\d+)/);
      if (!match) return reject(new Error('knowledge validator did not report orphan-fact count'));
      resolvePromise(Number(match[1]));
    });
  });
}

export async function listCases(directory: string): Promise<Array<{ id: string; outcome: string; knowledge_entry: string }>> {
  await mkdir(directory, { recursive: true });
  const rows = [];
  for (const name of (await readdir(directory)).filter((value) => value.endsWith('.json')).sort()) {
    const value = await readCase(join(directory, name));
    rows.push({ id: value.id, outcome: value.review?.outcome ?? 'pending', knowledge_entry: value.knowledge_entry ?? '未提炼' });
  }
  return rows;
}

export async function captureCase(config: ReturnType<typeof loadRuntimeConfig>, conversationId: string, messageId: string, directory: string): Promise<string> {
  const database = createRuntimeDatabase(config);
  const store = new ProductStore(database);
  try {
    const conversation = await store.getConversation(conversationId);
    return await archiveDiagnosisCase(directory, conversation, messageId);
  } finally {
    await store.close();
  }
}

export async function draftCase(path: string, config: ReturnType<typeof loadRuntimeConfig>, name: string, domain: string): Promise<string> {
  return withCaseEdit(path, () => draftCaseLocked(path, config, name, domain));
}

async function draftCaseLocked(path: string, config: ReturnType<typeof loadRuntimeConfig>, name: string, domain: string): Promise<string> {
  if (![name, domain].every((value) => /^[a-z0-9][a-z0-9-]*$/.test(value))) throw new Error('name/domain 必须为 kebab-case');
  const value = await readCase(path);
  if (value.review?.outcome !== 'confirmed') throw new Error('先复核并确认根因，再提炼知识');
  const root = config.knowledgeRoot;
  const existing = locateEntry(root, name);
  if (existing && !existing.startsWith(`${resolve(root, 'facts')}/`)) throw new Error('不能用事实草稿覆盖现象 ID');
  const question = firstUserQuestion([{role:'user', content:value.input}]);
  const candidates = question ? await knowledgeSearch(config, question) : [];
  let body: string;
  if (existing) {
    body = await readFile(existing, 'utf8');
  } else {
    const platform = reviewedPlatform(value);
    const appliesTo = platform ? `applies_to: [${platform}]` : null;
    const metadata = [
      `name: ${name}`, 'kind: mapping', `domains: [${domain}]`,
      appliesTo ?? '# 请核实适用端后填写 applies_to',
      'authority: auto',
      `updated_at: ${new Date().toISOString().slice(0, 10)}`, 'description: "待提炼：填写可复用的现象与判据"', 'aliases: []',
    ].join('\n');
    body = `---\n${metadata}\n---\n\n# 待提炼\n\n## 事实与适用范围\n\n待提炼\n\n## 判据\n\n待提炼\n\n## 例外\n\n待提炼\n`;
  }
  const draft = path.replace(/\.json$/i, '.md');
  try { await writeFile(draft, body, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('草稿已存在，保留人工编辑，请直接编辑现有草稿'); throw error; }
  value.proposal = { name, domain, draft, review_digest: reviewFingerprint(value), existing_entry: existing ? name : null, base_sha256: existing ? createHash('sha256').update(body).digest('hex') : null, similar_entries: candidates };
  await atomicJson(path, value);
  await updateCaseReference(path, value);
  return draft;
}

export async function applyDraft(path: string, config: ReturnType<typeof loadRuntimeConfig>): Promise<string> {
  return withCaseEdit(path, () => applyDraftLocked(path, config));
}

async function applyDraftLocked(path: string, config: ReturnType<typeof loadRuntimeConfig>): Promise<string> {
  const value = await readCase(path);
  if (value.review?.outcome !== 'confirmed' || !value.proposal) throw new Error('先确认案例并生成知识草稿');
  const proposal = value.proposal;
  if (proposal.review_digest && proposal.review_digest !== reviewFingerprint(value)) {
    throw new Error('案例根因或关联证据已变化，请保留原稿并按新复核结果重新生成草稿');
  }
  if (![proposal.name, proposal.domain].every((item: unknown) => typeof item === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(item))) throw new Error('invalid saved proposal identity');
  const draft = resolve(proposal.draft);
  if (draft !== resolve(path.replace(/\.json$/i, '.md'))) throw new Error('proposal draft path must be beside its case file');
  const root = resolve(config.knowledgeRoot);
  const body = await readFile(draft, 'utf8');
  if (body.includes('待提炼')) throw new Error('请完成草稿中的待提炼内容和适用范围');
  const existing = locateEntry(root, proposal.name);
  let target: string;
  if (existing) {
    if (!proposal.base_sha256 || createHash('sha256').update(await readFile(existing)).digest('hex') !== proposal.base_sha256) throw new Error('规范条目已变化，请合并新内容后重新生成草稿');
    target = existing;
  } else {
    if (proposal.existing_entry) throw new Error('提案的规范条目已经消失，请重新生成草稿');
    target = resolve(root, 'facts', proposal.domain, `${proposal.name}.md`);
  }
  const temporaryRoot = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(join(tmpdir(), 'mastra-knowledge-')));
  try {
    const stagedRoot = join(temporaryRoot, 'knowledge');
    await import('node:fs/promises').then(({ cp }) => cp(root, stagedRoot, { recursive: true }));
    const targetRelative = relative(root, target);
    if (!targetRelative.startsWith(`facts${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('knowledge proposal target must stay under facts/<domain>');
    const stagedTarget = join(stagedRoot, targetRelative);
    await mkdir(dirname(stagedTarget), { recursive: true });
    await writeFile(stagedTarget, body, 'utf8');
    const stagedOrphans = await validateKnowledge(config, stagedRoot);
    if (stagedOrphans > 0) throw new Error('存在未关联到症状入口的事实；请先在 knowledge/symptoms 中补充对应 [[name]] 和区分问题');
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    await copyFile(stagedTarget, temporary);
    await rename(temporary, target);
    value.knowledge_entry = proposal.name;
    value.linked_at = new Date().toISOString();
    await atomicJson(path, value);
    await updateCaseReference(path, value);
    return target;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function linkCase(path: string, config: ReturnType<typeof loadRuntimeConfig>, name: string): Promise<void> {
  return withCaseEdit(path, () => linkCaseLocked(path, config, name));
}

async function linkCaseLocked(path: string, config: ReturnType<typeof loadRuntimeConfig>, name: string): Promise<void> {
  const value = await readCase(path);
  if (value.review?.outcome !== 'confirmed') throw new Error('只有确认案例可标记已提炼');
  const entry = locateEntry(config.knowledgeRoot, name);
  if (!entry || !entry.startsWith(`${resolve(config.knowledgeRoot, 'facts')}/`)) throw new Error('须关联已入库的规范事实 ID');
  value.knowledge_entry = name;
  value.linked_at = new Date().toISOString();
  await atomicJson(path, value);
  await updateCaseReference(path, value);
}

export function resolveCasePath(path: string, directory: string): string { return casePath(path, directory); }
