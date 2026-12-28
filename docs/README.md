# 文档索引

本目录只维护**当前生效**的架构、模块、快照、评测与运维说明。已下线的旧方案（Python Agent/FastAPI 栈、知识库 MCP 检索、`evidenceNote` 小作文与轮首预查暗桩、旧结构化 submit 编排、静态调用图强制回读规则、superpowers 历史计划与规格）不再保留在 `docs/` 内以免误导。历史演变可查阅 git 历史与 `experiments/` 实验报告。

| 文档 | 内容 | 适用读者 |
| --- | --- | --- |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 当前运行时架构：TS 单 loop 骨架、Capability 接口、`RoundGuard`、Ontology × AST、`diagnosis-meta` 契约、硬规则校验、双轨检查点、前端两层展示、已知边界 | 所有开发与 reviewer |
| [`ontology-modules.md`](ontology-modules.md) | Ontology × AST 工具分工、路由表与 22 个模块清单、别名匹配规则、新增/修改模块与合并校验流程 | 模块维护者、诊断策略开发者 |
| [`ontology-ast-sharing.md`](ontology-ast-sharing.md) | Ontology × AST 内部分享文章：概念与类比、三代方案与检索方式四臂（`text`/`route_only`/`ast_only`/`route_ast`）覆盖率对比、三端真实会话翻车与新方案复测故事、典型案例与工程经验 FAQ | 内部分享听众、跨团队交流、Wiki 发布 |
| [`source-snapshots.md`](source-snapshots.md) | 源码快照绑定入口、多仓合并工作区与 `target` 规则、证据身份（commit/path）与只读边界 | 工具层/快照层开发者 |
| [`evaluation.md`](evaluation.md) | 离线测试、`live-eval`、`eval/` promptfoo 评测与 eval-lab、案例归档/复核与 `knowledge_entry` 统计标签 | 评测与案例复核使用者 |
| [`operations.md`](operations.md) | 数据根 `dataRoot` 目录约定、旧 JSON→LibSQL 迁移/回滚、log-mcp 环境安全开关 | 本地运行与运维人员 |
| [`eval-online-deployment.md`](eval-online-deployment.md) | eval-lab 线上部署清单、`EVAL_SERVICE_TOKEN`、播种层与 preflight 验收 | 线上部署负责人 |
| [`decisions/0001-current-decisions.md`](decisions/0001-current-decisions.md) | 当前生效的核心架构决策记录（D1～D12）与取舍 | 设计讨论与决策溯源 |

## 维护约定

1. **改代码同步改文档**：若改动了本文档描述的行为，必须在同一个 commit 里更新对应文档；文档与代码冲突时以代码和测试为准。
2. **不写未验证的数字**：引用测试通过率、模块基准分数或模型指标时，必须写清测量时间、臂配置、样本量与数据源位置。
3. **链接必须有效**：文档之间使用相对路径链接；删除文档时同步清理 `README.md`、`spec/`、`scripts/`、`eval/`、`log-mcp/`、`version-registry/` 中的入站链接。
4. **历史计划另存**：临时实施计划不放进 `docs/`（可放实验目录或任务临时文件），避免 `docs/` 再次堆积过期方案。
