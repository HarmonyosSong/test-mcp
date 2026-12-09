import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createEvalLabModule } from '../src/eval-lab/index.js';
import { createRunManager, type ChildProcessLike, type SpawnContext } from '../src/eval-lab/run-manager.js';
import type { RuntimeConfig } from '../src/config.js';

/** eval-lab run 管理（Task 3）：spawn 管线、单 run 互斥、取消、PID 对账、runs.json 持久化。 */

/** 假子进程：EventEmitter 承载 exit/error；stdout/stderr 也是 EventEmitter（data 事件）。 */
class FakeChild extends EventEmitter {
  pid = 4321;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killedWith: Array<string | number> = [];
  kill(signal?: string | number): boolean {
    this.killedWith.push(signal ?? 'SIGTERM');
    return true;
  }
}

type FakeSpawn = {
  calls: Array<{ command: string; args: string[]; context: SpawnContext }>;
  children: FakeChild[];
  spawn: (command: string, args: string[], context: SpawnContext) => ChildProcessLike;
};

function fakeSpawn(): FakeSpawn {
  const calls: FakeSpawn['calls'] = [];
  const children: FakeChild[] = [];
  return {
    calls,
    children,
    spawn: (command, args, context) => {
      calls.push({ command, args, context });
      const child = new FakeChild();
      children.push(child);
      return child;
    },
  };
}

