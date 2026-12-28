import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { packageExactRepoIdsOf, resolvePlatformComponents } from '../src/capabilities/component-resolution.js';
import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';
import type { VersionRegistryRepository } from '../src/capabilities/version-registry.js';

const SHA_IF = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_AHOME = 'c'.repeat(40);
const SHA_POD = 'd'.repeat(40);

function mockClient(tagsBySearch: Record<string, Array<{ name: string; commit: string }>>): GitLabArchiveClient {
  return new GitLabArchiveClient({
    baseUrl: 'https://git.example.test',
    token: 'fixture',
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const single = /\/repository\/tags\/([^?]+)$/.exec(url.pathname);
      if (single) {
        const name = decodeURIComponent(single[1]!);
        for (const tags of Object.values(tagsBySearch)) {
          const hit = tags.find((tag) => tag.name === name);
          if (hit) return Response.json({ name: hit.name, commit: { id: hit.commit } });
        }
        return Response.json({ message: 'not found' }, { status: 404 });
      }
      const search = url.searchParams.get('search') ?? '';
      const tags = tagsBySearch[search] ?? [];
      return Response.json(tags.map((tag) => ({ name: tag.name, commit: { id: tag.commit } })));
    },
  });
}

const ANDROID_SETTINGS = `
project(':apphome').setProjectDir(new File('../XesApp_Business_Modules/apphome'))
project(':ahome').setProjectDir(new File('../cloudlearning/ahome'))
project(':classlearn').setProjectDir(new File('../cloudlearning/classlearn'))
`;
const ANDROID_PROPERTIES = `
apphome_PACKAGE_VERSION=7.105.0.5
ahome_PACKAGE_VERSION=5.105.0.2
classlearn_PACKAGE_VERSION=5.105.0.2
`;
const ANDROID_RULES = `
repo_map:
  XesApp_Business_Modules: group/BusinessModules
  cloudlearning: group/cloudlearning
active_exceptions: [ahome]
`;

const SHELL: VersionRegistryRepository = {
  repository_id: 'group/app', role: 'shell', mount_path: '', ref: 'release/261105', expected_commit: 'f'.repeat(40),
};
const INTERFACE_COMPONENT: VersionRegistryRepository = {
  repository_id: 'group/BusinessModules', role: 'component', mount_path: 'components/BusinessModules',
  ref: 'release/261105', expected_commit: SHA_IF,
};

async function fixture(files: Record<string, string>, run: (paths: { workspace: string; contractsDir: string }) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), 'cr-workspace-'));
  const contractsDir = await mkdtemp(join(tmpdir(), 'cr-contracts-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const target = name.startsWith('contracts/') ? join(contractsDir, name.slice('contracts/'.length)) : join(workspace, name);
      await writeFile(target, content);
    }
    await run({ workspace, contractsDir });
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(contractsDir, { recursive: true, force: true });
  }
}

test('安卓三分合并：接口精确跳过 / 例外放行走 tag 反查 / 其余不挂载，limitation 三分齐', async () => {
  await fixture({
    'settings.gradle': ANDROID_SETTINGS,
    'gradle.properties': ANDROID_PROPERTIES,
    'contracts/android-components.yaml': ANDROID_RULES,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-2771', commit: SHA_B }],
      'ahome-V5.105.0.2': [{ name: 'ahome-V5.105.0.2-290', commit: SHA_AHOME }],
      'classlearn-V5.105.0.2': [{ name: 'classlearn-V5.105.0.2-291', commit: SHA_AHOME }],
    });
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, INTERFACE_COMPONENT],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/BusinessModules']),
    });
    // 接口组件保留一份（不重复挂载），例外 ahome 经 tag 反查挂载；classlearn 同仓但被丢弃。
    assert.deepEqual(
      result.componentRepositories.map((repo) => `${repo.repository_id}@${repo.expected_commit.slice(0, 4)}`).sort(),
      ['group/BusinessModules@aaaa', 'group/cloudlearning@cccc'].sort(),
    );
    assert.equal(result.componentRepositories.filter((repo) => repo.repository_id === 'group/BusinessModules').length, 1);
    const text = result.limitations.join('\n');
    assert.match(text, /commit 来自分发平台打包记录/);
    assert.match(text, /tag 反查近似绑定：ahome/);
    assert.match(text, /不在打包记录 git 清单内（平台未录入或已废弃），未挂载：classlearn/);
    assert.equal(/apphome 未挂载/.test(text), false, '接口仓内组件应静默跳过而非记缺口');
  });
});

