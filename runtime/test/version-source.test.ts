import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';
import { DistIndex } from '../src/capabilities/dist-index.js';
import { VersionRegistry } from '../src/capabilities/version-registry.js';
import { resolveVersionSource } from '../src/capabilities/version-source.js';

const COMMIT = 'b'.repeat(40);
const INPUT = { platform: 'ios' as const, productLine: 'xuejiayun' as const, formFactor: 'pad' as const, version: '5.105.0' };

async function withRegistry(run: (registry: VersionRegistry) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'version-discovery-'));
  try {
    await mkdir(join(root, 'ios'));
    await writeFile(join(root, 'ios/xuejiayun.yaml'), JSON.stringify([{
      version: '5.106.0', form_factor: 'universal', builds: [{
        build: '1', tag: 'XesAppHD_v5.106.0_1_20261105', source: 'manual', verified: true,
        repos: [
          { repository_id: 'group/ios', role: 'shell', ref: 'XesAppHD_v5.106.0_1_20261105', expected_commit: 'a'.repeat(40) },
          { repository_id: 'group/component', role: 'component', mount_path: 'Modules', ref: 'new-component', expected_commit: 'c'.repeat(40) },
        ],
      }],
    }]));
    const registry = new VersionRegistry(root);
    await registry.load();
    await run(registry);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('未登记 iOS 版本动态匹配精确 tag，不借用其它版本组件；显式 build 生效', async () => {
  await withRegistry(async (registry) => {
    const client = new GitLabArchiveClient({
      baseUrl: 'https://git.example.test', token: 'fixture',
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        assert.equal(url.searchParams.get('search'), '5.105.0');
        assert.match(url.pathname, /group%2Fios\/repository\/tags$/);
        return Response.json([
          { name: 'XesAppHD_v5.105.0_1_20260922', commit: { id: COMMIT } },
          { name: 'XesAppHD_v5.105.0_2_20260923', commit: { id: 'd'.repeat(40) } },
          { name: 'XesAppHD_v5.105.0_99_20260923_debug', commit: { id: 'e'.repeat(40) } },
          { name: 'XesApp_v5.105.0_99_20260923', commit: { id: 'e'.repeat(40) } },
          { name: 'XesAppHD_v5.105.01_99_20260923', commit: { id: 'e'.repeat(40) } },
        ]);
      },
    });
    const latest = await resolveVersionSource(registry, client, INPUT);
    assert.equal(latest.selection.build.build, '2');
    const exact = await resolveVersionSource(registry, client, { ...INPUT, build: '1' });
    assert.equal(exact.selection.entry.version, '5.105.0');
    assert.equal(exact.selection.repositories[0]?.expected_commit, COMMIT);
    assert.equal(exact.selection.repositories.length, 1);
    assert.deepEqual(exact.limitations, []);
    assert.equal(registry.entries().length, 1);
    assert.equal(registry.entries()[0]?.version, '5.106.0');
  });
});

test('已登记版本不额外查 tag；未命中和无凭据的降级保留具体原因', async () => {
  await withRegistry(async (registry) => {
    let requests = 0;
    const client = new GitLabArchiveClient({
      baseUrl: 'https://git.example.test', token: 'fixture',
      fetchImpl: async () => { requests += 1; return Response.json([]); },
    });
    const registered = await resolveVersionSource(registry, client, { ...INPUT, version: '5.106.0' });
    assert.deepEqual(registered.limitations, []);
    assert.equal(requests, 0);
    const absent = await resolveVersionSource(registry, client, INPUT);
    assert.match(absent.limitations.join(), /没有匹配的发布 tag.*5\.106\.0/);
    const missingBuild = await resolveVersionSource(registry, client, { ...INPUT, version: '5.106.0', build: '9' });
    assert.match(missingBuild.limitations.join(), /build 9.*build 1/);
    const offline = await resolveVersionSource(registry, null, INPUT);
    assert.match(offline.limitations.join(), /未配置 GitLab API 凭据/);
  });
});

test('GitLab 鉴权失败不伪装成版本未登记，也不静默改用其它版本', async () => {
  await withRegistry(async (registry) => {
    const client = new GitLabArchiveClient({
      baseUrl: 'https://git.example.test', token: 'fixture',
      fetchImpl: async () => new Response('', { status: 403 }),
    });
    await assert.rejects(() => resolveVersionSource(registry, client, INPUT), /HTTP 403/);
  });
});

