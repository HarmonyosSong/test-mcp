# 独立评测系统

## Web 入口：评测实验室（/xesapp-agent/eval-lab）

诊断助手 Web 侧边栏「评测实验室」：评测集题目增删改查（写回 `eval/datasets/*.yaml`）、触发评测（全目录/单文件/单题，repeat 默认 10）、看结果（run 历史 + 成功率/幻觉率/判定分布/每遍明细）。2026-12-09 起题库为**线上单副本**（生产持久卷 YAML 是唯一事实源），git 降级为本地审计导出，见下「线上线下一体化」节。

- run 由 runtime spawn 子进程跑本文档的 CLI 管线，单 run 互斥；取消 = 杀进程组；服务重启对账 PID 补杀孤儿（记 interrupted）。
- run 记录与报告：`eval/reports/runs.json` + `eval/reports/<runId>.json`（Web 触发的 run 按 runId 落盘不覆盖；CLI `make agent-eval` 仍写 latest.json）。
- API：`/api/eval-lab/datasets*`（题目 CRUD）、`/api/eval-lab/runs*`（触发/查询/取消）、`/api/eval-lab/badcases`（归档「失败/模糊」会话清单）。
- **badcase 导入**（2026-12-04）：评测集区块「导入 badcase」列出归档反馈为失败/模糊的会话（知音楼拼装文本自动提取【当前提问】），点导入预填编辑表单（题 id 自动建议 `badcase-<日期>-<会话短码>`、gold.root_cause 占位待补、trace 自动从该会话 AI 调试记录提取）；确认保存即写回题库。
- **会话内「存为评测题」**（2026-12-08）：会话终稿消息旁按钮（五类判定终稿可见，含信息查询；独立于归档条），就地弹层预填 question=用户原话（不截断）/root_cause=终稿全文/verdict/scope=会话绑定/trace=AI 调试记录自动提取，目标文件可选（默认 seed.yaml），人工确认保存即写回题库并立即参评。跨文件重复 id 由 `upsertCase` 拦截（409 指明冲突文件，防炸全量评测）。

## 线上线下一体化（2026-12-09，单副本 + 服务令牌 + eval-mcp）

部署清单、本地 eval-mcp 配置与分期验收见 [`docs/eval-online-deployment.md`](../docs/eval-online-deployment.md)。要点：

- **单副本**：题库只存生产持久卷 `eval/datasets/*.yaml`（镜像内软链到数据根卷）；eval-lab API 是唯一访问边界。本地 `sync_pull` 拉的是 yaml 重序列化**语义镜像**（只含参评题，草稿/过期题不写盘），供本 CLI 管线评测；改题 PUT 直达线上即时生效。
- **服务令牌**：`/api/eval-lab/*` 支持 `Authorization: Bearer <EVAL_SERVICE_TOKEN>`（env 未配置 = 关闭），与 SSO 会话任一通过即放行；令牌只发本地 eval-mcp 使用方。
- **乐观锁**：`GET /datasets/<file>/cases` 响应带 `ETag`；`PUT/DELETE .../cases/<id>` 带 `If-Match` 时做 CAS，不匹配 409「题目已被他人修改，请重取再改」——防网页与 MCP 两端互相覆盖。
- **审计导出流程**：本地 agent 定期 `sync_pull` → 对镜像目录 git commit 留痕（MCP 不碰 git，容器不放 git 写凭证）。
- **线上可评测**：run 子进程自动强制 `HARMONY_AGENT_RUN_MODE=local`（loopback 免登，无暴露面）；`EVAL_PRODUCTION_PREFLIGHT=1` 追加生产能力检查（镜像非空、jadx 在位）；run 期间推迟快照 GC，孤儿对账带 PID starttime 身份守卫。
- **badcase 闭环**：人工挑题导入（现有管线）+ `badcase_auto_draft` 自动建占位草稿（「（待人工补」不参评，补 gold 自动恢复；400 毒丸逐条隔离 skipped_permanent，瞬时失败水位不动）。

## promptfoo 集成事实（2026-12-04 smoke 钉死）