test('安卓三分：活跃例外组件无钉版本时不报「近似绑定」，如实记未挂载（矛盾文案修复）', async () => {
  // conv-1b6f0aaaed 实测：学而思 gradle.properties 无 ahome/subjectivequestion 钉版本，
  // 「没有钉版本未挂载」与「例外放行 tag 反查近似绑定」两条矛盾文案并存且实际未挂载——
  // 无版本则 tag 反查无从谈起，例外放行只在真能反查（有钉版本）时才成立。
  await fixture({
    'settings.gradle': ANDROID_SETTINGS,
    'gradle.properties': 'apphome_PACKAGE_VERSION=7.105.0.5\n', // ahome/classlearn 均未钉
    'contracts/android-components.yaml': ANDROID_RULES,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-2771', commit: SHA_B }],
    });
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, INTERFACE_COMPONENT],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/BusinessModules']),
    });
    assert.deepEqual(
      result.componentRepositories.map((repo) => repo.repository_id),
      ['group/BusinessModules'],
      '例外组件无钉版本不得挂载',
    );
    const text = result.limitations.join('\n');
    assert.equal(/tag 反查近似绑定/.test(text), false, '无钉版本的例外组件不得报「近似绑定」');
    assert.match(text, /没有钉版本（gradle\.properties），未挂载：ahome/);
    assert.match(text, /不在打包记录 git 清单内（平台未录入或已废弃），未挂载：classlearn/);
  });
});

test('安卓三分：例外组件无钉版本但出包记录有版本时按出包记录挂载，不报「近似绑定」', async () => {
  await fixture({
    'settings.gradle': ANDROID_SETTINGS,
    'gradle.properties': 'apphome_PACKAGE_VERSION=7.105.0.5\n',
    'contracts/android-components.yaml': ANDROID_RULES,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-2771', commit: SHA_B }],
      'ahome-V5.105.0.9': [{ name: 'ahome-V5.105.0.9-300', commit: SHA_AHOME }],
    });
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, INTERFACE_COMPONENT],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/BusinessModules']),
      distVersions: new Map([['ahome', '5.105.0.9']]),
    });
    const ids = result.componentRepositories.map((repo) => `${repo.repository_id}@${repo.expected_commit.slice(0, 4)}`).sort();
    assert.deepEqual(ids, ['group/BusinessModules@aaaa', 'group/cloudlearning@cccc'].sort(), '出包记录版本兜底挂载');
    const text = result.limitations.join('\n');
    assert.equal(/tag 反查近似绑定/.test(text), false, '按出包记录精确版本挂载不得报「近似绑定」');
    assert.match(text, /钉版本取自分发平台出包记录.*ahome/);
  });
});

test('未注入接口集合时保持现状链：全部推断组件照常 tag 反查挂载', async () => {
  await fixture({
    'settings.gradle': ANDROID_SETTINGS,
    'gradle.properties': ANDROID_PROPERTIES,
    'contracts/android-components.yaml': ANDROID_RULES,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-2771', commit: SHA_B }],
      'ahome-V5.105.0.2': [{ name: 'ahome-V5.105.0.2-290', commit: SHA_AHOME }],
      'classlearn-V5.105.0.2': [{ name: 'classlearn-V5.105.0.2-291', commit: SHA_AHOME }],
    });
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, INTERFACE_COMPONENT],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
    });
    const mounts = result.componentRepositories.map((repo) => repo.mount_path).sort();
    assert.deepEqual(mounts, [
      'components/BusinessModules', 'components/ahome', 'components/apphome', 'components/classlearn',
    ].sort(), '接口清单外的两个模块与另一个仓库的 ahome/classlearn 各自按 mount_path 独立挂载');
    const text = result.limitations.join('\n');
    assert.equal(/打包记录 git 清单/.test(text), false);
  });
});

