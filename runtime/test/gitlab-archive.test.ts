import assert from 'node:assert/strict';
import test from 'node:test';

import { GitLabArchiveClient, GitLabArchiveError } from '../src/capabilities/gitlab-archive.js';

const COMMIT = 'b'.repeat(40);

test('GitLab tag 查询读取后续页并验证 commit 身份', async () => {
  const pages: string[] = [];
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture',
    fetchImpl: async (input) => {
      const page = new URL(String(input)).searchParams.get('page')!;
      pages.push(page);
      return Response.json([{ name: `release-${page}`, commit: { id: COMMIT } }], {
        headers: { 'x-next-page': page === '1' ? '2' : '' },
      });
    },
  });
  assert.equal((await client.searchTags('group/ios', '5.105.0')).length, 2);
  assert.deepEqual(pages, ['1', '2']);
  const invalid = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture',
    fetchImpl: async () => Response.json([{ name: 'release', commit: { id: 'main' } }]),
  });
  await assert.rejects(() => invalid.searchTags('group/ios', '5.105.0'), /固定 commit/);
});

test('GitLab archive client 先校验 commit，再下载固定 SHA archive，且不泄露 token', async () => {
  const requests: Array<{ url: string; token: string | null }> = [];
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test',
    token: 'private-test-token',
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string> | undefined;
      requests.push({ url, token: headers?.['PRIVATE-TOKEN'] ?? null });
      if (url.includes('/commits/')) {
        return new Response(JSON.stringify({ id: COMMIT, short_id: COMMIT.slice(0, 8), committed_date: null }), { status: 200 });
      }
      return new Response(new Uint8Array([31, 139, 8, 0]), { status: 200 });
    },
  });
  const result = await client.downloadArchive('group/app', COMMIT);
  assert.equal(result.commit.id, COMMIT);
  assert.deepEqual([...result.archive], [31, 139, 8, 0]);
  assert.equal(requests.length, 2);
  assert.match(requests[0]!.url, /projects\/group%2Fapp\/repository\/commits\//);
  assert.match(requests[1]!.url, /archive\.tar\.gz\?sha=/);
  assert.equal(requests[0]!.token, 'private-test-token');
});

test('GitLab archive client 拒绝非法 commit 和不匹配的 commit 响应', async () => {
  await assert.rejects(
    () => new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'token' }).verifyCommit('group/app', 'bad'),
    (error: unknown) => error instanceof GitLabArchiveError && error.code === 'invalid_commit',
  );
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test',
    token: 'token',
    fetchImpl: async () => new Response(JSON.stringify({ id: 'c'.repeat(40), short_id: 'cccccccc' }), { status: 200 }),
  });
  await assert.rejects(
    () => client.verifyCommit('group/app', 'b'.repeat(40)),
    (error: unknown) => error instanceof GitLabArchiveError && error.code === 'invalid_response',
  );
});

/** 模拟大仓打包慢：挂起直到请求方 abort（客户端超时或外层取消）。轮询保活事件循环。 */
function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const timer = setInterval(() => {
      if (init?.signal?.aborted) {
        clearInterval(timer);
        reject(init.signal.reason);
      }
    }, 5);
  });
}

const COMMIT_OK_RESPONSE = () => new Response(
  JSON.stringify({ id: COMMIT, short_id: COMMIT.slice(0, 8), committed_date: null }),
  { status: 200 },
);

test('archive 首次打包超时后自动重试，服务端缓存就绪后成功', async () => {
  let archiveCalls = 0;
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture', timeoutMs: 100, retryDelayMs: 1,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes('/commits/')) return COMMIT_OK_RESPONSE();
      archiveCalls += 1;
      // 第一次模拟打包慢到客户端超时；此后服务端缓存就绪秒回
      if (archiveCalls === 1) return hangUntilAbort(init);
      return new Response(new Uint8Array([31, 139, 8, 0]), { status: 200 });
    },
  });
  const result = await client.downloadArchive('group/app', COMMIT);
  assert.deepEqual([...result.archive], [31, 139, 8, 0]);
  assert.equal(archiveCalls, 2);
});

test('archive 连续超时最终在第三次后报错；HTTP 错误不重试', async () => {
  let archiveCalls = 0;
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture', timeoutMs: 100, retryDelayMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).includes('/commits/')) return COMMIT_OK_RESPONSE();
      archiveCalls += 1;
      return hangUntilAbort(init);
    },
  });
  await assert.rejects(() => client.downloadArchive('group/app', COMMIT), /取消或超时/);
  assert.equal(archiveCalls, 3);

  let httpCalls = 0;
  const httpClient = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture', timeoutMs: 100, retryDelayMs: 1,
    fetchImpl: async (input) => {
      if (String(input).includes('/commits/')) return COMMIT_OK_RESPONSE();
      httpCalls += 1;
      return new Response('boom', { status: 500 });
    },
  });
  await assert.rejects(() => httpClient.downloadArchive('group/app', COMMIT), /HTTP 500/);
  assert.equal(httpCalls, 1);
});

test('archive 下载期间外层取消不重试', async () => {
  const controller = new AbortController();
  let archiveCalls = 0;
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture', timeoutMs: 60_000, retryDelayMs: 1,
    fetchImpl: async (input, init) => {
      if (String(input).includes('/commits/')) return COMMIT_OK_RESPONSE();
      archiveCalls += 1;
      setTimeout(() => controller.abort(), 20);
      return hangUntilAbort(init);
    },
  });
  await assert.rejects(() => client.downloadArchive('group/app', COMMIT, controller.signal));
  assert.equal(archiveCalls, 1);
});

test('resolveBranch 解析分支 HEAD 并校验 commit 身份', async () => {
  const client = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture',
    fetchImpl: async (input) => {
      const url = String(input);
      assert.match(url, /repository\/branches\/master/);
      return Response.json({ name: 'master', commit: { id: COMMIT, committed_date: '2026-11-30T01:00:00.000+08:00' } });
    },
  });
  const commit = await client.resolveBranch('group/h5', 'master');
  assert.equal(commit.id, COMMIT);
  assert.equal(commit.committed_date, '2026-11-30T01:00:00.000+08:00');
});

test('resolveBranch 对 404 与畸形响应如实报错', async () => {
  const notFound = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture',
    fetchImpl: async () => new Response('not found', { status: 404 }),
  });
  await assert.rejects(
    () => notFound.resolveBranch('group/h5', 'master'),
    (error: unknown) => error instanceof GitLabArchiveError
      && error.code === 'archive_unavailable' && error.message.includes('master'),
  );
  const malformed = new GitLabArchiveClient({
    baseUrl: 'https://git.example.test', token: 'fixture',
    fetchImpl: async () => Response.json({ name: 'master', commit: { id: 'master' } }),
  });
  await assert.rejects(
    () => malformed.resolveBranch('group/h5', 'master'),
    (error: unknown) => error instanceof GitLabArchiveError && error.code === 'invalid_response',
  );
});
