#!/usr/bin/env python3
"""分发平台包索引扫描（内网协作，老大授权先用）：扫 packageId 拉详情写 NDJSON，支持断点续跑。
用法: scan.py <起始ID> <结束ID>（倒序扫描，新的先进索引）
"""
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from urllib import request

BASE = "https://store.speiyou.com/v1/app/info"
# 原始数据工作区：仓库 .data/dist-index（不进 git）；可用 DIST_INDEX_DATA_DIR 覆盖
DATA_DIR = os.environ.get(
    "DIST_INDEX_DATA_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".data", "dist-index"),
)
OUT = f"{DATA_DIR}/packages.jsonl"
DONE = f"{DATA_DIR}/done.txt"

HI = int(sys.argv[1]) if len(sys.argv) > 1 else 55000
LO = int(sys.argv[2]) if len(sys.argv) > 2 else 1
WORKERS = 6

os.makedirs(DATA_DIR, exist_ok=True)
lock = threading.Lock()
out_f = open(OUT, "a", encoding="utf-8")
done_f = open(DONE, "a", encoding="utf-8")
done_set = set()
if os.path.exists(DONE):
    with open(DONE, encoding="utf-8") as f:
        done_set = {int(raw.strip()) for raw in f if raw.strip()}

todo = [pid for pid in range(HI, LO - 1, -1) if pid not in done_set]
total = len(todo)
print(f"待扫 {total} 个（{HI} → {LO}，跳过已完成 {len(done_set)}）", flush=True)


def fetch(pid):
    body = json.dumps({"packageId": str(pid)}).encode()
    req = request.Request(
        BASE,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "Authorization": "inter-xesapp"},
    )
    for attempt in (1, 2):
        try:
            with request.urlopen(req, timeout=10) as resp:
                payload = json.loads(resp.read())
            break
        except Exception:
            if attempt == 2:
                return None
            time.sleep(0.5)
    else:
        return None
    if payload.get("status") != 200 or not isinstance(payload.get("data"), dict):
        return None
    d = payload["data"]
    return {
        "package_id": pid,
        "app_id": d.get("app_id"),
        "app_name": d.get("app_display_name"),
        "platform": d.get("app_platform"),
        "version": d.get("app_version"),
        "build": d.get("app_build_num"),
        "branch": d.get("app_package_branch"),
        "env": d.get("app_package_env"),
        "upload_time": d.get("app_upload_time"),
        "size_mb": d.get("app_size"),
        "module_info": d.get("app_module_info"),
        "app_url": d.get("app_url"),
        "symbol_url": d.get("symbol_url"),
        "md5": d.get("md5"),
    }


scanned = 0
found = 0
start = time.time()


def work(pid):
    global scanned, found
    record = fetch(pid)
    with lock:
        scanned += 1
        if record:
            found += 1
            out_f.write(json.dumps(record, ensure_ascii=False) + "\n")
            out_f.flush()
        done_f.write(f"{pid}\n")
        done_f.flush()
        if scanned % 500 == 0:
            elapsed = time.time() - start
            rate = scanned / elapsed if elapsed else 0
            eta = (total - scanned) / rate / 60 if rate else 0
            print(f"进度 {scanned}/{total}（有效 {found}，{rate:.1f}/s，ETA {eta:.0f} 分钟）", flush=True)


with ThreadPoolExecutor(max_workers=WORKERS) as pool:
    list(pool.map(work, todo))

out_f.close()
done_f.close()
print(f"完成：扫 {scanned}，有效 {found}", flush=True)
