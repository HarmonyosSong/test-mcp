import type { DiagnosisStreamEvent } from '../../diagnosis/agent.js';
import { integrationInfo, integrationWarn } from '../../observability/integration-log.js';
import type { YachSendTarget } from './cli.js';
import {
  FOLLOWUP_SUBMITTED_LABEL,
  INITIAL_PROGRESS_LABEL,
  PROGRESS_IDLE_LABEL,
  progressLabelForStreamEvent,
} from './progress-map.js';

export interface YachCardApi {
  createCard(target: YachSendTarget): Promise<string>;
  pushCard(cardId: string, content: string): Promise<void>;
  closeCard(cardId: string): Promise<void>;
}

export type YachProgressCardOptions = {
  /** 无公开状态变化时的等待提示间隔；缺省 45 秒。 */
  idlePromptMs?: number;
  /** 同一张卡最多等待提示条数；缺省 2。 */
  maxIdlePrompts?: number;
  /** 整轮公开进度行上限（含首屏）；缺省 8。 */
  maxProgressLines?: number;
  /** 状态合并后推送间隔；缺省 1 秒，测试可缩短。 */
  flushMs?: number;
  /** 单次卡片平台操作等待上限；缺省 3 秒，测试可缩短。 */
  operationTimeoutMs?: number;
  roundId?: string;
  onInitialDeliveryFailed?: () => void | Promise<void>;
};

const FEEDBACK_PREFIX = '- ';

