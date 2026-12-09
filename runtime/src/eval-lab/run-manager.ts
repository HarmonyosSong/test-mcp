import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EvalLabConflictError } from './dataset-store.js';

/**
 * 评测 run 管理（spec：spawn 子进程复用现有 CLI 管线，零改动）：
 * - 单 run 互斥（大 run 以小时计，不允许并发占资源/破坏指标）；
 * - 取消 = 杀进程组（spawn detached，kill -pid）；
 * - runs.json 记 PID：正常退出钩子在途子进程被杀；启动对账按 PID 探活，
 *   孤儿（kill -9 留下的）补杀后统一记 interrupted——互斥不变量跨重启成立；
 * - 任何异常收敛为 run 记 failed，不抛出（与 harness 同契约）。
 */

export type EvalRunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export type EvalRunRecord = {
  id: string;
  status: EvalRunStatus;
  dataset: string;
  case_id: string | null;
  repeat: number;
  started_at: string;
  ended_at: string | null;
  pid: number | null;
  report_path: string | null;
  error: string | null;
};

/** spawn 上下文：env 为注入子进程的附加环境变量（defaultSpawn 按 {...process.env, ...env} 合并）。 */
export type SpawnContext = { cwd: string; env?: Record<string, string> };

export type ChildProcessLike = {
  pid?: number | undefined;
  stdout: { on(event: 'data', cb: (chunk: Buffer) => void): void } | null;
  stderr: { on(event: 'data', cb: (chunk: Buffer) => void): void } | null;
  on(event: 'exit', cb: (code: number | null, signal: string | null) => void): void;
  on(event: 'error', cb: (error: Error) => void): void;
  kill(signal?: string | number): boolean;
};

export type SpawnFn = (command: string, args: string[], context: SpawnContext) => ChildProcessLike;

export type RunManagerOptions = {
  /** eval/ 包根目录（spawn 的 cwd）。 */
  evalDir: string;
  /** runs.json 路径（默认 <evalDir>/reports/runs.json）。 */
  runsFile?: string;
  spawnFn?: SpawnFn;
  /** 注入子进程的附加 env（覆盖 process.env 同名项）：用于强制评测子进程 local 模式；主进程 env 不受影响。 */
  spawnEnv?: Record<string, string>;
  /** 杀进程组：默认 process.kill(-pid)；测试注入。 */
  killFn?: (pid: number) => void;
  /** PID 探活：默认 process.kill(pid, 0)；测试注入。 */
  probeFn?: (pid: number) => boolean;
  nowFn?: () => Date;
  /** 日志尾环形缓冲行数，默认 200。 */
  maxLogLines?: number;
};

export type RunManager = {
  start(input: { dataset: string; caseId: string | null; repeat: number }): Promise<EvalRunRecord>;
  cancel(id: string): EvalRunRecord;
  list(): EvalRunRecord[];
  get(id: string): (EvalRunRecord & { log_tail: string[] }) | null;
  reconcileOnBoot(): Promise<void>;
  shutdown(): Promise<void>;
  readonly runsFilePath: string;
};

const DATASET_SAFE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const CASE_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** 生产 spawn：sh -c 串 generate-tests + promptfoo；detached 使 kill(-pid) 杀整个进程组。env 合并注入项（导出供测试验证合并语义）。 */
export const defaultSpawn: SpawnFn = (command, args, context) =>
  spawn(command, args, { cwd: context.cwd, detached: true, env: { ...process.env, ...context.env } }) as unknown as ChildProcessLike;

/** 杀进程组：契约=收负 pid（调用方传 -record.pid），直接转给 kill——再取负会杀成单进程。 */
export const defaultKill = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 进程组已不在：对账/cancel 幂等。
  }
};

