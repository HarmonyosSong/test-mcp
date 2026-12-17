# 语法树与调用关系索引的扫描成本

2026 年 12 月 15 日 · [核心能力说明](../../docs/agent-core-capabilities.md) · [当前进度](../../docs/agent-progress-2026-12-15.md)

**在同一份 7.106 快照上，六次导航合计从 9.57 秒降至 3.41 秒。** 另一组合成工程有 12,000 个文件，同样的操作从 45.63 秒降至 10.04 秒。两组各自的前后源码指纹、覆盖统计和六次导航结果摘要完全一致。

## 时间花在哪里

每组都在一个新 Python 进程中，按顺序查询文件大纲、两跳调用链、重复调用链、搜索符号、重复大纲、再查同一调用链。四次新查询各扫描两遍，两次缓存命中各扫描一遍。真实快照优化前的 9.57 秒里有 9.48 秒用于扫描，优化后 3.41 秒里仍有 3.31 秒用于扫描。

| 本机单次对照 | 7.106 快照 | 合成工程 |
| --- | ---: | ---: |
| 允许文件数 / TS 与 ETS 文件数 | 1,781 / 1,655 | 12,000 / 12,000 |
| 每遍读取的源码字节 | 11,142,039 | 98,287,778 |
| 六次导航合计 | 9.57 → 3.41 秒 | 45.63 → 10.04 秒 |
| 其中十遍扫描合计 | 9.48 → 3.31 秒 | 45.49 → 9.91 秒 |
| 首次两跳追踪 | 1.90 → 0.60 秒 | 9.23 → 2.07 秒 |
| 第一次缓存命中 | 900 → 272 毫秒 | 4,324 → 960 毫秒 |
| Python 进程峰值 RSS | 113.6 → 102.6 MiB | 311.4 → 205.5 MiB |
| 原始记录 | [改动前](scan-real-before-2026-12-15.json) · [改动后](scan-real-after-2026-12-15.json) | [改动前](scan-large-before-2026-12-15.json) · [改动后](scan-large-after-2026-12-15.json) |

测量环境为 macOS、Python 3.12.14、内置索引和可选 ArkTS 语法。合成工程由两个有调用关系的文件和大量填充文件组成，用来观察遍历、哈希和内存成本。两次运行受系统负载和文件缓存影响。表中时间未计入启动 MCP、生成合成工程、模型推理和正式回读。峰值 RSS 包括 Python 解释器与依赖。报告中的 retained_bytes_per_scan 只统计扫描返回的源码字节，零表示返回时没有留存副本。

## 改了什么

- [扫描实现](../../mcp_server/src/harmony_repo_mcp/code_index.py)在支持的平台通过已打开的父目录读取文件，避免重复解析整条路径。只读允许的普通文件，跳过软链接、依赖、产物和索引缓存。其他平台保留路径校验。
- 指纹仍按原顺序包含相对路径和源码内容 SHA-256。命中缓存前以及新查询完成后仍做全量校验。两种校验都逐文件释放内容。新查询在解析阶段仍需一份源码集合。外部 CBM 对派生副本逐个文件比对。
- 单文件默认上限 512,000 字节，索引范围最多 50,000 个文件、合计 256,000,000 字节。只计算指纹时同样受限。扫描失败或任务取消时不会发布新的追踪缓存。
- [新增测试](../../mcp_server/tests/test_index_snapshot.py)覆盖遍历顺序、平台回退、空文件、软链接、非普通文件、预算、取消和读取失败。等长改写并恢复修改时间后，缓存命中仍会拒绝旧结果。MCP 全量 402 项通过。

## 实际回读和会话退出

重新运行[三组跨对象追踪](receiver-chains-2026-12-15.json)和[七个静态调用位置](static-calls-2026-12-15.json)，回读报告与优化前一致。另一份工程的[32 个预选位置](receiver-chains-regression-2026-12-15.json)也全部通过，只有耗时字段不同。

[本地跨进程验证](builtin-sessions-2026-12-15.json)直接使用 Runtime 的 CapabilityMcp 创建三个独立的 Repository MCP 会话。每轮从 AbstractBasePlayer.getDuration 开始，重复两跳查询并比较完整结果，随后用 Runtime 生成六个窗口，通过 read_project_file 核对 XesPlayer 第 116 行和页面第 90 行的调用表达式。

三次会话的快照标识相同。工具发现耗时 1.32 至 1.87 秒。每轮在发现工具后、首次追踪后、完成回读后各采样一次，均观察到两个新子孙进程。断开耗时 68 至 89 毫秒，首次检测时均已退出。采样只记录进程数量和 RSS，可能遗漏短暂进程。尚未覆盖部署环境、并发会话及异常退出。源码命中仅证明这些预选位置可以找到，不能推断全仓召回率或模型诊断准确率。

## 默认导入支持加入后的复验

上表保留扫描优化时的历史对照。随后支持了默认导出类，追踪结果的 `scope` 说明也随之更新。对这两个固定查询样本，逐一将这段说明换回原文后，两组六次结果的摘要均与原记录一致。实测保留新说明时，只有每组的三次追踪摘要变化。文件大纲、符号、快照和覆盖统计未变。

该轮改用包含新说明的[真实快照基线](scan-real-defaults-2026-12-15.json)与[合成工程基线](scan-large-defaults-2026-12-15.json)，仍严格检查完整输出摘要。两组本机单次导航合计分别为 3.20 秒和 9.95 秒，测量波动不用于推断新增功能的加速效果。

## 加入本地包清单后的复验

[跨包调用追踪](../runtime_audit/REPORT-PACKAGE-ROUTES-2026-12-15.md)需要核对根映射和模块入口。内置索引在原有 1,781 个源码文件之外纳入 27 个 `oh-package.json5`，单遍读取内容从 11,142,039 增至 11,155,760 字节。TS 和 ETS 文件仍有 1,655 个。只统计源码时指纹与前一轮一致。完整快照指纹、覆盖统计和工具返回的范围说明都已改变，真实快照因此使用[含清单的新基线](scan-real-packages-2026-12-15.json)。

新基线六次导航合计 2.98 秒，独立复验为 2.94 秒。无清单的 12,000 文件合成工程继续使用默认导入轮的基线，复验为 9.39 秒。两组均逐项核对快照、覆盖统计、操作和结果摘要。时间来自本机单次测量，不能据此判断解析清单的净耗时。

## 本地复现

按 [MCP 说明](../../mcp_server/README.md#optional-arkts-navigation)安装语法扩展，并准备 Runtime 依赖。从仓库根目录运行，ROOT 应指向同一份 7.106 快照的绝对路径。基线校验保留相对路径和调用结果，只归一化由本机工作区路径生成的项目标识。输出使用新目录。

```sh
OUT=$(mktemp -d)
uv run --project mcp_server python scripts/profile_builtin_index.py --root "$ROOT" \
  --baseline experiments/code_index/scan-real-packages-2026-12-15.json --output "$OUT/real.json"
uv run --project mcp_server python scripts/profile_builtin_index.py --synthetic-files 12000 \
  --baseline experiments/code_index/scan-large-defaults-2026-12-15.json --output "$OUT/large.json"
(cd runtime && node --import tsx scripts/verify-builtin-session.mjs "$ROOT" "$OUT/sessions.json")
uv run --project mcp_server pytest -q mcp_server/tests
```

另见[调用点回读复现命令](../runtime_audit/REPORT-RECEIVER-CHAINS-2026-12-15.md#复现)。这些本地扫描与会话检查无需调用模型。