test('鸿蒙未登记版本按精确 tag 解析；不存在、无凭据或构建不匹配时不换成新版', async () => {
  await withRegistry(async (registry) => {
    await mkdir(join(registry.root, 'harmony'));
    await writeFile(join(registry.root, 'harmony/xueersi.yaml'), JSON.stringify([{
      version: '7.106.0', form_factor: 'universal', builds: [{
        tag: '7.106.0', source: 'tag-scan', verified: true,
        repos: [
          { repository_id: 'group/harmony', role: 'shell', ref: '7.106.0', expected_commit: 'a'.repeat(40) },
          { repository_id: 'group/component', role: 'component', mount_path: 'Modules', ref: 'new', expected_commit: 'c'.repeat(40) },
        ],
      }],
    }]));
    await registry.load();
    const input = { platform: 'harmony' as const, productLine: 'xueersi' as const, version: '7.105.0' };
    let status = 200;
    let requests = 0;
    const client = new GitLabArchiveClient({
      baseUrl: 'https://git.example.test', token: 'fixture',
      fetchImpl: async (url) => {
        requests++;
        assert.equal(new URL(String(url)).pathname, '/api/v4/projects/group%2Fharmony/repository/tags/7.105.0');
        return status === 200 ? Response.json({ name: '7.105.0', commit: { id: COMMIT } }) : new Response('', { status });
      },
    });
    const exact = await resolveVersionSource(registry, client, input);
    assert.equal(exact.selection.entry.version, '7.105.0');
    assert.equal(exact.selection.repositories[0]?.ref, '7.105.0');
    assert.equal(exact.selection.repositories[0]?.expected_commit, COMMIT);
    assert.equal(exact.selection.repositories.length, 1);
    assert.deepEqual(exact.limitations, []);
    await resolveVersionSource(registry, client, { ...input, version: '7.106.0' });
    assert.equal(requests, 1, 'registered releases do not need tag discovery');
    await assert.rejects(() => resolveVersionSource(registry, null, input), /HARMONY_AGENT_GITLAB_TOKEN.*未改用其它版本/);
    await assert.rejects(() => resolveVersionSource(registry, client, { ...input, build: '123' }), /无法核实指定构建/);
    assert.equal(requests, 1);
    status = 404;
    await assert.rejects(() => resolveVersionSource(registry, client, input), /没有鸿蒙 7\.105\.0 的精确发布 tag/);
    status = 403;
    await assert.rejects(() => resolveVersionSource(registry, client, input), /HTTP 403/);
  });
});

