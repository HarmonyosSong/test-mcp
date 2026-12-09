# 会话内「存为评测题」设计（方案 A：原地弹层）

> 状态：待批准
> 日期：2026-12-08
> 提出：宋一博；场景：一次排查结束后觉得「这次很标准、符合预期」，在会话里一键把本次会话固化成回归评测题

## 1. 意图与为什么

评测题库目前靠评测实验室「导入 badcase」（只覆盖归档为失败/模糊的会话）和手工加题。查得准的会话没有入口固化成回归题——好案例流失，迭代后无法验证「标准排查」不退化。本功能在会话终稿消息旁加「存为评测题」按钮，就地弹出预填好的题目表单，人工确认后写回 `eval/datasets/*.yaml`。

gold 预填的合理性：用户按按钮的前提就是「这次符合预期」，终稿报告本身即期望答案（现有 gold 如 `android_0001` 就是整段报告文本）；表单过目即人工确认，满足「gold 必须人工确认」的加题规范。

## 2. 目标 / 非目标 / 反目标

**目标**
- 会话内一键生成评测题草稿并预填（question/gold/verdict/scope/trace），不离开会话
- 复用现有编辑弹层、CaseForm、createCase API 与 trace 提取，评测实验室行为不变
- 保存后题目立即参评（root_cause 是真实内容，非占位草稿）

**非目标**
- 不做 badcase 场景的增强（已有导入链路不动）
- 不自动提取 key_facts（留人工补，judge 仍有 root_cause 方向可比对）
- 不自动推断多端 platforms 集合（见 §5 我的拍板）
- 不改评测判定/指标口径

**反目标**
- 一键直存不弹表单（gold 未经人工确认就进题库，违背加题规范）
- 把简单功能做成需要维护第二套表单

## 3. 约束

- 前端：React + 现有 `web/src/eval-lab/` 模块；弹层样式复用 `eval-lab/styles.css`
- 后端零新增路由：`fetchDatasets` / `createCase` / `listAiTraces` / `getAiTrace` 全部现成；唯一后端改动是现有 `upsertCase` 补跨文件 id 查重（见 §5.4，builder 审查发现）
- 题目 schema 校验在 runtime（EvalCaseSchema），前端只做预填与表单；id 冲突等错误由 API 返回并在弹层展示
- 全中文文案；内网全明文不脱敏（既有契约）

## 4. 路线取舍（已选 A）

| 路线 | 取舍 | 结论 |
| --- | --- | --- |
| **A. 会话内原地弹层** | 抽共享弹层组件，中等改动；全程不离开会话，体验符合「直接生成」 | **选定（用户拍板）** |
| B. 跳转评测实验室预填 | 零弹层重构，但跨页传状态、离开会话 | 否 |
| C. 一键直存 | 最快，但 gold 无人工确认、key_facts 没人补 | 否（反目标） |

## 5. 设计

### 5.1 按钮落位与可见性（用户拍板：覆盖全部五类终稿）

