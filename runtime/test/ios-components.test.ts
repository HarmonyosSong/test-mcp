import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';
import { normalizePodName, parseIosDependencies, resolveIosComponents, type IosComponentRules } from '../src/capabilities/ios-components.js';

const RULES: IosComponentRules = [{ prefix: 'XesApp', namespace: 'group/ios', suffix: 'Code' }];
const SHA = 'a'.repeat(40);

test('Podfile 字面声明合并本地 helper，忽略注释和动态 Ruby，不把声明当作锁定', () => {
  const dependencies = parseIosDependencies(`
XesAppBase_Pod=0
if XesAppBase_Pod == 0
  pod_xesapp 'XesAppJSBridge'
else
  pod 'XesAppJSBridge', '3.4.4'
end
# pod 'XesAppJSBridge', '9.9.9'
pod_framework 'XesAppKit','2.6.34' # :git => 'https://bad.test/repo', :branch => 'main'
pod 'TALPlayerMiddleware', :path => '../../OtherModules/player'
pod "#{name}", "#{version}"
=begin
pod 'XesAppJSBridge', '8.8.8'
=end
system('must never execute')
`);
  assert.deepEqual(dependencies.map(({ name, version, basis }) => ({ name, version, basis })), [
    { name: 'XesAppJSBridge', version: '3.4.4', basis: 'podfile-declaration' },
    { name: 'XesAppKit', version: '2.6.34', basis: 'podfile-declaration' },
    { name: 'TALPlayerMiddleware', version: null, basis: 'podfile-declaration' },
  ]);
  assert.equal(dependencies[1]?.git, undefined);
  assert.equal(dependencies[1]?.conflict, undefined);
});

test('Podfile.lock 优先于声明版本，折叠 subspec 并读取精确 checkout SHA', () => {
  const deps = parseIosDependencies("pod 'XesAppJSBridge', '9.0.0'", `
PODS:
  - XesAppJSBridge (3.4.4)
  - XesAppJSBridge/Core (3.4.4):
    - XesAppKit
  - XesAppKit (2.6.34)
EXTERNAL SOURCES:
  XesAppKit:
    :git: https://git.example.test/group/Kit.git
    :branch: release
CHECKOUT OPTIONS:
  XesAppKit:
    :commit: ${SHA}
`);
  assert.equal(deps.length, 2);
  assert.equal(deps[0]?.version, '3.4.4');
  assert.equal(deps[0]?.basis, 'lockfile');
  assert.equal(deps[1]?.commit, SHA);
  assert.notEqual(deps[1]?.conflict, true);
});

async function workspace(podfile: string, run: (path: string) => Promise<void>, lockfile?: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'ios-components-'));
  try {
    await mkdir(join(root, 'App'));
    await writeFile(join(root, 'App', 'Podfile'), podfile);
    if (lockfile !== undefined) await writeFile(join(root, 'App', 'Podfile.lock'), lockfile);
    await run(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('动态绑定源码仓精确 tag；缺失组件隔离；不请求 latest 或 Framework 仓', async () => {
  await workspace("pod 'XesAppJSBridge', '3.4.4'\npod 'XesAppMissing', '1.0.0'\npod_other 'TALPlayer'", async (path) => {
    const urls: string[] = [];
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async (input) => {
      const url = String(input); urls.push(url);
      return url.includes('XesAppJSBridgeCode') ? Response.json({ name: '3.4.4', commit: { id: SHA } }) : new Response('', { status: 404 });
    } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES });
    assert.deepEqual(result.repositories, [{ repository_id: 'group/ios/XesAppJSBridgeCode', role: 'component', ref: '3.4.4', expected_commit: SHA, mount_path: 'components/XesAppJSBridge' }]);
    assert.equal(urls.length, 2);
    assert.match(urls[0]!, /repository\/tags\/3\.4\.4$/);
    assert.match(result.limitations.join(), /仅供实现对照.*XesAppJSBridge/, '声明口径文案限定到真正推断挂载的组件');
    assert.match(result.limitations.join(), /XesAppMissing/);
    assert.match(result.limitations.join(), /TALPlayer/);
  });
});

