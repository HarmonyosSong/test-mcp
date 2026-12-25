# 107 多端组件 / 页面路由表

产物：[`route-tables/current.yaml`](../route-tables/current.yaml)
生成脚本：[`scripts/generate_route_table_107.py`](../scripts/generate_route_table_107.py)

## 固定位置

`route-tables/current.yaml` 是唯一固定入口，生成脚本每次覆盖为最新版本；历史文件不参与运行。当前的 `route-tables/107.yaml` 仅保留为本轮实验的 107 冻结快照。

## 固定位置

路由表固定保存在仓库根目录的 [`route-tables/current.yaml`](../route-tables/current.yaml)，不在 `.data/`、运行时临时目录或 App 版本快照目录中；不随 App 版本上线/下线、运行时清理或快照缓存回收而变化。每个版本独立一个文件，后续 108 等版本可并存为 `route-tables/108.yaml`。

## 用途

把 107 版本各端组件（Harmony HAR、Android Gradle module、iOS Pod）和组件内页面路由固化成静态表，供后续导航/路由/检索使用：

- 一级路由：组件 / Pod 名称 + 业务说明；
- 二级路由：组件内页面名称、类型、路由 URL / path、源码位置（iOS 附带适用 App 和对应 107 tag）。

当前产物：12 个 App、85 个组件、604 条页面路由（Harmony 148、Android 229、iOS 227 去重后），另含 `modules` 模块/能力 ontology（来自 `route-tables/modules/*.yaml`，数量以生成器输出为准）。

## 运行

```bash
# 默认写入仓库根目录 `route-tables/current.yaml`
python3 scripts/generate_route_table_107.py

# 同时导出中间 JSON，方便调试
python3 scripts/generate_route_table_107.py --json-output /tmp/route-table-107.json

# 指定输出路径
python3 scripts/generate_route_table_107.py --output /tmp/route-table-107.yaml
```

脚本只使用本地 git 仓库（通过 `git -C ... show/grep/ls-tree/tag` 读取指定 107 tag），不会修改源码仓库。YAML 输出优先使用 PyYAML；系统 Python 没有 PyYAML 时回退到 Ruby `YAML.dump`。

## 本地仓库与 107 版本来源

脚本默认读取以下目录，路径写死在脚本头部；换机器时改这些常量或软链到相同位置：

| 平台 | 本地目录 | 107 依据 |
| --- | --- | --- |
| Harmony | `/Users/tal/Desktop/harmonyOS_suyang/xesapp` | tag `7.107.0`；组件来自 `harness_Engineering/knowledge/code-map.json` |
| Android App | `/Users/tal/Desktop/android_suyang`、`/Users/tal/Desktop/xuejiayunapp_android`、`/Users/tal/Desktop/xuejiayunapp_pad_android` | 各仓 `V7.107*` / `V5.107*` tag |
| Android 共享模块 | `/Users/tal/Desktop/XesApp_Business_Modules` | 各模块独立 `*-V7.107*` tag |
| iOS | `/Users/tal/Desktop/ios_suyang` | 4 个 App 壳仓的 107 tag + 每个 Pod 子仓对应的 107 tag |
| Android 学而思 Pad | `/Users/tal/Desktop/xesApp_Pad_Android` | 本地 clone 未 fetch tag；远端存在 `V5.107.0-*`，当前页面未提取 |

iOS 4 个 App 变体使用的精确 tag 记录在 YAML `sources` 中，以及 `sources.ios_pod_scan` 里（每个 App 的 Pod 数、扫描数、路由数和缺失 tag 列表）。

## Module / Capability Ontology（模块能力本体）

### 来源与生成方式

