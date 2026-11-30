# 分发平台 Release 包索引

分发平台（store.speiyou.com）全量包信息的离线扫描产物，runtime 用来给「现场版本未登记」
的报错提供旁证：区分「版本尚未发版」与「已出 Release 包但注册表/发布 tag 缺失」，
并给出分支与出包时间线索。**索引不含 commit，绑定源码快照仍以 version-registry +
GitLab tag 为准。**

## 文件

| 文件 | 说明 |
|---|---|
| `release-index.json.gz` | 索引产物（gzip，~170KB），进 git 随 Docker 镜像分发；runtime 默认读它 |
| `scan.py` | 全量/增量扫描器：`python3 -I dist-index/scan.py <起始ID> <结束ID>`，断点续跑 |
| `build_index.py` | 从原始数据重建索引：`python3 -I dist-index/build_index.py`，同时刷新生成 gz |

原始数据（`packages.jsonl` ~82MB、`done.txt`）在仓库 `.data/dist-index/`（不进 git），
可用环境变量 `DIST_INDEX_DATA_DIR` 改到别处。

## 收录口径

- 版本门槛：手机线（7.x）≥ 7.100，HD 线（5.x）≥ 5.100
- 环境：android / HW 只收 `Release`；iOS 手机只收 `AppStore`；iOS HD 收 `XESIPS*` 前缀
- 覆盖 packageId 10246–55000 全量（边界已验证：7.100.0 首发 pkg=47620，无遗漏）

## 更新流程

```bash
# 1. 增量扫描新号段（断点续跑，~30/s）
python3 -I dist-index/scan.py 56000 55001
# 2. 重建索引并生成 gz（同时写 .data 工作区与仓库产物）
python3 -I dist-index/build_index.py
# 3. 提交 gz
git add dist-index/release-index.json.gz && git commit -m "chore(dist-index): 更新分发索引"
```

## 运行时接入

- 配置项 `HARMONY_AGENT_DIST_INDEX_FILE`，默认 `dist-index/release-index.json.gz`（相对仓库根）
- 文件缺失或损坏时降级为「无索引」，不阻塞启动
- Dockerfile 需加一行 `COPY ${SOURCE_ROOT}/dist-index ./dist-index`
