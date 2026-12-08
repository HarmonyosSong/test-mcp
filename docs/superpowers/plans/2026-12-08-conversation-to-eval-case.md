# 会话内「存为评测题」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 会话终稿旁一键「存为评测题」，就地弹层预填 gold/trace，人工确认后写回题库 YAML。

**Architecture:** 前端把 EvalLabPage 内嵌编辑弹层抽为共享组件 CaseEditDialog，ChatThread 加按钮与预填/保存逻辑；后端仅在现有 upsertCase 补跨文件 id 查重。零新增路由。

**Tech Stack:** React + TypeScript（web）、Hono + yaml（runtime eval-lab）、node:test（两侧单测）。

**Spec:** `docs/superpowers/specs/2026-12-08-conversation-to-eval-case-design.md`

## Global Constraints

- 全部文案与注释中文；内网全明文不脱敏（既有契约）
- typecheck 用 `./node_modules/.bin/tsc --noEmit`（npx tsc 会中占位包假绿）；web 与 runtime 各自包内跑
- 测试命令：`npm --prefix web test`、`npm --prefix runtime test`、`npm --prefix eval test`
- 归档条行为不动：`isArchivableMessage` / `FINAL_VERDICT_PATTERN`（四词锚点）保持原样
- 后端零新增路由；唯一后端改动 = `runtime/src/eval-lab/dataset-store.ts` 的 `upsertCase`
- 题库写必须走现有串行队列 + 原子替换，不得绕过
- **`eval/datasets/seed.yaml` 有用户未提交改动：禁止 git restore/checkout 该文件**；验收题经评测实验室 UI 删除
- 提交信息结尾：`Co-Authored-By: Claude Code <noreply@anthropic.com>`

## Review Focus

1. 非终稿（streaming/failed）、协查结果消息、「判定：X（初步）」不得出现按钮 → Task 2 测试钉死
2. 跨文件重复 id（POST 新建 / PUT 改名）必须 409 且指明冲突文件，否则炸全量评测 → Task 1 测试
3. 超长题干（>20000 字符）保存必须 400 且不落盘 → Task 1 测试
4. question 提取不得静默截断（>500 字符全量保留）→ Task 2 测试
5. trace 拉取失败不阻塞弹层（预填仍可用、有提示）→ Task 4 验收步骤显式覆盖

---

### Task 1: upsertCase 跨文件 id 查重（runtime）

**Files:**
- Modify: `runtime/src/eval-lab/dataset-store.ts`（`upsertCase`，约 106-135 行）
- Test: `runtime/test/eval-lab-datasets.test.ts`

**Interfaces:**
- Consumes: 现有 `upsertCase(dir, file, evalCase, originalId?)`、`readRawListOrNull`、`EvalLabConflictError`、`EvalLabBadRequestError`
- Produces: 签名不变；新行为 = id 存在于**其他**题库文件时抛 `EvalLabConflictError`，消息含冲突文件名（路由层既有映射 → 409）

- [ ] **Step 1: 写失败测试**（追加到 eval-lab-datasets.test.ts，沿用 `setup()` + `routes.request` 风格）

```ts
test('跨文件重复 id：POST 409 指明冲突文件；PUT 改名撞他文件 409；PUT 保留自身 id 不受影响', async () => {
  // setup 后先 POST CASE_B 到 other.yaml（POST 可新建文件）
  // 1) POST { ...CASE_A, id: 'case-b' } 到 seed.yaml → 409，error 文本含 'other.yaml'
  // 2) PUT seed.yaml/cases/case-a 改 id 为 'case-b' → 409
  // 3) PUT seed.yaml/cases/case-a 保留 id 'case-a' 改 verdict → 200（回归）
  // 4) seed.yaml 文件内容在 1)2) 后逐字节不变
});

test('其他文件损坏（YAML 语法错）不阻塞建题：跨文件查重跳过坏文件', async () => {
  // writeFile other.yaml 内容 '[[[坏'；POST CASE_A 到 seed.yaml → 201
});

test('超长题干（20001 字符）POST 400 且文件逐字节不变', async () => {
  // question: 'x'.repeat(20001) → 400；读回 seed.yaml 与写前全等
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm --prefix runtime test 2>&1 | grep -A5 "跨文件"`
Expected: 新测试 FAIL（现实现只查单文件内重复，跨文件 POST 会 201）

- [ ] **Step 3: 实现**