test('冲突版本、无固定版本和非 GitLab 地址保持缺口，不调用网络', async () => {
  await workspace(`
pod 'XesAppA', '1.0.0'
pod 'XesAppA', '2.0.0'
pod_xesapp 'XesAppLocal'
pod 'Other', :git => 'https://elsewhere.test/repo.git', :tag => '1.0.0'
`, async (path) => {
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async () => { throw new Error('network must not run'); } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES });
    assert.deepEqual(result.repositories, []);
    assert.match(result.limitations.join(), /版本冲突/);
    assert.match(result.limitations.join(), /缺少固定版本/);
    assert.match(result.limitations.join(), /不是配置的 GitLab/);
  });
});

test('锁文件中的 git+commit 可解析未配置命名映射的组件，版本错误时不回退 Podfile', async () => {
  await workspace('', async (path) => {
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async () => { throw new Error('tag query must not run'); } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: [] });
    assert.equal(result.repositories[0]?.repository_id, 'group/player');
    assert.equal(result.repositories[0]?.expected_commit, SHA);
    assert.deepEqual(result.limitations, []);
  }, `PODS:\n  - Player (1.0.0)\nCHECKOUT OPTIONS:\n  Player:\n    :git: git@git.example.test:group/player.git\n    :commit: ${SHA}\n`);
  assert.throws(() => parseIosDependencies("pod 'XesAppA', '1.0.0'", 'PODS: invalid'), /PODS/);
});

test('skipPods：接口已覆盖 Pod 不跑 findTag 不产误导「未挂载」文案，汇总注记透出', async () => {
  await workspace("pod 'XesAppJSBridge', '3.4.4'\npod 'XesAppMissing', '1.0.0'", async (path) => {
    let requests = 0;
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async () => { requests++; return new Response('', { status: 404 }); } });
    const result = await resolveIosComponents({
      workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES,
      skipPods: new Set(['xesappjsbridge']),
    });
    assert.deepEqual(result.repositories, [], '接口已覆盖 Pod 不再产出推断 repository');
    assert.equal(requests, 1, '跳过集合内 Pod 不请求 GitLab；集合外的 XesAppMissing 照常 findTag 一次');
    const text = result.limitations.join('\n');
    assert.match(text, /已由分发平台打包记录精确绑定，推断链跳过：XesAppJSBridge/);
    assert.match(text, /XesAppMissing 未挂载：仓库或精确 tag/, '集合外 Pod 照常走 findTag 与失败文案');
    assert.equal(/XesAppJSBridge 未挂载/.test(text), false, '跳过 Pod 不产误导「未挂载」文案');
    assert.equal(/仅供实现对照/.test(text), false, '推断链零挂载时不产声明口径文案（conv-490d0c513f 接口精确绑定被误判「邻近参考」）');
  });
});

test('normalizePodName：小写归一并 strip 尾部 Code 后缀惯例（接口源码仓 XxxCode ↔ Pod 名 Xxx）', () => {
  assert.equal(normalizePodName('XesAppMain'), 'xesappmain');
  assert.equal(normalizePodName('XesAppMainCode'), 'xesappmain');
  assert.equal(normalizePodName('xesappsocialcode'), 'xesappsocial');
  assert.equal(normalizePodName('CloudLearning_BaseLib'), 'cloudlearning_baselib');
});

test('组件数量受限，取消信号不中途转为成功', async () => {
  await workspace("pod 'XesAppA', '1.0.0'\npod 'XesAppB', '1.0.0'", async (path) => {
    let requests = 0;
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async () => { requests++; return Response.json({ name: '1.0.0', commit: { id: SHA } }); } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES, maxComponents: 1 });
    assert.equal(requests, 1);
    assert.match(result.limitations.join(), /超过本轮上限/);
    await assert.rejects(() => resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES, signal: AbortSignal.abort() }), /abort/i);
  });
});

