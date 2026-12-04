# 独立评测系统

## promptfoo 集成事实（2026-12-04 smoke 钉死）

- provider metadata 经 `context.providerResponse.metadata` 进断言（`context.metadata` 不存在）。
- 本版本 promptfoo 的 javascript 断言只接受 boolean/number 返回值；返回 `{pass, reason}` 对象被判为错误（断言失败原因用 console.error 输出）。
- `file://` provider 直接支持 `.ts` 文件（promptfoo 自带转译），但其转译器不解析跨目录 NodeNext 的 `.js`→`.ts` 映射（provider import `../runtime/src/config.js` 会 404）——入口用 `promptfoo-provider.mjs` 薄壳（注册 tsx loader 后加载 TS 实现）。
- runtime 的 `mirrorDir` 原样保留相对值、消费端按 cwd 解析；promptfoo 的 cwd 是 `eval/`，harness 必须把 mirrorDir 锚到 `projectRoot`（否则每遍错找 `eval/.data/mirrors`、全量回退网络 archive）。
- 终稿消息选取要排除 `【服务端协查结果】`——协查结果在终稿之后追加进会话，口径与 runtime `followup-analysis.ts` 一致。
- `--repeat N` 每遍独立调用 provider；必须配 `--no-cache`，否则重复采样被缓存合并、测不出真实分布。
- 数据集不直接喂 promptfoo：先经 `src/generate-tests.ts` 校验（含过期跳过）生成 `.generated/tests.json`，promptfoo 读生成产物。

## 运行

首次基线（2026-12-04，1 题 ×1 遍真机 smoke）：全链路通过——run_completed、verdict 解析（证据不足）、judge_status=ok、binding=android/7.90.0、两条断言均 pass；单遍 input 192 万 tokens、cache_read 命中 182 万（约 95%），elapsed 137s。

```bash
make agent-eval          # 全量：每题 10 遍
EVAL_CONCURRENCY=2 make agent-eval   # 限并发（默认 4）
```

报告产物：`eval/reports/latest.json`（机器可读 + 每遍 metadata）、`eval/reports/traces/*.json`（每遍 trace 全量留档）；`npx promptfoo view` 起本地 HTML 查看器。

## 加题规范

题库在 `eval/datasets/*.yaml`，每题一个条目：

```yaml
- id: kebab-case-唯一-id          # 字母数字 ._-，以字母数字开头，全库唯一
  question: 用户原话式提问          # ≤20000 字符；版本号必须写进题干（见下）
  expected_scope:                  # 可选；期望的范围推断绑定，判 scope_mismatch
    platform: android              # 词表：harmony / android / ios
    version: 7.106.0
  gold:
    verdict: 已定位                # 可选；五词表：已定位/可能定位/证据不足/工具异常/信息查询
    root_cause: 正确根因的一句话描述
    key_facts: [支撑根因的关键事实, 逐条]
  evidence_valid_until: '2026-03-01'  # 可选；证据有效期，过期自动跳过该题
```

规则：

1. **版本口径（2026-12-04 拍板）**：C端安卓题统一按 **7.106**，HD 题统一按 **5.106**（HD 无独立 platform 值，靠版本号区分）；题干里写明版本，expected_scope 同步。
2. **证据自包含**：gold 的 root_cause/key_facts 必须写死证据要点（堆栈、日志凭据、commit 号），不依赖「线上日志还查得到」——日志会滚没，题不能跟着腐化。
3. **有效期**：依赖时效性证据的题必须设 `evidence_valid_until`；过期题进跳过清单（`[跳过]` 打头打印），不静默照跑。
4. **gold.verdict 可空**：只想测管线/幻觉不测判定一致性的题，省略 verdict 即可（规则层跳过比对）。
5. **判分口径**：规则硬门槛（完成度/verdict 一致/范围绑定）先过，judge（qwen4-max）再评 success 与 unsupported_claims；两条 javascript 断言分别卡「规则+judge 成功」与「零幻觉」。
