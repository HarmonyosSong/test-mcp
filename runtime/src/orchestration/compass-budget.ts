/** 一个 runtime 的后台任务共享容量。主轮/SSE 结束不释放，回执收尾后释放。 */
export class FollowupCapacity {
  private active = 0;

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 0) throw new Error('后台协查并发上限应为非负整数');
  }

  get inUse(): number { return this.active; }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.limit) return null;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}

/** 同步和异步协查共享本轮次数限制。调用方在首次 await 前扣减。 */
export class CompassBudget {
  private used = 0;
  constructor(readonly limit: number) {}

  take(): boolean {
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
}
