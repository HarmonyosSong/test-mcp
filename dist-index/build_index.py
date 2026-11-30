#!/usr/bin/env python3
"""从 packages.jsonl 重建分发索引：版本门槛（7.x≥7.100 / 5.x≥5.100）+ 发布环境筛选。
环境规则（宋一博拍板）：
  android / HW   → env == Release（忽略大小写）
  iOS 手机（非 HD）→ env == AppStore
  iOS HD         → env 以 XESIPS 开头
输出：按 app+platform+version 分组，builds 按上传时间倒序，latest 置顶。
"""
import gzip
import json
import os
import sys

# 原始数据工作区（不进 git）；gz 索引产物写进仓库随镜像分发
DATA_DIR = os.environ.get(
    "DIST_INDEX_DATA_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".data", "dist-index"),
)
SRC = f"{DATA_DIR}/packages.jsonl"
OUT = f"{DATA_DIR}/release-index.json"
GZ_OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "release-index.json.gz")


def version_ok(v: str) -> bool:
    parts = (v or "").split(".")
    if len(parts) < 2:
        return False
    try:
        major, minor = int(parts[0]), int(parts[1])
    except ValueError:
        return False
    return (major == 7 and minor >= 100) or (major == 5 and minor >= 100)


def env_ok(app_name: str, platform: str, env: str) -> bool:
    e = (env or "").strip()
    if platform in ("android", "HW"):
        return e.lower() == "release"
    if platform == "ios":
        if "HD" in (app_name or ""):
            return e.upper().startswith("XESIPS")
        return e == "AppStore"
    return False


groups = {}
scanned = kept = 0
for line in open(SRC, encoding="utf-8"):
    r = json.loads(line)
    scanned += 1
    if not version_ok(r.get("version")):
        continue
    if not env_ok(r.get("app_name"), r.get("platform"), r.get("env")):
        continue
    kept += 1
    key = (r["app_name"], r["platform"], r["version"])
    build = {
        "package_id": r["package_id"],
        "build": r.get("build"),
        "branch": r.get("branch"),
        "env": r.get("env"),
        "upload_time": r.get("upload_time"),
        "size_mb": r.get("size_mb"),
        "module_info": r.get("module_info"),
        "app_url": r.get("app_url"),
        "symbol_url": r.get("symbol_url"),
        "md5": r.get("md5"),
    }
    groups.setdefault(key, []).append(build)

index = []
for (app_name, platform, version), builds in groups.items():
    builds.sort(key=lambda b: b.get("upload_time") or "", reverse=True)
    index.append({
        "app_name": app_name,
        "platform": platform,
        "version": version,
        "latest": builds[0],
        "builds": builds,
    })

index.sort(key=lambda g: (g["app_name"], g["platform"], g["version"]))
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(index, f, ensure_ascii=False, indent=1)
# gzip 版进 git 随 Docker 镜像分发（4.7MB → ~170KB，git 友好）
# mtime=0 固定时间戳，同内容产出同字节，git diff 干净
payload = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
with gzip.GzipFile(GZ_OUT, "wb", compresslevel=9, mtime=0) as f:
    f.write(payload)

print(f"扫描 {scanned} 条，门槛内 {kept} 条，索引 {len(index)} 组；gz 产物 {GZ_OUT}")
from collections import Counter
by_app = Counter((g["app_name"], g["platform"]) for g in index)
for (name, plat), cnt in sorted(by_app.items()):
    print(f"  {name} | {plat}: {cnt} 个版本")
