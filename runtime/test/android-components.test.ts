import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  loadAndroidComponentRules,
  parsePinnedModuleVersions,
  parseSettingsGradleModules,
  resolveAndroidComponents,
} from '../src/capabilities/android-components.js';
import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const RULES = { repo_map: { XesApp_Business_Modules: 'group/XesApp_Business_Modules' }, activeExceptions: [] };
const REAL_CONTRACTS_DIR = resolve(import.meta.dirname, '..', 'contracts');

const SETTINGS = `
include ':app'
if (!apphome.toBoolean()) {
    include ':apphome'
    project(':apphome').setProjectDir(new File('../XesApp_Business_Modules/apphome'))
}
if (!classgroup.toBoolean()) {
    include ':classgroup'
    project(':classgroup').setProjectDir(new File('../XesApp_Business_Modules/classgroup'))
}
if (!ahome.toBoolean()) {
    include ':ahome'
    project(':ahome').setProjectDir(new File('../cloudlearning/ahome'))
}
`;

const PROPERTIES = `
# 钉版本
apphome_PACKAGE_VERSION=7.105.0.5
classgroup_PACKAGE_VERSION=7.105.0.5
ahome_PACKAGE_VERSION=5.105.0.2
org.gradle.jvmargs=-Xmx4g
`;

async function workspace(run: (path: string) => Promise<void>, options?: { settings?: string | null; properties?: string | null }): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'android-components-'));
  try {
    if (options?.settings !== null) await writeFile(join(root, 'settings.gradle'), options?.settings ?? SETTINGS);
    if (options?.properties !== null) await writeFile(join(root, 'gradle.properties'), options?.properties ?? PROPERTIES);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function mockClient(tagsBySearch: Record<string, Array<{ name: string; commit: string }>>): GitLabArchiveClient {
  return new GitLabArchiveClient({
    baseUrl: 'https://git.example.test',
    token: 'fixture',
    fetchImpl: async (input) => {
      const url = String(input);
      const search = new URL(url).searchParams.get('search') ?? '';
      const tags = tagsBySearch[search] ?? [];
      return Response.json(tags.map((tag) => ({ name: tag.name, commit: { id: tag.commit } })));
    },
  });
}

test('settings.gradle 只提取 ../仓库/模块 形式的本地组件，忽略普通 include', () => {
  assert.deepEqual(parseSettingsGradleModules(SETTINGS), [
    { repoDir: 'XesApp_Business_Modules', module: 'apphome' },
    { repoDir: 'XesApp_Business_Modules', module: 'classgroup' },
    { repoDir: 'cloudlearning', module: 'ahome' },
  ]);
});

test('settings.gradle 变量形式经 def 链解析仓库目录（pad 壳写法）', () => {
  const padSettings = `
def cloudlearningRootProp = gradleProps.getProperty("CLOUDLEARNING_ROOT", "../cloudlearning")
def cloudlearningRootDir = new File(cloudlearningRootProp).isAbsolute()
        ? new File(cloudlearningRootProp).canonicalFile
        : new File(rootDir, cloudlearningRootProp).canonicalFile
if (!classlearn.toBoolean()) {
    include ':classclean'
    project(':classclean').setProjectDir(new File(cloudlearningRootDir, 'classlearn'))
}
project(':ahome').setProjectDir(new File(cloudlearningRootDir, 'ahome'))
`;
  assert.deepEqual(parseSettingsGradleModules(padSettings), [
    { repoDir: 'cloudlearning', module: 'classlearn' },
    { repoDir: 'cloudlearning', module: 'ahome' },
  ]);
});

test('gradle.properties 接受 SNAPSHOT 后缀与五段钉版本', () => {
  assert.deepEqual(parsePinnedModuleVersions(`
apphome_PACKAGE_VERSION=7.106.1.1-SNAPSHOT
padhome_PACKAGE_VERSION=7.106.0.5.2-SNAPSHOT
course_PACKAGE_VERSION=7.106.0.0
bad_PACKAGE_VERSION=7.106
`), new Map([
    ['apphome', '7.106.1.1-SNAPSHOT'],
    ['padhome', '7.106.0.5.2-SNAPSHOT'],
    ['course', '7.106.0.0'],
  ]));
});

test('钉版本带 SNAPSHOT 后缀时匹配快照 tag 并标注', async () => {
  const snapshotSettings = `
project(':padhome').setProjectDir(new File('../xesApp_Pad_Android/padhome'))
`;
  await workspace(async (path) => {
    const client = mockClient({
      'padhome-V5.106.0.2-SNAPSHOT': [{ name: 'padhome-V5.106.0.2-SNAPSHOT-1325', commit: SHA_B }],
    });
    const result = await resolveAndroidComponents({
      workspacePath: path,
      client,
      rules: { repo_map: { xesApp_Pad_Android: 'group/xesApp_Pad_Android' }, activeExceptions: [] },
    });
    assert.equal(result.repositories.length, 1);
    assert.equal(result.repositories[0]!.ref, 'padhome-V5.106.0.2-SNAPSHOT-1325');
    assert.match(result.limitations.join(), /SNAPSHOT/);
  }, { settings: snapshotSettings, properties: 'padhome_PACKAGE_VERSION=5.106.0.2-SNAPSHOT\n' });
});

test('gradle.properties 只接受三/四段数字钉版本，忽略注释与非版本值', () => {
  assert.deepEqual(parsePinnedModuleVersions(PROPERTIES), new Map([
    ['apphome', '7.105.0.5'],
    ['classgroup', '7.105.0.5'],
    ['ahome', '5.105.0.2'],
  ]));
});

test('组件解析：正式 tag 优先、同 commit 多模块各自按子目录挂载、未映射仓库如实记录缺口', async () => {
  await workspace(async (path) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [
        { name: 'apphome-V7.105.0.5-2771', commit: SHA_A },
        { name: 'apphome-V7.105.0.5-SNAPSHOT-4845', commit: SHA_B },
        { name: 'apphome-V7.105.0.5-2770', commit: SHA_A },
      ],
      'classgroup-V7.105.0.5': [{ name: 'classgroup-V7.105.0.5-2771', commit: SHA_A }],
    });
    const result = await resolveAndroidComponents({ workspacePath: path, client, rules: RULES });
    assert.deepEqual(result.repositories, [
      {
        repository_id: 'group/XesApp_Business_Modules',
        role: 'component',
        mount_path: 'components/apphome',
        source_subdir: 'apphome',
        ref: 'apphome-V7.105.0.5-2771',
        expected_commit: SHA_A,
      },
      {
        repository_id: 'group/XesApp_Business_Modules',
        role: 'component',
        mount_path: 'components/classgroup',
        source_subdir: 'classgroup',
        ref: 'classgroup-V7.105.0.5-2771',
        expected_commit: SHA_A,
      },
    ]);
    assert.match(result.limitations.join(), /cloudlearning/);
  });
});