/** 进度卡首屏只有一句动态状态，不再预置固定任务清单。 */
function initialBody(): string {
  return `${FEEDBACK_PREFIX}${INITIAL_PROGRESS_LABEL}（0 秒）`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function classifyFailure(error: unknown): 'timeout' | 'failed' {
  return error instanceof Error && /timeout/i.test(error.message) ? 'timeout' : 'failed';
}

/**
 * 追加式进度卡：收到即建卡、只推送真实事件触发的动态状态；有限等待提示、
 * 失败安全留痕但不阻断最终答复；finish 幂等，结束后忽略迟到事件。
 */
export class YachProgressCard {
  private latestLabel: string | null = INITIAL_PROGRESS_LABEL;
  private finished = false;
  private changed = false;
  private readonly startedAt: number;
  private readonly task: Promise<void>;
  private wake!: () => void;
  private waiters: Array<() => void> = [];
  private pendingLines: string[] = [];
  private publicLineCount = 1;
  private idlePromptCount = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private initialFallbackCalled = false;
  private readonly idlePromptMs: number;
  private readonly maxIdlePrompts: number;
  private readonly maxProgressLines: number;
  private readonly flushMs: number;
  private readonly operationTimeoutMs: number;
  private readonly roundId: string | undefined;

  constructor(
    private readonly api: YachCardApi,
    private readonly target: YachSendTarget,
    private readonly options: YachProgressCardOptions = {},
  ) {
    this.startedAt = Date.now();
    this.idlePromptMs = options.idlePromptMs ?? 45_000;
    this.maxIdlePrompts = options.maxIdlePrompts ?? 2;
    this.maxProgressLines = options.maxProgressLines ?? 8;
    this.flushMs = options.flushMs ?? 1_000;
    this.operationTimeoutMs = options.operationTimeoutMs ?? 3_000;
    this.roundId = options.roundId;
    this.task = this.sendLoop();
  }

  onStreamEvent(event: DiagnosisStreamEvent): void {
    if (this.finished) return;
    const label = progressLabelForStreamEvent(event);
    if (label) this.update(label);
  }

  update(text: string): void {
    if (this.finished || text === this.latestLabel) return;
    this.latestLabel = text;
    this.pushProgressLine(text);
    this.changed = true;
    this.rescheduleIdleTimer();
    this.wake?.();
  }

  async finish(text: string): Promise<void> {
    if (this.finished) {
      await this.task.catch(() => undefined);
      return;
    }
    this.clearIdleTimer();
    this.pendingLines.push('', `**${text}**（耗时 ${this.elapsedSeconds()} 秒）`);
    this.latestLabel = text;
    this.finished = true;
    this.changed = true;
    this.wake?.();
    try {
      await withTimeout(this.task, 5_000, 'progress');
    } catch {
      // Card failures must not block the final answer.
    }
  }

  private pushProgressLine(text: string): void {
    if (this.publicLineCount >= this.maxProgressLines) return;
    this.publicLineCount += 1;
    this.pendingLines.push(`${FEEDBACK_PREFIX}${text}（${this.elapsedSeconds()} 秒）`);
  }

  private elapsedSeconds(): number {
    return Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000));
  }

  private rescheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.finished || this.idlePromptMs <= 0) return;
    if (this.idlePromptCount >= this.maxIdlePrompts) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.emitIdlePrompt();
    }, this.idlePromptMs);
  }

  private emitIdlePrompt(): void {
    if (this.finished || this.idlePromptCount >= this.maxIdlePrompts) return;
    if (this.publicLineCount >= this.maxProgressLines) return;
    this.idlePromptCount += 1;
    this.pushProgressLine(PROGRESS_IDLE_LABEL);
    this.changed = true;
    this.wake?.();
    if (this.idlePromptCount < this.maxIdlePrompts) this.rescheduleIdleTimer();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private notifyWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  private waitForChange(): Promise<void> {
    if (this.changed || this.finished) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.wake = () => this.notifyWaiters();
    });
  }

  private takePending(): string {
    if (this.pendingLines.length === 0) return '';
    const chunk = `\n${this.pendingLines.join('\n')}`;
    this.pendingLines = [];
    return chunk;
  }

  private logOperation(operation: 'create' | 'push' | 'close', status: 'ok' | 'timeout' | 'failed', startedAt: number): void {
    const payload = {
      ...(this.roundId ? { roundId: this.roundId } : {}),
      stage: 'progress',
      operation,
      status,
      durationMs: Date.now() - startedAt,
      ...(status === 'ok' ? {} : { errorCategory: status === 'timeout' ? 'timeout' : 'error', delivery: status === 'timeout' ? 'unknown' : 'failed' }),
    };
    if (status === 'ok') integrationInfo('yach', 'progress card operation', payload);
    else integrationWarn('yach', 'progress card operation failed', payload);
  }

  private async initialDeliveryFailed(): Promise<void> {
    if (this.initialFallbackCalled) return;
    this.initialFallbackCalled = true;
    this.clearIdleTimer();
    try {
      await this.options.onInitialDeliveryFailed?.();
    } catch {
      // 普通消息兜底失败同样不阻断最终答复。
    }
  }

  /** 创建卡片；超时后底层请求若迟到成功，仍尽力关闭，避免遗留“思考中”卡片。 */
  private createCardWithLateClose(): Promise<string> {
    const startedAt = Date.now();
    const request = Promise.resolve().then(() => this.api.createCard(this.target));
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.logOperation('create', 'timeout', startedAt);
        reject(new Error('create timeout'));
      }, this.operationTimeoutMs);
      request.then((id) => {
        if (settled) {
          void this.closeLateCard(id);
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.logOperation('create', 'ok', startedAt);
        resolve(id);
      }, (error) => {
        if (settled) {
          this.logOperation('create', classifyFailure(error), startedAt);
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.logOperation('create', classifyFailure(error), startedAt);
        reject(error);
      });
    });
  }

  private async closeLateCard(cardId: string): Promise<void> {
    const startedAt = Date.now();
    try {
      await withTimeout(this.api.closeCard(cardId), this.operationTimeoutMs, 'close');
      this.logOperation('close', 'ok', startedAt);
    } catch (error) {
      this.logOperation('close', classifyFailure(error), startedAt);
    }
  }

  private async sendLoop(): Promise<void> {
    let cardId: string | undefined;
    let initialDelivered = false;
    try {
      cardId = await this.createCardWithLateClose();

      const initialPushStarted = Date.now();
      try {
        await withTimeout(this.api.pushCard(cardId, initialBody()), this.operationTimeoutMs, 'push');
        this.logOperation('push', 'ok', initialPushStarted);
      } catch (error) {
        this.logOperation('push', classifyFailure(error), initialPushStarted);
        throw error;
      }
      initialDelivered = true;
      this.rescheduleIdleTimer();

      while (true) {
        await this.waitForChange();
        this.changed = false;
        if (!this.finished && this.flushMs > 0) await new Promise((resolve) => setTimeout(resolve, this.flushMs));
        const chunk = this.takePending();
        const done = this.finished;
        if (chunk.trim()) {
          const pushStarted = Date.now();
          try {
            await withTimeout(this.api.pushCard(cardId, chunk), this.operationTimeoutMs, 'push');
            this.logOperation('push', 'ok', pushStarted);
          } catch (error) {
            this.logOperation('push', classifyFailure(error), pushStarted);
            throw error;
          }
        }
        if (done) break;
      }
    } catch {
      if (!initialDelivered) await this.initialDeliveryFailed();
      // Swallow: final markdown reply is independent.
    } finally {
      this.clearIdleTimer();
      if (cardId) {
        const closeStarted = Date.now();
        try {
          await withTimeout(this.api.closeCard(cardId), this.operationTimeoutMs, 'close');
          this.logOperation('close', 'ok', closeStarted);
        } catch (error) {
          this.logOperation('close', classifyFailure(error), closeStarted);
        }
      }
    }
  }
}

export { FOLLOWUP_SUBMITTED_LABEL };