test('安卓未登记版本引用分发索引旁证：区分「已出包未登记」与「尚未发版」', async () => {
  await withRegistry(async (registry) => {
    await mkdir(join(registry.root, 'android'));
    await writeFile(join(registry.root, 'android/xueersi.yaml'), JSON.stringify([{
      version: '7.106.0', form_factor: 'phone', builds: [{
        build: '99', tag: 'V7.106.0-99-TEST', source: 'tag-scan', verified: true,
        repos: [{ repository_id: 'xueersi/phone', role: 'shell', ref: 'new', expected_commit: 'a'.repeat(40) }],
      }],
    }]));
    await registry.load();
    const dir = await mkdtemp(join(tmpdir(), 'dist-index-'));
    try {
      await writeFile(join(dir, 'release-index.json'), JSON.stringify([{
        app_name: '学而思App', platform: 'android', version: '7.107.0',
        latest: { package_id: 52198, build: '55418', branch: 'origin/release/261201', env: 'Release', upload_time: '2026-11-25 18:35' },
        builds: [{ package_id: 52198, build: '55418', branch: 'origin/release/261201', env: 'Release', upload_time: '2026-11-25 18:35' }],
      }]));
      const distIndex = await DistIndex.load(join(dir, 'release-index.json'));
      const client = new GitLabArchiveClient({
        baseUrl: 'https://git.example.test', token: 'fixture',
        fetchImpl: async () => Response.json([]),
      });
      // 索引有记录：已出 Release 包但代码仓库无 tag → 证据含分支与出包时间
      await assert.rejects(
        () => resolveVersionSource(registry, client, { platform: 'android', productLine: 'xueersi', version: '7.107.0' }, undefined, distIndex),
        /没有 7\.107\.0 的匹配发布 tag；分发平台有 学而思App 7\.107\.0 的 Release 包记录（共 1 次构建；最新为 build 55418（2026-11-25 18:35，分支 origin\/release\/261201））。未改用其它版本/,
      );
      // 索引无记录：版本可能尚未发版
      await assert.rejects(
        () => resolveVersionSource(registry, client, { platform: 'android', productLine: 'xueersi', version: '7.200.0' }, undefined, distIndex),
        /分发平台亦无该版本 Release 包记录，版本可能尚未发版。未改用其它版本/,
      );
      // 不传索引：报错保持原文案
      await assert.rejects(
        () => resolveVersionSource(registry, client, { platform: 'android', productLine: 'xueersi', version: '7.107.0' }),
        /没有 7\.107\.0 的匹配发布 tag；未改用其它版本/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('iOS tag-scan 命中后用分发索引 module_info 补全组件精确 commit', async () => {
  await withRegistry(async (registry) => {
    await writeFile(join(registry.root, 'ios/xueersi.yaml'), JSON.stringify([{
      version: '7.106.0', form_factor: 'phone', builds: [{
        build: '1', tag: 'XesApp_v7.106.0_1_20261105', source: 'tag-scan', verified: true,
        repos: [{ repository_id: 'group/ios', role: 'shell', ref: 'XesApp_v7.106.0_1_20261105', expected_commit: 'a'.repeat(40) }],
      }],
    }]));
    await registry.load();
    const dir = await mkdtemp(join(tmpdir(), 'dist-index-'));
    try {
      const module = (name: string, commit: string, repo = `peiyou_xueersiapp_XesAppModuleiOS/${name}Code`) => ({
        module_name: name, module_version: '1.0.0',
        git_repo_url: `https://git.example.test/${repo}.git`, commit, branch: 'releaseV/20261201',
      });
      await writeFile(join(dir, 'release-index.json'), JSON.stringify([{
        app_name: '学而思App-iOS', platform: 'ios', version: '7.107.0',
        latest: { package_id: 52198, build: '2', branch: 'releaseV/20261201', env: 'AppStore', upload_time: '2026-11-29 10:00' },
        builds: [{
          package_id: 52198, build: '2', branch: 'releaseV/20261201', env: 'AppStore', upload_time: '2026-11-29 10:00',
          module_info: [
            module('XesAppNetworking', 'f'.repeat(40)),
            module('BadCommit', 'short-sha'),
            module('ShellSelf', 'b'.repeat(40), 'group/ios'),
          ],
        }],
      }]));
      const distIndex = await DistIndex.load(join(dir, 'release-index.json'));
      const client = new GitLabArchiveClient({
        baseUrl: 'https://git.example.test', token: 'fixture',
        fetchImpl: async () => Response.json([{ name: 'XesApp_v7.107.0_2_20261129', commit: { id: COMMIT } }]),
      });
      const result = await resolveVersionSource(registry, client, {
        platform: 'ios', productLine: 'xueersi', formFactor: 'phone', version: '7.107.0', build: '2',
      }, undefined, distIndex);
      const repos = result.selection.repositories;
      assert.equal(repos.find((r) => r.role === 'shell')?.expected_commit, COMMIT);
      const networking = repos.find((r) => r.repository_id === 'peiyou_xueersiapp_XesAppModuleiOS/XesAppNetworkingCode');
      assert.equal(networking?.role, 'component');
      assert.equal(networking?.mount_path, 'components/XesAppNetworking');
      assert.equal(networking?.expected_commit, 'f'.repeat(40));
      assert.equal(networking?.ref, 'releaseV/20261201', '组件 ref 用出包分支');
      assert.ok(!repos.some((r) => r.repository_id === 'BadCommit' || r.mount_path === 'components/BadCommit'), '无效 commit 不挂载');
      assert.equal(repos.filter((r) => r.repository_id === 'group/ios').length, 1, '壳仓库不被索引组件重复挂载');
      assert.match(result.limitations.join(), /BadCommit.*不是完整 SHA/);
      // 不给 build 时按各 build 各自的 module_info 对齐
      const latest = await resolveVersionSource(registry, client, {
        platform: 'ios', productLine: 'xueersi', formFactor: 'phone', version: '7.107.0',
      }, undefined, distIndex);
      assert.ok(latest.selection.repositories.some((r) => r.mount_path === 'components/XesAppNetworking'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('iOS 索引中多个应用命中同版本时放弃组件补强，不混合清单', async () => {
  await withRegistry(async (registry) => {
    await writeFile(join(registry.root, 'ios/xueersi.yaml'), JSON.stringify([{
      version: '7.106.0', form_factor: 'phone', builds: [{
        build: '1', tag: 'XesApp_v7.106.0_1_20261105', source: 'tag-scan', verified: true,
        repos: [{ repository_id: 'group/ios', role: 'shell', ref: 'XesApp_v7.106.0_1_20261105', expected_commit: 'a'.repeat(40) }],
      }],
    }]));
    await registry.load();
    const dir = await mkdtemp(join(tmpdir(), 'dist-index-'));
    try {
      const entry = (appName: string) => ({
        app_name: appName, platform: 'ios', version: '7.107.0',
        latest: { package_id: 1, build: '2', branch: 'b', env: 'AppStore', upload_time: '2026-11-29 10:00' },
        builds: [{
          package_id: 1, build: '2', branch: 'b', env: 'AppStore', upload_time: '2026-11-29 10:00',
          module_info: [{ module_name: 'X', module_version: '1', git_repo_url: 'https://git.example.test/g/XCode.git', commit: 'f'.repeat(40) }],
        }],
      });
      // 不给 formFactor：手机与 HD 两条线同时命中
      await writeFile(join(dir, 'release-index.json'), JSON.stringify([entry('学而思App-iOS'), entry('学而思HD-iOS')]));
      const distIndex = await DistIndex.load(join(dir, 'release-index.json'));
      const client = new GitLabArchiveClient({
        baseUrl: 'https://git.example.test', token: 'fixture',
        fetchImpl: async () => Response.json([{ name: 'XesApp_v7.107.0_2_20261129', commit: { id: COMMIT } }]),
      });
      const result = await resolveVersionSource(registry, client, {
        platform: 'ios', productLine: 'xueersi', version: '7.107.0', build: '2',
      }, undefined, distIndex);
      assert.equal(result.selection.repositories.length, 1, '多应用命中时只保留壳，组件不混合');
      assert.match(result.limitations.join(), /多个应用命中 iOS 7\.107\.0.*未做索引补强/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('安卓按精确版本和构建查询，按实际 tag 区分手机/平板，不继承新版组件', async () => {
  await withRegistry(async (registry) => {
    await mkdir(join(registry.root, 'android'));
    for (const product of ['xueersi', 'xuejiayun']) {
      await writeFile(join(registry.root, `android/${product}.yaml`), JSON.stringify(['phone', 'pad'].map((form) => ({
        version: form === 'phone' ? '7.106.0' : '5.106.0', form_factor: form, builds: [{
          build: '99', tag: 'V7.106.0-99-TEST', source: 'tag-scan', verified: true,
          repos: [
            { repository_id: `${product}/${form}`, role: 'shell', ref: 'new', expected_commit: 'a'.repeat(40) },
            { repository_id: 'group/component', role: 'component', mount_path: 'Modules', ref: 'new', expected_commit: 'c'.repeat(40) },
          ],
        }],
      }))));
    }
    await registry.load();
    let conflicting = false;
    let forbiddenPad = false;
    const requested: string[] = [];
    const client = new GitLabArchiveClient({
      baseUrl: 'https://git.example.test', token: 'fixture',
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const repo = decodeURIComponent(url.pathname.split('/projects/')[1]!.split('/repository/')[0]!);
        const version = url.searchParams.get('search');
        requested.push(repo);
        if (forbiddenPad && repo.endsWith('/pad')) return new Response('', { status: 403 });
        if (repo.endsWith('/pad')) return Response.json(version === '5.105.0'
          ? [{ name: 'V5.105.0-12-TEST', commit: { id: COMMIT } }] : []);
        return Response.json([
          { name: 'V7.105.0-9-TEST', commit: { id: 'd'.repeat(40) } },
          { name: 'V7.105.0-10-CUSTOM', commit: { id: COMMIT } },
          { name: 'V7.105.0-10-TEST', commit: { id: conflicting ? 'e'.repeat(40) : COMMIT } },
          { name: 'V7.105.01-999-TEST', commit: { id: COMMIT } },
          { name: 'login-V7.105.0-999-CUSTOM', commit: { id: COMMIT } },
          { name: 'V7.105.0-999-CUSTOM-debug', commit: { id: COMMIT } },
        ]);
      },
    });
    const input = { platform: 'android' as const, productLine: 'xueersi' as const, version: '7.105.0' };
    const latest = await resolveVersionSource(registry, client, input);
    assert.equal(latest.selection.entry.form_factor, 'phone');
    assert.equal(latest.selection.entry.version, '7.105.0');
    assert.equal(latest.selection.build.build, '10');
    assert.equal(latest.selection.repositories[0]?.expected_commit, COMMIT);
    assert.equal(latest.selection.repositories.length, 1);
    assert.match(latest.limitations.join(), /未提供现场构建号.*尚未确认/);
    assert.deepEqual(new Set(requested), new Set(['xueersi/phone', 'xueersi/pad']));
    requested.length = 0;
    const exact = await resolveVersionSource(registry, client, { ...input, build: '9', formFactor: 'phone' });
    assert.equal(exact.selection.build.build, '9');
    assert.deepEqual(exact.limitations, []);
    assert.deepEqual(requested, ['xueersi/phone']);
    const pad = await resolveVersionSource(registry, client, { ...input, version: '5.105.0' });
    assert.equal(pad.selection.entry.form_factor, 'pad');
    assert.equal(pad.selection.repositories[0]?.repository_id, 'xueersi/pad');
    await assert.rejects(() => resolveVersionSource(registry, client, { ...input, productLine: undefined }), /多个产品线/);
    await assert.rejects(() => resolveVersionSource(registry, client, { ...input, build: '999' }), /没有 7\.105\.0 build 999.*未改用/);
    await assert.rejects(() => resolveVersionSource(registry, client, { ...input, version: '7.104.0' }), /没有 7\.104\.0.*未改用/);
    await assert.rejects(() => resolveVersionSource(registry, null, input), /HARMONY_AGENT_GITLAB_TOKEN.*未改用/);
    conflicting = true;
    await assert.rejects(() => resolveVersionSource(registry, client, input), /多个类型 tag 指向不同 commit/);
    conflicting = false;
    forbiddenPad = true;
    await assert.rejects(() => resolveVersionSource(registry, client, input), /HTTP 403/);
  });
});

// ===== Task 5：packageGitInfo 接口注入 =====

const PKG_SHELL_COMMIT = '29b39dcaaaaabbbbccccddddeeeeffff00001111'.slice(0, 40).replace(/[^0-9a-f]/g, 'a');
const PKG_COMPONENT_COMMIT = 'c'.repeat(40);

function packageGitPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    msg: 'success！获取包 Git 信息成功',
    data: {
      package_id: '1', package_name: 'com.haibian.HBLiveHD',
      app_platform: 'ios', app_version: '5.106.0', app_build_num: '20261105140515',
      app_package_branch: 'origin/release/261105', app_package_env: 'Release',
      app_git_url: 'https://jiminghui@git.100tal.com/peiyou_xueersiapp_cloudlearning/XesApp_SeniorHD.git',
      commit: PKG_SHELL_COMMIT,
      modules: [
        {
          module_name: 'com.tal.xes.app:apphome', module_version: '5.106.0', branch: 'release/261105',
          commit: PKG_COMPONENT_COMMIT,
          gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_cloudlearning/CloudLearning_BaseLib.git',
          businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
        },
        {
          module_name: 'com.xes.home:home', module_version: '5.106.0', branch: '', commit: '',
          gitRepoUrl: '', businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
        },
      ],
      ...overrides,
    },
  };
}

function packageGitOptions(fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  return {
    rules: [{
      platform: 'ios' as const, productLine: 'xuejiayun' as const, formFactor: 'pad' as const,
      packageName: 'com.haibian.HBLiveHD',
    }],
    secret: 'test-secret',
    baseUrl: 'https://store.speiyou.com',
    gitlabOrigin: 'https://git.100tal.com',
    cache: new Map(),
    fetchFn: fetchImpl as typeof fetch,
  };
}

const PKG_INPUT = { platform: 'ios' as const, productLine: 'xuejiayun' as const, formFactor: 'pad' as const, version: '5.106.0' };

test('接口 hit 合成 selection：壳/组件以接口为准，registry 已登记 commit 被覆盖', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json(packageGitPayload()));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    const shell = result.selection.repositories.find((repo) => repo.role === 'shell')!;
    assert.equal(shell.repository_id, 'peiyou_xueersiapp_cloudlearning/XesApp_SeniorHD');
    assert.equal(shell.expected_commit, PKG_SHELL_COMMIT);
    const component = result.selection.repositories.find((repo) => repo.role === 'component')!;
    assert.equal(component.mount_path, 'components/CloudLearning_BaseLib');
    assert.equal(component.repository_id, 'peiyou_xueersiapp_cloudlearning/CloudLearning_BaseLib');
    assert.equal(component.expected_commit, PKG_COMPONENT_COMMIT);
    assert.equal(result.selection.build.source, 'package-git-info');
    assert.equal(result.selection.build.build, '20261105140515');
  });
});

test('接口 hit + 现场 build 与打包记录不一致：如实 limitation 仍绑接口 commit', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json(packageGitPayload()));
    const result = await resolveVersionSource(registry, null, { ...PKG_INPUT, build: '999' }, undefined, undefined, options);
    assert.equal(result.selection.repositories[0]!.expected_commit, PKG_SHELL_COMMIT);
    assert.equal(result.limitations.some((line) => line.includes('打包记录 build=20261105140515') && line.includes('现场 build=999')), true);
  });
});

test('接口 empty 回退 registry 链并标注按登记表绑定', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json({ status: 200, msg: 'success！无数据', data: null }));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    assert.equal(result.selection.entry.version, '5.106.0');
    assert.equal(result.selection.repositories[0]!.expected_commit, 'a'.repeat(40));
    assert.equal(result.limitations.some((line) => line.includes('打包记录接口未录入') && line.includes('按登记表绑定')), true);
  });
});

test('接口 error 回退 registry 链并标注按登记表绑定', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => new Response('oops', { status: 500 }));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    assert.equal(result.selection.repositories[0]!.expected_commit, 'a'.repeat(40));
    assert.equal(result.limitations.some((line) => line.includes('打包记录接口不可用') && line.includes('按登记表绑定')), true);
  });
});

