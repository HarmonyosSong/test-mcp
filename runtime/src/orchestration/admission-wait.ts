import type { RunAdmission, RunAdmissionGrant } from './admission.js';

export type AdmissionWaitOutcome =
  | { status: 'acquired'; grant: RunAdmissionGrant }
  | { status: 'timeout' }
  | { status: 'aborted' };

/**
 * 知音楼渠道的准入等待循环：acquire 失败后被唤醒重试，超时跨多次唤醒累计。
 * 丢失唤醒防护（注册-复查协议）：先 registerWaiter 再复查 acquire——注册前发生的
 * release 由复查兜底，注册后发生的必然唤醒 waiter，窗口关闭（终审 Important 1）。
 * 复查成功时 cancel 掉多余 waiter、唤醒提前获胜时清掉兜底定时器，不留资源泄漏。
 * signal 提前创建并传入：等待期间 /stop 能真正取消等待（关闭「回复已停止但诊断
 * 照样开跑」的窗口）。
 */
export async function waitForAdmissionGrant(
  admission: RunAdmission,
  options: { conversationId: string; runId?: string; signal?: AbortSignal; timeoutMs: number; onWait?: () => void },
): Promise<AdmissionWaitOutcome> {
  const deadline = Date.now() + options.timeoutMs;
  let notifiedWait = false;
  for (;;) {
    if (options.signal?.aborted) return { status: 'aborted' };
    const result = await admission.acquire({
      conversationId: options.conversationId,
      runId: options.runId,
    });
    if (result.ok) return { status: 'acquired', grant: result.grant };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: 'timeout' };
    // 先注册等待者，再复查 acquire：复查命中的 release 发生在注册前（容量已释放），
    // 复查落空的后续 release 必然唤醒已注册的 waiter——两个方向都不丢通知。
    if (!notifiedWait) {
      notifiedWait = true;
      options.onWait?.();
    }
    const waiter = admission.registerWaiter(options.signal);
    const retry = await admission.acquire({
      conversationId: options.conversationId,
      runId: options.runId,
    });
    if (retry.ok) {
      waiter.cancel();
      return { status: 'acquired', grant: retry.grant };
    }
    // 兜底定时器与唤醒竞争；唤醒提前获胜时清掉定时器，反之 waiter 由 release/abort
    // 或下一轮 cancel 自清。
    const timer = new Promise<void>((resolve) => {
      const handle = setTimeout(resolve, remaining);
      waiter.wake.then(() => clearTimeout(handle));
    });
    await Promise.race([waiter.wake, timer]);
  }
}
