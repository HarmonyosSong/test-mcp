import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { createPrepareSourceTool } from '../src/capabilities/prepare-source-tool.js';
import { mountH5ToConversation, rematerializeWorkspaceWithH5 } from '../src/capabilities/h5-source.js';
import { LazySourceHolder } from '../src/capabilities/lazy-source.js';
import { RepositoryCapability } from '../src/capabilities/repository.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';

const timestamp = '2026-11-17T00:00:00.000Z';

function makeConversation(content: string) {
  return ConversationRecordSchema.parse({
    id: 'conv-prepare',
    title: 't',
    messages: [{ id: 'msg-1', role: 'user', content, created_at: timestamp }],
    created_at: timestamp,
    updated_at: timestamp,
  });
}

function fakeProvider(log: string[]) {
  return {
    async createRepositorySession(_conversationId: string, snapshotPath: string) {
      log.push(`bind:${snapshotPath}`);
      return {
        client: { async disconnect() { log.push(`disconnect:${snapshotPath}`); } },
        toolsets: { repository: {} },
      } as never;
    },
  };
}

function executeTool(
  tool: ReturnType<typeof createPrepareSourceTool>,
  args: { hint?: string; platform?: 'harmony' | 'android' | 'ios'; version?: string } = {},
) {
  return tool.execute!(args, {} as never) as Promise<Record<string, unknown>>;
}

test('未配置绑定服务时返回 unavailable 而不是抛错', async () => {
  const conversation = makeConversation('鸿蒙 3.2.1 提交作业失败');
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    bind: undefined,
    holder,
    content: '鸿蒙 3.2.1 提交作业失败',
  });
  const result = await executeTool(tool);
  assert.equal(result.status, 'unavailable');
  assert.match(String(result.limitation), /未配置/);
});

test('绑定成功：写回会话字段并热替换懒源码会话', async () => {
  const log: string[] = [];
  const conversation = makeConversation('鸿蒙 3.2.1 提交作业失败');
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 3.2.1 提交作业失败',
    bind: async (input) => {
      assert.equal(input.platform, 'harmony');
      assert.equal(input.version, '3.2.1');
      return {
        workspace_path: '/snapshots/harmony-3.2.1',
        platform: 'harmony',
        version: '3.2.1',
        source_repositories: [{
          repository_id: 'repo-1',
          repository_name: 'xes-harmony',
          requested_ref: 'v3.2.1',
          resolved_commit: 'deadbeef',
          role: 'shell',
          mount_path: '',
        }],
        source_completeness: 'complete',
        source_limitations: [],
      };
    },
  });
  const result = await executeTool(tool);
  assert.equal(result.status, 'bound');
  assert.equal(conversation.workspace_path, '/snapshots/harmony-3.2.1');
  assert.equal(holder.bound(), true);
  assert.deepEqual(log, ['bind:/snapshots/harmony-3.2.1']);
  const repositories = result.repositories as Array<{ repository_id: string }>;
  assert.equal(repositories[0]?.repository_id, 'repo-1');
});

test('上下文不足时返回 unresolved 缺口说明，不抛错、不绑定', async () => {
  const log: string[] = [];
  const conversation = makeConversation('提交作业失败'); // 无平台/版本信息
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '提交作业失败',
    bind: async () => {
      throw new Error('不应被调用：无平台信息时 prepareConversationSource 直接返回');
    },
  });
  const result = await executeTool(tool);
  assert.equal(result.status, 'unresolved');
  assert.match(String(result.limitation), /暂未唯一确定/);
  assert.equal(holder.bound(), false);
  assert.deepEqual(log, []);
});

test('平台歧义（鸿蒙+安卓）时软返回缺口，不抛 PromptVersionContextError', async () => {
  const log: string[] = [];
  const conversation = makeConversation('鸿蒙和安卓都复现提交失败');
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙和安卓都复现提交失败',
    bind: async () => ({ workspace_path: '/should-not-happen' }),
  });
  const result = await executeTool(tool);
  assert.equal(result.status, 'unresolved');
  assert.equal(holder.bound(), false);
  assert.deepEqual(log, []);
  // 缺口写回会话 source_limitations，供提示词展示。
  assert.ok(conversation.source_limitations.length > 0);
});