test('registry 未登记该版本时接口 hit 照样合成绑定', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json(packageGitPayload({ app_version: '5.107.0' })));
    const result = await resolveVersionSource(registry, null, { ...PKG_INPUT, version: '5.107.0' }, undefined, undefined, options);
    assert.equal(result.selection.repositories[0]!.expected_commit, PKG_SHELL_COMMIT);
    assert.equal(result.selection.entry.version, '5.107.0');
  });
});

test('接口 hit 后 dist enrich 不追加：repositories 只有接口壳与接口组件', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json(packageGitPayload()));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, null, options);
    assert.deepEqual(
      result.selection.repositories.map((repo) => repo.repository_id).sort(),
      ['peiyou_xueersiapp_cloudlearning/CloudLearning_BaseLib', 'peiyou_xueersiapp_cloudlearning/XesApp_SeniorHD'].sort(),
    );
  });
});

test('登记表为空时保持现状链（等同未传 packageGit）', async () => {
  await withRegistry(async (registry) => {
    const options = { ...packageGitOptions(async () => Response.json(packageGitPayload())), rules: [] };
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    assert.equal(result.selection.repositories[0]!.expected_commit, 'a'.repeat(40));
    assert.deepEqual(result.limitations, []);
  });
});

test('接口 empty 回退且登记表精确命中：标注按登记表绑定（非近似），approximate=false 保留已登记 build', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json({ status: 200, msg: 'success！无数据', data: null }));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    assert.equal(result.approximate, false);
    const text = result.limitations.join();
    assert.match(text, /打包记录接口未录入/);
    assert.match(text, /按登记表绑定/, text);
    assert.equal(/近似绑定/.test(text), false, '登记表精确命中不得标注近似');
  });
});