- Schema 与编写要求见 [`route-tables/modules/README.md`](../route-tables/modules/README.md)；每个业务模块一个 `route-tables/modules/<id>.yaml`。
- 生成器 `scripts/generate_route_table_107.py` 在所有平台组件/页面收集与去重完成后，扫描 `route-tables/modules/*.yaml`（排除 `README.md`），将合并结果写入 `route-tables/current.yaml` 顶层 `modules`（按 `id` 稳定排序），并在 `description`、`coverage.modules` 中记录模块数量与 unresolved 统计。
- YAML 读取优先使用 PyYAML；当前系统 Python 无 PyYAML（或解析失败）时回退到 `ruby -ryaml -rjson` 解析，不新增依赖。
- 校验规则：
  - 每个文件必须包含 `module` dict；`id`、`name` 为非空字符串，`aliases` 为非空字符串列表，`platforms` 为 dict，`platforms.<platform>.components/pages` 为 list；`module.id` 全局唯一。不满足时生成失败并指出文件路径。
  - `platforms.<platform>.components` 必须是本次生成结果中该平台已有的组件名；不存在的引用保留在模块的 `unresolved_components`（`{platform, component}`），并打印 `warning:` 到 stderr。
  - `platforms.<platform>.pages[]` 按 `name` 与对应组件（或同平台任一组件）的 `components[].pages[]` 核对：若声明的 `component` 不存在、页面不在该组件内、或整个平台都找不到，记录到 `unresolved_pages`（带 `platform`、`component`、`name`、`reason`，跨组件命中时附 `found_in_components`），并打印 warning 到 stderr，不静默丢弃。
  - 模块 YAML 的字段全部原样保留；生成器额外补充 `source_file`（相对仓库根目录路径）以及上述仅在非空时出现的 `unresolved_*` 字段。
  - 反向索引：被模块引用的组件会在 `components[]` 行上回填稳定排序的 `module_ids: [module_id...]`（未引用时不添加该字段）。

### `modules` 输出结构

```yaml
modules:
  - id: cross-report              # 按 id 排序
    name: 跨报
    aliases: [跨报, 跨报模块, CrossReport]
    business: 跨报业务说明
    source_file: route-tables/modules/cross-report.yaml
    platforms:
      harmony:
        components: [XesOrder]    # 回填到对应 components[].module_ids
        pages:
          - name: CrossReportListPage
            component: XesOrder
            source: XesOrder/src/main/ets/components/crossReport/CrossReportListPage.ets:60
            route: talxesapp://order/CrossReportListPage
            role: entry
            summary: 页面职责
        summary: 端内流程摘要
        known_gaps: []
      android: { ... }
      ios: { ... }
    # 仅在存在无法解析的引用时出现
    # unresolved_components: [...]
    # unresolved_pages: [...]
```

### 模块列表

| 文件 | module id | 名称 | 平台 | 组件 |
| --- | --- | --- | --- | --- |
| `route-tables/modules/*.yaml` | 由各模块 YAML 定义，按 id 排序 | — | — | — |

> 当前模块 YAML：`cross-report`（跨报）、`transfer-class`（转班）、`course-adjust`（调课）、`order`（订单）。重新运行生成器后，`route-tables/current.yaml` 的 `modules` 包含全部 4 个模块，`coverage.modules` 为 `modules=4, unresolved_components=0, unresolved_pages=0`。

### Runtime 如何按模块 alias 选择 module scope

Runtime 读取 `route-tables/current.yaml` 时，除 `components` 外同时读取顶层 `modules`，把模块作为“能力/模块级 scope 提示”，与现有组件/页面路由配合：

1. **alias 匹配**：对用户问题（小写归一化）匹配 `modules[].aliases` 以及 `id`、`name`；alias 是中文/英文业务常用说法，例如“跨报”“跨报模块”“调课”。匹配方式为大小写不敏感的包含匹配。
2. **命中优先级**：多个 alias 命中同一问题时，优先最长（最具体）的 alias；同长度按模块 `id` 稳定排序。若命中多个彼此不冲突的模块，可合并多个 module scope；若命中过泛或无法唯一确定，保留为候选并回退到常规组件路由，不强制截断。
3. **确定 module scope**：命中模块后，取当前目标平台（或问题涉及的多端）`platforms.<platform>.components` 作为允许的组件集合，`platforms.<platform>.pages[]` 作为优先页面集合；模块 `summary` / `known_gaps` 可作为诊断提示。
4. **页面级收窄**：在模块 scope 内先用页面 `name` / `summary` / `source` / `route` 匹配问题；`page.source` 去掉行号后映射到当前快照文件（支持路径后缀匹配），命中且严格缩小文件集时把页面文件/目录作为 `file_glob` 与 AST/trace 过滤范围。
5. **回退**：
   - 未命中任何模块 alias → 走原有 `sourceRouteTable` 组件 `business`/页面 alias 路由；
   - 命中模块但页面未能在当前快照定位（`page_source_unavailable`）→ 回退到该模块组件范围；
   - 模块内某端无组件/页面 → 仅用其他平台 scope，不假设缺失端存在路由。
