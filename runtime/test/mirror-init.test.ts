import assert from 'node:assert/strict';
import test from 'node:test';

import { collectPackageGitRepos, defaultConcurrency, mapPool } from '../src/mirror-init.js';
import type { PackageGitResult } from '../src/capabilities/package-git-info.js';

const SHA = 'a'.repeat(40);

/** fake 接口：按包名返回预设三分结果；记录调用次数验证去重与缓存语义。 */
function fakeFetch(results: Record<string, PackageGitResult>) {
  const calls: string[] = [];
  return {
    calls,
    fn: async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { package_name: string; version: string };
      const key = `${body.package_name}@${body.version}`;
      calls.push(key);
      const result = results[key] ?? { kind: 'empty' as const };
      // HTTP 500 走 error kind 且不触发重试（重试只针对网络异常，与生产 fetch 语义一致）。
      if (result.kind === 'error') return new Response(result.message, { status: 500 });
      if (result.kind === 'empty') return Response.json({ status: 200, data: null });
      const { shell, exactComponents } = result.data;
      return Response.json({
        status: 200,
        data: {
          app_git_url: shell.gitUrl, commit: shell.commit,
          app_package_branch: shell.branch, app_build_num: shell.buildNum, app_package_env: shell.packageEnv,
          modules: exactComponents.map((component) => ({
            module_name: component.moduleName, module_version: component.version,
            branch: component.branch, commit: component.commit,
            gitRepoUrl: `https://git.example.test/${component.repositoryId}.git`,
          })),
        },
      });
    },
  };
}

function hit(packageName: string, repos: string[]): PackageGitResult {
  return {
    kind: 'hit',
    data: {
      appVersion: '7.106.0',
      shell: { gitUrl: `https://git.example.test/group/${packageName}.git`, commit: SHA, branch: 'release/x', buildNum: '100', packageEnv: 'Release' },
      exactComponents: repos.map((repositoryId, index) => ({
        moduleName: `Pod${index}`, version: '1.0.0', repositoryId, commit: SHA, branch: 'release/x',
      })),
      noInfoComponents: [],
    },
  };
}

test('默认并发：约 80% CPU 核数，至少 1', () => {
  assert.equal(defaultConcurrency(1), 1);
  assert.equal(defaultConcurrency(2), 1);
  assert.equal(defaultConcurrency(8), 6);
  assert.equal(defaultConcurrency(10), 8);
});

test('mapPool：并发上限生效且每项只跑一次', async () => {
  let inFlight = 0;
  let peak = 0;
  const seen: number[] = [];
  await mapPool([1, 2, 3, 4, 5], 2, async (item) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    seen.push(item);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;
  });
  assert.deepEqual(seen.sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.ok(peak <= 2, `peak concurrency ${peak} > 2`);
});

test('接口枚举：hit 组件 repo 并入集合；empty/error 跳过；重复 (package, version) 去重只调一次', async () => {
  const { calls, fn } = fakeFetch({
    'com.a@1.0.0': hit('com.a', ['group/PodA', 'group/PodB']),
    'com.b@1.0.0': { kind: 'empty' },
    'com.c@1.0.0': { kind: 'error', message: 'HTTP 500' },
  });
  const repos = await collectPackageGitRepos({
    builds: [
      { packageName: 'com.a', version: '1.0.0' },
      { packageName: 'com.a', version: '1.0.0' }, // 重复登记：同打包记录不可变，只调一次
      { packageName: 'com.b', version: '1.0.0' },
      { packageName: 'com.c', version: '1.0.0' },
    ],
    secret: 's',
    baseUrl: 'https://store.example.test',
    gitlabOrigin: 'https://git.example.test',
    fetchFn: fn as typeof fetch,
    cache: new Map(),
  });
  assert.deepEqual([...repos].sort(), ['group/PodA', 'group/PodB']);
  assert.deepEqual(calls.sort(), ['com.a@1.0.0', 'com.b@1.0.0', 'com.c@1.0.0'].sort());
});