const defaultProbe = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function createRunManager(options: RunManagerOptions): RunManager {
  const evalDir = options.evalDir;
  const runsFilePath = options.runsFile ?? join(evalDir, 'reports', 'runs.json');
  const spawnFn = options.spawnFn ?? defaultSpawn;
  const killFn = options.killFn ?? defaultKill;
  const probeFn = options.probeFn ?? defaultProbe;
  const nowFn = options.nowFn ?? (() => new Date());
  const maxLogLines = options.maxLogLines ?? 200;

  const records = new Map<string, EvalRunRecord>();
  const live = new Map<string, { child: ChildProcessLike; cancelled: boolean }>();
  // 日志尾独立存放：run 结束后仍可读（failed 排障要看），随进程生命周期驻留。
  const logTails = new Map<string, string[]>();
  let persistQueue: Promise<unknown> = Promise.resolve();

  const ready = (async () => {
    try {
      const raw = JSON.parse(await readFile(runsFilePath, 'utf8')) as EvalRunRecord[];
      for (const record of raw) records.set(record.id, record);
    } catch {
      // 首次运行无文件：空表起步。
    }
  })();

  function persist(): Promise<void> {
    const snapshot = [...records.values()];
    const next: Promise<void> = persistQueue.then(async () => {
      await mkdir(join(runsFilePath, '..'), { recursive: true });
      const tmp = `${runsFilePath}.tmp-${Date.now()}`;
      await writeFile(tmp, JSON.stringify(snapshot, null, 2));
      await rename(tmp, runsFilePath);
    }).catch(() => undefined);
    persistQueue = next;
    return next;
  }

  function pushLog(id: string, chunk: Buffer): void {
    const tail = logTails.get(id) ?? [];
    tail.push(...chunk.toString('utf8').split('\n'));
    if (tail.length > maxLogLines) tail.splice(0, tail.length - maxLogLines);
    logTails.set(id, tail);
  }

  function finalize(id: string, code: number | null, errorMessage?: string): void {
    const entry = live.get(id);
    const record = records.get(id);
    if (!record || record.status !== 'running') return;
    void (async () => {
      record.ended_at = nowFn().toISOString();
      if (entry?.cancelled) {
        record.status = 'cancelled';
      } else if (errorMessage) {
        record.status = 'failed';
        record.error = errorMessage;
      } else {
        // promptfoo 以退出码 100 表示「有断言未过」——那是评测数据不是故障：
        // 报告文件已产出即算 done；只有没产出报告的非零退出才算 failed。
        let reportReady = false;
        if (record.report_path) {
          try {
            JSON.parse(await readFile(join(evalDir, record.report_path), 'utf8'));
            reportReady = true;
          } catch {
            reportReady = false;
          }
        }
        // await 窗口内 cancel/shutdown 可能已落终态（cancelled/interrupted）：终态优先，不覆盖。
        if (record.status !== 'running') {
          live.delete(id);
          return;
        }
        if (code === 0 || reportReady) {
          record.status = 'done';
        } else {
          record.status = 'failed';
          const tail = (logTails.get(id) ?? []).filter((line) => line.trim()).slice(-10).join('\n');
          record.error = `评测子进程退出码 ${code ?? 'null'}${tail ? `：${tail.slice(-500)}` : ''}`;
        }
      }
      live.delete(id);
      await persist();
    })();
  }

  return {
    runsFilePath,

    async start(input) {
      await ready;
      if (!DATASET_SAFE.test(input.dataset) || input.dataset.includes('..')) {
        throw new EvalLabConflictError(`非法数据集路径：${input.dataset}`);
      }
      if (input.caseId && !CASE_ID_SAFE.test(input.caseId)) {
        throw new EvalLabConflictError(`非法题 id：${input.caseId}`);
      }
      const busy = [...records.values()].find((record) => record.status === 'running');
      if (busy) throw new EvalLabConflictError(`已有评测在跑：${busy.id}`);

      const id = `run-${nowFn().toISOString().replaceAll(':', '-').replaceAll('.', '_')}-${Math.random().toString(36).slice(2, 8)}`;
      const reportPath = `reports/${id}.json`;
      const filter = input.caseId ? ` --filter '${input.caseId}'` : '';
      const script = [
        `npx tsx src/generate-tests.ts '${input.dataset}'${filter}`,
        `npx promptfoo eval -c promptfooconfig.yaml --repeat ${input.repeat} --no-cache --output '${reportPath}'`,
      ].join(' && ');
      const child = spawnFn('sh', ['-c', script], { cwd: evalDir, ...(options.spawnEnv ? { env: options.spawnEnv } : {}) });

      const record: EvalRunRecord = {
        id,
        status: 'running',
        dataset: input.dataset,
        case_id: input.caseId,
        repeat: input.repeat,
        started_at: nowFn().toISOString(),
        ended_at: null,
        pid: child.pid ?? null,
        report_path: reportPath,
        error: null,
      };
      records.set(id, record);
      live.set(id, { child, cancelled: false });
      child.stdout?.on('data', (chunk) => pushLog(id, chunk));
      child.stderr?.on('data', (chunk) => pushLog(id, chunk));
      child.on('exit', (code) => finalize(id, code));
      child.on('error', (error) => finalize(id, null, `spawn 失败：${error.message}`));
      await persist();
      return { ...record };
    },

    cancel(id) {
      const record = records.get(id);
      if (!record) throw new EvalLabConflictError(`run 不存在：${id}`);
      if (record.status !== 'running') throw new EvalLabConflictError(`run 不在进行中：${id}（${record.status}）`);
      const entry = live.get(id);
      if (entry) entry.cancelled = true;
      if (record.pid) killFn(-record.pid);
      record.status = 'cancelled';
      record.ended_at = nowFn().toISOString();
      live.delete(id);
      void persist();
      return { ...record };
    },

    list() {
      return [...records.values()]
        .sort((a, b) => b.started_at.localeCompare(a.started_at))
        .map((record) => ({ ...record }));
    },

    get(id) {
      const record = records.get(id);
      if (!record) return null;
      return { ...record, log_tail: [...(logTails.get(id) ?? [])] };
    },

    async reconcileOnBoot() {
      await ready;
      let dirty = false;
      for (const record of records.values()) {
        if (record.status !== 'running') continue;
        // 孤儿（kill -9 留下的子进程）补杀：防止续跑烧配额、防与新 run 并发破坏互斥。
        if (record.pid && probeFn(record.pid)) killFn(-record.pid);
        record.status = 'interrupted';
        record.ended_at = nowFn().toISOString();
        record.error = '服务重启对账：run 被中断';
        dirty = true;
      }
      if (dirty) await persist();
    },

    async shutdown() {
      for (const [id, entry] of live) {
        const record = records.get(id);
        if (!record || record.status !== 'running') continue;
        entry.cancelled = false;
        if (record.pid) killFn(-record.pid);
        record.status = 'interrupted';
        record.ended_at = nowFn().toISOString();
        record.error = '服务关闭：run 被中断';
      }
      live.clear();
      await persist();
    },
  };
}