- provider metadata 经 `context.providerResponse.metadata` 进断言（`context.metadata` 不存在）。
- 本版本 promptfoo 的 javascript 断言只接受 boolean/number 返回值；返回 `{pass, reason}` 对象被判为错误（断言失败原因用 console.error 输出）。
- `file://` provider 直接支持 `.ts` 文件（promptfoo 自带转译），但其转译器不解析跨目录 NodeNext 的 `.js`→`.ts` 映射（provider import `../runtime/src/config.js` 会 404）——入口用 `promptfoo-provider.mjs` 薄壳（注册 tsx loader 后加载 TS 实现）。
- runtime 的 `mirrorDir` 原样保留相对值、消费端按 cwd 解析；promptfoo 的 cwd 是 `eval/`，harness 必须把 mirrorDir 锚到 `projectRoot`（否则每遍错找 `eval/.data/mirrors`、全量回退网络 archive）。
- 终稿消息选取要排除 `【服务端协查结果】`——协查结果在终稿之后追加进会话，口径与 runtime `followup-analysis.ts` 一致。
- `--repeat N` 每遍独立调用 provider；必须配 `--no-cache`，否则重复采样被缓存合并、测不出真实分布。
- **网络类错误自动重试**（2026-12-07 网关抖动拍板）：诊断轮遇连接超时/断连整遍重试 2 次（退避 5s/15s），judge 遇连接错误与 HTTP 5xx 重试 2 次（退避 3s/6s）；4xx 与业务错误（verdict 不一致等）不重试。
- **数组型 vars 会被 generateVarCombinations 做笛卡尔积展开**（2026-12-04 事故：gold_key_facts × gold_trace × expected_platforms，一题最高 1170 组合 ×10 遍 = 11700 次调用）——生成的 tests 一律带 `options.disableVarExpansion=true`（promptfoo-tests.ts 钉死，test/generate-tests.test.ts 守护）。
- 数据集不直接喂 promptfoo：先经 `src/generate-tests.ts` 校验（含过期跳过）生成 `.generated/tests.json`，promptfoo 读生成产物。
- **证据清单取自 `evidence_state.entries`，不是终稿 report**（2026-12-08 修复）：去编排化后终稿 `report` 恒为 null，旧实现从 `report.evidence` 取证永远为空 → judge「证据为空+确定结论→从严」口径把全部细节断言误判幻觉（此前三次 run 幻觉率 100% 均为该 bug，非模型幻觉）。条目无 supports 字段，summary 按「来源 @ 位置」拼出；judge 口径：断言与证据 location 能对应即算有支撑，不要求报告显式标 ev- 编号。
- **引用确定性校验**（规则层，2026-12-08 加）：报告引用的 `ev-<16hex>` 编号必须存在于本遍证据快照，缺失判「引用了不存在的证据编号」（诊断失败桶，非 scope）；`ev-user-<12hex>` 用户文本引用不进快照、离线不可核验，跳过。metadata 带 `missing_evidence_citations` 清单。

## 运行

首次基线（2026-12-04，1 题 ×1 遍真机 smoke）：全链路通过——run_completed、verdict 解析（证据不足）、judge_status=ok、binding=android/7.90.0、两条断言均 pass；单遍 input 192 万 tokens、cache_read 命中 182 万（约 95%），elapsed 137s。

```bash
make agent-eval          # 全量：每题 10 遍
EVAL_CONCURRENCY=2 make agent-eval   # 限并发（默认 4；注意 promptfoo 自身并发也是 4，往大调需两边一起）
```

单题调试（`--filter` 是 generate-tests 的参数，不是 promptfoo 的——不要走 `npm run eval -- --filter`，参数会被传给 promptfoo 导致报错）：

```bash
cd eval
npx tsx src/generate-tests.ts datasets/seed.yaml --filter <case-id>
npx promptfoo eval -c promptfooconfig.yaml --repeat 10 --no-cache --output reports/latest.json
```

## 指标口径

每遍 metadata（`reports/latest.json` 逐行可见）：

- **成功率**：`run_completed && rule_passed && judge_status==='ok' && success`（judge_error 不计入成功）。
- **幻觉率**：`unsupported_claims` 非空的遍 ÷ judge 正常返回（`judge_status==='ok'`）的遍；judge skipped（规则门槛未过）/error 的遍既不进分子也不进分母——无测量的遍不稀释指标（eval-lab 终审 Ruling 钉死，Web 聚合同口径）。
- **判定一致性**：`verdict` 与 gold.verdict 比对（gold 无 verdict 的题跳过比对）；`rule_failures` 带具体原因。
- **范围归因**：`scope_mismatch`（expected_scope 与实际 binding 不符）单独统计，不算诊断失败。
- **judge_error**：judge 两次解析失败或端点异常；该遍断言判 fail，统计时可按 `judge_status` 剔除。