test('hint 参数并入解析输入（用户后续补充的版本号）', async () => {
  const conversation = makeConversation('鸿蒙端提交作业失败');
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  let seenInputVersion: string | null | undefined;
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙端提交作业失败',
    bind: async (input) => {
      seenInputVersion = input.version;
      return { workspace_path: '/snapshots/h', source_limitations: [] };
    },
  });
  const result = await executeTool(tool, { hint: '用户确认版本是 3.2.1' });
  assert.equal(seenInputVersion, '3.2.1');
  assert.equal(result.status, 'bound');
});

/** 构造已确定事故范围的会话（平台/产品线/版本 + 已绑定事故端快照）。 */
function makeIncidentConversation() {
  const conversation = makeConversation('鸿蒙 7.106.0 跨报成功记录不展示去结算');
  conversation.platform = 'harmony';
  conversation.product_line = 'xueersi';
  conversation.version = '7.106.0';
  conversation.workspace_path = '/snapshots/harmony-7.106.0';
  conversation.repository_id = 'repo-harmony';
  conversation.repository_name = 'xesapp-harmony';
  conversation.requested_ref = '7.106.0';
  conversation.resolved_commit = 'harmonycommit';
  conversation.source_repositories = [{
    repository_id: 'repo-harmony',
    repository_name: 'xesapp-harmony',
    requested_ref: '7.106.0',
    resolved_commit: 'harmonycommit',
    role: 'shell',
    mount_path: '',
  }];
  return conversation;
}

test('对照端绑定：显式不同 platform 写 compare_sources map，主绑定 scope 不变', async () => {
  const log: string[] = [];
  const conversation = makeIncidentConversation();
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  let bindInput: Record<string, unknown> | null = null;
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async (input) => {
      bindInput = input as unknown as Record<string, unknown>;
      return {
        workspace_path: '/snapshots/ios-7.106.0',
        repository_id: 'repo-ios',
        repository_name: 'xesapp-ios',
        requested_ref: 'xueersi_v7.106.0_1000_20261101',
        resolved_commit: 'ioscommit',
        platform: 'ios',
        product_line: 'xueersi',
        form_factor: null,
        version: '7.106.0',
        build: null,
        source_repositories: [{
          repository_id: 'repo-ios',
          repository_name: 'xesapp-ios',
          requested_ref: 'xueersi_v7.106.0_1000_20261101',
          resolved_commit: 'ioscommit',
          role: 'shell',
          mount_path: '',
        }],
        source_completeness: 'partial',
        source_limitations: ['当前仅绑定主工程，组件源码未挂载；具体缺口见下方。'],
      };
    },
  });
  const result = await executeTool(tool, { platform: 'ios' });
  assert.equal(result.status, 'bound_compare');
  // 版本缺省取事故版本号
  assert.equal(bindInput!.platform, 'ios');
  assert.equal(bindInput!.version, '7.106.0');
  assert.equal(bindInput!.productLine, 'xueersi');
  // 事故 scope 一字不动
  assert.equal(conversation.platform, 'harmony');
  assert.equal(conversation.version, '7.106.0');
  assert.equal(conversation.workspace_path, '/snapshots/harmony-7.106.0');
  assert.equal(conversation.source_repositories[0]?.repository_id, 'repo-harmony');
  // 对照端写入独立字段并热绑定 compare 槽位
  assert.equal(conversation.compare_sources?.ios?.platform, 'ios');
  assert.equal(conversation.compare_sources?.ios?.resolved_commit, 'ioscommit');
  assert.equal(holder.bound('ios'), true);
  assert.deepEqual(log, ['bind:/snapshots/ios-7.106.0']);
  const compare = result.compare as { version: string; source_limitations: string[] };
  assert.equal(compare.version, '7.106.0');
  assert.ok(Array.isArray(compare.source_limitations));
});

