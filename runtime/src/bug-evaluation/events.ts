import { EventEmitter } from 'node:events';

import type { EvalRunRecord } from './types.js';

export type EvalRunSseEvent =
  | { type: 'started'; run: EvalRunRecord }
  | { type: 'progress'; run: EvalRunRecord; detail?: string }
  | { type: 'completed'; run: EvalRunRecord }
  | { type: 'failed'; run: EvalRunRecord };

/** 进程内 run 事件总线：POST 开跑后 SSE 订阅终态。 */
export class EvalRunEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(runId: string, event: EvalRunSseEvent): void {
    this.emitter.emit(runId, event);
    this.emitter.emit('*', runId, event);
  }

  subscribe(runId: string, listener: (event: EvalRunSseEvent) => void): () => void {
    this.emitter.on(runId, listener);
    return () => {
      this.emitter.off(runId, listener);
    };
  }
}

export const evalRunEventBus = new EvalRunEventBus();