test('安卓接口注入子目录按 settings.gradle 真实目录名修正，同仓同 commit 不同 mount_path 不误去重', async () => {
  await fixture({
    'settings.gradle': ANDROID_SETTINGS.replace("project(':classlearn')", "project(':classclean')").replace('../cloudlearning/classlearn', '../cloudlearning/classlearn'),
    'gradle.properties': ANDROID_PROPERTIES,
    'contracts/android-components.yaml': ANDROID_RULES,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'ahome-V5.105.0.2': [{ name: 'ahome-V5.105.0.2-290', commit: SHA_AHOME }],
      'classlearn-V5.105.0.2': [{ name: 'classlearn-V5.105.0.2-291', commit: SHA_AHOME }],
    });
    const interfaceSubdir: VersionRegistryRepository = {
      repository_id: 'group/cloudlearning', role: 'component', mount_path: 'components/classclean',
      source_subdir: 'classclean', ref: 'release/261105', expected_commit: SHA_IF,
    };
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, interfaceSubdir],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/BusinessModules']),
    });
    const cls = result.componentRepositories.find((repo) => repo.source_subdir === 'classlearn');
    assert.ok(cls, 'classclean 已按 settings.gradle 修正为真实目录 classlearn');
    assert.equal(cls?.mount_path, 'components/classlearn');
  });
});

test('iOS 三分合并：接口精确跳过 / activeExceptions 放行 / 其余按未录入丢弃', async () => {
  const podfile = `
pod 'GoodPod', :git => 'https://git.example.test/group/GoodPod.git'
pod 'ObsoletePod', :git => 'https://git.example.test/group/ObsoletePod.git'
pod 'ExceptionPod', :git => 'https://git.example.test/group/ExceptionPod.git'
`;
  const lockfile = `
PODS:
  - GoodPod (5.106.0)
  - ObsoletePod (5.106.0)
  - ExceptionPod (5.106.0)
DEPENDENCIES:
  - GoodPod
  - ObsoletePod
  - ExceptionPod
EXTERNAL SOURCES:
  GoodPod:
    :git: https://git.example.test/group/GoodPod.git
  ObsoletePod:
    :git: https://git.example.test/group/ObsoletePod.git
  ExceptionPod:
    :git: https://git.example.test/group/ExceptionPod.git
CHECKOUT OPTIONS:
  GoodPod:
    :git: https://git.example.test/group/GoodPod.git
    :tag: 5.106.0
  ObsoletePod:
    :git: https://git.example.test/group/ObsoletePod.git
    :tag: 5.106.0
  ExceptionPod:
    :git: https://git.example.test/group/ExceptionPod.git
    :tag: 5.106.0
`;
  await fixture({
    'Podfile': podfile,
    'Podfile.lock': lockfile,
    'contracts/ios-components.yaml': 'rules: []\n',
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      '5.106.0': [
        { name: '5.106.0', commit: SHA_POD },
      ],
    });
    const result = await resolvePlatformComponents({
      platform: 'ios',
      shellWorkspacePath: workspace,
      selectionRepositories: [
        SHELL,
        { repository_id: 'group/GoodPod', role: 'component', mount_path: 'components/GoodPod', ref: 'release/261105', expected_commit: SHA_IF },
      ],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/GoodPod']),
      activeExceptions: ['ExceptionPod'],
    });
    const ids = result.componentRepositories.map((repo) => repo.repository_id).sort();
    assert.deepEqual(ids, ['group/ExceptionPod', 'group/GoodPod'].sort());
    const text = result.limitations.join('\n');
    assert.match(text, /commit 来自分发平台打包记录/);
    assert.match(text, /tag 反查近似绑定：ExceptionPod/);
    assert.match(text, /不在打包记录 git 清单内（平台未录入或已废弃），未挂载：ObsoletePod/);
  });
});