test('显式平台绑定：事故平台未定时直接绑为事故端，绕过文本解析', async () => {
  const log: string[] = [];
  // 多平台文本：裸调必然歧义失败（见「平台歧义」用例），显式 platform 是唯一推进路径。
  const conversation = makeConversation('ios 安卓现在userinfo的接口 talModifiTime 字段入参是怎么给的');
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const bindInputs: Record<string, unknown>[] = [];
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: 'ios 安卓现在userinfo的接口 talModifiTime 字段入参是怎么给的',
    bind: async (input) => {
      bindInputs.push(input as unknown as Record<string, unknown>);
      if (input.platform === 'android') {
        return {
          workspace_path: '/snapshots/android-latest',
          repository_id: 'repo-android',
          repository_name: 'xesapp-android',
          requested_ref: 'xueersi_v7.106.0_20261101',
          resolved_commit: 'androidcommit',
          platform: 'android',
          product_line: 'xueersi',
          form_factor: null,
          version: '7.106.0',
          build: null,
          source_repositories: [{
            repository_id: 'repo-android',
            repository_name: 'xesapp-android',
            requested_ref: 'xueersi_v7.106.0_20261101',
            resolved_commit: 'androidcommit',
            role: 'shell',
            mount_path: '',
          }],
          source_completeness: 'partial',
          source_limitations: [],
        };
      }
      return {
        workspace_path: '/snapshots/ios-latest',
        platform: 'ios',
        product_line: 'xueersi',
        version: '7.106.0',
        source_repositories: [{
          repository_id: 'repo-ios',
          repository_name: 'xesapp-ios',
          requested_ref: 'xueersi_v7.106.0_1000_20261101',
          resolved_commit: 'ioscommit',
          role: 'shell',
          mount_path: '',
        }],
        source_completeness: 'partial',
        source_limitations: ['未登记指定版本时回落最近已登记版本。'],
      };
    },
  });
  const result = await executeTool(tool, { platform: 'ios' });
  assert.equal(result.status, 'bound');
  assert.equal(result.explicit, true);
  // 显式参数直达 bind：不经过文本解析，版本保持会话原值（空），产品线按默认学而思兜底。
  assert.equal(bindInputs[0]!.platform, 'ios');
  assert.equal(bindInputs[0]!.productLine, 'xueersi');
  assert.equal(bindInputs[0]!.version, null);
  // 事故端 scope 被写入：该端自此成为事故端，登记表解析出的产品线一并落库。
  assert.equal(conversation.platform, 'ios');
  assert.equal(conversation.product_line, 'xueersi');
  assert.equal(conversation.workspace_path, '/snapshots/ios-latest');
  assert.equal(conversation.version, '7.106.0');
  assert.equal(holder.bound(), true);

  // 链式：再传另一个 platform，自动走对照端分支（版本缺省沿用事故版本号）。
  const second = await executeTool(tool, { platform: 'android' });
  assert.equal(second.status, 'bound_compare');
  assert.equal(bindInputs[1]!.platform, 'android');
  assert.equal(bindInputs[1]!.productLine, 'xueersi');
  assert.equal(bindInputs[1]!.version, '7.106.0');
  assert.equal(conversation.compare_sources?.android?.platform, 'android');
  assert.equal(holder.bound('android'), true);
  // 事故端（ios）一字不动。
  assert.equal(conversation.platform, 'ios');
  assert.equal(conversation.workspace_path, '/snapshots/ios-latest');
  assert.deepEqual(log, ['bind:/snapshots/ios-latest', 'bind:/snapshots/android-latest']);
});

test('显式平台绑定物化失败：返回缺口文本而不抛错（工具合同）', async () => {
  const conversation = makeConversation('ios 安卓现在userinfo的接口字段入参是怎么给的');
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: 'ios 安卓现在userinfo的接口字段入参是怎么给的',
    bind: async () => {
      throw new Error('registry unreachable');
    },
  });
  const result = await executeTool(tool, { platform: 'ios' });
  assert.equal(result.status, 'unresolved');
  assert.match(String(result.limitation), /绑定失败/);
  assert.equal(conversation.platform, null);
  assert.equal(holder.bound(), false);
});

test('对照端与事故平台相同：走事故端流程（不触发对照绑定）', async () => {  const conversation = makeIncidentConversation();
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async () => {
      throw new Error('已绑定完整事故端快照时不应重新物化');
    },
  });
  const result = await executeTool(tool, { platform: 'harmony' });
  assert.equal(result.status, 'bound');
  assert.equal(conversation.compare_sources, null);
});

