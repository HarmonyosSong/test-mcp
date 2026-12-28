import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PromptVersionContextError,
  resolvePromptSourceContext,
} from '../src/capabilities/prompt-version-context.js';

test('从用户提示词读取平台、产品线和精确版本', () => {
  assert.deepEqual(resolvePromptSourceContext('Android 学而思 7.106.5 build 55364 的问题', {
    platform: null,
    product_line: null,
    form_factor: null,
    version: null,
    build: null,
  }), {
    platform: 'android',
    productLine: 'xueersi',
    formFactor: null,
    version: '7.106.5',
    build: '55364',
  });
});

test('两段版本号紧邻版本字样时识别为 x.y（交选择层取系列最新小版本），普通小数不误判为版本', () => {
  assert.deepEqual(
    resolvePromptSourceContext('分析下学而思 App 安卓端7.106版本招商银行支付为什么启动不了招商银行 App', {
      platform: null, product_line: null, form_factor: null, version: null, build: null,
    }),
    { platform: 'android', productLine: 'xueersi', formFactor: null, version: '7.106', build: null },
  );
  assert.equal(resolvePromptSourceContext('版本 7.105 打开慢', {
    platform: null, product_line: null, form_factor: null, version: null, build: null,
  })?.version, '7.105');
  assert.equal(resolvePromptSourceContext('页面耗时 3.15 秒才打开', {
    platform: null, product_line: null, form_factor: null, version: null, build: null,
  })?.version ?? null, null, '普通小数不带版本字样不识别为版本');
});

test('提示词没有版本时沿用会话端上下文，让登记表选择最新版本', () => {
  assert.deepEqual(resolvePromptSourceContext('请排查英语绘本阅读排行榜接口问题', {
    platform: 'ios',
    product_line: 'xuejiayun',
    form_factor: 'phone',
    version: null,
    build: null,
  }), {
    platform: 'ios',
    productLine: 'xuejiayun',
    formFactor: 'phone',
    version: null,
    build: null,
  });
});

test('提示词版本有歧义时拒绝自动绑定', () => {
  assert.throws(
    () => resolvePromptSourceContext('7.106.4 升级到 7.106.5 后出现问题', {
      platform: 'android',
      product_line: 'xueersi',
      form_factor: null,
      version: null,
      build: null,
    }),
    (error: unknown) => error instanceof PromptVersionContextError && /版本号/.test(error.message),
  );
});

test('显式切换平台时不继承历史平台的版本和形态', () => {
  assert.deepEqual(resolvePromptSourceContext('请查 Android 代码', {
    platform: null,
    product_line: 'xueersi',
    form_factor: null,
    version: null,
    build: null,
    promptHistory: ['请查 HarmonyOS HD 7.106.0 的问题'],
  }), {
    platform: 'android',
    productLine: 'xueersi',
    formFactor: null,
    version: null,
    build: null,
  });
});

test('问题平台和对照平台同时出现时只绑定实际受影响的平台', () => {
  assert.deepEqual(resolvePromptSourceContext('鸿蒙学生端点击绘本白屏，安卓没复现', {
    platform: null,
    product_line: 'xueersi',
    form_factor: 'pad',
    version: null,
    build: null,
  }), {
    platform: 'harmony',
    productLine: 'xueersi',
    formFactor: 'pad',
    version: null,
    build: null,
  });
});

test('两个平台都出现问题时仍拒绝自动绑定', () => {
  assert.throws(
    () => resolvePromptSourceContext('鸿蒙和安卓都出现白屏问题', {
      platform: null,
      product_line: 'xueersi',
      form_factor: null,
      version: null,
      build: null,
    }),
    (error: unknown) => error instanceof PromptVersionContextError && /平台/.test(error.message),
  );
});

test('先记录提示词里的部分上下文，等待 LogCenter 补齐端后再绑定', () => {
  assert.deepEqual(resolvePromptSourceContext('请排查学而思的登录问题', {
    platform: null,
    product_line: null,
    form_factor: null,
    version: null,
    build: null,
  }), {
    platform: null,
    productLine: 'xueersi',
    formFactor: null,
    version: null,
    build: null,
  });
});

test('产品线未指明时默认学而思，显式提到学家云（含历史消息）不被默认值覆盖', () => {
  // 全文不提 App：按默认学而思解析，登记表不再因「命中多个产品线」失败。
  assert.deepEqual(resolvePromptSourceContext('Android 支付失败', {
    platform: null,
    product_line: null,
    form_factor: null,
    version: null,
    build: null,
  }), {
    platform: 'android',
    productLine: 'xueersi',
    formFactor: null,
    version: null,
    build: null,
  });
  // 历史消息提到学家云：检测值优先于默认值（历史版本号一并沿用）。
  assert.deepEqual(resolvePromptSourceContext('Android 支付失败', {
    platform: null,
    product_line: null,
    form_factor: null,
    version: null,
    build: null,
    promptHistory: ['学家云 5.106.0 的作业列表'],
  }), {
    platform: 'android',
    productLine: 'xuejiayun',
    formFactor: null,
    version: '5.106.0',
    build: null,
  });
  // 本会话已确定学家云：沿用会话值。
  assert.equal(
    resolvePromptSourceContext('Android 支付失败', {
      platform: null,
      product_line: 'xuejiayun',
      form_factor: null,
      version: null,
      build: null,
    })?.productLine,
    'xuejiayun',
  );
});

