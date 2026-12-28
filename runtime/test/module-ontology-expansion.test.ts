import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse } from "yaml";

import { buildSourceScopeRoute } from "../src/diagnosis/source-scope-router.js";
import { buildOntologyModuleContext } from "../src/diagnosis/turn/ontology.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const doc = parse(readFileSync(resolve(repoRoot, "route-tables/current.yaml"), "utf8")) as {
  coverage?: { modules?: string };
  components: any[];
  modules: any[];
};

function pageSourcePath(source: string): string {
  const i = source.lastIndexOf(":");
  return i > 0 && /^\d+$/.test(source.slice(i + 1)) ? source.slice(0, i) : source;
}

// Self-contained synthetic workspace paths built from real 107 page source paths in current.yaml.
const modulePageSources = (doc.modules ?? []).flatMap((m) =>
  Object.values(m.platforms ?? {}).flatMap((pdata: any) =>
    (pdata?.pages ?? []).map((p: any) => pageSourcePath(String(p.source ?? "")))),
);
const workspaceFiles = Array.from(new Set([
  ...doc.components.flatMap((c) => (c.pages ?? []).map((p: any) => pageSourcePath(String(p.source ?? "")))),
  ...modulePageSources,
])).filter(Boolean) as string[];

test("current.yaml 包含 22 个已合并 Ontology 模块且组件/页面引用零未解析", () => {
  const ids = new Set((doc.modules ?? []).map((m) => m.id));
  for (const expected of [
    "course-adjust", "cross-report", "order", "transfer-class",
    "login", "payment", "schedule", "home", "h5", "audio", "xiaosi-ai",
    "error-book", "homework-task", "contract", "mine", "appraise", "replay",
    "message", "scan", "search", "study-data", "service-center",
  ]) {
    assert.ok(ids.has(expected), `missing module ${expected}`);
  }
  assert.equal(ids.size, 22);
  assert.match(doc.coverage?.modules ?? "", /modules=22/);
  assert.match(doc.coverage?.modules ?? "", /unresolved_components=0/);
  assert.match(doc.coverage?.modules ?? "", /unresolved_pages=0/);
});