test('对照端缺产品线：返回缺口说明，不抛错', async () => {
  const conversation = makeIncidentConversation();
  conversation.product_line = null;
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async () => ({ workspace_path: '/should-not-happen' }),
  });
  const result = await executeTool(tool, { platform: 'ios' });
  assert.equal(result.status, 'unresolved');
  assert.match(String(result.limitation), /产品线/);
  assert.equal(conversation.compare_sources, null);
});

test('对照端物化失败：返回缺口文本而不抛错（工具合同）', async () => {
  const conversation = makeIncidentConversation();
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async () => {
      throw new Error('GitLab 仓库没有匹配发布 tag');
    },
  });
  const result = await executeTool(tool, { platform: 'android' });
  assert.equal(result.status, 'unresolved');
  assert.match(String(result.limitation), /对照端 android 快照绑定失败/);
  assert.equal(conversation.compare_sources, null);
});


test('显式重绑：事故平台已定、传同平台+版本时按显式版本重绑事故端（不再走文本解析）', async () => {
  // 模拟知音楼事故现场：首轮文本解析残留 platform=android / form_factor=pad / version=7.106.0，
  // 模型换版本重试时 version 参数必须生效，不得被残留静默覆盖。
  const conversation = makeConversation('分析下学而思 App 安卓端招商银行支付为什么启动不了');
  conversation.platform = 'android';
  conversation.form_factor = 'pad';
  conversation.version = '7.106.0';
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const bindInputs: Array<Record<string, unknown>> = [];
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '分析下学而思 App 安卓端招商银行支付为什么启动不了',
    bind: async (input: Record<string, unknown>) => {
      bindInputs.push(input);
      return {
        workspace_path: '/tmp/ws-rebind',
        platform: 'android',
        product_line: 'xueersi',
        form_factor: null,
        version: input.version as string,
        build: '56071',
        source_repositories: [],
        source_completeness: 'complete',
        source_limitations: [],
      };
    },
  });
  const result = await executeTool(tool, { platform: 'android', version: '7.105.0' });
  assert.equal(result.status, 'bound');
  assert.equal(bindInputs.length, 1);
  assert.equal(bindInputs[0]!.version, '7.105.0');
  assert.equal(conversation.version, '7.105.0');
});

// ===== H5 重组联动（App 绑定/换绑成功后自动保留已挂 H5） =====

