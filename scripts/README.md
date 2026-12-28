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

## generate_route_table_107.py — 107 多端组件/页面路由表生成

从本地 Harmony / Android / iOS 107 源码和 tag，以及 `route-tables/modules/*.yaml` 的模块能力 ontology，生成 `route-tables/current.yaml`：

```bash
python3 scripts/generate_route_table_107.py
# 可选：导出中间 JSON
python3 scripts/generate_route_table_107.py --json-output /tmp/route-table-107.json
# 建议先输出到 /tmp 校验再覆盖 current.yaml
python3 scripts/generate_route_table_107.py --output /tmp/route-with-modules.yaml
```

- **modules 合并**：扫描 `route-tables/modules/*.yaml`（排除 `README.md`，schema 见 `route-tables/modules/README.md`），按 `id` 排序写入顶层 `modules`，保留模块全部字段并补 `source_file`；“模块 id 重复、缺 `id/name/aliases/platforms`、YAML 解析失败”直接报错退出。
- **引用校验**：`platforms.<platform>.components` 与 `pages[]` 对照本次生成的组件/页面核对；找不到的保留在模块 `unresolved_components` / `unresolved_pages` 并打印 `warning:` 到 stderr，不静默丢弃；被引用组件回填 `module_ids`。
- **统计输出**：结束打印 `apps/components/pages/ios/android_routed/modules/unresolved_components/unresolved_pages`；`coverage.modules` 记录模块来源与 unresolved 数。
- **YAML 解析**：读取模块 YAML 优先 PyYAML，缺失或失败时回退 Ruby `YAML.safe_load` 转 JSON；输出 YAML 同样优先 PyYAML，缺失时回退 Ruby `YAML.dump`。

说明、模块 ontology、覆盖范围和已知缺口见 [`docs/ontology-modules.md`](../docs/ontology-modules.md)。
