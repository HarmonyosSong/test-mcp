# Module / Capability Ontology

本目录存放跨端业务模块（capability/module）ontology。运行时默认读取合并后的 `route-tables/current.yaml` 的 `modules` 字段（由 `runtime/src/diagnosis/route-table-defaults.ts` 加载）。

## 修改后如何合并与校验

编辑或新增本目录下的 `<module-id>.yaml` 后，在仓库根目录执行：

```bash
# 合并并严格校验（任何组件/页面引用在 current.yaml 库存中不存在都会失败）
python3 scripts/merge_module_ontology.py --strict

# CI / 提交前只读检查 current.yaml 是否已与 modules/*.yaml 同步
python3 scripts/merge_module_ontology.py --check --strict
```

合并脚本会：

- 读取 `current.yaml` 现有的 `apps` / `components` / `sources` 库存，把本目录所有 `*.yaml` 合并到 `modules` 并按 `id` 排序；
- 校验 schema（`id`/`name`/`aliases`/`platforms` 必填、同模块同端 `page.name` 不得重复、`page.source` 非空）；
- 校验每个 `platforms.<plat>.components` 和每个 `pages[].component` 是该平台 `current.yaml` 中已有的组件名，且 `page.name` 在该组件的 `pages` 库存里；
- 从零重算 `components[].module_ids` 并刷新 `coverage.modules`，不写隐式路径或机器绝对路径；
- 使用 Ruby Psych 输出（与现有 `current.yaml` 序列化格式一致，不产生无关格式 diff）。

## 当前模块清单（22 个）

| id | 名称与范围 | 源文件 |
| --- | --- | --- |
| `appraise` | 评价（师生课程评价、校区/场馆评价、历史评价列表） | `appraise.yaml` |
| `audio` | 音频（音频播放器、播放列表、英语磨耳朵） | `audio.yaml` |
| `contract` | 合同（电子合同 H5 与签署触发、手写签名板、合同列表） | `contract.yaml` |
| `course-adjust` | 调课（同班调讲次流程；与转班区分） | `course-adjust.yaml` |
| `cross-report` | 跨报（跨报/联报订单与结算） | `cross-report.yaml` |
| `error-book` | 错题本（错题 H5 容器桥接、错题相机与错题分享） | `error-book.yaml` |
| `h5` | H5（通用 WebView、语音容器、JSBridge 与路由分发） | `h5.yaml` |
| `home` | 首页（首页主框架、弹窗、选课楼层/学科频道、H5 Tab） | `home.yaml` |
| `homework-task` | 作业任务（作业作答/视频录制/分享、任务中心链路） | `homework-task.yaml` |
| `login` | 登录（密码/验证码/学生免密/找回改密码与换绑） | `login.yaml` |
| `message` | 站内消息（消息/会话列表、消息详情与 IM 聊天会话） | `message.yaml` |
| `mine` | 个人中心（我的 Tab、设置、账号安全、资料/学员/地址、隐私权限） | `mine.yaml` |
| `order` | 订单（订单确认/列表/详情、退费退款、优惠券；合同归 contract） | `order.yaml` |
| `payment` | 支付（收银台、支付通道拉起、支付结果与记录） | `payment.yaml` |
| `replay` | 回放（课程回放讲次列表与筛选跳转；不含首页短视频） | `replay.yaml` |
| `scan` | 扫一扫（相机扫码识别、zxing/ScanEngine/QRCodeScanView；不含拍搜与签到码出示） | `scan.yaml` |
| `schedule` | 课表（班课课表、日历、未来/已结课；1v1 排课作对照） | `schedule.yaml` |
| `search` | 课程搜索（关键词搜索、联想与结果、AI 搜索页；与小思对话区分） | `search.yaml` |
| `service-center` | 服务中心（校区服务网点列表/详情/订阅与地图；与校区评价区分） | `service-center.yaml` |
| `study-data` | 学习资料（资料列表、链接/图片/视频/PDF 预览与课程资料入口） | `study-data.yaml` |
| `transfer-class` | 转班（更换班级/调班流程） | `transfer-class.yaml` |
| `xiaosi-ai` | 小思AI（小思对话容器/WS 弹窗/悬浮球；排除 AI 搜索拍搜） | `xiaosi-ai.yaml` |

## 字段规范

```yaml
schema_version: 1
module:
  id: cross-report          # 稳定 kebab-case ID，全局唯一
  name: 跨报
  aliases:                  # 中文/英文业务别名，按“最长命中 alias 长度”打分
    - 跨报
    - 跨报模块
    - CrossReport
  business: 跨页业务说明与模块边界（写清与相邻模块的区别）
  platforms:
    harmony:
      components: [XesOrder, ...]    # 必须是 current.yaml 该平台的 component name
      pages:
        - name: CrossReportListPage  # 必须在该组件的 pages 库存里；同模块同端内 name 唯一
          component: XesOrder
          source: XesOrder/src/main/ets/components/crossReport/CrossReportListPage.ets:60
          route: talxesapp://order/CrossReportListPage   # 无 URL route 的原生 push/Tab 页留空字符串 ""
          role: entry              # entry/list/detail/action/helper/state
          summary: 页面一句话职责（可点名真实方法名，AST 菜单会优先推荐 summary 提到的方法）
      summary: 端内流程摘要
      known_gaps: []              # 诚实写明未覆盖的壳页/非路由 Manager/外部 H5 仓等缺口
    android: { ... }
    ios: { ... }
```

规则：

- **别名避免跨模块撞车**：路由匹配按最长命中 alias 打分；两个不同模块命中同一个最长分数时会判 `module_ambiguous` 退回非模块路径。因此相似长度、互斥含义的词（如 `收银台` vs `订单详情`、`退费` vs `支付`、`小思` vs `AI 搜索`）要明确归属，并在 `business` 里写清边界。新增模块后请跑 `runtime/test/module-ontology-expansion.test.ts` 中的自然语言路由矩阵。
- **路径与路由不编造**：`source` 和 `route` 优先直接取 `current.yaml` 组件库存中对应页面的官方 107 扫描值；`matchWorkspacePath` 通过精确或后缀匹配把 `source` 映射到合并快照里的真实文件，所以 `source` 写仓内真实相对路径即可（如 `XesOrder/src/...` 或 `purchase/src/...`）。
- **无 URL route 的原生 push / Tab 根 / DialogFragment 页**：允许收录，但 `route` 留空 `""`（不要编造 scheme），在 `known_gaps` 或 `summary` 里说明真实进入方式。若该页不在 107 宏扫描的组件页面库存里，需先用真实源码核实文件路径与行号后补入 `current.yaml` 的对应 `components[].pages`（标注 `route_source: direct_push_verified` / `tab_root_verified` 等），保证 `unresolved_pages=0`。
- **跨端同名类**：不同平台 `page.name` 相同（如鸿蒙与 iOS 同名的磨耳朵类）是允许的；`ontology_read` 的 `pages` 快路径会把精确同名的多平台页面全部读出并在段标题标注平台。
- **pages 数量与上下文成本**：每端精选核心入口/主流程页面（常见 1～12 页），guide 和 `ontology_map` 才会保持紧凑（几 KB 内）。非页面核心类（ViewModel/Manager/JSBridge handler）放进 `components` 并通过 `summary`/`known_gaps` 点名，模型可在模块工作区内直接读，不要硬塞进 `pages`。
