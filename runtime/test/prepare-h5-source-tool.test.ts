import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';
import { createPrepareH5SourceTool } from '../src/capabilities/prepare-h5-source-tool.js';
import { LazySourceHolder } from '../src/capabilities/lazy-source.js';
import { RepositoryCapability } from '../src/capabilities/repository.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';

const REAL_CONTRACTS_DIR = fileURLToPath(new URL('../contracts', import.meta.url));
const ENGLISH_BOOK_REPO = 'peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5';
const ENGLISH_BOOK_COMMIT = 'a'.repeat(40);
const GITLAB_BASE_URL = 'https://git.example.test';

async function tarFixture(files: Record<string, string>): Promise<Uint8Array> {
  const root = await mkdtemp(join(tmpdir(), 'h5-tool-fixture-'));
  try {
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const archivePath = join(root, 'fixture.tar.gz');
    execFileSync('tar', ['-czf', archivePath, '-C', root, ...Object.keys(files)]);
    return new Uint8Array(await readFile(archivePath));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function makeFixture(options: { failArchive?: boolean } = {}) {
  const snapshotDir = await mkdtemp(join(tmpdir(), 'h5-tool-snapshot-'));
  const archive = await tarFixture({ 'book-src/packages/book/index.ts': 'export const book = 1;\n' });
  const client = new GitLabArchiveClient({
    baseUrl: GITLAB_BASE_URL, token: 'fixture', retryDelayMs: 1,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('/repository/branches/')) {
        return Response.json({ name: 'master', commit: { id: ENGLISH_BOOK_COMMIT, committed_date: '2026-11-29T10:00:00.000+08:00' } });
      }
      if (url.includes('/repository/commits/')) {
        return Response.json({ id: ENGLISH_BOOK_COMMIT, short_id: ENGLISH_BOOK_COMMIT.slice(0, 8), committed_date: '2026-11-29T10:00:00.000+08:00' });
      }
      if (options.failArchive) return new Response('boom', { status: 500 });
      return new Response(archive, { status: 200 });
    },
  });
  return { snapshotDir, client, repositories: new RepositoryCapability({ snapshotDir }) };
}

function fakeProvider(log: string[]) {
  return {
    async createRepositorySession(_conversationId: string, snapshotPath: string) {
      log.push(`bind:${snapshotPath}`);
      return {
        client: { async disconnect() { /* noop */ } },
        toolsets: { repository: {} },
      } as never;
    },
  };
}

function makeConversation() {
  return ConversationRecordSchema.parse({ id: 'conv-h5' });
}

