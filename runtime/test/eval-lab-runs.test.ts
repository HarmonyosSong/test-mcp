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
  readStarttimeFn?: (pid: number) => number | null;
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

/**
 * 轮询等待条件成立：小间隔（10ms）检查，带上限超时（2s），超时才失败。
 * 替代固定短 sleep——高负载下异步落盘/事件处理可超过任何固定等待，曾三次造成全套抖动。
 * stableTicks：条件须连续成立的轮数（负向断言「终态不被覆盖」用，任一轮被破坏立即重新计数，
 * 持续观察窗口内出现覆盖即超时失败）。
 */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; stableTicks?: number } = {},
): Promise<void> {
  const { timeoutMs = 2000, intervalMs = 10, stableTicks = 1 } = options;
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  for (;;) {
    if (await condition()) {
      stable += 1;
      if (stable >= stableTicks) return;
    } else {
      stable = 0;
    }
    if (Date.now() >= deadline) {
      throw new Error(`轮询等待 ${timeoutMs}ms 超时（条件未连续 ${stableTicks} 轮成立）`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 读 runs.json（尚未落盘/瞬时损坏 → 空数组，轮询继续）。 */
async function readRuns(path: string): Promise<Array<{ id: string; status: string }>> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Array<{ id: string; status: string }>;
  } catch {
    return [];
  }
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
    // 轮询等内存终态与 runs.json 落盘双双就绪（exit 钩子是异步链，固定短等待高负载下会超时）
    await waitFor(() => manager.get(run.id)?.status === 'done');
    await waitFor(async () => (await readRuns(manager.runsFilePath)).some((item) => item.id === run.id && item.status === 'done'));
    const after = manager.get(run.id);
    assert.equal(after?.status, 'done');
    assert.ok(after?.ended_at);

    const persisted = await readRuns(manager.runsFilePath);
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
    // exit 事件迟到也不改 cancelled 终态：等 cancel 落盘就绪后持续观察终态不被覆盖
    spawn.children[0]!.emit('exit', null, 'SIGTERM');
    await waitFor(async () => {
      if (manager.get(run.id)?.status !== 'cancelled') return false;
      return (await readRuns(manager.runsFilePath)).some((item) => item.id === run.id && item.status === 'cancelled');
    }, { stableTicks: 5 });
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
    // 轮询等 failed 终态（error/log_tail 与终态同批写入，终态就绪即可断言）
    await waitFor(() => manager.get(run.id)?.status === 'failed');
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
    await waitFor(() => manager.get(run.id)?.status === 'done');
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
    // 等 cancel 落盘就绪后持续观察：finalize 恢复后终态保持 cancelled 不被 done 覆盖
    await waitFor(async () => {
      if (manager.get(run.id)?.status !== 'cancelled') return false;
      return (await readRuns(manager.runsFilePath)).some((item) => item.id === run.id && item.status === 'cancelled');
    }, { stableTicks: 5 });
    assert.equal(manager.get(run.id)?.status, 'cancelled');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('defaultKill 收负 pid 杀整个进程组（孙进程不留孤儿）', async (t) => {
  // 真进程组验证生产默认实现（测试套件其余路径全走注入 killFn，覆盖不到它）
  const { spawn: realSpawn, spawnSync } = await import('node:child_process');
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
  // 孙进程是否已起（ps 查 ppid，macOS/Linux 通用）：固定 300ms 等待高负载下不可靠，
  // 孙进程未起就杀组会空过「杀孙进程」的验证点，必须轮询确认它真的在跑。
  const grandchildAlive = () => {
    const result = spawnSync('ps', ['-A', '-o', 'ppid='], { encoding: 'utf8' });
    return (result.stdout ?? '').split('\n').some((line) => line.trim() === String(pid));
  };
  try {
    await waitFor(grandchildAlive); // 等孙进程 sleep 起来
    assert.equal(groupAlive(), true);
    defaultKill(-pid);
    await waitFor(() => !groupAlive());
    assert.equal(groupAlive(), false, '杀进程组后孙进程仍在（只杀掉了 sh 包装进程）');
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
    await waitFor(() => manager.get(run.id)?.status === 'done');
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

/** 播种一条 running 记录到 runs.json（对账测试用）：pid_starttime 可选，模拟新旧记录。 */
async function seedRunningRecord(dir: string, record: { id: string; pid: number; pid_starttime?: number | null }): Promise<string> {
  const runsFile = join(dir, 'reports', 'runs.json');
  await mkdir(join(dir, 'reports'), { recursive: true });
  await writeFile(runsFile, JSON.stringify([{
    id: record.id, status: 'running', dataset: 'datasets', case_id: null, repeat: 1,
    started_at: '2026-12-09T00:00:00Z', ended_at: null, pid: record.pid,
    report_path: `reports/${record.id}.json`, error: null,
    ...(record.pid_starttime !== undefined ? { pid_starttime: record.pid_starttime } : {}),
  }]));
  return runsFile;
}

test('spawn 记录 starttime：readStarttimeFn 返回值落 record 与 runs.json；null 也如实记录', async () => {
  const reads: number[] = [];
  const { dir, manager } = await setup({ readStarttimeFn: (pid) => { reads.push(pid); return 987654321; } });
  try {
    const run = await manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(run.pid_starttime, 987654321);
    // starttime 必须针对刚 spawn 的子进程 PID 读取
    assert.deepEqual(reads, [4321]);
    const persisted = JSON.parse(await readFile(manager.runsFilePath, 'utf8')) as Array<{ pid_starttime?: number | null }>;
    assert.equal(persisted[0]!.pid_starttime, 987654321);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 读不到（开发机无 /proc）→ null，不影响 run 正常启动
  const nullCase = await setup({ readStarttimeFn: () => null });
  try {
    const run = await nullCase.manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(run.status, 'running');
    assert.equal(run.pid_starttime, null);
  } finally {
    await rm(nullCase.dir, { recursive: true, force: true });
  }
});

test('对账身份守卫：同 PID 同 starttime → 补杀 + interrupted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  try {
    const runsFile = await seedRunningRecord(dir, { id: 'run-same', pid: 555, pid_starttime: 111222 });
    const kills: number[] = [];
    const manager = createRunManager({
      evalDir: dir,
      runsFile,
      spawnFn: fakeSpawn().spawn,
      killFn: (pid) => kills.push(pid),
      probeFn: () => true,
      readStarttimeFn: (pid) => (pid === 555 ? 111222 : null),
    });
    await manager.reconcileOnBoot();
    assert.deepEqual(kills, [-555]);
    assert.equal(manager.get('run-same')?.status, 'interrupted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('对账身份守卫：同 PID 异 starttime（PID 被复用）→ 不杀，仍记 interrupted 释放互斥', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  try {
    const runsFile = await seedRunningRecord(dir, { id: 'run-reused', pid: 555, pid_starttime: 111222 });
    const kills: number[] = [];
    const manager = createRunManager({
      evalDir: dir,
      runsFile,
      spawnFn: fakeSpawn().spawn,
      killFn: (pid) => kills.push(pid),
      probeFn: () => true,
      // 容器重启后 PID namespace 重编号：555 现在是别人（starttime 不同）
      readStarttimeFn: () => 999888,
    });
    await manager.reconcileOnBoot();
    assert.deepEqual(kills, [], 'starttime 不一致绝不能杀——可能是本世生产主进程');
    assert.equal(manager.get('run-reused')?.status, 'interrupted');
    const persisted = JSON.parse(await readFile(runsFile, 'utf8')) as Array<{ status: string }>;
    assert.equal(persisted[0]!.status, 'interrupted');
    // 互斥已释放：可再起新 run
    const next = await manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(next.status, 'running');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('对账身份守卫：starttime 任一 null → 退回现行为（探活即杀，开发机/旧记录兼容）', async () => {
  // 三种 null 组合：记录 null + 当前有值；记录有值 + 当前 null；双 null（含旧记录无字段）
  const cases: Array<{ name: string; recorded?: number | null; current: number | null }> = [
    { name: 'run-rec-null', recorded: null, current: 777 },
    { name: 'run-cur-null', recorded: 111222, current: null },
    { name: 'run-both-null', recorded: null, current: null },
    { name: 'run-legacy', current: 777 }, // 不写 pid_starttime 字段：旧 runs.json 记录
  ];
  for (const c of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
    try {
      const runsFile = await seedRunningRecord(dir, {
        id: c.name, pid: 555,
        ...(c.recorded !== undefined ? { pid_starttime: c.recorded } : {}),
      });
      const kills: number[] = [];
      const manager = createRunManager({
        evalDir: dir,
        runsFile,
        spawnFn: fakeSpawn().spawn,
        killFn: (pid) => kills.push(pid),
        probeFn: () => true,
        readStarttimeFn: () => c.current,
      });
      await manager.reconcileOnBoot();
      assert.deepEqual(kills, [-555], `${c.name}：任一 null 应保持现行为补杀`);
      assert.equal(manager.get(c.name)?.status, 'interrupted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('cancel 身份守卫：陈旧 running 记录（无 live 子进程）→ killFn 零调用，只记 cancelled 终态', async () => {
  // 容器重启后 reconcile 落定前的窗口：runs.json 里的旧 running 记录没有本世 live 子进程，
  // 其 PID 可能已被复用（甚至撞上本世生产主进程）——cancel 绝不能按记录 PID 杀。
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  try {
    const runsFile = await seedRunningRecord(dir, { id: 'run-stale', pid: 555, pid_starttime: 111222 });
    const kills: number[] = [];
    const manager = createRunManager({
      evalDir: dir,
      runsFile,
      spawnFn: fakeSpawn().spawn,
      killFn: (pid) => kills.push(pid),
      probeFn: () => true,
      readStarttimeFn: () => 999888,
    });
    // 等 runs.json 异步装载完成（cancel 是同步接口，不 await ready）；超时才失败
    await waitFor(() => manager.get('run-stale') !== null);
    const cancelled = manager.cancel('run-stale');
    assert.deepEqual(kills, [], '无 live entry 说明非本世子进程：PID 可能已被复用，绝不能杀');
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.ended_at);
    // 互斥已释放：可再起新 run（start 内部 await persist，顺带把 cancel 的落盘冲刷）
    const next = await manager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(next.status, 'running');
    const persisted = JSON.parse(await readFile(runsFile, 'utf8')) as Array<{ id: string; status: string }>;
    assert.equal(persisted.find((item) => item.id === 'run-stale')?.status, 'cancelled');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseProcStatStarttime：comm 含空格/括号仍取对第 22 字段；畸形输入 → null', async () => {
  const { parseProcStatStarttime } = await import('../src/eval-lab/run-manager.js');
  // 原第 4..21 字段共 18 个占位；第 22 字段（starttime）= 999888777。
  // comm 故意塞空格与嵌套括号：最后一个 ')' 之后切字段才不会被 comm 骗到。
  const filler = Array.from({ length: 18 }, () => '0').join(' ');
  const stat = `1234 (a (b) c) S ${filler} 999888777 18446744073709551615`;
  assert.equal(parseProcStatStarttime(stat), 999888777);
  // 普通 comm 也要对
  assert.equal(parseProcStatStarttime(`1234 (node) S ${filler} 42 0`), 42);
  // 畸形：无 ')' / 字段不足 / 非数字 → null
  assert.equal(parseProcStatStarttime('garbage without paren'), null);
  assert.equal(parseProcStatStarttime('1234 (node) S 0 0'), null);
  assert.equal(parseProcStatStarttime(`1234 (node) S ${filler} not-a-number 0`), null);
});

test('defaultReadStarttime：非 Linux 或 /proc 读失败 → null（开发机行为不变）', async () => {
  const { defaultReadStarttime } = await import('../src/eval-lab/run-manager.js');
  if (process.platform !== 'linux') {
    assert.equal(defaultReadStarttime(1), null);
  }
  // 任何平台：不存在的超大 PID 读不到 → null（Linux pid_max 远小于 2^31-1）
  assert.equal(defaultReadStarttime(2147483647), null);
});

test('对抗：调用方传 spawnEnv RUN_MODE=server，模块仍强制子进程 local（T4 合并语义钉死）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-runs-'));
  const spawn = fakeSpawn();
  try {
    const module = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      evalDir: dir,
      runManagerOptions: {
        runsFile: join(dir, 'reports', 'runs.json'),
        spawnFn: spawn.spawn,
        killFn: () => {},
        probeFn: () => false,
        // 恶意/误配调用方：试图把评测子进程切回 server——必须被模块固定注入覆盖
        spawnEnv: { HARMONY_AGENT_RUN_MODE: 'server' },
      },
    });
    const run = await module.runManager.start({ dataset: 'datasets', caseId: null, repeat: 1 });
    assert.equal(run.status, 'running');
    assert.equal(spawn.calls[0]!.context.env?.HARMONY_AGENT_RUN_MODE, 'local');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