test('iOS 三分：接口 repo id 与推断 id namespace 不同时按 Pod 名归一化跳过，不误报「未挂载」', async () => {
  // 真实形态（2026-12-01 实测）：接口 gitRepoUrl 归一化 peiyou_xueersiapp_cloudlearning/XesAppCategory，
  // Podfile 推断经 ios-components.yaml 映射为 peiyou_xueersiapp_XesAppModuleiOS/XesAppCategoryCode——
  // repo id 精确匹配必然失效，须按 Pod 名（mount_path basename）匹配接口集合的仓名。
  const podfile = `
pod 'XesAppCategory', :git => 'https://git.example.test/peiyou_xueersiapp_XesAppModuleiOS/XesAppCategoryCode.git'
`;
  const lockfile = `
PODS:
  - XesAppCategory (5.106.0)
DEPENDENCIES:
  - XesAppCategory
EXTERNAL SOURCES:
  XesAppCategory:
    :git: https://git.example.test/peiyou_xueersiapp_XesAppModuleiOS/XesAppCategoryCode.git
CHECKOUT OPTIONS:
  XesAppCategory:
    :git: https://git.example.test/peiyou_xueersiapp_XesAppModuleiOS/XesAppCategoryCode.git
    :tag: 5.106.0
`;
  await fixture({
    'Podfile': podfile,
    'Podfile.lock': lockfile,
    'contracts/ios-components.yaml': 'rules: []\n',
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({ '5.106.0': [{ name: '5.106.0', commit: SHA_POD }] });
    const result = await resolvePlatformComponents({
      platform: 'ios',
      shellWorkspacePath: workspace,
      selectionRepositories: [
        SHELL,
        { repository_id: 'peiyou_xueersiapp_cloudlearning/XesAppCategory', role: 'component', mount_path: 'components/XesAppCategory', ref: 'release/261105', expected_commit: SHA_IF },
      ],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['peiyou_xueersiapp_cloudlearning/XesAppCategory']),
    });
    const ids = result.componentRepositories.map((repo) => repo.repository_id);
    assert.deepEqual(ids, ['peiyou_xueersiapp_cloudlearning/XesAppCategory'], '推断同 Pod 组件应跳过，接口组件保留');
    const text = result.limitations.join('\n');
    assert.equal(/未挂载：XesAppCategory/.test(text), false, 'Pod 名命中接口集合的推断组件不得误报「未挂载」');
    assert.match(text, /commit 来自分发平台打包记录/);
  });
});

test('iOS 三分：接口 Code 后缀源码仓与 Podfile 声明的 Framework 仓按归一化 Pod 名匹配跳过', async () => {
  // 真实形态（2026-12-01 复验实证）：Podfile :git 指向 Framework 仓 .../XesAppMain（无 Code），
  // 接口注入源码仓 .../XesAppMainCode——repo id 不同，但归一化 Pod 名（小写+strip 尾 code）相同。
  // 归一化不足时推断组件误进 dropped 并误报「未挂载」（复验实测 XesAppMain/XesAppSocial/XesAppMemberShip）。
  const podfile = `
pod 'XesAppMain', :git => 'https://git.example.test/group/XesAppMain.git'
`;
  const lockfile = `
PODS:
  - XesAppMain (5.106.0)
DEPENDENCIES:
  - XesAppMain
EXTERNAL SOURCES:
  XesAppMain:
    :git: https://git.example.test/group/XesAppMain.git
CHECKOUT OPTIONS:
  XesAppMain:
    :git: https://git.example.test/group/XesAppMain.git
    :tag: 5.106.0
`;
  await fixture({
    'Podfile': podfile,
    'Podfile.lock': lockfile,
    'contracts/ios-components.yaml': 'rules: []\n',
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({ '5.106.0': [{ name: '5.106.0', commit: SHA_POD }] });
    const result = await resolvePlatformComponents({
      platform: 'ios',
      shellWorkspacePath: workspace,
      selectionRepositories: [
        SHELL,
        { repository_id: 'group/XesAppMainCode', role: 'component', mount_path: 'components/XesAppMain', ref: 'release/261105', expected_commit: SHA_IF },
      ],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/XesAppMainCode']),
    });
    const ids = result.componentRepositories.map((repo) => repo.repository_id);
    assert.deepEqual(ids, ['group/XesAppMainCode'], '归一化同 Pod 推断组件应跳过，接口组件保留');
    const text = result.limitations.join('\n');
    assert.equal(/未挂载：XesAppMain/.test(text), false, '归一化命中的推断组件不得误报「未挂载」');
  });
});