test('同仓库不同 commit 的组件各自挂载到 components/<模块> 并保留精确 commit 与 source_subdir', async () => {
  await workspace(async (path) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-2771', commit: SHA_A }],
      'classgroup-V7.105.0.5': [{ name: 'classgroup-V7.105.0.5-3000', commit: SHA_B }],
    });
    const result = await resolveAndroidComponents({ workspacePath: path, client, rules: RULES });
    const mounts = result.repositories.map((repository) => repository.mount_path).sort();
    assert.deepEqual(mounts, ['components/apphome', 'components/classgroup']);
    const subdirs = result.repositories.map((repository) => repository.source_subdir).sort();
    assert.deepEqual(subdirs, ['apphome', 'classgroup']);
    const byCommit = Object.fromEntries(result.repositories.map((repository) => [repository.source_subdir, repository.expected_commit]));
    assert.deepEqual(byCommit, { apphome: SHA_A, classgroup: SHA_B });
  });
});

test('分发平台出包记录补未钉组件版本并交叉验证已钉版本', async () => {
  const settings = `
project(':course').setProjectDir(new File('../XesApp_Business_Modules/course'))
project(':gametask').setProjectDir(new File('../XesApp_Business_Modules/gametask'))
project(':common_ktx').setProjectDir(new File('../XesApp_Business_Modules/common_ktx'))
project(':sobot').setProjectDir(new File('../XesApp_Business_Modules/sobot'))
`;
  await workspace(async (path) => {
    const client = mockClient({
      'course-V7.106.0.0': [{ name: 'course-V7.106.0.0-100', commit: SHA_A }],
      'gametask-V7.106.0.0': [{ name: 'gametask-V7.106.0.0-100', commit: SHA_A }],
      'common_ktx-V7.106.0.0': [{ name: 'common_ktx-V7.106.0.0-100', commit: SHA_A }],
    });
    const result = await resolveAndroidComponents({
      workspacePath: path,
      client,
      rules: RULES,
      // key 为归一化模块名（小写、-/_ 不敏感）：common-ktx 坐标对应 common_ktx 模块
      distVersions: new Map([
        ['course', '9.9.9.9'],
        ['gametask', '7.106.0.0'],
        ['commonktx', '7.106.0.0'],
      ]),
    });
    // course 以钉版本为准（7.106.0.0 而非出包记录的 9.9.9.9）；三个模块各自挂载子目录但共享同一 commit
    assert.equal(result.repositories.length, 3);
    assert.ok(result.repositories.every((repository) => repository.expected_commit === SHA_A));
    assert.deepEqual(result.repositories.map((repository) => repository.mount_path).sort(), [
      'components/common_ktx', 'components/course', 'components/gametask',
    ]);
    const text = result.limitations.join();
    assert.match(text, /course 钉版本 7\.106\.0\.0 与出包记录 9\.9\.9\.9 不一致；以钉版本为准/);
    assert.match(text, /钉版本取自分发平台出包记录（gradle\.properties 未钉）：gametask、common_ktx/);
    assert.match(text, /没有钉版本（gradle\.properties），未挂载：sobot/, '出包记录也没有的组件保持未挂载');
  }, { settings, properties: 'course_PACKAGE_VERSION=7.106.0.0\n' });
});

