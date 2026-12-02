#!/usr/bin/env tsx
/**
 * 本地开发入口（tsx 直跑源码）：逻辑在 runtime/src/mirror-init.ts 编译后供生产镜像
 * node 直跑，两边单一逻辑源。
 *
 * 用法：npx tsx scripts/mirror-init.mjs [--mirror-dir=<path>] [--snapshot-dir=<path>] [--worktree-warm] [--concurrency=N]
 * 默认并发 floor(CPU * 0.8)；也可用环境变量 MIRROR_INIT_CONCURRENCY。
 */
import { main } from '../runtime/src/mirror-init.js';

const code = await main(process.argv.slice(2));
process.exit(code);
