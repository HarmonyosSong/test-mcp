import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  fetchLatestPackageGitInfo,
  fetchPackageGitInfo,
  loadAppPackageRules,
  resolvePackageName,
  type PackageGitResult,
} from '../src/capabilities/package-git-info.js';

const SECRET = 'test-secret';
const BASE_URL = 'https://store.speiyou.com';
const GITLAB_ORIGIN = 'https://git.100tal.com';

/** 2026-12-01 实测响应样例（学家云安卓 7.106.0），固定字段拼写与嵌套结构。 */
function samplePayload(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    msg: 'success！获取包 Git 信息成功',
    data: {
      package_id: '51804',
      package_name: 'com.xes.xuejiayun',
      app_id: 'com-xes-xuejiayun-ba68c82d-test',
      app_platform: 'android',
      app_version: '7.106.0',
      app_build_num: '1066',
      app_package_branch: 'origin/release/261105',
      app_package_env: 'Release',
      app_git_url: 'https://jiminghui@git.100tal.com/peiyou_xueersiapp_XesApp/xuejiayunapp_android.git',
      commit: '2366f944dc665fdd2c6387b48515f263792e89c1',
      modules: [
        {
          module_name: 'com.tal.xes.app:apphome',
          module_version: '7.106.0.0',
          branch: 'release/261105',
          commit: 'f604488268683e40fbed8d25c697969d6f8af3a2',
          gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git',
          businessGroup: '',
          enableModule: '',
          quoteProjectName: '',
          targetRepo: '',
        },
        {
          module_name: 'com.xes.home:home',
          module_version: '7.106.0.0',
          branch: '',
          commit: '',
          gitRepoUrl: '',
          businessGroup: '',
          enableModule: '',
          quoteProjectName: '',
          targetRepo: '',
        },
        {
          module_name: 'PY_IM_VERSION',
          module_version: '1.1.3.24',
          branch: '',
          commit: '',
          gitRepoUrl: '',
          businessGroup: '',
          enableModule: '',
          quoteProjectName: '',
          targetRepo: '',
        },
      ],
      ...overrides,
    },
  };
}

function fakeFetch(payload: unknown, options: { calls?: string[] } = {}) {
  const calls: string[] = options.calls ?? [];
  return {
    calls,
    fn: async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      return new Response(JSON.stringify(payload), { status: 200 });
    },
  };
}

test('签名头 X-Sign = MD5(ts+secret)，X-Timestamp 为秒级时间戳', async () => {
  const payloads: string[] = [];
  const fetchFn = async (_input: RequestInfo | URL, init?: RequestInit) => {
    payloads.push(JSON.stringify(init?.headers ?? {}));
    return new Response(JSON.stringify(samplePayload()), { status: 200 });
  };
  await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun',
    version: '7.106.0',
    isRelease: 1,
    secret: SECRET,
    baseUrl: BASE_URL,
    gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fetchFn as typeof fetch,
    cache: new Map(),
  });
  const headers = JSON.parse(payloads[0]!) as Record<string, string>;
  const ts = headers['X-Timestamp']!;
  assert.match(ts, /^\d{10}$/);
  assert.equal(headers['X-Sign'], createHash('md5').update(`${ts}${SECRET}`).digest('hex'));
});

test('hit：实测样例解析出壳与组件分类，URL userinfo 已 strip', async () => {
  const { fn } = fakeFetch(samplePayload());
  const result = await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun',
    version: '7.106.0',
    isRelease: 1,
    secret: SECRET,
    baseUrl: BASE_URL,
    gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fn as typeof fetch,
    cache: new Map(),
  });
  assert.equal(result.kind, 'hit');
  if (result.kind !== 'hit') return;
  assert.equal(result.data.shell.gitUrl, 'https://git.100tal.com/peiyou_xueersiapp_XesApp/xuejiayunapp_android.git');
  assert.equal(result.data.shell.commit, '2366f944dc665fdd2c6387b48515f263792e89c1');
  assert.equal(result.data.shell.branch, 'origin/release/261105');
  assert.equal(result.data.shell.buildNum, '1066');
  assert.equal(result.data.shell.packageEnv, 'Release');
  assert.deepEqual(result.data.exactComponents, [{
    moduleName: 'com.tal.xes.app:apphome',
    version: '7.106.0.0',
    repositoryId: 'peiyou_xueersiapp_XesApp/XesApp_Business_Modules',
    commit: 'f604488268683e40fbed8d25c697969d6f8af3a2',
    branch: 'release/261105',
  }]);
  assert.deepEqual(result.data.noInfoComponents, ['com.xes.home:home']);
});