test('normalizePodName：strip _HD 构建变体后缀（打包记录 repo 名不带 _HD ↔ Podfile 依赖名带 _HD）', () => {
  assert.equal(normalizePodName('CloudLearning_StudyMerge_HD'), 'cloudlearning_studymerge');
  assert.equal(normalizePodName('CloudLearning_StudyMerge'), 'cloudlearning_studymerge');
  // NewHD 无下划线分隔且打包记录中本就缺失（真缺口），不强行剥 hd，避免误伤合法命名
  assert.equal(normalizePodName('CloudLearning_Online_NewHD'), 'cloudlearning_online_newhd');
  assert.equal(normalizePodName('cloudlearning_courselearn_hd'), 'cloudlearning_courselearn');
});

test('skipPods：打包记录 repo 名（无 _HD）可跳过 Podfile 的 _HD 变体依赖，不产误导未挂载文案', async () => {
  // 复刻 conv-65023bba4e：记录 exactComponents 的 CloudLearning_StudyMerge_HD → repo CloudLearning_StudyMerge，
  // Podfile 依赖名带 _HD——归一化必须去 _HD 才命中跳过集合，否则推断链拿 HD 独立版本号 findTag 404 产生假「未挂载」。
  await workspace("pod 'CloudLearning_StudyMerge_HD', '5.0.12'", async (path) => {
    let requests = 0;
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async () => { requests++; return new Response('', { status: 404 }); } });
    const result = await resolveIosComponents({
      workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules: RULES,
      skipPods: new Set([normalizePodName('CloudLearning_StudyMerge')]),
    });
    assert.equal(requests, 0, '已绑定的 _HD 变体不请求 GitLab');
    const text = result.limitations.join('\n');
    assert.match(text, /已由分发平台打包记录精确绑定，推断链跳过：CloudLearning_StudyMerge_HD/);
    assert.equal(/CloudLearning_StudyMerge_HD 未挂载/.test(text), false, '不产误导的 tag 失败文案');
  });
});

test('规则支持 repository 精确仓覆盖：pod 名与仓名不符时直接指定仓库', async () => {
  // 复刻 CloudLearning_Online_NewHD → 真实仓 peiyou_online_app/CloudLearning_Online（New 是 pod 侧命名）。
  const rules: IosComponentRules = [
    { prefix: 'CloudLearning_Online_NewHD', repository: 'peiyou_online_app/CloudLearning_Online' } as never,
  ];
  await workspace("pod 'CloudLearning_Online_NewHD', '5.18.5'", async (path) => {
    let requested = '';
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async (url) => { requested = String(url); return Response.json({ name: '5.18.5', commit: { id: SHA } }); } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules });
    assert.equal(result.repositories.length, 1);
    assert.equal(result.repositories[0]!.repository_id, 'peiyou_online_app/CloudLearning_Online');
    assert.match(requested, /peiyou_online_app%2FCloudLearning_Online/);
    assert.equal(/未挂载/.test(result.limitations.join('\n')), false, '精确仓覆盖后不产未挂载文案');
  });
});

test('规则支持仅 namespace（Online 家族映射到 peiyou_online_app 命名空间）', async () => {
  const rules: IosComponentRules = [
    { prefix: 'CloudLearning_Online_', namespace: 'peiyou_online_app', suffix: '', strip_suffix: '_HD' },
  ];
  await workspace("pod 'CloudLearning_Online_BaseLibHD', '5.20.71'", async (path) => {
    let requested = '';
    const client = new GitLabArchiveClient({ baseUrl: 'https://git.example.test', token: 'fixture', fetchImpl: async (url) => { requested = String(url); return Response.json({ name: '5.20.71', commit: { id: SHA } }); } });
    const result = await resolveIosComponents({ workspacePath: path, client, gitlabBaseUrl: 'https://git.example.test', rules });
    assert.equal(result.repositories[0]!.repository_id, 'peiyou_online_app/CloudLearning_Online_BaseLib');
    assert.match(requested, /peiyou_online_app%2FCloudLearning_Online_BaseLib/);
  });
});