async function setup(overrides: {
  killFn?: (pid: number) => void;
  probeFn?: (pid: number) => boolean;
  spawnEnv?: Record<string, string>;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  const spawn = fakeSpawn();
  const kills: number[] = [];
  const manager = createRunManager({
    evalDir: dir,
    runsFile: join(dir, 'reports', 'runs.json'),
    spawnFn: spawn.spawn,
    killFn: (pid) => kills.push(pid),
    probeFn: overrides.probeFn ?? (() => false),
    ...overrides,
  });
  return { dir, manager, spawn, kills };
}

test('start→running，互斥冲突 409 语义；子进程 exit 0 → done 且 runs.json 落盘', async () => {
  const { dir, manager, spawn } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 10 });
    assert.equal(run.status, 'running');
    assert.equal(run.pid, 4321);
    assert.match(run.report_path ?? '', /reports\/run-.*\.json/);
    // spawn 以 sh -c 串 generate-tests + promptfoo，cwd=evalDir
    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0]!.command, 'sh');
    assert.match(spawn.calls[0]!.args[1] ?? '', /generate-tests\.ts 'datasets'/);
    assert.match(spawn.calls[0]!.args[1] ?? '', /--repeat 10 --no-cache/);
    assert.equal(spawn.calls[0]!.context.cwd, dir);

    await assert.rejects(() => manager.start({ dataset: 'datasets', caseId: null, repeat: 10 }), /在跑/);

    spawn.children[0]!.emit('exit', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = manager.get(run.id);
    assert.equal(after?.status, 'done');
    assert.ok(after?.ended_at);

    const persisted = JSON.parse(await readFile(manager.runsFilePath, 'utf8')) as Array<{ id: string; status: string }>;
    assert.deepEqual(persisted.map((item) => [item.id, item.status]), [[run.id, 'done']]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cancel：杀进程组、状态 cancelled、互斥释放可再起', async () => {
  const { dir, manager, spawn, kills } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: 'case-a', repeat: 5 });
    const cancelled = manager.cancel(run.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(kills, [-4321]);
    // exit 事件迟到也不改 cancelled 终态
    spawn.children[0]!.emit('exit', null, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.get(run.id)?.status, 'cancelled');
    // 互斥已释放
    const next = await manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(next.status, 'running');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('重启对账：running 记录 PID 活→补杀+interrupted；PID 死→直接 interrupted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  try {
    const runsFile = join(dir, 'reports', 'runs.json');
    await mkdir(join(dir, 'reports'), { recursive: true });
    await writeFile(runsFile, JSON.stringify([
      { id: 'run-alive', status: 'running', dataset: 'datasets', case_id: null, repeat: 10, started_at: '2026-12-04T00:00:00Z', ended_at: null, pid: 555, report_path: 'reports/run-alive.json', error: null },
      { id: 'run-dead', status: 'running', dataset: 'datasets', case_id: null, repeat: 10, started_at: '2026-12-04T00:01:00Z', ended_at: null, pid: 666, report_path: 'reports/run-dead.json', error: null },
    ]));
    const kills: number[] = [];
    const manager = createRunManager({
      evalDir: dir,
      runsFile,
      spawnFn: fakeSpawn().spawn,
      killFn: (pid) => kills.push(pid),
      probeFn: (pid) => pid === 555,
    });
    await manager.reconcileOnBoot();
    assert.deepEqual(kills, [-555]);
    assert.equal(manager.get('run-alive')?.status, 'interrupted');
    assert.equal(manager.get('run-dead')?.status, 'interrupted');
    const persisted = JSON.parse(await readFile(runsFile, 'utf8')) as Array<{ status: string }>;
    assert.deepEqual(persisted.map((item) => item.status), ['interrupted', 'interrupted']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('子进程 exit 非 0 → failed，error 带日志尾', async () => {
  const { dir, manager, spawn } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 10 });
    spawn.children[0]!.stdout.emit('data', Buffer.from('promptfoo: some progress\n'));
    spawn.children[0]!.stderr.emit('data', Buffer.from('judge 端点不可达\n'));
    spawn.children[0]!.emit('exit', 2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = manager.get(run.id);
    assert.equal(after?.status, 'failed');
    assert.match(after?.error ?? '', /judge 端点不可达/);
    assert.ok((after?.log_tail ?? []).some((line) => line.includes('some progress')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('shutdown：在途子进程被杀进程组并记 interrupted', async () => {
  const { dir, manager, kills } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 10 });
    await manager.shutdown();
    assert.deepEqual(kills, [-4321]);
    assert.equal(manager.get(run.id)?.status, 'interrupted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('promptfoo 退出码 100（断言未过）+ 报告已产出 → done（断言失败是数据不是故障）', async () => {
  const { dir, manager, spawn } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 10 });
    // 模拟 promptfoo 写完报告再以 100 退出
    await mkdir(join(dir, 'reports'), { recursive: true });
    await writeFile(join(dir, run.report_path!), '{"results":{"results":[]}}');
    spawn.children[0]!.emit('exit', 100);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = manager.get(run.id);
    assert.equal(after?.status, 'done');
    assert.equal(after?.error, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('finalize 读报告期间 cancel 到达：终态保持 cancelled 不被 done 覆盖', async () => {
  const { dir, manager, spawn } = await setup();
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 10 });
    // 报告已产出：finalize 走 await readFile 分支，制造 cancel 可插入的窗口
    await mkdir(join(dir, 'reports'), { recursive: true });
    await writeFile(join(dir, run.report_path!), '{"results":{"results":[]}}');
    spawn.children[0]!.emit('exit', 0);
    // finalize 在 await 处挂起，cancel 同步落 cancelled 终态
    manager.cancel(run.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(manager.get(run.id)?.status, 'cancelled');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('defaultKill 收负 pid 杀整个进程组（孙进程不留孤儿）', async (t) => {
  // 真进程组验证生产默认实现（测试套件其余路径全走注入 killFn，覆盖不到它）
  const { spawn: realSpawn } = await import('node:child_process');
  const { defaultKill } = await import('../src/eval-lab/run-manager.js');
  const child = realSpawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' });
  const pid = child.pid;
  if (!pid) {
    t.skip('spawn 未拿到 pid');
    return;
  }
  const groupAlive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 300)); // 等孙进程 sleep 起来
    assert.equal(groupAlive(), true);
    defaultKill(-pid);
    let alive = true;
    for (let i = 0; i < 30 && alive; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      alive = groupAlive();
    }
    assert.equal(alive, false, '杀进程组后孙进程仍在（只杀掉了 sh 包装进程）');
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // 组已灭：清理幂等
    }
  }
});

test('spawnEnv 透传：context.env 含 HARMONY_AGENT_RUN_MODE=local，run 记录正常且不污染主进程 env', async () => {
  const parentRunMode = process.env.HARMONY_AGENT_RUN_MODE;
  const { dir, manager, spawn } = await setup({ spawnEnv: { HARMONY_AGENT_RUN_MODE: 'local' } });
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(run.status, 'running');
    // 注入的 spawnEnv 必须原样出现在 spawn context 上（子进程强制 local 的通道）
    assert.equal(spawn.calls[0]!.context.env?.HARMONY_AGENT_RUN_MODE, 'local');
    // 主进程 RUN_MODE 不受影响：只改子进程 env
    assert.equal(process.env.HARMONY_AGENT_RUN_MODE, parentRunMode);
    // run 管理语义不变：exit 0 → done 落盘
    spawn.children[0]!.emit('exit', 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.get(run.id)?.status, 'done');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createEvalLabModule 固定注入 local：不传 spawnEnv 时子进程 env 仍含 HARMONY_AGENT_RUN_MODE=local', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  const spawn = fakeSpawn();
  try {
    // 生产形态：app.ts 只传 config，不传 runManagerOptions.spawnEnv——local 必须由模块固定注入
    const module = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      evalDir: dir,
      runManagerOptions: {
        runsFile: join(dir, 'reports', 'runs.json'),
        spawnFn: spawn.spawn,
        killFn: () => {},
        probeFn: () => false,
      },
    });
    const run = await module.runManager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(run.status, 'running');
    assert.equal(spawn.calls[0]!.context.env?.HARMONY_AGENT_RUN_MODE, 'local');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('defaultSpawn 合并语义：{...process.env, ...context.env}（覆盖生效、继承保留）', async () => {
  // 真子进程验证生产默认实现（其余路径全走注入 spawnFn，覆盖不到它）
  const { defaultSpawn } = await import('../src/eval-lab/run-manager.js');
  assert.equal(typeof defaultSpawn, 'function', 'defaultSpawn 需导出以验证合并语义');
  // 哨兵变量：OVERRIDE 主子进程各给一份（验证 context.env 覆盖 wins）；INHERIT 只在主进程（验证继承保留）
  const prevOverride = process.env.EVAL_SPAWN_TEST_OVERRIDE;
  const prevInherit = process.env.EVAL_SPAWN_TEST_INHERIT;
  process.env.EVAL_SPAWN_TEST_OVERRIDE = 'parent';
  process.env.EVAL_SPAWN_TEST_INHERIT = 'keep';
  try {
    const child = defaultSpawn(
      'sh',
      ['-c', 'printf "%s/%s/%s" "$HARMONY_AGENT_RUN_MODE" "$EVAL_SPAWN_TEST_OVERRIDE" "$EVAL_SPAWN_TEST_INHERIT"'],
      { cwd: tmpdir(), env: { HARMONY_AGENT_RUN_MODE: 'local', EVAL_SPAWN_TEST_OVERRIDE: 'context' } },
    );
    let out = '';
    child.stdout?.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    // 等 close（stdio 已冲刷）而非 exit，避免输出尾丢；ChildProcessLike 未声明 close，按真实进程断言
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('defaultSpawn 子进程 5s 未退出')), 5000);
      (child as unknown as EventEmitter).on('close', (exitCode: number | null) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.equal(code, 0);
    assert.equal(out, 'local/context/keep');
  } finally {
    // 恢复主进程 env：哨兵不留痕
    if (prevOverride === undefined) delete process.env.EVAL_SPAWN_TEST_OVERRIDE;
    else process.env.EVAL_SPAWN_TEST_OVERRIDE = prevOverride;
    if (prevInherit === undefined) delete process.env.EVAL_SPAWN_TEST_INHERIT;
    else process.env.EVAL_SPAWN_TEST_INHERIT = prevInherit;
  }
});
