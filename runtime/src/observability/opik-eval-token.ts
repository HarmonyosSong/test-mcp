/**
 * 生成 Opik 测评 SSE 用的 Bearer Token，写入 .env 的 HARMONY_AGENT_OPIK_EVAL_TOKEN。
 *
 *   npm --prefix runtime run opik-eval-token
 *   # 或：cd runtime && npx tsx src/observability/opik-eval-token.ts
 */
import { randomBytes } from 'node:crypto';

const bytes = Number(process.argv[2] ?? 32);
if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64) {
  console.error('用法: opik-eval-token [字节数 16-64，默认 32]');
  process.exitCode = 1;
} else {
  const token = randomBytes(bytes).toString('base64url');
  console.log(token);
  console.error(`# 请写入 .env：HARMONY_AGENT_OPIK_EVAL_TOKEN=${token}`);
  console.error('# 修改后需重启 API；Opik Header：Authorization: Bearer <token>');
}