test('只有 SNAPSHOT tag 时挂载并标注；模块无 tag 记为缺口', async () => {
  await workspace(async (path) => {
    const client = mockClient({
      'apphome-V7.105.0.5': [{ name: 'apphome-V7.105.0.5-SNAPSHOT-4845', commit: SHA_B }],
    });
    const result = await resolveAndroidComponents({ workspacePath: path, client, rules: RULES });
    assert.equal(result.repositories.length, 1);
    assert.match(result.limitations.join(), /SNAPSHOT/);
    assert.match(result.limitations.join(), /classgroup 未挂载/);
  });
});

test('缺少构建文件或未配置凭据时不抛错，返回缺口说明', async () => {
  await workspace(async (path) => {
    const missing = await resolveAndroidComponents({ workspacePath: path, client: null, rules: RULES });
    assert.equal(missing.repositories.length, 0);
    assert.match(missing.limitations.join(), /settings\.gradle/);
  }, { settings: null });
  await workspace(async (path) => {
    const noClient = await resolveAndroidComponents({ workspacePath: path, client: null, rules: RULES });
    assert.equal(noClient.repositories.length, 0);
    assert.match(noClient.limitations.join(), /未配置 GitLab API 凭据/);
  });
});

test('真实 android-components.yaml 解析出活跃例外清单与子目录别名表', async () => {
  const rules = await loadAndroidComponentRules(resolve(REAL_CONTRACTS_DIR, 'android-components.yaml'));
  assert.deepEqual(rules.activeExceptions.sort(), ['ahome', 'classlearn', 'subjectivequestion'].sort());
  assert.deepEqual(rules.distNameAliases, { ahome: ['home'], subjectivequestion: ['subjective'] });
});

test('活跃例外模块版本别名兜底：ahome 按 home 坐标查 distVersions，模块本名优先于别名', async () => {
  const settings = `
project(':ahome').setProjectDir(new File('../cloudlearning/ahome'))
project(':subjectivequestion').setProjectDir(new File('../cloudlearning/subjectivequestion'))
`;
  const rules = {
    repo_map: { cloudlearning: 'group/cloudlearning' },
    activeExceptions: ['ahome', 'subjectivequestion'],
    distNameAliases: { ahome: ['home'], subjectivequestion: ['subjective'] },
  };
  await workspace(async (path) => {
    const client = mockClient({
      'ahome-V7.106.0.0': [{ name: 'ahome-V7.106.0.0-290', commit: SHA_A }],
      'subjectivequestion-V7.105.0.18': [{ name: 'subjectivequestion-V7.105.0.18-1512', commit: SHA_B }],
    });
    const result = await resolveAndroidComponents({
      workspacePath: path, client, rules,
      distVersions: new Map([['home', '7.106.0.0'], ['subjectivequestion', '7.105.0.18'], ['subjective', '7.106.0.9']]),
    });
    const bySubdir = Object.fromEntries(result.repositories.map((repo) => [repo.source_subdir, repo]));
    assert.equal(bySubdir['ahome']?.expected_commit, SHA_A, 'ahome 通过别名 home 查到出包版本并命中 tag');
    assert.equal(bySubdir['ahome']?.mount_path, 'components/ahome');
    assert.equal(bySubdir['subjectivequestion']?.expected_commit, SHA_B, '模块本名在 distVersions 中存在时优先于别名');
    assert.ok(!/没有钉版本/.test(result.limitations.join()));
  }, { settings, properties: '' });
});

test('exactSubdirs 按模块粒度跳过接口已注入项：同仓未注入的例外模块仍走 tag 反查挂载', async () => {
  await workspace(async (path) => {
    const client = mockClient({
      'classgroup-V7.105.0.5': [{ name: 'classgroup-V7.105.0.5-2771', commit: SHA_B }],
    });
    const rules = { repo_map: RULES.repo_map, activeExceptions: ['classgroup'] };
    const result = await resolveAndroidComponents({
      workspacePath: path, client, rules,
      exactRepoIds: new Set(['group/XesApp_Business_Modules']),
      exactSubdirs: new Set(['apphome']),
    });
    assert.deepEqual(result.repositories.map((repo) => [repo.source_subdir, repo.expected_commit]), [['classgroup', SHA_B]]);
    const text = result.limitations.join();
    assert.match(text, /已由分发平台打包记录绑定 commit，跳过 tag 反查：apphome/);
    assert.ok(!text.includes('未挂载：classgroup'), '同仓未被接口注入的例外模块不被仓级跳过误伤');
  });
});

test('缺省 active_exceptions 字段时为空数组', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'android-rules-'));
  try {
    await writeFile(join(dir, 'rules.yaml'), 'repo_map: { cloudlearning: group/repo }\n');
    const rules = await loadAndroidComponentRules(join(dir, 'rules.yaml'));
    assert.deepEqual(rules.activeExceptions, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