6. **证据纪律**：module/page scope 只用于范围提示与候选裁剪；最终结论仍需 `read_project_file` 回读源码与引用，不能仅凭 ontology 路由下结论。组件上的 `module_ids` 可用于反向查询“该组件属于哪些模块”。

## 运行路由使用方式

`route-tables/current.yaml` 既是静态路由表，也是导航 ontology 的数据层：`apps -> components -> pages` 表示 App 挂载组件、组件包含页面，页面携带 `route` / `source`。Runtime 的可选 `sourceRouteTable` 使用组件 `business` 和页面 `source/route`：

1. 先按题目 token 匹配组件；
2. 组件内匹配 `pages[].name/source/route`；
3. 把 `page.source` 去掉行号后映射到当前快照文件（支持路径后缀匹配）；
4. 命中且严格缩小文件集时，以页面文件/页面目录作为 `file_glob` 和 AST/trace 过滤范围；
5. 页面 source 不在当前快照中时回退组件范围并记录 `page_source_unavailable`；
6. Route 表只用于范围提示，最终源码结论仍需 `read_project_file` 回读与引用。

当前 5 道冻结实验题没有命中路由表页面文件，因此上一轮四臂实验的 Page 子路由选中为 0；页面级效果需要用包含真实页面文件的新任务验证。

### 真实页面验证示例

用 107 `XesMine` 组件的 242 个文件验证 `MineTabPage`：

```text
prompt: XesMine 的 MineTabPage 如何实现？
路由表 page:
  name: MineTabPage
  kind: tab
  route: talxesapp://Main/Mine
  source: XesMine/src/main/ets/components/mainpage/MineTabPage.ets:53
结果:
  scopeKind=page
  scopePath=XesMine/src/main/ets/components/mainpage/MineTabPage.ets
  scopeFiles=[该文件]
  candidateFiles=1 / totalFiles=242
```

未命中页面 source 时回退组件范围，并记录 `page_source_unavailable`。

## 各端提取方式

### Harmony

- 组件：`code-map.json` 的 `modules`。
- 页面：在 tag `7.107.0` 上扫描 `@XESEntry({ path: ... })`。
- 页面类型：`TabPage` → `tab`，路径含 `dialog` 或类名含 `Dialog` → `dialog`，其余 → `page`。

### Android

- 组件：`XesApp_Business_Modules` 中 18 个模块（14 个在 107 `settings.gradle` 中启用，4 个旧模块被注释）。
- 页面：模块 107 tag 下所有 `*Activity.java|kt`、`*Fragment.java|kt` 类。
- 路由：解析 `@Route(path = ...)`；支持直接字符串和 `ARouterPath.*` 常量解析，当前 229 个页面中 106 个有解析出的 ARouter path。

### iOS

- 组件：4 个 App 的 107 `Podfile` 中本地依赖 Pod，包含：
  - `pod_xesapp` / `pod_xesappSwift` / `pod_xes_modules` / `pod_cloudlearn` / `pod_cloudlearn_hd`（自动补 `_HD` 后缀）/ `pod_other`；
  - 显式 `pod 'X', :path => '../../...'` 本地 Pod。
- 页面：对每个 App 的每个 Pod，取该 Pod 子仓对应的 107 tag，扫描：
  - `@XesAppCurrentClassService(ClassName, "route")`；
  - 活跃代码中的 `XESRouterModel` + `[XESRouter registerURLModel:...]` 块，解析 `className`、`url`、`describe`，并解析同文件/同 Pod 的 `NSString *const` / `#define` 常量；
  - `XesAppMediatorManager registerClass:ClassName:InModuleName:` 注册的页面（例如 `XesAppCPCourseClassViewController`）。
  - 页面可选 `aliases` 用于中文自然语言路由（如“选课班级列表”）。
- 去重：同一页面在不同 App 变体重复出现时合并为一行，用 `apps[]` 记录适用 App，`source_refs` 记录各 App 对应的 Pod tag。