test('接口 hit 但零精确组件（空集合）：推断组件丢弃且丢弃行不被门控吞掉', async () => {
  // 空集合 truthy：分类执行（推断组件全部丢弃），文案门控必须与分类条件一致——
  // 否则就是 iOS 绑定「零挂载无日志」的静默全丢弃 bug 形态。
  const podfile = `
pod 'GhostPod', :git => 'https://git.example.test/group/GhostPod.git'
`;
  const lockfile = `
PODS:
  - GhostPod (5.106.0)
DEPENDENCIES:
  - GhostPod
EXTERNAL SOURCES:
  GhostPod:
    :git: https://git.example.test/group/GhostPod.git
CHECKOUT OPTIONS:
  GhostPod:
    :git: https://git.example.test/group/GhostPod.git
    :tag: 5.106.0
`;
  await fixture({
    'Podfile': podfile,
    'Podfile.lock': lockfile,
    'contracts/ios-components.yaml': 'rules: []\n',
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({ '5.106.0': [{ name: '5.106.0', commit: SHA_POD }] });
    const result = await resolvePlatformComponents({
      platform: 'ios',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(),
    });
    assert.deepEqual(result.componentRepositories, [], '空集合下推断组件全部丢弃');
    const text = result.limitations.join('\n');
    assert.match(text, /不在打包记录 git 清单内（平台未录入或已废弃），未挂载：GhostPod/);
    assert.equal(/commit 来自分发平台打包记录/.test(text), false, '零精确组件时不输出 provenance 行');
  });
});

test('packageExactRepoIdsOf：接口 hit 提取组件集合，非接口来源返回 undefined', () => {
  const hitSelection = {
    entry: { platform: 'android' as const, product_line: 'xuejiayun' as const, form_factor: 'phone' as const, version: '7.106.0', builds: [] },
    build: { tag: 'release/x', source: 'package-git-info' as const, verified: true, repos: [] },
    repositories: [
      { repository_id: 'group/app', role: 'shell' as const, mount_path: '', ref: 'release/x', expected_commit: SHA_B },
      { repository_id: 'group/BusinessModules', role: 'component' as const, mount_path: 'components/BusinessModules', ref: 'release/x', expected_commit: SHA_IF },
      { repository_id: 'group/config', role: 'config' as const, mount_path: 'config', ref: 'release/x', expected_commit: SHA_AHOME },
    ],
  };
  assert.deepEqual(packageExactRepoIdsOf(hitSelection), new Set(['group/BusinessModules', 'group/config']));
  const legacySelection = { ...hitSelection, build: { ...hitSelection.build, source: 'manual' as const } };
  assert.equal(packageExactRepoIdsOf(legacySelection), undefined);
});

test('resolvePlatformComponents 传递模块级 exactSubdirs：同仓已绑一个模块不阻断另一个活跃例外模块挂载', async () => {
  const settings = `
project(':apphome').setProjectDir(new File('../XesApp_Business_Modules/apphome'))
project(':course').setProjectDir(new File('../XesApp_Business_Modules/course'))
`;
  const rules = `
repo_map:
  XesApp_Business_Modules: group/BusinessModules
active_exceptions: [course]
`;
  await fixture({
    'settings.gradle': settings,
    'gradle.properties': 'course_PACKAGE_VERSION=7.105.0.5\n',
    'contracts/android-components.yaml': rules,
  }, async ({ workspace, contractsDir }) => {
    const client = mockClient({
      'course-V7.105.0.5': [{ name: 'course-V7.105.0.5-2771', commit: SHA_B }],
    });
    const interfaceAppHome: VersionRegistryRepository = {
      repository_id: 'group/BusinessModules', role: 'component', mount_path: 'components/apphome',
      source_subdir: 'apphome', ref: 'release/261105', expected_commit: SHA_IF,
    };
    const result = await resolvePlatformComponents({
      platform: 'android',
      shellWorkspacePath: workspace,
      selectionRepositories: [SHELL, interfaceAppHome],
      client,
      gitlabBaseUrl: 'https://git.example.test',
      contractsDir,
      packageExactRepoIds: new Set(['group/BusinessModules']),
    });
    const mounts = result.componentRepositories.map((r) => `${r.mount_path}@${r.expected_commit.slice(0, 4)}`).sort();
    assert.deepEqual(mounts, [`components/apphome@${SHA_IF.slice(0, 4)}`, `components/course@${SHA_B.slice(0, 4)}`].sort());
  });
});
