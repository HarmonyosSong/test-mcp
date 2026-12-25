# Module / Capability Ontology

本目录存放跨端业务模块（capability/module）ontology，生成器 `scripts/generate_route_table_107.py` 会合并到 `route-tables/current.yaml` 的 `modules` 字段。

每个模块一个 YAML，字段：

```yaml
schema_version: 1
module:
  id: cross-report          # 稳定 kebab-case ID
  name: 跨报
  aliases:                  # 中文/英文业务别名，用于自然语言 route 匹配
    - 跨报
    - 跨报模块
    - 跨报逻辑
    - CrossReport
  business: 跨报业务说明
  platforms:
    harmony:
      components: [XesOrder, ...]    # 必须使用 current.yaml 中的 component name
      pages:
        - name: CrossReportListPage
          component: XesOrder
          source: XesOrder/src/main/ets/components/crossReport/CrossReportListPage.ets:60
          route: talxesapp://order/CrossReportListPage
          role: entry              # entry/list/detail/action/helper/state
          summary: 页面职责
      summary: 端内流程摘要
      known_gaps: []
    android:
      components: [...]
      pages: [...]
      summary: ...
      known_gaps: []
    ios:
      components: [...]
      pages: [...]
      summary: ...
      known_gaps: []
```

要求：

- `components` 必须是 `route-tables/current.yaml` 中已有的组件名；页面应尽量对应 `components[].pages[]` 中已有页面。
- `source` 写 107 源码路径；页面缺失或路由风格特殊时写进 `known_gaps`，不要编造路由。
- `aliases` 要覆盖产品同学自然语言常用说法，避免过泛（如单独“课程”）。
- 模块描述要能支撑“梳理三端模块逻辑”的导航：入口页、关键页面、组件职责、数据流/接口/状态入口。