test('接口 error 回退且登记表未近似：approximate=false；legacy 近似场景 approximate=true', async () => {
  await withRegistry(async (registry) => {
    const errorOptions = packageGitOptions(async () => new Response('oops', { status: 500 }));
    const registered = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, errorOptions);
    assert.equal(registered.approximate, false);
    // legacy 近似：请求未登记的 5.99.0 且无 client，回退模板并标注对照（probe 未命中同版本）。
    const missOptions = packageGitOptions(async () => Response.json({ status: 200, msg: 'success！无数据', data: null }));
    const approximate = await resolveVersionSource(registry, null, { ...PKG_INPUT, version: '5.99.0' }, undefined, undefined, missOptions);
    assert.equal(approximate.approximate, true);
    assert.match(approximate.limitations.join(), /近似绑定/);
  });
});

test('接口 hit：approximate=false（接口 build 是精确身份）', async () => {
  await withRegistry(async (registry) => {
    const options = packageGitOptions(async () => Response.json(packageGitPayload()));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    assert.equal(result.approximate, false);
  });
});

test('接口同仓多 commit 按 repo+commit 分组挂载，保留全部精确 commit', async () => {
  await withRegistry(async (registry) => {
    const moduleOf = (name: string, commit: string) => ({
      module_name: `com.tal.xes.app:${name}`, module_version: '5.106.0', branch: 'release/261105',
      commit,
      gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_cloudlearning/CloudLearning_BaseLib.git',
      businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
    });
    const payload = packageGitPayload({ modules: [
      moduleOf('apphome', PKG_COMPONENT_COMMIT),
      moduleOf('course', PKG_COMPONENT_COMMIT),
      moduleOf('classlearn', 'e'.repeat(40)),
    ] });
    const options = packageGitOptions(async () => Response.json(payload));
    const result = await resolveVersionSource(registry, null, PKG_INPUT, undefined, undefined, options);
    const mounts = result.selection.repositories.filter((repo) => repo.role === 'component');
    assert.deepEqual(
      mounts.map((repo) => `${repo.mount_path}@${repo.expected_commit.slice(0, 8)}`).sort(),
      [
        `components/CloudLearning_BaseLib__${PKG_COMPONENT_COMMIT.slice(0, 8)}@${PKG_COMPONENT_COMMIT.slice(0, 8)}`,
        `components/CloudLearning_BaseLib__${'e'.repeat(8)}@${'e'.repeat(8)}`,
      ].sort(),
    );
    // 同 commit 的两个模块合并为一份快照；无冲突 limitation。
    assert.equal(mounts.length, 2);
    assert.equal(result.limitations.some((line) => line.includes('多个 commit')), false);
  });
});

