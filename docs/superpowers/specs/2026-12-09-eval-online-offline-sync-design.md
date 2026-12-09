# 评测线上线下一体化设计 v2（单副本 + GET/PUT + 服务令牌）

> 状态：待批准（v1 双向 git 同步方案已废弃，按用户「数据放接口里，存 PUT 取 GET」简化）
> 日期：2026-12-09
> 提出：宋一博；需求：题库互通、两端可评测、本地可评测线上 badcase（人工+自动），评测管线与现在完全一致

## 1. 意图

题库与评测数据只存一份（线上生产容器持久卷），两端通过**现成的 eval-lab HTTP API** GET/PUT。本地拉镜像跑 CLI 评测、改题直接 PUT 线上；线上网页编辑即改唯一副本。git 降级为本地审计导出，不再是事实源。没有双向同步、没有 pending 队列、没有冲突合并。

## 2. 目标 / 非目标 / 反目标

**目标**
- 单副本题库：线上卷上 YAML，eval-lab API 为唯一访问边界；两端 GET/PUT
- 本地 CLI 评测照旧跑文件（GET 拉的镜像）；改题 PUT 直达线上
- 线上可触发评测（现有 run 机制），报告落卷
- eval-mcp：本地 agent 经 MCP 操作线上题库/badcase/run/报告（薄包 API + 服务令牌）
- badcase 双模式闭环：人工挑题 + agent 自动建草稿（管线不变）
- git 审计：本地定期把 GET 到的题库 commit 留痕

**非目标**
- 不改判定/指标/采样口径；不做多生产实例同步；不做跨环境报告合并排行榜

**反目标**
- 容器放 git 写凭证（用户否决，本方案已不需要）
- 两份题库各自演化再合并（v1 的 pending/冲突机制整套删除）
- 自动闭环绕过 gold 人工确认

## 3. 约束与已确认事实

- **生产入口无网络隔离**（用户 2026-12-09 问运维确认）：开发机可直达生产 API；应用层 SSO 仍在 → 新增服务令牌通道
- **线上具备 mirror/反编译等诊断能力**（用户确认）：P2 验收按**线上/本地分数可比**口径，preflight 验证能力在位
- 模型网关配额与生产流量共用（用户接受）；单 run 互斥沿用
- 数据根挂卷（spec/data-root-persistence.md）；Dockerfile 用户侧维护
- 全中文文案；令牌按 .env 管理不进 git

## 4. 路线演进

| 版本 | 形态 | 结论 |
| --- | --- | --- |
| v1 | git 审计源 + 线上副本/pending + MCP 回流 + 冲突三态 | 废弃：用户提出单副本 GET/PUT 更简；无隔离确认后直连成立 |
| **v2** | **线上单副本 + 现成 API + 服务令牌 + 本地镜像/审计** | **选定** |
| — | 中心 DB 取代 YAML | 否：卷上 YAML 即存储，API 即边界，存储零迁移 |

## 5. 架构

```
生产容器（唯一副本）：持久卷 eval/datasets/*.yaml
    eval-lab API（现成）：GET/POST/PUT/DELETE cases、runs、badcases
    线上网页 ──SSO──▶ API          线上评测 ──直接读卷──▶ promptfoo 子进程
         ▲
         │ HTTPS + EVAL_SERVICE_TOKEN（bearer，无网络隔离已确认）
本地 eval-mcp（stdio MCP，薄包 API）
    本地 agent：GET 镜像 → 本地 YAML → CLI 评测 / git 审计 commit
                PUT 改题 → 线上唯一副本即时生效
                badcase GET → 本地导入建题（现有管线）
```

## 6. 组件设计

### 6.1 存储与并发
- `evalDir`/`datasetsDir` 配置指向数据根卷；首次启动从镜像内置题库播种；报告/runs.json 同卷
- CRUD 沿用 dataset-store（串行队列+原子替换+跨文件 id 查重）
- **乐观锁**：PUT/DELETE 可带 `base_hash`（GET 时返回的内容哈希）；不匹配 → 409「已被他人修改，请重取再改」。网页与 MCP 都走此约定，防两端互相覆盖（单副本 last-write-wins 的唯一护栏）

### 6.2 鉴权：eval-lab 服务令牌
- `/api/eval-lab/*` 新增 bearer：`EVAL_SERVICE_TOKEN` env，未配置=关闭（现状不变）；恒时比较；与 SSO 会话任一通过即放行
- 权限=题目 CRUD + run 触发/取消 + 报告读 + badcase 读；令牌只发 eval-mcp 使用方

### 6.3 eval-mcp（本地 stdio MCP server，Node/TS）
- 配置：线上 base URL + 令牌；工具薄包现有 API：
  `cases_list / cases_get / cases_upsert / cases_delete`（带 base_hash）、
  `badcases_list / badcase_fetch`（会话+AI trace，badcase_fetch 需新增端点：现有 /badcases 只返回元数据）、
  `run_start / run_status / run_cancel / report_get`、
  `sync_pull`（全量 GET → 写本地 YAML 镜像，供 CLI 评测）
