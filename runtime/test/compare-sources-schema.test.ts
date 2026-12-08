import assert from 'node:assert/strict';
import test from 'node:test';

import { ConversationRecordSchema } from '../src/domain/schemas.js';

/** compare_source 单对象 → compare_sources map 的读时迁移（设计 D1/D7）。 */

const LEGACY_BINDING = {
  platform: 'ios',
  product_line: 'xueersi',
  form_factor: 'phone',
  version: '7.106.0',
  build: null,
  workspace_path: '/snapshots/ios/abc',
  repository_id: 'registry-ios',
  repository_name: 'peiyou_xueersiapp_XesApp/xesApp_iOS',
  requested_ref: 'releaseV/20261103',
  resolved_commit: 'abc123',
  source_repositories: [],
  source_completeness: null,
  source_limitations: [],
  bound_at: '2026-12-07T03:00:00.000Z',
};

test('旧单对象 compare_source 读时升格为 compare_sources map；旧字段被剥离', () => {
  const record = ConversationRecordSchema.parse({ id: 'conv-legacy', compare_source: LEGACY_BINDING });
  assert.ok(record.compare_sources);
  assert.equal(record.compare_sources!.ios?.resolved_commit, 'abc123');
  assert.equal(record.compare_sources!.ios?.workspace_path, '/snapshots/ios/abc');
  assert.equal((record as Record<string, unknown>).compare_source, undefined);
});

test('新 map 形态原样通过；多平台条目都保留', () => {
  const record = ConversationRecordSchema.parse({
    id: 'conv-new',
    compare_sources: {
      ios: LEGACY_BINDING,
      android: { ...LEGACY_BINDING, platform: 'android', workspace_path: '/snapshots/android/def', resolved_commit: 'def456' },
    },
  });
  assert.equal(record.compare_sources!.ios?.resolved_commit, 'abc123');
  assert.equal(record.compare_sources!.android?.resolved_commit, 'def456');
});

test('缺省/null → compare_sources 为 null；旧对象平台非法不升格', () => {
  assert.equal(ConversationRecordSchema.parse({ id: 'conv-a' }).compare_sources, null);
  assert.equal(ConversationRecordSchema.parse({ id: 'conv-b', compare_source: null }).compare_sources, null);
  assert.equal(
    ConversationRecordSchema.parse({ id: 'conv-c', compare_source: { ...LEGACY_BINDING, platform: 'h5' } }).compare_sources,
    null,
  );
});

test('新旧同时存在时以新 map 为准（迁移只补缺，不覆盖）', () => {
  const record = ConversationRecordSchema.parse({
    id: 'conv-both',
    compare_source: LEGACY_BINDING,
    compare_sources: { android: { ...LEGACY_BINDING, platform: 'android', resolved_commit: 'new999' } },
  });
  assert.equal(record.compare_sources!.android?.resolved_commit, 'new999');
  assert.equal(record.compare_sources!.ios, undefined);
});