test('挂载成功：返回 bound 含 commit 与提交时间，holder 热替换且会话落库', async () => {
  const fixture = await makeFixture();
  try {
    const conversation = makeConversation();
    const holderLog: string[] = [];
    const holder = new LazySourceHolder(fakeProvider(holderLog), conversation.id);
    const saved: string[] = [];
    const tool = createPrepareH5SourceTool({
      conversation,
      holder,
      saveConversation: async (record) => { saved.push(record.id); },
      deps: {
        client: fixture.client,
        repositories: fixture.repositories,
        gitlabBaseUrl: GITLAB_BASE_URL,
        contractsDir: REAL_CONTRACTS_DIR,
        snapshotDir: fixture.snapshotDir,
      },
    });
    const result = await tool.execute!({ app: 'english_book' }, {} as never) as Record<string, unknown>;
    assert.equal(result.status, 'bound');
    assert.equal(result.app, 'english_book');
    assert.equal(result.repository_id, ENGLISH_BOOK_REPO);
    assert.equal(result.resolved_commit, ENGLISH_BOOK_COMMIT);
    assert.equal(result.committed_date, '2026-11-29T10:00:00.000+08:00');
    assert.ok(holderLog.includes(`bind:${result.workspace_path}`));
    assert.deepEqual(saved, ['conv-h5']);
    assert.equal(conversation.h5_sources.length, 1);
    assert.equal(conversation.h5_sources[0]!.resolved_commit, ENGLISH_BOOK_COMMIT);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('archive 下载失败：返回 failed 说明，会话状态不变脏', async () => {
  const fixture = await makeFixture({ failArchive: true });
  try {
    const conversation = makeConversation();
    const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
    const tool = createPrepareH5SourceTool({
      conversation,
      holder,
      saveConversation: async () => { throw new Error('不应落库'); },
      deps: {
        client: fixture.client,
        repositories: fixture.repositories,
        gitlabBaseUrl: GITLAB_BASE_URL,
        contractsDir: REAL_CONTRACTS_DIR,
        snapshotDir: fixture.snapshotDir,
      },
    });
    const result = await tool.execute!({ app: 'english_book' }, {} as never) as Record<string, unknown>;
    assert.equal(result.status, 'failed');
    assert.match(String(result.limitation), /挂载失败/);
    assert.equal(conversation.h5_sources.length, 0);
    assert.equal(conversation.workspace_path, null);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('h5-apps.yaml 缺失：返回 unavailable 说明', async () => {
  const fixture = await makeFixture();
  const emptyContracts = await mkdtemp(join(tmpdir(), 'h5-tool-contracts-'));
  try {
    const conversation = makeConversation();
    const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
    const tool = createPrepareH5SourceTool({
      conversation,
      holder,
      saveConversation: async () => { /* noop */ },
      deps: {
        client: fixture.client,
        repositories: fixture.repositories,
        gitlabBaseUrl: GITLAB_BASE_URL,
        contractsDir: emptyContracts,
        snapshotDir: fixture.snapshotDir,
      },
    });
    const result = await tool.execute!({ app: 'english_book' }, {} as never) as Record<string, unknown>;
    assert.equal(result.status, 'unavailable');
    assert.match(String(result.limitation), /登记缺失/);
    assert.equal(conversation.h5_sources.length, 0);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
    await rm(emptyContracts, { recursive: true, force: true });
  }
});

test('h5-apps.yaml 畸形：返回 unavailable 说明而非裸抛（登记损坏不得炸到模型）', async () => {
  const fixture = await makeFixture();
  const brokenContracts = await mkdtemp(join(tmpdir(), 'h5-tool-contracts-bad-'));
  try {
    // YAML 语法错误与 schema 校验失败都必须走降级路径。
    await writeFile(join(brokenContracts, 'h5-apps.yaml'), '- key: [unclosed\n');
    const conversation = makeConversation();
    const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
    const tool = createPrepareH5SourceTool({
      conversation,
      holder,
      saveConversation: async () => { throw new Error('不应落库'); },
      deps: {
        client: fixture.client,
        repositories: fixture.repositories,
        gitlabBaseUrl: GITLAB_BASE_URL,
        contractsDir: brokenContracts,
        snapshotDir: fixture.snapshotDir,
      },
    });
    const syntaxBad = await tool.execute!({ app: 'english_book' }, {} as never) as Record<string, unknown>;
    assert.equal(syntaxBad.status, 'unavailable');
    assert.match(String(syntaxBad.limitation), /h5-apps\.yaml/);
    assert.equal(conversation.h5_sources.length, 0);
    assert.equal(conversation.workspace_path, null);

    await writeFile(
      join(brokenContracts, 'h5-apps.yaml'),
      '- key: english_book\n  name: 英语绘本\n  branch: master\n',
    );
    const schemaBad = await tool.execute!({ app: 'english_book' }, {} as never) as Record<string, unknown>;
    assert.equal(schemaBad.status, 'unavailable');
    assert.match(String(schemaBad.limitation), /h5-apps\.yaml/);
    assert.equal(conversation.h5_sources.length, 0);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
    await rm(brokenContracts, { recursive: true, force: true });
  }
});

test('未知 app key 被 input schema 拒绝', () => {
  const conversation = makeConversation();
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareH5SourceTool({
    conversation,
    holder,
    saveConversation: async () => { /* noop */ },
    deps: {
      client: null as never,
      repositories: null as never,
      gitlabBaseUrl: GITLAB_BASE_URL,
      contractsDir: REAL_CONTRACTS_DIR,
      snapshotDir: '/nonexistent',
    },
  });
  // Mastra 把 inputSchema 声明为 StandardSchemaWithJSON 且可空；运行时即传入的 zod schema。
  const schema = tool.inputSchema as unknown as { parse: (value: unknown) => unknown };
  assert.throws(() => schema.parse({ app: 'nope' }));
});