- git 审计 commit 由本地 agent 用本地权限做（MCP 不碰 git）
- 本地评测线上 badcase：badcase_fetch → 本地导入（现有 badcase 导入同管线：草稿护栏/gold 人工确认）→ make agent-eval

### 6.4 线上可评测
- 镜像追加（Dockerfile 用户侧清单随 P2 交付）：eval/ 源码 + eval/node_modules + 题库播种层
- **评测子进程 spawn env 强制 `HARMONY_AGENT_RUN_MODE=local`**（进程内 loopback 驱动、不对外监听，无暴露面；生产主进程仍 server）
- **快照 GC 保护**：复用 lastUsed 保护窗口，harness 每遍开始刷新所用快照使用标记；单遍超窗加心跳（防长 run 误清）
- preflight 生产口径：mirror/反编译能力在位验证（分数可比基线）、log-mcp URL、知识 MCP、judge 网关
- 配额共用已拍板；单 run 互斥/取消杀进程组/孤儿对账沿用

### 6.5 badcase 自动闭环
- 人工：MCP/网页列清单 → 挑题 → 导入（现状）
- 自动：本地定时任务调 badcases_list 对比水位 → 新 badcase 建**草稿题**（占位不参评）→ 通知人工补 gold → 补齐自动参评
- 自动化只到草稿，gold 人工确认契约不破

## 7. 分期与验收

- **P1 单副本通道**：卷化 + 服务令牌 + 乐观锁。验收：本地带令牌 GET/PUT 线上题即时生效；无令牌 401；base_hash 过期 409
- **P2 线上评测**：镜像清单 + RUN_MODE/GC/preflight。验收：线上单题 ×10 跑通、报告落卷重启不丢；与本地同题分数可比（能力在位）
- **P3 eval-mcp + 闭环**：工具集 + sync_pull + 自动草稿。验收：本地 agent 一条链路「列线上 badcase → 导入 → 评测 → 查报告」；审计 commit 留痕

## 8. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 单副本=线上卷是唯一真相 | 卷持久化契约 + 本地 git 审计导出兜底；播种层保证重建可恢复 |
| 两端并发覆盖 | base_hash 乐观锁 409 |
| 令牌泄露 | 未配置即关闭；限 eval-lab 路由；轮换=改 env 重启 |
| 评测抢配额/误清快照 | 单 run 互斥；RUN_MODE 隔离；GC lastUsed 保护 |
| 线上能力缺失致分数漂移 | preflight 能力验证，缺项显式报告不静默 |

## 9. 已定 / 我的拍板 / 部署确认项

**用户已定**：单副本 GET/PUT；容器不 push；无网络隔离（已问运维）；线上有诊断能力（分数可比）；配额共用接受；badcase 人工+自动、管线一致；线上可编辑。

**我的拍板**：乐观锁 base_hash；令牌限 eval-lab 路由；评测子进程 RUN_MODE=local；GC 复用 lastUsed+刷新；eval-mcp 本地 stdio、git 归 agent；自动闭环只建草稿；badcase_fetch 新增端点（薄提取复用 badcases.ts）。

**部署确认项（P2 前）**：镜像是否含 mcp_server 运行环境（uv/Python）；数据根卷容量；生产实际域名/证书（eval-mcp 配置用）。

## 10. 实施裁决（builder 复核 v2 后，2026-12-09）

- Ruling: GC 保护通道选「run 期间推迟」——lastUsed 由生产会话反推、评测会话不可见且无标记可刷；主进程定时 GC 前查 runManager 有 running run 即跳过本轮（log 记录）。代价：长 run 期间配额压力，接受 — 若错：run 中快照仍可能被清（需回退标记文件方案）
- Ruling: 卷化布局选「镜像内软链」——eval/datasets 与 eval/reports 软链到数据根卷（评测管线路径锚定代码位置，配置覆盖会分裂单副本）；runtime 启动空目录播种（播种层随镜像）；Dockerfile 用户侧清单加软链+播种 — 若错：无（代码零改，布局可验证）
- Ruling: 孤儿对账加 PID 身份守卫——spawn 时记录子进程 /proc/<pid>/stat starttime，reconcile 探活且 starttime 一致才 kill(-pid)，不一致记 interrupted；容器 PID 重编号/复用天然免疫；开发机（无 /proc）保持现行为 — 若错：无（比 boot_id 更精确）
- builder 自行拍板项（记录备查）：bearer 挂 requireIdentity 短路；base_hash=原始文件字节哈希；badcase_fetch 复用 /conversations/:id/ai-traces；播种仅空目录触发