## 已知限制（v1）

- **单轮问答**：不支持多轮追问场景。
- **运行环境**：本地 CLI 依赖本机 mirror/知识库/log-mcp；线上容器评测已支持（镜像清单与 preflight 见 [`docs/eval-online-deployment.md`](../docs/eval-online-deployment.md)），非 CI 环境。
- **协查不等 settle**：见终稿即收尾（spec §6.6 拍板）；协查结果后追加进会话，评测取终稿判定，不含协查结论。
- **重复报告**：`reports/latest.json` 每次覆盖；A/B 对比用 `npx promptfoo view`（内部 db 留痕）。

报告产物：`eval/reports/latest.json`（机器可读 + 每遍 metadata）、`eval/reports/traces/*.json`（每遍 trace 全量留档）；`npx promptfoo view` 起本地 HTML 查看器。

## 加题规范

题库在 `eval/datasets/*.yaml`，每题一个条目：

```yaml
- id: kebab-case-唯一-id          # 字母数字 ._-，以字母数字开头，全库唯一
  question: 用户原话式提问          # ≤20000 字符；版本号必须写进题干（见下）
  expected_scope:                  # 可选；期望的范围推断绑定，判 scope_mismatch
    platform: android              # 词表：harmony / android / ios（单端题用）
    version: 7.106.0
    platforms: [harmony, android, ios]  # 多端对比题用（≥2 个）；要求每端都成功绑定过
  gold:
    verdict: 已定位                # 可选；五词表：已定位/可能定位/证据不足/工具异常/信息查询
    root_cause: 正确根因的一句话描述
    key_facts: [支撑根因的关键事实, 逐条]
    trace: [prepare_source 绑 android, read_project_file 核对崩溃栈]  # 可选；正确链路参考，进 judge 比对关键环节
  evidence_valid_until: '2026-03-01'  # 可选；证据有效期，过期自动跳过该题
```

规则：

1. **版本口径（2026-12-04 拍板）**：C端安卓题统一按 **7.106**，HD 题统一按 **5.106**（HD 无独立 platform 值，靠版本号区分）；题干里写明版本，expected_scope 同步。
2. **证据自包含**：gold 的 root_cause/key_facts 必须写死证据要点（堆栈、日志凭据、commit 号），不依赖「线上日志还查得到」——日志会滚没，题不能跟着腐化。
3. **有效期**：依赖时效性证据的题必须设 `evidence_valid_until`；过期题进跳过清单（`[跳过]` 打头打印），不静默照跑。
4. **gold.verdict 可空**：只想测管线/幻觉不测判定一致性的题，省略 verdict 即可（规则层跳过比对）。
5. **判分口径**：规则硬门槛（完成度/verdict 一致/范围绑定）先过，judge（qwen4-max）再评 success 与 unsupported_claims；两条 javascript 断言分别卡「规则+judge 成功」与「零幻觉」。
6. **多端对比题**（2026-12-04 加）：`expected_scope.platforms` 写期望绑定的平台集合；规则层从终稿 steps 的 `prepare_source` 绑定史提取成功平台（`bound`/`bound_compare` 算成功，同端重试有一次成功即算；args 无 platform 的文本解析路径由会话主绑定兜底），缺端判 `多端绑定缺失`（归 scope_mismatch 桶）。单端题仍用 `platform`/`version`，两者独立校验。只验「绑成功」，是否真对比了三端实现交给 `gold.key_facts`（judge 验覆盖）。
7. **gold.trace**：人工确认的正确链路参考（步骤序列），存在时进 judge prompt 比对关键环节（非唯一正确路径）；三个来源：评测实验室 run 明细「存为 gold.trace」一键写入；题目表单上传 `reports/traces/*.json` 评测留档提取；题目表单上传 **AI 调试面板「导出 JSON」**（生产真实排查链路，多轮自动插【第 N 轮】分隔行）。提取带关键参数（如 `prepare_source(platform=ios)`、`read_project_file(relative_path=…)`），纯前端解析文件不出浏览器。
8. **badcase 草稿护栏**（2026-12-04）：从 badcase 导入的题目 root_cause 以「（待人工补」开头占位，这类草稿进 skipped 清单**不参评**（generate-tests 与 Web 列表都跳过）；补齐根因后自动恢复参评，无需其他操作。
