# Java 固定版本文本检索与内置索引配对评测

- 固定 commit：`595d4758c34fd5aafc915f384aeda9a095f9761a`；这是开发使用过的固定回归集，不是独立 holdout。
- 确定目标与虚方法候选分开统计；未解析屏障单列，不计入确定命中。

| 方法 | 声明命中 | 确定目标 | 虚方法候选 | 屏障误连 | 回读覆盖 | 工具调用 | 读取页 | 总 token | 耗时和 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本检索 | 7/7 | 11/11 | 7/7 | 0 | 87/87 | 80 | 45 | 28968 | 321.850 |
| 内置索引 | 6/7 | 8/11 | 6/7 | 0 | 36/37 | 50 | 30 | 20327 | 587.674 |

## 逐调用状态

| call_id | 文本 | 内置索引 |
| --- | --- | --- |
| `appcache-put-local-57` | hit | hit |
| `appcache-put-local-69` | hit | hit |
| `xescommon-getinstance-77` | hit | hit |
| `xescommon-getinstance-106` | hit | hit |
| `xescommon-getinstance-138` | hit | hit |
| `xescommon-getinstance-152` | hit | hit |
| `xescommon-getinstance-158` | hit | hit |
| `localcache-two-hop-appcache-57` | hit | not_returned |
| `localcache-two-hop-appcache-69` | hit | not_returned |
| `localcache-two-hop-getinstance-77` | hit | not_returned |
| `generatesign-same-file-48` | hit | hit |
| `xescommon-getapplication-77` | hit | hit |
| `xescommon-getapplication-106` | hit | hit |
| `xescommon-getapplication-138` | hit | hit |
| `xescommon-getapplication-152` | hit | hit |
| `xescommon-getapplication-158` | hit | hit |
| `localcache-two-hop-getapplication-77` | hit | not_returned |
| `evaluation-getuid-ruxue-15` | hit | hit |

## 未解析屏障

| call_id | 文本 | 内置索引 |
| --- | --- | --- |
| `xeslive-configplayer-unknown-supertype-43` | lexical_or_unresolved_candidate | not_returned |
| `generatesign-static-import-unknown-supertype-77` | lexical_or_unresolved_candidate | not_returned |

## 限制

- 同一快照曾参与 Java 开发，本结果仅为固定版本回归，不是独立 holdout
- 确定目标和虚方法候选分别统计，不合并且不将候选算作确定命中
- 未解析记录用于检查保守屏障，不进入确定目标召回分母
- token 是 canonical JSON 工具请求与响应 token，不是模型计费 token