test('安卓接口 hit 合成 selection：按模块逐个挂载 mount_path=components/<模块> 且带 source_subdir 与精确 commit', async () => {
  await withRegistry(async (registry) => {
    const moduleOf = (name: string, commit: string, branch = 'release/261105') => ({
      module_name: `com.tal.xes.app:${name}`, module_version: '7.106.0', branch,
      commit,
      gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git',
      businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
    });
    const payload = packageGitPayload({
      app_git_url: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/xesApp_Android.git',
      modules: [
        moduleOf('apphome', '1'.repeat(40)),
        moduleOf('course', '1'.repeat(40)),
        moduleOf('ucenter', '2'.repeat(40), 'release/ucenter'),
      ],
    });
    const options = {
      ...packageGitOptions(async () => Response.json(payload)),
      rules: [{
        platform: 'android' as const, productLine: 'xueersi' as const, formFactor: 'phone' as const,
        packageName: 'com.tal.xes.app',
      }],
    };
    const result = await resolveVersionSource(registry, null, {
      platform: 'android', productLine: 'xueersi', formFactor: 'phone', version: '7.106.0',
    }, undefined, undefined, options);
    const components = result.selection.repositories.filter((repo) => repo.role === 'component');
    assert.equal(components.length, 3, '同 commit 的 apphome/course 也不整仓合并，各挂各的子目录');
    assert.deepEqual(
      components.map((repo) => `${repo.mount_path}|${repo.source_subdir}|${repo.expected_commit.slice(0, 8)}|${repo.ref}`).sort(),
      [
        `components/apphome|apphome|${'1'.repeat(8)}|release/261105`,
        `components/course|course|${'1'.repeat(8)}|release/261105`,
        `components/ucenter|ucenter|${'2'.repeat(8)}|release/ucenter`,
      ].sort(),
    );
  });
});