在 `upsertCase` 的 enqueue 内、文件内查重之后加跨文件扫描：`readdir(dir)` 过滤 `/\.ya?ml$/` 且排除目标 `file`；逐个 `readRawListOrNull`，捕获 `EvalLabBadRequestError` 跳过（坏文件本就炸加载，不阻塞建题）；raw 条目只取 `(item as {id?:unknown}).id` 字符串比对（不做全量 schema parse）；命中 → `throw new EvalLabConflictError(\`题目 id 已存在于其他题库文件：<other>（跨文件重复会卡死全量评测）\`)`。POST 与 PUT 路径都过此检查（PUT 保留自身 id 时目标文件已被排除，天然放行）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm --prefix runtime test`
Expected: 全部 PASS（含既有 CRUD/并发/损坏文件测试不回归）

- [ ] **Step 5: typecheck + 提交**

Run: `cd runtime && ./node_modules/.bin/tsc --noEmit`
```bash
git add runtime/src/eval-lab/dataset-store.ts runtime/test/eval-lab-datasets.test.ts
git commit -m "feat(eval-lab): upsertCase 跨文件 id 查重——防会话侧存题撞 id 炸全量评测

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 前端纯函数 utils（web）

**Files:**
- Modify: `web/src/eval-lab/utils.ts`
- Test: `web/test/eval-lab.test.mjs`

**Interfaces:**
- Consumes: 现有 `suggestBadcaseId` 的短码逻辑（`replace(/^conv-/,'').replace(/[^A-Za-z0-9._-]/g,'') || 'unknown'`）
- Produces（Task 3/4 依赖，签名钉死）:

```ts
export const CASE_VERDICT_OPTIONS: readonly ['已定位','可能定位','证据不足','工具异常','信息查询'];
export function suggestCaseId(conversationId: string, now?: Date): string;
// → `case-<yyyymmdd>-<短码>`，日期取 now.toISOString().slice(0,10).replaceAll('-','')，now 缺省 new Date()
export function extractFirstUserQuestion(messages: Array<{ role?: string; content?: string }>): string;
// → 首条 role==='user' 且 content 为字符串的消息；含【当前提问】取其后；trim；**无长度截断**；无则 ''
export function parseFinalVerdict(content: string): string | null;
// → /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)(?!\s*[（(]\s*初步)/ 首个匹配词，无则 null
export function isSavableFinalMessage(message: { role: string; status: string; content: string }): boolean;
// → role==='assistant' && status==='completed' && !content.startsWith('【服务端协查结果】') && parseFinalVerdict(content)!==null
```

- [ ] **Step 1: 写失败测试**（追加到 eval-lab.test.mjs，import 从 '../src/eval-lab/utils.ts'）

```js
test('suggestCaseId：case-<日期>-<会话短码>，conv- 前缀剔除', () => {
  assert.equal(suggestCaseId('conv-032f1cebe5', new Date('2026-12-08T10:00:00Z')), 'case-20261208-032f1cebe5');
});
test('extractFirstUserQuestion：【当前提问】提取；>500 字符不截断；无用户消息返回空', () => {
  const long = 'x'.repeat(600);
  assert.equal(extractFirstUserQuestion([{ role: 'user', content: `群聊包装【当前提问】${long}` }]), long);
  assert.equal(extractFirstUserQuestion([{ role: 'assistant', content: 'x' }]), '');
});
test('parseFinalVerdict：五词全认；（初步）排除；无锚点 null', () => {
  assert.equal(parseFinalVerdict('判定：信息查询\n…'), '信息查询');
  assert.equal(parseFinalVerdict('判定: 已定位 （初步）'), null);
  assert.equal(parseFinalVerdict('没有锚点'), null);
});
test('isSavableFinalMessage：completed+五词锚点才 true；streaming/failed/协查/初步全 false', () => {
  const ok = { role: 'assistant', status: 'completed', content: '判定：信息查询' };
  assert.equal(isSavableFinalMessage(ok), true);
  assert.equal(isSavableFinalMessage({ ...ok, status: 'streaming' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, status: 'failed' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, content: '【服务端协查结果】\n判定：已定位' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, content: '判定：已定位（初步）' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, role: 'user' }), false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm --prefix web test 2>&1 | grep -B1 -A5 "suggestCaseId"`
Expected: FAIL（导出不存在）

- [ ] **Step 3: 实现四个函数 + 常量**（签名与行为按 Interfaces 块；正则与短码逻辑照抄给定值）

- [ ] **Step 4: 跑测试确认通过**

Run: `npm --prefix web test`
Expected: 全部 PASS

- [ ] **Step 5: typecheck + 提交**