按钮可见性**独立于归档条**：assistant 终稿消息 `status === 'completed'`、非协查结果、且 content 含「判定：<五词表>」锚点（已定位/可能定位/证据不足/工具异常/**信息查询**，排除「（初步）」）即显示「存为评测题」。

- 归档条行为不动（仍只认四个故障类词，与 runtime `isFaultFinalAnswer` 同口径）
- 有归档条的消息：按钮排在归档条末尾；无归档条的消息（信息查询类）：按钮单独一行，样式沿用归档条区域
- 实现：新增 `isSavableMessage`（五词锚点）与现有 `isArchivableMessage`（四词锚点）并存，不复用改造后者

### 5.2 预填规则（点击时组装 CaseForm）

| 字段 | 来源 |
| --- | --- |
| id | `case-<YYYYMMDD>-<会话id短码>`（新 util `suggestCaseId`，仿 `suggestBadcaseId`） |
| question | 首条用户消息；知音楼拼装文本取【当前提问】之后（移植 runtime `badcases.ts` 的提取逻辑到前端 util）。**不移植其 500 字符截断**——那是 badcase 列表展示用的，静默截断会改变回归题语义；上限按 EvalCaseSchema 的 20000，超限由表单/API 报错（我的拍板，builder 审查 Q2） |
| root_cause | 被点击终稿消息的 content 全文 |
| verdict | 从 content 解析「判定：<五词表>」标记；解析不到留空 |
| platform / version | 会话记录的 `platform` / `version` |
| platforms_text | 留空（我的拍板：多端集合由人工在表单补；从 steps 解析 prepare_source 绑定史会复制 runtime 逻辑，v1 不做） |
| key_facts_text | 留空，表单内提示「建议补关键事实点」 |
| trace_text | `listAiTraces`（滤 entry_type=event）→ 并发 `getAiTrace` → `extractTraceFromAiEntries`，与 badcase 导入完全同路；拉取失败不阻塞，留空并提示可之后上传 |
| evidence_valid_until | 留空（依赖时效证据的题由人工按加题规范补） |

### 5.3 共享弹层组件

把 `EvalLabPage.tsx` 内嵌编辑弹层（含 trace 文件上传、字段渲染、verdict 下拉）抽为 `web/src/eval-lab/CaseEditDialog.tsx`：

- props：`form`、`originalId`、`onChange(form)`、`onSave(payload)`、`onClose()`、`saving`、`error`、`title`
- 弹层只管渲染与回调；保存逻辑（createCase/updateCase）留在各调用方
- EvalLabPage 改为渲染该组件，行为与现状完全一致（含「存为 gold.trace」等外围功能不动）
- 会话侧新增目标文件下拉（`fetchDatasets()`，默认 `seed.yaml`），EvalLabPage 侧沿用其已选文件（弹层加可选 `fileSelector` 插槽或 props 控制，builder 定）

### 5.4 保存与反馈

- 会话侧保存：`createCase(所选文件, caseFormToEvalCase(form))` → 成功关闭弹层，会话内提示「已存为评测题 <id>（<file>）」；失败（id 冲突/校验不过）弹层内展示错误，不关闭
- **跨文件 id 查重**（我的拍板，builder 审查 Q3）：现有 `upsertCase` 只查所选文件内重复，而 `loadEvalDatasetDir` 遇跨文件重复 id 会抛错炸掉全量评测；会话侧带文件下拉 + 确定性 id 使「同会话同日存两文件」成为现实路径。在现有 `upsertCase`（dataset-store.ts）补跨文件查重，冲突返回明确错误——不新增路由，EvalLabPage 路径同受保护
- 保存后题目立即参评（root_cause 非占位）；key_facts 为空合法（schema 允许空数组）
- 多轮会话：question 取首条用户消息、trace 含全部轮次（【第 N 轮】分隔，提取器已支持）；单轮评测能否复现多轮结论由人工在表单编辑 question 时把关（弹层可编辑一切）

### 5.5 测试

- `web/test/eval-lab.test.mjs` 追加：`suggestCaseId`、question 提取（含【当前提问】）、verdict 标记解析的纯函数测试
- 弹层抽取属渲染重构：EvalLabPage 现有行为靠既有测试 + 手工验收（新增/编辑/上传 trace 不回归）
- 手工验收路径：起本地双进程（runtime 8000 + vite 5174），真实会话点按钮 → 预填核对 → 保存 → `eval/datasets/seed.yaml` 出现新题 → generate-tests 可加载

## 6. 已定与我的拍板

**用户已定**：场景=好案例固化；路线 A（原地弹层）；**按钮覆盖全部五类终稿（含信息查询），可见性独立于归档条**（builder 审查 Q1）。

**我的拍板（builder 可提异议，用户可否决）**：
- 多端 platforms 留人工；key_facts 留人工；evidence_valid_until 留空
- 弹层抽共享组件而非复制；后端零新增路由
- question 取首条用户消息（与 badcase 导入同口径）
- question 提取不移植 500 字符截断（builder 审查 Q2）
- upsertCase 补跨文件 id 查重（builder 审查 Q3）

## 7. 留给 builder

- 弹层组件 props 细节（fileSelector 的实现形态）、样式类名沿用
- 会话侧提示的呈现形态（复用会话内现有 notice/toast 机制，没有就弹层旁内联提示）
- verdict 解析 util 放 `eval-lab/utils.ts` 还是 chat 侧共享 util（倾向 eval-lab/utils.ts，与 CaseForm 同域）