async function tarFixture(files: Record<string, string>): Promise<Uint8Array> {
  const root = await mkdtemp(join(tmpdir(), 'pst-fixture-'));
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

test('已挂 H5 的会话绑定 App 后自动重组：工作区同时含壳与 h5 挂载', async () => {
  const snapshotDir = await mkdtemp(join(tmpdir(), 'pst-h5-snapshot-'));
  try {
    const repositories = new RepositoryCapability({ snapshotDir });
    const baseUrl = 'https://git.example.test';
    // 会话先挂 H5（直接落 h5_sources + 快照，模拟 prepare_h5_source 已成功）
    const h5Record = await repositories.ensureRegistryRepository('group/h5-book', { baseUrl, ref: 'master' });
    const h5Snapshot = await repositories.prepareArchiveSnapshot(
      h5Record.id, 'master', 'a'.repeat(40),
      await tarFixture({ 'book-src/packages/book/index.ts': 'export const book = 1;\n' }),
    );
    const conversation = makeConversation('iOS 7.106.0 绘本白屏');
    await mountH5ToConversation({
      conversation,
      rule: { key: 'english_book', name: '英语绘本', repository_id: 'group/h5-book', branch: 'master', aliases: [] },
      commit: { id: 'a'.repeat(40), short_id: 'aaaaaaaa', committed_date: '2026-11-29T10:00:00.000+08:00' },
      snapshot: h5Snapshot,
      repositories, snapshotDir, gitlabBaseUrl: baseUrl,
    });

    // App 绑定（bind mock 返回壳快照字段，形态同 createConversationSource）
    const shellRecord = await repositories.ensureRegistryRepository('group/ios-shell', { baseUrl, ref: 'release-7.106.0' });
    const shellSnapshot = await repositories.prepareArchiveSnapshot(
      shellRecord.id, 'release-7.106.0', 'c'.repeat(40),
      await tarFixture({ 'shell-src/App/main.m': 'int main() {}\n' }),
    );
    const log: string[] = [];
    const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
    const tool = createPrepareSourceTool({
      conversation,
      holder,
      content: 'iOS 7.106.0 绘本白屏',
      bind: async () => ({
        workspace_path: shellSnapshot.workspace_path,
        platform: 'ios' as const,
        version: '7.106.0',
        source_repositories: [{
          repository_id: shellRecord.id,
          repository_name: 'group/ios-shell',
          requested_ref: 'release-7.106.0',
          resolved_commit: 'c'.repeat(40),
          role: 'shell' as const,
          mount_path: '',
        }],
      }),
      rematerializeH5: () => rematerializeWorkspaceWithH5({
        conversation, repositories, snapshotDir, gitlabBaseUrl: baseUrl,
      }),
    });
    const result = await executeTool(tool, { platform: 'ios', version: '7.106.0' });
    assert.equal(result.status, 'bound');
    const boundPath = log.find((entry) => entry.startsWith('bind:'))!.slice(5);
    assert.notEqual(boundPath, shellSnapshot.workspace_path);
    assert.equal(await readFile(join(boundPath, 'App/main.m'), 'utf8'), 'int main() {}\n');
    assert.equal(await readFile(join(boundPath, 'h5/english_book/packages/book/index.ts'), 'utf8'), 'export const book = 1;\n');
    assert.equal(conversation.h5_sources.length, 1);
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
});

test('H5 快照被清理时 App 绑定照常成功：h5_sources 清空并记 limitation', async () => {
  const snapshotDir = await mkdtemp(join(tmpdir(), 'pst-h5-gone-'));
  try {
    const repositories = new RepositoryCapability({ snapshotDir });
    const baseUrl = 'https://git.example.test';
    const h5Record = await repositories.ensureRegistryRepository('group/h5-book', { baseUrl, ref: 'master' });
    const h5Snapshot = await repositories.prepareArchiveSnapshot(
      h5Record.id, 'master', 'a'.repeat(40),
      await tarFixture({ 'book-src/index.ts': 'export const book = 1;\n' }),
    );
    const conversation = makeConversation('iOS 7.106.0 绘本白屏');
    await mountH5ToConversation({
      conversation,
      rule: { key: 'english_book', name: '英语绘本', repository_id: 'group/h5-book', branch: 'master', aliases: [] },
      commit: { id: 'a'.repeat(40), short_id: 'aaaaaaaa', committed_date: null },
      snapshot: h5Snapshot,
      repositories, snapshotDir, gitlabBaseUrl: baseUrl,
    });

    // H5 快照目录被清理
    await rm(join(snapshotDir, h5Record.id, 'a'.repeat(40)), { recursive: true, force: true });

    const shellRecord = await repositories.ensureRegistryRepository('group/ios-shell', { baseUrl, ref: 'release-7.106.0' });
    const shellSnapshot = await repositories.prepareArchiveSnapshot(
      shellRecord.id, 'release-7.106.0', 'c'.repeat(40),
      await tarFixture({ 'shell-src/App/main.m': 'int main() {}\n' }),
    );
    const log: string[] = [];
    const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
    const tool = createPrepareSourceTool({
      conversation,
      holder,
      content: 'iOS 7.106.0 绘本白屏',
      bind: async () => ({
        workspace_path: shellSnapshot.workspace_path,
        platform: 'ios' as const,
        version: '7.106.0',
        source_repositories: [{
          repository_id: shellRecord.id,
          repository_name: 'group/ios-shell',
          requested_ref: 'release-7.106.0',
          resolved_commit: 'c'.repeat(40),
          role: 'shell' as const,
          mount_path: '',
        }],
      }),
      rematerializeH5: () => rematerializeWorkspaceWithH5({
        conversation, repositories, snapshotDir, gitlabBaseUrl: baseUrl,
      }),
    });
    const result = await executeTool(tool, { platform: 'ios', version: '7.106.0' });
    assert.equal(result.status, 'bound');
    assert.equal(conversation.h5_sources.length, 0);
    assert.ok(conversation.source_limitations.some((value) => value.includes('english_book') && value.includes('失效')));
    // 工作区退回纯 App 壳快照
    const boundPath = log.find((entry) => entry.startsWith('bind:'))!.slice(5);
    assert.equal(boundPath, shellSnapshot.workspace_path);
  } finally {
    await rm(snapshotDir, { recursive: true, force: true });
  }
});

// ===== 多平台槽位（设计 2026-12-08-multi-platform-source-slots） =====

function compareBindFixture(platform: 'harmony' | 'android' | 'ios') {
  return {
    workspace_path: `/snapshots/${platform}-7.106.0`,
    repository_id: `repo-${platform}`,
    repository_name: `xesapp-${platform}`,
    requested_ref: `ref-${platform}`,
    resolved_commit: `${platform}commit`,
    platform,
    product_line: 'xueersi',
    form_factor: null,
    version: '7.106.0',
    build: null,
    source_repositories: [{
      repository_id: `repo-${platform}`,
      repository_name: `xesapp-${platform}`,
      requested_ref: `ref-${platform}`,
      resolved_commit: `${platform}commit`,
      role: 'shell',
      mount_path: '',
    }],
    source_completeness: 'complete',
    source_limitations: [],
  };
}

test('多平台对照槽互不顶掉：绑第三端后第二端仍在 map 与 holder', async () => {
  const log: string[] = [];
  const conversation = makeIncidentConversation();
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async (input) => compareBindFixture(input.platform as 'ios' | 'android') as never,
  });
  await executeTool(tool, { platform: 'ios' });
  await executeTool(tool, { platform: 'android' });
  assert.equal(conversation.compare_sources?.ios?.resolved_commit, 'ioscommit');
  assert.equal(conversation.compare_sources?.android?.resolved_commit, 'androidcommit');
  assert.equal(holder.bound('ios'), true);
  assert.equal(holder.bound('android'), true);
  // 主绑定一字不动
  assert.equal(conversation.platform, 'harmony');
  assert.equal(conversation.workspace_path, '/snapshots/harmony-7.106.0');
});