Run: `cd web && ./node_modules/.bin/tsc --noEmit`
```bash
git add web/src/eval-lab/utils.ts web/test/eval-lab.test.mjs
git commit -m "feat(eval-lab): 存为评测题纯函数——id 建议/题干提取/五词判定解析/可存终稿判定

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 抽共享 CaseEditDialog，EvalLabPage 接线（行为不变）

**Files:**
- Create: `web/src/eval-lab/CaseEditDialog.tsx`
- Modify: `web/src/eval-lab/EvalLabPage.tsx`（删内嵌弹层约 464-520 行、`importTraceFile` 约 189-201 行、本地 `VERDICT_OPTIONS` 33 行）

**Interfaces:**
- Consumes: Task 2 `CASE_VERDICT_OPTIONS`；现有 `CaseForm`、`extractTraceFromTraceJson`（utils.ts）
- Produces（Task 4 依赖）:

```tsx
export type CaseEditDialogProps = {
  title: string;
  form: CaseForm;
  onChange: (form: CaseForm) => void;
  onSave: () => void;
  onClose: () => void;
  saving?: boolean;            // true → 保存按钮 disabled + 文案「保存中…」
  error?: string | null;       // 非空 → 弹层内 actions 上方红字展示
  fileSelector?: { files: string[]; value: string; onChange: (file: string) => void }; // 有则渲染「目标题库文件」下拉
  onNotice?: (text: string) => void;  // trace 文件提取成功提示
  onError?: (message: string) => void; // trace 文件解析失败
};
export function CaseEditDialog(props: CaseEditDialogProps): JSX.Element;
```

- [ ] **Step 1: 创建组件**

把 EvalLabPage 现有弹层 JSX **原样搬入**（字段表、label 文案、rows、verdict 下拉、trace 文件上传、取消/保存按钮全部保留），替换：`editing.form`→`form`、`setEditing({...editing,form})`→`onChange(form)`、`VERDICT_OPTIONS`→`CASE_VERDICT_OPTIONS`（import）。组件文件顶部 `import './styles.css'`（会话页复用样式）。trace 上传处理内置：读 `file.text()` → `extractTraceFromTraceJson` → `onChange({ ...form, trace_text: lines.join('\n') })` + `onNotice?.(\`已从 ${file.name} 提取 ${lines.length} 步链路，确认后随表单保存。\`)`；catch → `onError?.(message)`；`event.target.value = ''` 复位。`fileSelector` 存在时在 verdict 下拉后渲染 select。标题用 `props.title`。

- [ ] **Step 2: EvalLabPage 接线**

删内嵌弹层与 `importTraceFile`；`editing &&` 处渲染：

```tsx
<CaseEditDialog
  title={editing.originalId ? `编辑 ${editing.originalId}` : '新增题目'}
  form={editing.form}
  onChange={(form) => setEditing({ ...editing, form })}
  onSave={() => void submitCase()}
  onClose={() => setEditing(null)}
  onNotice={(text) => setNotice({ kind: 'info', text })}
  onError={showError}
/>
```

`submitCase` 不动（不传 fileSelector，沿用页面已选文件）。

- [ ] **Step 3: 验证不回归**

Run: `cd web && ./node_modules/.bin/tsc --noEmit && npm test`
Expected: tsc 无错、既有测试全 PASS（渲染重构无新单测；tsx 不进 node 测试 runner，交互回归在 Task 5 手工验收）

- [ ] **Step 4: 提交**

```bash
git add web/src/eval-lab/CaseEditDialog.tsx web/src/eval-lab/EvalLabPage.tsx
git commit -m "refactor(eval-lab): 编辑弹层抽共享组件 CaseEditDialog，评测实验室行为不变

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: ChatThread 按钮 + 预填 + 保存

**Files:**
- Modify: `web/src/components/chat/ChatThread.tsx`（`AssistantMessage` 约 226-282 行、`ChatThread` 主体）
- Modify: `web/src/components/chat/chat-card.css`（按钮/横幅样式，沿用 archive-feedback 视觉）

**Interfaces:**
- Consumes: Task 2 全部导出；Task 3 `CaseEditDialog`；`createCase`/`fetchDatasets`（`web/src/eval-lab/api.ts`）；`api.listAiTraces`/`api.getAiTrace`（`web/src/api.ts`）；`extractTraceFromAiEntries`、`caseFormToEvalCase`、`EMPTY_FORM` 等价物（utils.ts 无 EMPTY_FORM 导出，则在本文件定义同构常量）；`ChatConversation`/`ChatMessage`（types.ts）
- Produces: 无下游依赖（终端功能）

- [ ] **Step 1: AssistantMessage 加按钮**

新 prop `onSaveAsCase?: (message: ChatMessage) => void`。渲染条件 `onSaveAsCase && isSavableFinalMessage(message)`：`showFeedback` 时与 `ArchiveFeedbackBar` 同排（外包一层 flex 容器）；否则单独一行（容器 class 沿用 archive-feedback 布局）。按钮文案「存为评测题」，class `archive-feedback-button save-eval-case`，onClick → `onSaveAsCase(message)`。ChatThread 渲染 AssistantMessage 处传入回调。

- [ ] **Step 2: ChatThread 状态与预填**

状态：`saveCase: { form: CaseForm; file: string; files: string[]; saving: boolean; error: string | null } | null`、`savedNotice: string | null`。

`openSaveCase(message)`：同步组装 form 并立即开弹层（trace 后补）——
- `id: suggestCaseId(conversation.id)`；`question: extractFirstUserQuestion(conversation.messages)`
- `root_cause: message.content`；`verdict: parseFinalVerdict(message.content) ?? ''`
- `platform: conversation.platform ?? ''`；`version: conversation.version ?? ''`；其余字段空
- `file: 'seed.yaml'`、`files: ['seed.yaml']` 先行；异步 `fetchDatasets()` 成功后更新 files，file 不在列表则取首个；失败保持缺省
- 异步 trace：`api.listAiTraces(conversation.id)` 滤 `entry_type !== 'event'` → 并发 `api.getAiTrace` → `extractTraceFromAiEntries` → 更新 `form.trace_text`（函数式 setState 防覆盖用户已编辑字段：仅当用户未手动改过 trace 时回填，builder 可用「回填时比对当前 trace_text 仍为初始值」实现）；catch → `savedNotice` 提示「（trace 拉取失败，可之后从 AI 调试面板导出上传）」，**不阻塞弹层**

- [ ] **Step 3: 保存与反馈**

`onSave`：`saving=true` → `createCase(saveCase.file, caseFormToEvalCase(saveCase.form))` → 成功关弹层、`savedNotice = \`已存为评测题 ${id}（${file}）\``；失败 `error` 置错误消息（弹层不关）。`savedNotice` 渲染为消息列表上方可关闭横幅，8s 自动消失。弹层 `onNotice`/`onError` 分别接 `savedNotice` 与 `saveCase.error`。

- [ ] **Step 4: 验证**

Run: `cd web && ./node_modules/.bin/tsc --noEmit && npm test`
Expected: tsc 无错、测试全 PASS

- [ ] **Step 5: 提交**

```bash
git add web/src/components/chat/ChatThread.tsx web/src/components/chat/chat-card.css
git commit -m "feat(web): 会话终稿「存为评测题」——五类终稿可见、gold/trace 预填、原地弹层保存

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 端到端手工验收 + 文档

**Files:**
- Modify: `eval/README.md`（Web 入口节补「存为评测题」入口一句）

- [ ] **Step 1: 起本地双进程**

按 Makefile `dev-server`/`dev-web`（runtime 8000 + vite 5174 strictPort；勿把 runtime 起到 5174）。

- [ ] **Step 2: 会话侧验收**

打开一条既有 completed 会话（故障类与信息查询类各一）：
- 按钮可见性：两类终稿都有；streaming/协查消息没有
- 点击 → 预填核对：question=用户原话（不截断）、root_cause=终稿全文、verdict/scope 正确、trace 有步骤
- **断网模拟 trace 失败**（DevTools offline 后点按钮）：弹层仍开、trace 空、有提示 → Review Focus 5
- 改 id 为 `acceptance-tmp-20261208` 保存 → 横幅提示；`eval/datasets/seed.yaml` 出现该题
- 加载验证：`cd eval && npx tsx src/generate-tests.ts datasets/seed.yaml --filter acceptance-tmp-20261208` → 生成 1 题
- **清理：经评测实验室 UI 删除该题**（禁止 git restore seed.yaml——有用户未提交改动）

- [ ] **Step 3: 评测实验室回归**

新增/编辑/删除题目、trace 文件上传、「存为 gold.trace」、导入 badcase 各走一遍，行为与重构前一致。

- [ ] **Step 4: 文档 + 提交**

eval/README.md Web 入口节补：会话终稿「存为评测题」按钮（五类终稿可见，预填 gold/trace，人工确认写回 YAML；跨文件 id 查重 409）。

```bash
git add eval/README.md
git commit -m "docs(eval): 会话侧「存为评测题」入口与跨文件查重说明

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```
