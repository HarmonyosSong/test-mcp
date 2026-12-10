import { timingSafeEqual } from 'node:crypto';

import type { Context, MiddlewareHandler, Next } from 'hono';
import { getCookie } from 'hono/cookie';

import type { UserIdentity } from './identity.js';
import type { LocalIdentityProvider } from './local.js';
import { AuthHttpError } from './paths.js';
import type { ResolveIdentityInput } from './resolve.js';
import type { SSOIdentityProvider } from './sso.js';

export type IdentityProvider = SSOIdentityProvider | LocalIdentityProvider;

export type AuthVariables = {
  identity: UserIdentity;
  identityProvider: IdentityProvider;
};

export function authErrorResponse(error: unknown, context: Context) {
  if (error instanceof AuthHttpError) {
    return context.json({ detail: error.message }, error.status as 400 | 401 | 403 | 502 | 503);
  }
  throw error;
}

function requestHostname(context: Context): string | undefined {
  try {
    return new URL(context.req.url).hostname;
  } catch {
    const host = context.req.header('host');
    if (!host) return undefined;
    return host.replace(/:\d+$/, '');
  }
}

function clientHost(context: Context): string | undefined {
  const raw = context.req.raw as { socket?: { remoteAddress?: string } } | undefined;
  const address = raw?.socket?.remoteAddress;
  return address || undefined;
}

export function resolveIdentityInput(
  context: Context,
  provider: IdentityProvider,
): ResolveIdentityInput {
  return {
    method: context.req.method,
    origin: context.req.header('origin'),
    csrfHeader: context.req.header('x-csrf-token'),
    sessionToken: getCookie(context, provider.cookieName),
    clientHost: clientHost(context),
    requestHostname: requestHostname(context),
  };
}

/** 服务令牌通道：仅对 pathPrefix 下的 API 生效，与 SSO/local 网页流程并存。 */
export interface ServiceAuthOptions {
  pathPrefix: string;
  token: string;
}

/** 恒时比较（参考 sso.ts safeEqual）：长度不同直接拒绝，内容比较用 timingSafeEqual。 */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 前缀按段边界匹配，兼容 appPrefix 挂载变体（如 /xesapp-agent/api/eval-lab/...）：
 * 与既有 health/session 的 endsWith 判定同风格；/api/eval-lab-evil 这类相邻段不命中。
 */
function matchesServicePrefix(path: string, prefix: string): boolean {
  return path.endsWith(prefix) || path.includes(`${prefix}/`);
}

/** 从 Authorization 头解析 Bearer token；scheme 大小写不敏感（RFC 7235）。 */
function bearerToken(context: Context): string | undefined {
  const header = context.req.header('authorization');
  if (!header) return undefined;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : undefined;
}

const SERVICE_IDENTITY: UserIdentity = {
  subject: 'eval-service',
  displayName: '评测服务令牌',
  issuer: 'service-token',
};

export function requireIdentity(
  provider: IdentityProvider,
  serviceAuth?: ServiceAuthOptions,
): MiddlewareHandler<{
  Variables: AuthVariables;
}> {
  return async (context, next: Next) => {
    const path = context.req.path;
    // Health is public. /api/session authenticates inside its own handler.
    // Paths may include the app prefix depending on mount style.
    if (
      path === '/api/health' ||
      path.endsWith('/api/health') ||
      path === '/api/session' ||
      path.endsWith('/api/session')
      // Opik 测评固定 SSE：跳过 SSO，由 requireOpikEvalToken 单独验签。
      || path.includes('/api/opik/')
    ) {
      await next();
      return;
    }
    // 服务令牌短路：仅限 eval-lab 前缀 + 恒时比较通过；token 未配置 = 功能关闭。
    // 不匹配时不直接 401，回落原 SSO/local 流程，保持网页可用。
    if (serviceAuth?.token && matchesServicePrefix(path, serviceAuth.pathPrefix)) {
      const presented = bearerToken(context);
      if (presented !== undefined && safeEqual(presented, serviceAuth.token)) {
        // 每请求拷贝，避免下游 mutate 污染共享常量。
        context.set('identity', { ...SERVICE_IDENTITY });
        context.set('identityProvider', provider);
        await next();
        return;
      }
    }
    try {
      const identity = provider.resolve(resolveIdentityInput(context, provider));
      context.set('identity', identity);
      context.set('identityProvider', provider);
      await next();
    } catch (error) {
      return authErrorResponse(error, context);
    }
  };
}
