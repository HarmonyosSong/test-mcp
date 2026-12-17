# 诊断案例复核与评估

> 本文只描述当前 Mastra TypeScript Runtime 的案例和评估入口。历史 Python 评估数字不再作为发布或质量依据。

## 1. 案例归档

终态消息会 best-effort 写入 `.data/knowledge-cases/`，诊断 outcome 追加到 `.data/knowledge-queries.jsonl`。归档失败不改变对话终态。案例可能包含用户输入、日志摘录和源码观测，应按内部诊断数据管理，不直接公开或提交。

在仓库根目录执行：

```bash
make knowledge-cases
npm --prefix runtime run cases -- capture --conversation CONV_ID --message MSG_ID
npm --prefix runtime run cases -- review CASE \
  --outcome confirmed \
  --root-cause '已核实的根因和理由' \
  --reviewer '复核人' \
  --evidence-id EV_ID \
  --diagnosis incorrect
npm --prefix runtime run cases -- quality
npm --prefix runtime run cases -- draft CASE --name canonical-entry-id --domain learning
```

- `confirmed` 必须关联报告中实际存在的源码/日志证据。
- 无法确认使用 `uncertain`，推翻候选使用 `rejected`；两者不能提炼为正向知识。
- 报告 verdict 是模型诊断状态，不等于人工复核结论。
- 优先复用 `CASE.proposal.similar_entries` 中的规范条目，新条目不得直接复制工单原文。
- 生成事实草稿时，案例缺少明确平台就保留 `applies_to` 待核实提示，不默认填 Harmony。入库前按知识库 schema 确认适用范围。

Web 端可以在回答下方打开「复核根因」，将实际根因和原回答正确性分开记录。确认根因必须关联已校验的源码或日志证据。协查回执不能单独作为确认依据。

编辑案例同名 Markdown 草稿后：

```bash
npm --prefix runtime run cases -- apply CASE
make knowledge-validate

# 已通过正常评审直接补充条目时，只登记案例与知识的关联
npm --prefix runtime run cases -- link CASE --name canonical-entry-id
```

`apply` 会校验整个知识库、拒绝悬空引用/重复 ID/过期编辑，再原子写入规范位置。它不会自动把案例提升为 `official`/`code`，也不会伪造人工验证日期。知识维护规则见 [../knowledge/AGENTS.md](../knowledge/AGENTS.md) 和 [../knowledge/_schema.md](../knowledge/_schema.md)。

### 1.1 从人工确认案例生成回归题

评测实验室的「查看复核统计」和 cases quality 按回答分别统计已定位、可能定位、人工复核覆盖率、人工判定错误率和每次正确判断的 token 消耗。错误回答的 token 也计入消耗。

统计面板同时列出最多 100 条尚未完成独立判断、但本轮有可核对观测的归档回答。队列仅显示判定、日期和证据数量，不带原问、日志或根因，可从按钮跳到原会话复核。回答须确认根因、选择本轮可核对的证据，并明确标记原回答正确或错误，才退出队列并纳入对错率。证据不足的旧归档不会进入队列。复核表单仍会按会话当前内容逐字段核对归档，防止把陈旧答案标为有效。

在评测实验室点「生成复核草稿」，或调用 `POST /api/eval-lab/reviewed-drafts`。每次扫描本机案例目录顶层的 JSON，返回新增、已有、未确认和无效记录数。仅导入已完成且有复核人、复核时间、确认根因及当轮源码或日志证据的回答。符号链接、超过 32 MiB 的归档、缺少可核对的回答标识、空题干或超过 20,000 字符的题干计入无效记录。

- 草稿存入 `reviewed.yaml`，题号和逐轮 badcase 共用。再次生成会跳过同题号及已记录同轮来源的题目，保留人工编辑。多端调查或缺少平台、版本时留空预期范围。
- 草稿包含去掉群聊包装的完整原问、会话及回答标识、复核时间和摘要指纹。原问仍可能含敏感信息。本地默认文件 `eval/datasets/reviewed.yaml` 已加入 Git 忽略清单。线上同步会跳过 reviewed.yaml，避免覆写本地待审题。
- 点击「打开复核」后才单独读取复核结论。原报告、日志摘录和复核人不会自动抄进答案。先检查题干和结论并脱敏，再点「采用复核根因」或自行填写。保留「（待人工补）」前缀可暂存，期间不参评。
- 打开和提交时重新核对复核状态。若结论、关联证据或适用范围已变化，旧建议失效，重新打开后可独立核实并手填。已确认保存的正式题去掉草稿来源，后续修改归档不会自动更新或删除正式题。页面会尝试按该轮捕获日志供回放，已有回放文件保持原样。

生成知识草稿时也会保存复核指纹。复核结果变化后，先将旧 Markdown 移出原路径留存，再重新生成并合并人工编辑。已入库事实仍走独立的知识维护流程。

## 2. 固定集真实模型评估

```bash
make live-eval
```

评估使用当前配置的模型、Mastra `DiagnosisAgent` 和 request-scoped MCP 工具，逐轮原子写入 `.data/evals/latest.json`。模型未配置、轮次失败或声明断言不通过时命令返回非零；真实调用可能产生费用。

可用 `--input` 汇总或复核已有产物，用 `--baseline` 比较相同模型、数据集摘要和有序轮次。失败轮次仍计入分母，不能靠提前失败获得“成本下降”。

### 2.1 指标边界

- `correct_location`：固定源码夹具的文件定位断言。
- `expected_verdict_pass`：固定场景的结构化 verdict 断言。
- `appropriate_clarification`：固定区分问题关键词断言。
- `unsupported_conclusion`：必须人工审阅完整文本、报告和实际观测后填写；报告校验通过不能自动推出该值为 false。
- `model_requests`、token、耗时和工具计数只使用 Runtime 实际提供的数据；未知保持未知，不填零。
- 默认模型压缩对话历史所发出的请求计入 `model_requests`，其中 `summary_requests` 包含摘要重试，`summaries` 仅统计成功生成的检查点。摘要用量并入本轮 token 总量，上下文窗口仍取最后一个回答步骤的快照。
- 成本比较要求模型、数据集和轮次一致；单次随机样本不代表稳定质量或成本提升。

旧归档若记录了摘要检查点但没有摘要请求数，不计入 token 成本统计。评估产物可能包含案例输入与输出，应保持本地、限制权限，不发布到外部分享材料。

## 3. 常规验证

```bash
make test-runtime
make test-mcp
make knowledge-validate
make lint
make build
```

涉及知识加载、检索或 MCP 时，还需运行：

```bash
uv run --project mcp_server pytest -q \
  mcp_server/tests/test_knowledge_base.py \
  mcp_server/tests/test_query_log.py
```

真实 LogCenter、Compass 或供应商联调必须单独记录环境、覆盖范围和未验证项；离线 mock 通过不等于生产权限、字段和诊断质量验收。