test('empty：data 为 null 即空（不靠 msg 文本）', async () => {
  const { fn } = fakeFetch({ status: 200, msg: 'success！无数据', data: null });
  const result = await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun',
    version: '5.104.0',
    isRelease: 1,
    secret: SECRET,
    baseUrl: BASE_URL,
    gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fn as typeof fetch,
    cache: new Map(),
  });
  assert.equal(result.kind, 'empty');
});

test('error：HTTP 非 200、畸形 JSON 如实归类', async () => {
  const base = {
    packageName: 'com.xes.xuejiayun',
    version: '7.106.0',
    isRelease: 1 as const,
    secret: SECRET,
    baseUrl: BASE_URL,
    gitlabOrigin: GITLAB_ORIGIN,
    cache: new Map<string, PackageGitResult>(),
  };
  const http500 = await fetchPackageGitInfo({
    ...base,
    fetchFn: (async () => new Response('oops', { status: 500 })) as typeof fetch,
  });
  assert.equal(http500.kind, 'error');
  const malformed = await fetchPackageGitInfo({
    ...base,
    fetchFn: (async () => new Response('not-json', { status: 200 })) as typeof fetch,
  });
  assert.equal(malformed.kind, 'error');
});

test('一次重试：首次失败二次成功仍 hit；两次失败归 error', async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('network down');
    return new Response(JSON.stringify(samplePayload()), { status: 200 });
  };
  const recovered = await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun', version: '7.106.0', isRelease: 1,
    secret: SECRET, baseUrl: BASE_URL, gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: flaky as typeof fetch, cache: new Map(),
  });
  assert.equal(recovered.kind, 'hit');
  assert.equal(attempts, 2);
  const alwaysDown = await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun', version: '7.106.0', isRelease: 1,
    secret: SECRET, baseUrl: BASE_URL, gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: (async () => { throw new Error('down'); }) as typeof fetch, cache: new Map(),
  });
  assert.equal(alwaysDown.kind, 'error');
});

