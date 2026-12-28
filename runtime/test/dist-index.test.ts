import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { DistIndex } from '../src/capabilities/dist-index.js';

const ENTRY = {
  app_name: '学而思App',
  platform: 'android',
  version: '7.106.0',
  latest: { package_id: 51804, build: '55347', branch: 'origin/release/261105', env: 'Release', upload_time: '2026-11-05 19:41' },
  builds: [
    { package_id: 51804, build: '55347', branch: 'origin/release/261105', env: 'Release', upload_time: '2026-11-05 19:41' },
    { package_id: 51750, build: 55331, branch: 'origin/release/261105', env: 'Release', upload_time: '2026-11-03 21:40' },
  ],
};

async function withIndex(content: unknown, run: (index: DistIndex | null) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'dist-index-'));
  try {
    const path = join(dir, 'release-index.json');
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
    await run(await DistIndex.load(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('索引文件缺失或损坏时降级为 null，不抛错', async () => {
  assert.equal(await DistIndex.load('/nonexistent/release-index.json'), null);
  await withIndex('{broken json', async (index) => {
    assert.equal(index, null);
  });
  await withIndex([{ app_name: 123 }], async (index) => {
    assert.equal(index, null, 'schema 不符同样降级');
  });
});

test('gzip 压缩索引按魔数嗅探自动解压（仓库内置产物格式）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dist-index-'));
  try {
    const path = join(dir, 'release-index.json.gz');
    await writeFile(path, gzipSync(Buffer.from(JSON.stringify([ENTRY]), 'utf8')));
    const index = await DistIndex.load(path);
    assert.ok(index);
    assert.equal(index.lookup({ platform: 'android', productLine: 'xueersi', formFactor: 'phone', version: '7.106.0' }).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lookup 按 app 映射归一平台/版本/build，build 数字与字符串互认', async () => {
  await withIndex([ENTRY, { ...ENTRY, app_name: '学而思HD', version: '5.106.0' }], async (index) => {
    assert.ok(index);
    const hit = index.lookup({ platform: 'android', productLine: 'xueersi', formFactor: 'phone', version: 'v7.106.0.1', build: '55331' });
    assert.equal(hit.length, 1);
    assert.equal(hit[0]?.appName, '学而思App');
    assert.equal(hit[0]?.matchedBuild?.build, '55331', '数字 build 归一为字符串匹配');
    assert.equal(hit[0]?.matchedBuild?.uploadTime, '2026-11-03 21:40');
    assert.equal(hit[0]?.latest?.build, '55347');
    assert.equal(hit[0]?.buildCount, 2);
    // 版本归一：四段营销版本应命中三段登记
    assert.equal(index.lookup({ platform: 'android', productLine: 'xueersi', formFactor: 'phone', version: '7.106' }).length, 0);
    // HD 条目不被 phone 形态命中
    const pad = index.lookup({ platform: 'android', productLine: 'xueersi', formFactor: 'pad', version: '5.106.0' });
    assert.equal(pad[0]?.appName, '学而思HD');
  });
});

test('未指定产品线/形态时跨端收集；build 不匹配时 matchedBuild 为 null', async () => {
  await withIndex([ENTRY], async (index) => {
    assert.ok(index);
    const wide = index.lookup({ platform: 'android', version: '7.106.0' });
    assert.equal(wide.length, 1);
    assert.equal(wide[0]?.matchedBuild, null, '未提供 build 不猜匹配');
    const wrongBuild = index.lookup({ platform: 'android', version: '7.106.0', build: '99999' });
    assert.equal(wrongBuild[0]?.matchedBuild, null);
    // harmony 映射到索引里的 HW 平台
    assert.equal(index.lookup({ platform: 'harmony', version: '7.106.0' }).length, 0);
  });
});

test('describe 输出证据文案；无记录返回 null', async () => {
  await withIndex([ENTRY], async (index) => {
    assert.ok(index);
    const text = index.describe({ platform: 'android', productLine: 'xueersi', formFactor: 'phone', version: '7.106.0', build: '55347' });
    assert.match(text!, /学而思App 7\.106\.0 的 Release 包记录（共 2 次构建/);
    assert.match(text!, /现场 build 55347 匹配 2026-11-05 19:41 出包，分支 origin\/release\/261105/);
    const noBuild = index.describe({ platform: 'android', version: '7.106.0' });
    assert.match(noBuild!, /最新为 build 55347/);
    assert.equal(index.describe({ platform: 'ios', version: '9.9.9' }), null);
  });
});

test('androidModuleVersions 收 Maven 坐标与组件 *_VERSION 属性（排除壳级属性与 0 值），模块名归一化，build 精确匹配优先', async () => {
  const androidEntry = {
    app_name: '学而思App',
    platform: 'android',
    version: '7.106.0',
    latest: { package_id: 2, build: '55347', branch: 'b', env: 'Release', upload_time: '2026-11-05 19:41' },
    builds: [
      {
        package_id: 2, build: '55347', branch: 'b', env: 'Release', upload_time: '2026-11-05 19:41',
        module_info: [
          { module_name: 'com.tal.xes.app:course', module_version: '7.106.0.0' },
          { module_name: 'com.tal.xes.app:common-ktx', module_version: '7.106.0.0' },
          { module_name: 'APP_VERSION', module_version: '7.106.0' },
          { module_name: 'com.tal.xes.app:empty' },
          { module_name: 'CLASSLEARN_VERSION', module_version: '7.106.0.0' },
          { module_name: 'HOME_VERSION', module_version: '7.106.0.0' },
          { module_name: 'PY_IM_VERSION', module_version: '1.1.3.24' },
          { module_name: 'MATH_VERSION', module_version: '0' },
        ],
      },
      {
        package_id: 1, build: '55331', branch: 'b', env: 'Release', upload_time: '2026-11-03 21:40',
        module_info: [{ module_name: 'com.tal.xes.app:course', module_version: '7.106.0.1' }],
      },
    ],
  };
  await withIndex([androidEntry], async (index) => {
    assert.ok(index);
    const input = { platform: 'android' as const, productLine: 'xueersi' as const, formFactor: 'phone' as const, version: '7.106.0' };
    // build 精确匹配：取 55347 的清单
    const exact = index.androidModuleVersions({ ...input, build: '55347' });
    assert.equal(exact.get('course'), '7.106.0.0');
    assert.equal(exact.get('commonktx'), '7.106.0.0', '连字符归一化');
    assert.equal(exact.get('classlearn'), '7.106.0.0', '组件 *_VERSION 属性键补入');
    assert.equal(exact.get('home'), '7.106.0.0');
    assert.ok(!exact.has('pyim'), 'PY_IM_VERSION 合成标记不收录');
    assert.ok(!exact.has('math'), '值为 0 的非版本项不收录');
    assert.ok(!exact.has('app_version') && !exact.has('appversion'), '壳级 APP_VERSION 不收录');
    assert.ok(!exact.has('empty'), '无版本条目不收录');
    // 不传 build 取 latest；精确匹配旧 build 取旧清单
    assert.equal(index.androidModuleVersions(input).get('course'), '7.106.0.0');
    assert.equal(index.androidModuleVersions({ ...input, build: '55331' }).get('course'), '7.106.0.1');
    // 无记录版本 → 空表
    assert.equal(index.androidModuleVersions({ ...input, version: '9.9.9' }).size, 0);
  });
});
