# Swift 固定版本文本检索与内置索引配对评测

- 固定 commit：`fb589b1ed0086f9cf06e3febe4b1e79d061b042f`；这是开发使用过的固定回归集，不是独立 holdout。
- 确定目标与虚方法候选分开统计；未解析屏障单列，候选不计入确定命中。
- 文本检索没有派发分类；其类别列仅表示金标类别调用点检索，不代表派发判定。

| 方法 | 声明命中 | 确定目标 | 虚方法候选 | 分类错误 | 屏障误连 | 未解析原因命中 | 回读覆盖 | 工具调用 | 读取页 | 总 token | 耗时和 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本检索（金标调用点检索） | 6/6 | 5/5 | 12/12 | 0 | 0 | 0/4 | 32/32 | 39 | 23 | 19196 | 130.212 |
| 内置索引（派发分类一致） | 6/6 | 5/5 | 12/12 | 0 | 0 | 4/4 | 29/29 | 48 | 29 | 27307 | 856.039 |

## 逐调用状态

| call_id | 文本 | 内置索引 |
| --- | --- | --- |
| `swift-networkrequest-preparedata-120` | hit | hit |
| `swift-networkrequest-preparedata-124` | hit | hit |
| `swift-preparedata-self-120` | hit | hit |
| `swift-preparedata-self-124` | hit | hit |
| `swift-updateswitch-104` | hit | hit |
| `swift-cell-setmode-533` | hit | hit |
| `swift-cell-setmode-537` | hit | hit |
| `swift-cell-setmode-543` | hit | hit |
| `swift-cell-setmode-550` | hit | hit |
| `swift-cell-setmode-560` | hit | hit |
| `swift-cell-setmode-567` | hit | hit |
| `swift-cell-setmode-570` | hit | hit |
| `swift-cell-setmode-574` | hit | hit |
| `swift-cell-setmode-578` | hit | hit |
| `swift-cell-setmode-583` | hit | hit |
| `swift-cell-setmode-586` | hit | hit |
| `swift-cell-setmode-589` | hit | hit |

## 未解析屏障

| call_id | 文本 | 内置索引 |
| --- | --- | --- |
| `swift-preparedata-bare-74` | lexical_or_unresolved_candidate | reason_hit |
| `swift-push-243` | lexical_or_unresolved_candidate | reason_hit |
| `swift-setupsubviews-addsubview-92` | lexical_or_unresolved_candidate | reason_hit |
| `swift-setupsubviews-makeconstraints-93` | not_returned | reason_hit |

## 限制

- 同一快照曾参与 Swift 开发，本结果仅为固定版本回归，不是独立 holdout
- 确定目标和虚方法候选分别统计；虚方法候选不得计入确定命中
- 内置分类不一致（classification_mismatch/false_deterministic）单列且不计命中
- 文本检索没有派发分类，只报告金标类别调用点检索
- 未解析记录用于检查保守屏障，不进入确定目标召回分母
- 固定快照未提供模块限定类型或模块冲突真实样本，这些形态由合成测试覆盖
- token 是 canonical JSON 工具请求与响应 token，不是模型计费 token