test('iOS Pod 形态：module_name 无冒号但带有效 git 信息归 exactComponents，无 git 信息的无冒号条目剔除', async () => {
  // 2026-12-01 实测 com.xes.cloudlearn@7.106.0：42 modules 全部无冒号（Pod 名形态），31 个带 git 信息。
  // 判定不能按冒号区分合成标记——带有效 git 信息一律是真实组件；
  // 无冒号且无 git 信息的（PY_IM_VERSION 型合成标记、iOS 三方/本地路径 Pod）剔除不进 noInfo 分母。
  const payload = samplePayload({
    modules: [
      {
        module_name: 'XesAppCategory', module_version: '5.106.0', branch: 'release/261105',
        commit: 'fd30da59' + '0'.repeat(32),
        gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_cloudlearning/XesAppCategory.git',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
      {
        // iOS 无 git 信息的无冒号条目：剔除（不进 exact 也不进 noInfo）
        module_name: 'CloudLearning_LocalPod', module_version: '5.106.0', branch: '',
        commit: '', gitRepoUrl: '',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
      {
        // 安卓合成标记：同样剔除
        module_name: 'PY_IM_VERSION', module_version: '1.1.3.24', branch: '',
        commit: '', gitRepoUrl: '',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
      {
        // 安卓形态真实组件但平台未录入 git：仍进 noInfo
        module_name: 'com.xes.home:home', module_version: '7.106.0.0', branch: '',
        commit: '', gitRepoUrl: '',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
    ],
  });
  const { fn } = fakeFetch(payload);
  const result = await fetchPackageGitInfo({
    packageName: 'com.xes.cloudlearn', version: '7.106.0', isRelease: 1,
    secret: SECRET, baseUrl: BASE_URL, gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fn as typeof fetch, cache: new Map(),
  });
  assert.equal(result.kind, 'hit');
  if (result.kind !== 'hit') return;
  assert.deepEqual(result.data.exactComponents, [{
    moduleName: 'XesAppCategory',
    version: '5.106.0',
    repositoryId: 'peiyou_xueersiapp_cloudlearning/XesAppCategory',
    commit: 'fd30da59' + '0'.repeat(32),
    branch: 'release/261105',
  }]);
  assert.deepEqual(result.data.noInfoComponents, ['com.xes.home:home']);
});

test('非配置 GitLab host 的组件不入 exactComponents；commit 非 40 位 hex 落入无信息', async () => {
  const payload = samplePayload({
    modules: [
      {
        module_name: 'com.evil:evil', module_version: '1.0.0', branch: 'main',
        commit: 'a'.repeat(40), gitRepoUrl: 'https://evil.example.com/x/y.git',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
      {
        module_name: 'com.bad:sha', module_version: '1.0.0', branch: 'main',
        commit: 'short-sha', gitRepoUrl: 'https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git',
        businessGroup: '', enableModule: '', quoteProjectName: '', targetRepo: '',
      },
    ],
  });
  const { fn } = fakeFetch(payload);
  const result = await fetchPackageGitInfo({
    packageName: 'com.xes.xuejiayun', version: '7.106.0', isRelease: 1,
    secret: SECRET, baseUrl: BASE_URL, gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fn as typeof fetch, cache: new Map(),
  });
  assert.equal(result.kind, 'hit');
  if (result.kind !== 'hit') return;
  assert.deepEqual(result.data.exactComponents, []);
  assert.deepEqual(result.data.noInfoComponents.sort(), ['com.bad:sha', 'com.evil:evil']);
});

test('进程内缓存：hit 缓存命中不重复请求，empty 不缓存', async () => {
  const cache = new Map<string, PackageGitResult>();
  const { calls, fn } = fakeFetch(samplePayload());
  const args = {
    packageName: 'com.xes.xuejiayun', version: '7.106.0', isRelease: 1 as const,
    secret: SECRET, baseUrl: BASE_URL, gitlabOrigin: GITLAB_ORIGIN,
    fetchFn: fn as typeof fetch, cache,
  };
  const first = await fetchPackageGitInfo(args);
  const second = await fetchPackageGitInfo(args);
  assert.equal(first.kind, 'hit');
  assert.equal(second.kind, 'hit');
  assert.equal(calls.length, 1);
  const emptyArgs = { ...args, fetchFn: (async () => new Response(JSON.stringify({ status: 200, data: null }), { status: 200 })) as typeof fetch };
  const miss1 = await fetchPackageGitInfo({ ...emptyArgs, packageName: 'com.other' });
  const miss2 = await fetchPackageGitInfo({ ...emptyArgs, packageName: 'com.other' });
  assert.equal(miss1.kind, 'empty');
  assert.equal(miss2.kind, 'empty');
});

// ===== Task 2：包名登记表加载与 universal 匹配 =====

const REAL_CONTRACTS_DIR = resolve(import.meta.dirname, '..', 'contracts');

test('加载真实 app-packages.yaml：12 组合齐全', async () => {
  const rules = await loadAppPackageRules(REAL_CONTRACTS_DIR);
  assert.equal(rules.length, 12);
  const hd = rules.find((rule) => rule.packageName === 'com.haibian.HBLiveHD')!;
  assert.equal(hd.platform, 'ios');
  assert.equal(hd.productLine, 'xuejiayun');
  assert.equal(hd.formFactor, 'pad');
});

test('resolvePackageName：phone/pad 直查命中', async () => {
  const rules = await loadAppPackageRules(REAL_CONTRACTS_DIR);
  assert.equal(
    resolvePackageName(rules, { platform: 'android', productLine: 'xueersi', formFactor: 'phone' })?.packageName,
    'com.xes.jazhanghui.activity',
  );
  assert.equal(
    resolvePackageName(rules, { platform: 'harmony', productLine: 'xuejiayun', formFactor: 'pad' })?.packageName,
    'com.xes.xuejia.harmonyHD',
  );
});

test('resolvePackageName：formFactor 缺失/universal 取 phone 并带 note', async () => {
  const rules = await loadAppPackageRules(REAL_CONTRACTS_DIR);
  const resolved = resolvePackageName(rules, { platform: 'harmony', productLine: 'xueersi' });
  assert.equal(resolved?.packageName, 'com.xes.harmonyapp');
  assert.match(resolved?.note ?? '', /未分形态按手机包名/);
});

test('resolvePackageName：空登记表返回 null', () => {
  assert.equal(resolvePackageName([], { platform: 'ios', productLine: 'xueersi', formFactor: 'phone' }), null);
});

test('登记表缺失归一为 []，畸形条目如实抛错', async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), 'app-packages-empty-'));
  try {
    assert.deepEqual(await loadAppPackageRules(emptyDir), []);
    await writeFile(join(emptyDir, 'app-packages.yaml'), '- platform: ios\n  formFactor: phone\n');
    await assert.rejects(() => loadAppPackageRules(emptyDir));
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('传入 caller signal 时与 15s 超时组合：caller abort 传播为 error，且不是 caller 原值', async () => {
  const controller = new AbortController();
  const seen: Array<AbortSignal | undefined> = [];
  const pending = fetchPackageGitInfo({
    packageName: 'com.xes.app', version: '1.0.0', isRelease: 1, secret: 's',
    baseUrl: 'https://store.example.test', gitlabOrigin: 'https://git.example.test',
    cache: new Map(),
    signal: controller.signal,
    fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      seen.push(signal);
      // 真实 fetch 对已 abort 的 signal 立即 reject。
      if (signal?.aborted) return Promise.reject(new Error('aborted'));
      return new Promise<Response>((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }) as typeof fetch,
  });
  controller.abort();
  // caller 取消按既有语义抛 AbortError（取消传播），不是 error kind。
  await assert.rejects(pending, /aborted/);
  assert.notEqual(seen[0], controller.signal, '生产路径必须用组合 signal，caller 传入不能吞掉 15s 超时');
  assert.equal(seen[0]?.aborted, true, 'caller abort 必须传播到组合 signal');
});

test('壳 commit 非 40 位 hex 时归 error 而非带病合成（接口字段漂移防护）', async () => {
  const payload = {
    status: 200, msg: 'success！获取包 Git 信息成功',
    data: {
      app_git_url: 'https://git.example.test/group/app.git',
      commit: 'abc123',
      app_package_branch: 'release/x', app_build_num: '100', app_package_env: 'Release',
      modules: [],
    },
  };
  const result = await fetchPackageGitInfo({
    packageName: 'com.xes.app', version: '1.0.0', isRelease: 1, secret: 's',
    baseUrl: 'https://store.example.test', gitlabOrigin: 'https://git.example.test', cache: new Map(),
    fetchFn: (async () => Response.json(payload)) as typeof fetch,
  });
  assert.equal(result.kind, 'error');
  assert.match(result.kind === 'error' ? result.message : '', /壳 commit/);
});

test('fetchLatestPackageGitInfo 以空 version 查最新包并取回真实 appVersion，走短缓存且不污染持久缓存 Map', async () => {
  let calls = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const fetchFn = (async (_input: unknown, init?: { body?: unknown }) => {
    calls += 1;
    bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return Response.json(samplePayload({ app_version: '7.107.0' }));
  }) as unknown as typeof fetch;
  const cache = new Map<string, PackageGitResult>();
  const args = {
    packageName: 'com.xes.jazhanghui.activity',
    version: '',
    isRelease: 1 as const,
    secret: SECRET,
    baseUrl: BASE_URL,
    gitlabOrigin: GITLAB_ORIGIN,
    cache,
    fetchFn,
  };

  const first = await fetchLatestPackageGitInfo(args);
  const second = await fetchLatestPackageGitInfo(args);
  assert.equal(first.kind, 'hit');
  assert.equal(first.kind === 'hit' ? first.data.appVersion : '', '7.107.0');
  assert.equal(second.kind, 'hit');
  assert.equal(bodies[0]?.version, '', '请求体 version 为空串以查询最新 Release 包');
  assert.equal(calls, 1, '5 分钟进程内短缓存命中，不重复请求接口');
  assert.equal(cache.size, 0, '不写入持久缓存（避免无 TTL 的通配键把最新版本永久冻结）');
});