test('D5 主平台切换：旧主端降级写入 map 并挂平台槽，新主端的旧对照条目被清理', async () => {
  const log: string[] = [];
  const conversation = makeIncidentConversation(); // 主端 harmony
  const holder = new LazySourceHolder(fakeProvider(log), conversation.id);
  const bind = async (input: { platform: 'harmony' | 'android' | 'ios' }) => compareBindFixture(input.platform) as never;
  const tool1 = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind,
  });
  // 先绑 android 对照（map 里将有 android 条目）
  await executeTool(tool1, { platform: 'android' });
  assert.equal(conversation.compare_sources?.android?.resolved_commit, 'androidcommit');
  // 主平台切换的真实触发：现场版本未登记 → 轮首重解析，新内容指向 android。
  conversation.source_limitations = ['现场版本 7.106.0 未登记，已回落最近已登记版本作为源码对照'];
  const tool2 = createPrepareSourceTool({
    conversation,
    holder,
    content: '安卓 7.106.0 跨报成功记录不展示去结算',
    bind,
  });
  const result = await executeTool(tool2);
  assert.equal(result.status, 'bound');
  assert.equal(conversation.platform, 'android');
  // 旧主端 harmony 降级进 map，可继续查阅
  assert.equal(conversation.compare_sources?.harmony?.resolved_commit, 'harmonycommit');
  assert.equal(holder.bound('harmony'), true);
  // 新主端 android 的旧对照条目被清理（身份归主槽独占）
  assert.equal(conversation.compare_sources?.android, undefined);
  assert.equal(holder.bound('android'), false);
});

test('D5 同平台重绑不降级：map 中该平台旧对照条目同样被清理', async () => {
  const conversation = makeIncidentConversation(); // 主端 harmony
  const holder = new LazySourceHolder(fakeProvider([]), conversation.id);
  const tool = createPrepareSourceTool({
    conversation,
    holder,
    content: '鸿蒙 7.106.0 跨报成功记录不展示去结算',
    bind: async (input) => compareBindFixture(input.platform as 'harmony') as never,
  });
  // 人为造一个 harmony 对照条目（历史残留）
  conversation.compare_sources = { harmony: compareBindFixture('harmony') as never };
  await executeTool(tool, { platform: 'harmony', version: '7.106.0' });
  assert.equal(conversation.platform, 'harmony');
  assert.equal(conversation.compare_sources, null);
});
