# scripts

## mirror-init.mjs — Docker 部署初始化（git mirror 预热）

部署时执行一次，把 contracts 静态可枚举的全部仓库 clone 为本地 mirror（`git clone --mirror`），
供运行时 `prepareRepository` 的 mirror 优先链路使用：

```bash
# 缺省读 .env 的 HARMONY_AGENT_MIRROR_DIR，再缺省 .data/mirrors
# 默认并发 = floor(CPU核数 * 0.8)，可用 --concurrency=N 或 MIRROR_INIT_CONCURRENCY 覆盖
npx tsx scripts/mirror-init.mjs

# 显式指定 mirror 目录 + registry 已登记版本快照预热
npx tsx scripts/mirror-init.mjs --mirror-dir=/data/mirrors --worktree-warm --concurrency=8
```

- **幂等增量**：mirror 已存在时只走 `fetch --all --prune`，重复执行无 clone，可放进部署镜像的
  启动钩子或定时任务（crontab）每日增量。
- **仓库集合来源**：`android-components.yaml` 的 repo_map、`h5-apps.yaml` 的 repository_id、
  `version-registry/*.yaml` 所有 builds 的 repos。app-packages.yaml 是包名不是仓库、
  iOS namespace+pod 组合运行时才可知，两者不产生仓 id（长尾仓由运行时 mirror 物化补齐）。
- **凭证**：从 `.env` 读取 `HARMONY_AGENT_GITLAB_TOKEN`（或环境变量注入），clone URL 凭证
  只进 git 进程参数，错误文案一律脱敏为 repositoryId。
- **失败口径**：单仓失败不阻塞整体，汇总行输出成功/失败/预热数与磁盘占用，退出码随失败数非零。