test('否定表述不误判形态：「安卓端手机版（非 HD/平板）」解析为 phone', () => {
  const scope = resolvePromptSourceContext('学而思 App 安卓端手机版（非 HD/平板）7.106.0，招商银行支付无法拉起', {
    platform: null, product_line: null, form_factor: null, version: null, build: null,
  });
  assert.equal(scope?.platform, 'android');
  assert.equal(scope?.formFactor, 'phone');
  assert.equal(scope?.version, '7.106.0');
});

test('否定表述不误判平台：「不是鸿蒙的问题，安卓上复现」解析为 android', () => {
  const scope = resolvePromptSourceContext('不是鸿蒙的问题，在安卓上复现了', {
    platform: null, product_line: null, form_factor: null, version: null, build: null,
  });
  assert.equal(scope?.platform, 'android');
});

test('端形态双命中（手机+平板）抛歧义，不静默二选一', () => {
  assert.throws(
    () => resolvePromptSourceContext('手机和平板都出现这个问题', {
      platform: null, product_line: null, form_factor: null, version: null, build: null,
    }),
    (error: unknown) => error instanceof PromptVersionContextError && /端形态/.test(error.message),
  );
});

test('回归：「学而思 HD 黑屏」仍解析为 pad', () => {
  const scope = resolvePromptSourceContext('学而思 HD 黑屏', {
    platform: null, product_line: null, form_factor: null, version: null, build: null,
  });
  assert.equal(scope?.formFactor, 'pad');
});

test('系统版本、报障版本和用户所附设备日志分开解析，构建号仅沿用对应的日志值', () => {
  const scope = { platform:null, product_line:null, form_factor:null, version:'4.8.0', build:'987' };
  const text = '设备 OpenHarmony-6.0.0.101 / App 4.9.0（报障写 4.8.0 build 987，日志实际\n4.9.0）';
  const found = resolvePromptSourceContext(text,scope);
  assert.equal(found?.platform,'harmony');
  assert.equal(found?.version,'4.9.0');
  assert.equal(found?.build,null);
  const reverse = '设备日志摘要记录实际运行版本 2.3.1 build 42，工单填写 App 版本 2.4.0 build 99。';
  assert.equal(resolvePromptSourceContext(reverse,scope)?.version,'2.3.1');
  assert.equal(resolvePromptSourceContext(reverse,scope)?.build,'42');
  assert.equal(resolvePromptSourceContext('鸿蒙 系统版本 6.0.0.101，App 4.9.0',scope)?.version,'4.9.0');
  assert.equal(resolvePromptSourceContext('HarmonyOS 4.9.0',scope)?.version,'4.9.0');
  assert.equal(resolvePromptSourceContext('继续',{...scope,promptHistory:[text]})?.version,'4.9.0');
  assert.equal(resolvePromptSourceContext('更正为 4.7.0',{...scope,promptHistory:['之前对比 4.8.0 和 4.9.0']})?.version,'4.7.0');
});

test('来源不明、跨设备、猜测、升级和多个现场版本的冲突不得自动选边', () => {
  const scope = { platform:null,product_line:null,form_factor:null,version:null,build:null };
  for (const text of [
    '报障版本 4.8.0，可能是设备日志实际 4.9.0',
    '报障写 4.8.0，另一台设备日志显示 4.9.0',
    '报障写 4.8.0，日志实际 4.9.0 吗？',
    '报障写 4.8.0，日志实际 4.9.0，日志实际 4.8.0',
    '报障写 4.8.0，日志实际 4.9.0，升级后出现问题',
    '报障写 4.8.0，日志实际 4.9.0，以工单为准',
    '鸿蒙 4.8.0，设备 4.9.0',
  ]) assert.throws(()=>resolvePromptSourceContext(text,scope),PromptVersionContextError,text);
});

test('三位版本后紧跟“版本”字样不切碎出尾段小数（如 9.4.6 版本不得误报 9.4.6/4.6 歧义）', () => {
  assert.equal(resolvePromptSourceContext('手机是 9.4.6 版本', { platform: null, version: null, build: null, product_line: null, form_factor: null })?.version, '9.4.6');
  assert.equal(resolvePromptSourceContext('7.105.0版本 闪退', { platform: null, version: null, build: null, product_line: null, form_factor: null })?.version, '7.105.0');
});
