import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { GitLabArchiveClient } from '../src/capabilities/gitlab-archive.js';
import {
  loadH5AppRules,
  mountH5ToConversation,
  prepareH5Snapshot,
  rematerializeWorkspaceWithH5,
  type H5AppRule,
} from '../src/capabilities/h5-source.js';
import { RepositoryCapability } from '../src/capabilities/repository.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';

const REAL_CONTRACTS_DIR = fileURLToPath(new URL('../contracts', import.meta.url));

test('加载真实 h5-apps.yaml：三仓规则齐全且别名可用于路由', async () => {
  const rules = await loadH5AppRules(REAL_CONTRACTS_DIR);
  assert.deepEqual(rules.map((rule) => rule.key).sort(), ['app_h5', 'english_book', 'grinding_ear']);
  const englishBook = rules.find((rule) => rule.key === 'english_book')!;
  assert.equal(englishBook.repository_id, 'peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5');
  assert.equal(englishBook.branch, 'master');
  assert.ok(englishBook.aliases.includes('英语绘本'));
});

test('contracts 目录下没有 h5-apps.yaml 时返回空规则列表', async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), 'h5-rules-empty-'));
  try {
    assert.deepEqual(await loadH5AppRules(emptyDir), []);
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('畸形条目（缺 repository_id 或空 branch）如实抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'h5-rules-bad-'));
  try {
    await writeFile(join(dir, 'h5-apps.yaml'), '- key: broken\n  name: 坏条目\n  branch: master\n');
    await assert.rejects(() => loadH5AppRules(dir));
    await writeFile(
      join(dir, 'h5-apps.yaml'),
      '- key: broken\n  name: 坏条目\n  repository_id: group/repo\n  branch: ""\n',
    );
    await assert.rejects(() => loadH5AppRules(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ===== 快照准备与重组挂载 =====

const ENGLISH_BOOK_REPO = 'peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5';
const GRINDING_EAR_REPO = 'peiyou_game/xes_grindingear_web_c';
const ENGLISH_BOOK_COMMIT = 'a'.repeat(40);
const GRINDING_EAR_COMMIT = 'b'.repeat(40);
const GITLAB_BASE_URL = 'https://git.example.test';

const ENGLISH_BOOK_RULE: H5AppRule = {
  key: 'english_book', name: '英语绘本', repository_id: ENGLISH_BOOK_REPO, branch: 'master', aliases: ['英语绘本'],
};
const GRINDING_EAR_RULE: H5AppRule = {
  key: 'grinding_ear', name: '磨耳朵 C 端', repository_id: GRINDING_EAR_REPO, branch: 'master', aliases: ['磨耳朵'],
};

/** 造 GitLab archive 字节（带一层顶层目录，模拟 GitLab 导出形态）。 */
async function tarFixture(files: Record<string, string>): Promise<Uint8Array> {
  const root = await mkdtemp(join(tmpdir(), 'h5-fixture-'));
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

async function makeH5Fixture() {
  const snapshotDir = await mkdtemp(join(tmpdir(), 'h5-snapshot-'));
  const archives: Record<string, Uint8Array> = {
    [ENGLISH_BOOK_REPO]: await tarFixture({ 'book-src/packages/book/index.ts': 'export const book = 1;\n' }),
    [GRINDING_EAR_REPO]: await tarFixture({ 'ear-src/src/player.ts': 'export const player = 1;\n' }),
  };
  const commits: Record<string, string> = {
    [ENGLISH_BOOK_REPO]: ENGLISH_BOOK_COMMIT,
    [GRINDING_EAR_REPO]: GRINDING_EAR_COMMIT,
  };
  const downloadLog: string[] = [];
  const client = new GitLabArchiveClient({
    baseUrl: GITLAB_BASE_URL, token: 'fixture',
    fetchImpl: async (input) => {
      const url = String(input);
      const repo = decodeURIComponent(url.match(/projects\/(.+?)\/repository/)![1]!);
      if (url.includes('/repository/branches/')) {
        return Response.json({ name: 'master', commit: { id: commits[repo], committed_date: '2026-11-29T10:00:00.000+08:00' } });
      }
      if (url.includes('/repository/commits/')) {
        return Response.json({ id: commits[repo], short_id: commits[repo]!.slice(0, 8), committed_date: '2026-11-29T10:00:00.000+08:00' });
      }
      downloadLog.push(url);
      return new Response(archives[repo], { status: 200 });
    },
  });
  return { snapshotDir, client, repositories: new RepositoryCapability({ snapshotDir }), downloadLog };
}

/** 直接经 RepositoryCapability 造 App 侧快照与绑定条目（绕过版本登记链）。 */
async function prepareAppRepo(
  repositories: RepositoryCapability,
  repoPath: string, ref: string, commit: string, files: Record<string, string>,
) {
  const record = await repositories.ensureRegistryRepository(repoPath, { baseUrl: GITLAB_BASE_URL, ref });
  const snapshot = await repositories.prepareArchiveSnapshot(record.id, ref, commit, await tarFixture(files));
  const binding = {
    repository_id: record.id, repository_name: repoPath, requested_ref: ref,
    resolved_commit: commit, role: 'shell' as const, mount_path: '',
  };
  return { record, snapshot, binding };
}

test('prepareH5Snapshot 解析分支 HEAD 且缓存命中不重复下载', async () => {
  const fixture = await makeH5Fixture();
  try {
    const options = {
      rule: ENGLISH_BOOK_RULE, client: fixture.client,
      repositories: fixture.repositories, gitlabBaseUrl: GITLAB_BASE_URL,
    };
    const first = await prepareH5Snapshot(options);
    assert.equal(first.commit.id, ENGLISH_BOOK_COMMIT);
    assert.equal(first.commit.committed_date, '2026-11-29T10:00:00.000+08:00');
    const second = await prepareH5Snapshot(options);
    assert.equal(second.snapshot.workspace_path, first.snapshot.workspace_path);
    assert.equal(fixture.downloadLog.length, 1);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('未绑 App 的会话挂载 H5：单仓直用快照路径并写入滚动发布口径', async () => {
  const fixture = await makeH5Fixture();
  try {
    const prepared = await prepareH5Snapshot({
      rule: ENGLISH_BOOK_RULE, client: fixture.client,
      repositories: fixture.repositories, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    const conversation = ConversationRecordSchema.parse({});
    const result = await mountH5ToConversation({
      conversation, rule: ENGLISH_BOOK_RULE, commit: prepared.commit, snapshot: prepared.snapshot,
      repositories: fixture.repositories, snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.equal(conversation.h5_sources.length, 1);
    const binding = conversation.h5_sources[0]!;
    assert.equal(binding.key, 'english_book');
    assert.equal(binding.resolved_commit, ENGLISH_BOOK_COMMIT);
    assert.equal(binding.committed_date, '2026-11-29T10:00:00.000+08:00');
    assert.equal(binding.mount_path, 'h5/english_book');
    assert.equal(result.workspace_path, prepared.snapshot.workspace_path);
    assert.equal(conversation.workspace_path, prepared.snapshot.workspace_path);
    assert.equal(await readFile(join(result.workspace_path, 'packages/book/index.ts'), 'utf8'), 'export const book = 1;\n');
    assert.ok(conversation.source_limitations.some((value) => value.includes('滚动发布')));
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('已绑 App 的会话挂载 H5：重组后工作区同时含壳与 h5 挂载，App 绑定不动', async () => {
  const fixture = await makeH5Fixture();
  try {
    const shell = await prepareAppRepo(
      fixture.repositories, 'group/ios-shell', 'release-7.106.0', 'c'.repeat(40),
      { 'shell-src/App/main.m': 'int main() {}\n' },
    );
    const component = await prepareAppRepo(
      fixture.repositories, 'group/ios-comp', 'release-1.0.0', 'd'.repeat(40),
      { 'comp-src/Sources/comp.swift': '// comp\n' },
    );
    const conversation = ConversationRecordSchema.parse({});
    conversation.source_repositories = [
      shell.binding,
      { ...component.binding, role: 'component', mount_path: 'components/comp' },
    ];
    conversation.workspace_path = 'placeholder-app-workspace';
    const appBindingsBefore = structuredClone(conversation.source_repositories);

    const prepared = await prepareH5Snapshot({
      rule: GRINDING_EAR_RULE, client: fixture.client,
      repositories: fixture.repositories, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    const result = await mountH5ToConversation({
      conversation, rule: GRINDING_EAR_RULE, commit: prepared.commit, snapshot: prepared.snapshot,
      repositories: fixture.repositories, snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.notEqual(result.workspace_path, 'placeholder-app-workspace');
    assert.equal(await readFile(join(result.workspace_path, 'App/main.m'), 'utf8'), 'int main() {}\n');
    assert.equal(await readFile(join(result.workspace_path, 'components/comp/Sources/comp.swift'), 'utf8'), '// comp\n');
    assert.equal(await readFile(join(result.workspace_path, 'h5/grinding_ear/src/player.ts'), 'utf8'), 'export const player = 1;\n');
    assert.deepEqual(conversation.source_repositories, appBindingsBefore);

    // 幂等重挂同 key 同 commit：不追加、不重物化、口径文案不重复
    const again = await mountH5ToConversation({
      conversation, rule: GRINDING_EAR_RULE, commit: prepared.commit, snapshot: prepared.snapshot,
      repositories: fixture.repositories, snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.equal(conversation.h5_sources.length, 1);
    assert.equal(again.workspace_path, result.workspace_path);
    assert.equal(
      conversation.source_limitations.filter((value) => value.includes('(grinding_ear)')).length,
      1,
    );
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('App 换绑后重组保留 H5；H5 快照被清理则降级移除不阻塞', async () => {
  const fixture = await makeH5Fixture();
  try {
    const shell = await prepareAppRepo(
      fixture.repositories, 'group/ios-shell', 'release-7.106.0', 'c'.repeat(40),
      { 'shell-src/App/main.m': 'int main() {}\n' },
    );
    const conversation = ConversationRecordSchema.parse({});
    conversation.source_repositories = [shell.binding];
    const prepared = await prepareH5Snapshot({
      rule: GRINDING_EAR_RULE, client: fixture.client,
      repositories: fixture.repositories, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    await mountH5ToConversation({
      conversation, rule: GRINDING_EAR_RULE, commit: prepared.commit, snapshot: prepared.snapshot,
      repositories: fixture.repositories, snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });

    // App 换绑：source_repositories 整体替换为新版本壳
    const newShell = await prepareAppRepo(
      fixture.repositories, 'group/ios-shell', 'release-7.107.0', 'e'.repeat(40),
      { 'shell2-src/App/main.m': 'int main2() {}\n' },
    );
    conversation.source_repositories = [newShell.binding];
    const rematerialized = await rematerializeWorkspaceWithH5({
      conversation, repositories: fixture.repositories,
      snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.ok(rematerialized);
    assert.equal(await readFile(join(rematerialized, 'App/main.m'), 'utf8'), 'int main2() {}\n');
    assert.equal(await readFile(join(rematerialized, 'h5/grinding_ear/src/player.ts'), 'utf8'), 'export const player = 1;\n');
    assert.equal(conversation.h5_sources.length, 1);

    // H5 快照目录被清理 → 该条移除并记 limitation，工作区退回纯 App
    const h5Record = await fixture.repositories.ensureRegistryRepository(GRINDING_EAR_REPO, { baseUrl: GITLAB_BASE_URL, ref: 'master' });
    await rm(join(fixture.snapshotDir, h5Record.id, GRINDING_EAR_COMMIT), { recursive: true, force: true });
    const fallback = await rematerializeWorkspaceWithH5({
      conversation, repositories: fixture.repositories,
      snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.equal(conversation.h5_sources.length, 0);
    assert.ok(conversation.source_limitations.some((value) => value.includes('grinding_ear') && value.includes('失效')));
    assert.equal(fallback, newShell.snapshot.workspace_path);
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});

test('h5_sources 为空时 rematerializeWorkspaceWithH5 返回 null 且不动物化', async () => {
  const fixture = await makeH5Fixture();
  try {
    const conversation = ConversationRecordSchema.parse({});
    conversation.workspace_path = 'keep-me';
    const result = await rematerializeWorkspaceWithH5({
      conversation, repositories: fixture.repositories,
      snapshotDir: fixture.snapshotDir, gitlabBaseUrl: GITLAB_BASE_URL,
    });
    assert.equal(result, null);
    assert.equal(conversation.workspace_path, 'keep-me');
  } finally {
    await rm(fixture.snapshotDir, { recursive: true, force: true });
  }
});