test('默认最新规则：两段 7.106 取 7.106.* 最新小版本传给打包接口，未给版本取手机/平板各自线最新并标注非现场精确', async () => {
  await withRegistry(async (registry) => {
    await mkdir(join(registry.root, 'android'), { recursive: true });
    const entryOf = (version: string, form: string, build: string, tag: string) => ({
      version, form_factor: form,
      builds: [{
        build, tag, source: 'tag-scan', verified: true,
        repos: [{ repository_id: 'peiyou_xueersiapp_XesApp/xesApp_Android', role: 'shell', ref: tag, expected_commit: PKG_SHELL_COMMIT }],
      }],
    });
    await writeFile(join(registry.root, 'android', 'xueersi.yaml'), JSON.stringify([
      entryOf('7.106.0', 'phone', '55347', 'V7.106.0-55347-CUSTOM'),
      entryOf('7.106.5', 'phone', '55373', 'V7.106.5-55373-TEST'),
      entryOf('7.107.0', 'phone', '56000', 'V7.107.0-56000-TEST'),
      entryOf('5.107.0', 'pad', '2300', 'V5.107.0-2300-TEST'),
    ]));
    await registry.load();

    const seenProbeVersions: string[] = [];
    const options = {
      ...packageGitOptions(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { version?: string; package_name?: string };
        seenProbeVersions.push(String(body.version));
        return Response.json(packageGitPayload({
          app_version: body.version || (body.package_name === 'com.xes.cloudlearning.hd' ? '5.108.0' : '7.107.0'),
          app_git_url: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/xesApp_Android.git',
          app_build_num: '55373',
          modules: [{
            module_name: 'com.tal.xes.app:apphome', module_version: String(body.version), branch: 'release/261105',
            commit: PKG_COMPONENT_COMMIT,
            gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git',
          }],
        }));
      }),
      rules: [
        {
          platform: 'android' as const, productLine: 'xueersi' as const, formFactor: 'phone' as const,
          packageName: 'com.tal.xes.app',
        },
        {
          platform: 'android' as const, productLine: 'xueersi' as const, formFactor: 'pad' as const,
          packageName: 'com.xes.cloudlearning.hd',
        },
      ],
    };

    const partial = await resolveVersionSource(registry, null, {
      platform: 'android', productLine: 'xueersi', version: '7.106',
    }, undefined, undefined, options);
    assert.equal(seenProbeVersions.at(-1), '7.106.5', '两段 7.106 向接口探测具体最新小版本 7.106.5');
    assert.equal(partial.selection.entry.version, '7.106.5');
    assert.match(partial.limitations.join(), /两段版本 7\.106.*7\.106\.5.*非现场精确/);

    const latestPhone = await resolveVersionSource(registry, null, {
      platform: 'android', productLine: 'xueersi',
    }, undefined, undefined, options);
    assert.equal(seenProbeVersions.at(-1), '', '未给版本时以空 version 向打包接口查询当前最新包');
    assert.equal(latestPhone.selection.entry.version, '7.107.0');
    assert.match(latestPhone.limitations.join(), /当前最新 Release 包 7\.107\.0.*非现场精确版本确认/);

    const latestPadProbe = await resolveVersionSource(registry, null, {
      platform: 'android', productLine: 'xueersi', formFactor: 'pad',
    }, undefined, undefined, options);
    assert.equal(latestPadProbe.selection.entry.version, '5.108.0', '明确平板时取打包接口实时最新 pad 包（优先于静态登记表 5.107.0）');
    assert.equal(latestPadProbe.selection.entry.form_factor, 'pad');

    const latestPad = await resolveVersionSource(registry, null, {
      platform: 'android', productLine: 'xueersi', formFactor: 'pad',
    }, undefined, undefined, undefined);
    assert.equal(latestPad.selection.entry.form_factor, 'pad');
    assert.equal(latestPad.selection.entry.version, '5.107.0');
    assert.match(latestPad.limitations.join(), /平板\(HD\)最新已登记版本 5\.107\.0/);
  });
});