test("新增模块的自然语言问题命中对应 module scope 且页面路径在模块文件范围内全部可解析", () => {
  const cases: Array<[string, string]> = [
    ["帮我梳理一下三端登录模块的逻辑和验证码流程", "login"],
    ["登录失败收不到验证码怎么处理", "login"],
    ["帮我梳理一下三端支付模块和收银台的逻辑", "payment"],
    ["收银台支付方式拉不起来，支付参数怎么组装", "payment"],
    ["帮我梳理一下三端课表模块的逻辑", "schedule"],
    ["课表页面的日历和课程冲突提醒怎么实现的", "schedule"],
    ["帮我梳理一下三端首页模块的逻辑", "home"],
    ["首页弹窗和首页 Tab 怎么控制的", "home"],
    ["帮我梳理一下三端 H5 容器模块和 WebView 桥接逻辑", "h5"],
    ["H5 页面跳转原生路由是怎么分发的", "h5"],
    ["帮我梳理一下三端音频播放模块和磨耳朵的逻辑", "audio"],
    ["磨耳朵听单播放是怎么工作的", "audio"],
    ["帮我梳理一下小思AI模块的逻辑", "xiaosi-ai"],
    ["小思悬浮窗弹不出来怎么排查", "xiaosi-ai"],
    ["帮我梳理一下三端错题本模块的逻辑", "error-book"],
    ["错题相机拍照上传和错题本分享怎么实现的", "error-book"],
    ["帮我梳理一下三端作业任务模块的逻辑", "homework-task"],
    ["视频作业录制和任务中心列表怎么实现的", "homework-task"],
    ["帮我梳理一下三端电子合同签署模块的逻辑", "contract"],
    ["合同列表和手写签名板跳转怎么实现的", "contract"],
    ["帮我梳理一下三端个人中心模块的逻辑", "mine"],
    ["设置页里的隐私设置和权限设置在哪里实现", "mine"],
    ["帮我梳理一下三端课程评价模块的逻辑", "appraise"],
    ["老师评价和校区评价提交怎么实现的", "appraise"],
    ["帮我梳理一下三端课程回放模块的逻辑", "replay"],
    ["直播回放列表和回看页面怎么实现的", "replay"],
    ["站内消息列表怎么实现的", "message"],
    ["消息中心的消息详情页打不开", "message"],
    ["会话列表 XesAppSessionListVC 怎么刷新数据", "message"],
    ["帮我梳理一下扫一扫和扫码识别的流程", "scan"],
    ["RichScanActivity 扫码结果怎么回调的", "scan"],
    ["关键词搜索和搜索联想怎么实现的", "search"],
    ["普通搜索 SearchResultPage 结果怎么渲染", "search"],
    ["AI 搜索页搜索结果怎么渲染", "search"],
    ["帮我梳理一下学习资料模块的逻辑", "study-data"],
    ["学习资料库的 PDF 预览怎么实现的", "study-data"],
    ["资料预览 StudyDataLnkPage 怎么打开链接", "study-data"],
    ["帮我梳理一下服务中心模块的逻辑", "service-center"],
    ["校区服务网点详情和地图怎么实现的", "service-center"],
    ["服务中心列表筛选怎么做的", "service-center"],
  ];
  for (const [prompt, expectedId] of cases) {
    const route = buildSourceScopeRoute(prompt, workspaceFiles, doc.components, doc.modules);
    assert.equal(route.hit, true, prompt);
    assert.equal(route.scopeKind, "module", prompt);
    assert.equal(route.moduleId, expectedId, `${prompt} -> ${route.moduleId}`);
  }

  for (const m of doc.modules) {
    const route = buildSourceScopeRoute(`帮我梳理一下三端 ${m.name} 模块的逻辑`, workspaceFiles, doc.components, doc.modules);
    assert.equal(route.scopeKind, "module", `${m.id} should enter module scope`);
    const ctx = buildOntologyModuleContext(m, route.allowedFiles);
    const globalSet = new Set(workspaceFiles);
    for (const p of ctx.pages) {
      assert.ok(globalSet.has(p.relativePath), `${m.id}/${p.name} unresolved relativePath=${p.relativePath}`);
    }
  }
});

test("模块别名边界：订单详情/退费归 order，收银台归 payment，AI 搜索不串入小思AI", () => {
  const routeOf = (q: string) => buildSourceScopeRoute(q, workspaceFiles, doc.components, doc.modules);
  assert.equal(routeOf("订单详情页怎么展示的").moduleId, "order");
  assert.equal(routeOf("申请退费退款流程是什么").moduleId, "order");
  assert.equal(routeOf("帮我梳理收银台支付方式逻辑").moduleId, "payment");
  const aiSearch = routeOf("AI 搜索页搜索结果怎么渲染");
  assert.notEqual(aiSearch.moduleId, "xiaosi-ai");
  const aiPhoto = routeOf("AI 拍照搜索怎么识别题目");
  assert.notEqual(aiPhoto.moduleId, "xiaosi-ai");
  assert.equal(routeOf("电子合同签署流程怎么走").moduleId, "contract");
  assert.equal(routeOf("查看我的合同列表").moduleId, "contract");
  assert.equal(routeOf("我的订单怎么查").moduleId, "order");
  assert.equal(routeOf("我的课表怎么展示").moduleId, "schedule");
  assert.equal(routeOf("修改密码流程怎么实现").moduleId, "login");
  assert.equal(routeOf("首页短视频详情怎么播放").moduleId, "home");
  assert.notEqual(routeOf("AI 搜索页搜索结果怎么渲染").moduleId, "xiaosi-ai");
  assert.equal(routeOf("小思AI对话怎么实现的").moduleId, "xiaosi-ai");
  assert.equal(routeOf("校区评价提交怎么实现的").moduleId, "appraise");
  assert.notEqual(routeOf("校区评价提交怎么实现的").moduleId, "service-center");
  assert.equal(routeOf("个人资料和编辑资料怎么实现").moduleId, "mine");
  assert.notEqual(routeOf("个人资料和编辑资料怎么实现").moduleId, "study-data");
  assert.equal(routeOf("扫一扫 RichScanActivity").moduleId, "scan");
});
