/**
 * Opik 测评专用入口鉴权：Bearer 服务 Token。
 * Token 为空 = 入口关闭（.env 删掉常量并重启即可紧急止血）。
 */
import { timingSafeEqual } from 'node:crypto';

import type { MiddlewareHandler, Next } from 'hono';

import { employeeIdentity, type UserIdentity } from './identity.js';
import type { AuthVariables } from './middleware.js';

export const OPIK_EVAL_SUBJECT = 'opik-eval';

export function opikEvalIdentity(): UserIdentity {
  return employeeIdentity(OPIK_EVAL_SUBJECT, 'Opik测评', 'opik-eval-token');
}

export function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token || null;
}

/** 常量时间比较，避免通过耗时侧信道猜 Token。 */
export function safeEqualToken(expected: string, actual: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * @param configuredToken 来自 HARMONY_AGENT_OPIK_EVAL_TOKEN；空则一律 503。
 */
export function requireOpikEvalToken(configuredToken: string): MiddlewareHandler<{
  Variables: AuthVariables;
}> {
  const expected = configuredToken.trim();
  return async (context, next: Next) => {
    if (!expected) {
      return context.json({ detail: 'Opik 测评入口未启用' }, 503);
    }
    const provided = parseBearerToken(context.req.header('authorization'));
    if (!provided || !safeEqualToken(expected, provided)) {
      return context.json({ detail: 'Unauthorized' }, 401);
    }
    context.set('identity', opikEvalIdentity());
    await next();
  };
}