## 已知问题与边界

这些问题会造成“表里没有全部路由”，不是代码不全；本地多仓本身是完整的：

1. **iOS 只覆盖显式注册的页面路由**
   - 仅扫描 `@XesAppCurrentClassService` 和 `[XESRouter registerURLModel:...]`。
   - 不包含运行时临时拼接的 `openURL` / H5 URL、Mediator 动态分发、App 壳或第三方 Pod 内部注册、其他未使用这两个宏的 Swift 路由。因此 157 条是“显式注册路由”，不是全量可达路由图。
   - 注释掉的宏/注册块已忽略；如发现注释形式误判需在 `extract_ios_routes` 调整过滤。

2. **iOS Pod 的 107 tag 是按 App 变体匹配的**
   - 优先精确 tag：`XesApp_v7.107.0_1_20261203`、`XesAppHD_v5.107.0_1_20261203`、`SeniorSchool_v7.107.0_1_20261203`、`SeniorSchoolHD_v5.107.0_1_20261203`；没有时回退到该 Pod 下任意 107 tag。
   - 若某 Pod 只有其他 App 的 107 tag，会导致路由表复用那一版源码；需在 `sources.ios_pod_scan.missing_tag` 关注。
   - 当前运行结果缺失列表为空。

3. **Android 旧模块不在 107 生效构建中**
   - `sobot`、`live`、`xeslive`、`xeslivepull` 在 `settings.gradle` 里是注释掉的；它们只有旧版本 tag（如 `V7.55` / `V7.56`），没有严格 107 tag，表中标记 `source_ref: null` 且页面为空。

4. **Android 页面不一定有 ARouter path**
   - 229 个 Activity/Fragment 中 106 个解析出 `@Route(path=...)`；4 个仍是未解析常量（如 `ACTIVITY_COURSE_OUTLINE`、`Constant.RouterPath.VIP_*`），其余页面可能通过 Intent / scheme / 显式跳转，不在 ARouter 注解里。
   - 需要继续补时，优先扩展 `parse_arouter_paths` 支持 `Constant.RouterPath` / 其他常量来源，或增加 Manifest/Intent 扫描。

5. **Android 学而思 Pad 本地缺 107 tag**
   - 本地 `xesApp_Pad_Android` 是 `feature/261229_sunjie` 分支，0 个 tag；`git ls-remote origin` 能看到 `V5.107.0-*`。
   - 需要先 `git fetch origin 'refs/tags/V5.107.0-*:refs/tags/V5.107.0-*'`（或指定具体 tag），再在脚本里按 Pad 壳仓库补 settings / 页面提取。

6. **组件业务说明不是全量人工语义**
   - Harmony 有 curated 业务描述 + code-map aliases；Android/iOS 多数来自手工映射表，缺失时回退 podspec summary 或默认占位。
   - 新增业务组件时建议在 `ios_business` / `a_business` / `h_business` 补业务描述。

7. **107 版本号与本地路径硬编码**
   - 脚本按 107 编写；升级到 108+ 时需要改各平台 tag 选择逻辑和 `route_table_version`。
   - 本地目录路径写死，换机器或 migrate 仓库需要改常量；后续可抽成配置文件。

8. **文件未提交 Git**
   - 当前 `route-tables/current.yaml`、本说明和生成脚本均为本地新增文件，按之前约定未执行 `git add/commit`。

## 复核与测试

- 脚本运行一次应输出（含模块统计）：`apps 12 components 85 pages 604 ios 227 android_routed 106 modules <N> unresolved_components <U> unresolved_pages <V>`。
- 修改脚本后建议先输出到 `/tmp`（如 `python3 scripts/generate_route_table_107.py --output /tmp/route-with-modules.yaml`）再与已提交版本对比，确认页面数、`source_ref`、`apps[]`、`modules` 没有意外变化。
- 模块文件校验失败或存在 unresolved 引用时，stderr 会输出 `warning:` 或 `ValueError`（带文件名）；确认 `coverage.modules` 与模块内 `unresolved_*` 后再覆盖 `route-tables/current.yaml`。
- 生成前检查本地仓库是否已经有对应 107 tag；缺失时先补齐 tag/仓库，不要用工作区未固定版本冒充 107。
