#!/usr/bin/env python3
"""Merge route-tables/modules/*.yaml into route-tables/current.yaml deterministically.

Incremental counterpart to generate_route_table_107.py: reuses current.yaml's existing
apps/components/sources inventory, validates every module's schema and component/page
references, recomputes components[].module_ids from scratch, and writes modules sorted by id.

Usage:
  python3 scripts/merge_module_ontology.py [--strict] [--table PATH] [--modules-dir DIR]
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[1]


def merge_modules(data: dict, modules_dir: Path, table_label: str = "route-tables/current.yaml") -> dict:
    stats = {
        "modules": 0,
        "unresolved_components": 0,
        "unresolved_pages": 0,
        "source_files": [],
    }
    components_by_platform: dict[str, set[str]] = {}
    component_pages: dict[tuple[str, str], set[str]] = {}
    for comp in data.get("components", []) or []:
        platform = comp.get("platform")
        name = comp.get("name")
        components_by_platform.setdefault(platform, set()).add(name)
        pages = component_pages.setdefault((platform, name), set())
        for page in comp.get("pages") or []:
            pname = page.get("name")
            if isinstance(pname, str) and pname:
                pages.add(pname)

    for comp in data.get("components", []) or []:
        comp.pop("module_ids", None)

    yaml_files = (
        sorted(f for f in modules_dir.iterdir() if f.is_file() and f.suffix == ".yaml")
        if modules_dir.is_dir()
        else []
    )

    modules: list[dict] = []
    component_module_ids: dict[tuple[str, str], set[str]] = {}
    seen_ids: dict[str, str] = {}
    unresolved_messages: list[str] = []

    for path in yaml_files:
        label = path.relative_to(REPO_ROOT).as_posix() if path.is_relative_to(REPO_ROOT) else path.name
        try:
            doc = yaml.safe_load(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ValueError(f"{label}: YAML 解析失败: {exc}") from exc
        if not isinstance(doc, dict) or not isinstance(doc.get("module"), dict):
            raise ValueError(f"{label}: 顶层必须是含 module dict 的 mapping")
        module = doc["module"]
        module_id = module.get("id")
        module_name = module.get("name")
        aliases = module.get("aliases")
        platforms = module.get("platforms")
        if not isinstance(module_id, str) or not module_id.strip():
            raise ValueError(f"{label}: module.id 必须为非空字符串")
        if not isinstance(module_name, str) or not module_name.strip():
            raise ValueError(f"{label}: module.name 必须为非空字符串")
        if (
            not isinstance(aliases, list)
            or not aliases
            or any(not isinstance(a, str) or not a.strip() for a in aliases)
        ):
            raise ValueError(f"{label}: module.aliases 必须为非空字符串列表")
        if not isinstance(platforms, dict) or not platforms:
            raise ValueError(f"{label}: module.platforms 必须为非空 dict")
        if module_id in seen_ids:
            raise ValueError(f"{label}: module.id 重复: {module_id}（已由 {seen_ids[module_id]} 定义）")
        seen_ids[module_id] = label

        entry = {k: v for k, v in module.items() if k not in ("unresolved_components", "unresolved_pages")}
        entry["source_file"] = label
        unresolved_components: list[dict] = []
        unresolved_pages: list[dict] = []

        for platform in sorted(platforms):
            pdata = platforms[platform]
            if not isinstance(pdata, dict):
                raise ValueError(f"{label}: platforms.{platform} 必须为 dict")
            known_components = components_by_platform.get(platform, set())
            components = pdata.get("components") or []
            pages = pdata.get("pages") or []
            if not isinstance(components, list) or not isinstance(pages, list):
                raise ValueError(f"{label}: platforms.{platform}.components/pages 必须为 list")

            for comp_name in components:
                if not isinstance(comp_name, str) or not comp_name.strip():
                    raise ValueError(f"{label}: platforms.{platform}.components 含非法组件名")
                if comp_name not in known_components:
                    unresolved_components.append({"platform": platform, "component": comp_name})
                    unresolved_messages.append(f"module {module_id} 引用不存在的组件 {platform}/{comp_name}")
                else:
                    component_module_ids.setdefault((platform, comp_name), set()).add(module_id)

            local_names: set[str] = set()
            for page in pages:
                if not isinstance(page, dict):
                    raise ValueError(f"{label}: platforms.{platform}.pages 项必须为 dict")
                page_name = page.get("name")
                page_component = page.get("component")
                source = page.get("source")
                if not isinstance(page_name, str) or not page_name.strip():
                    raise ValueError(f"{label}: page.name 必须为非空字符串")
                if not isinstance(source, str) or not source.strip():
                    raise ValueError(f"{label}: page {page_name} 缺少非空 source 路径")
                if page_name in local_names:
                    raise ValueError(f"{label}: platforms.{platform}.pages 页面名重复: {page_name}")
                local_names.add(page_name)
                if not isinstance(page_component, str) or not page_component.strip():
                    raise ValueError(f"{label}: page {page_name} 缺少 component")
                if page_component not in known_components:
                    unresolved_pages.append({
                        "platform": platform, "component": page_component,
                        "name": page_name, "reason": "component_not_found",
                    })
                    unresolved_messages.append(
                        f"module {module_id} 页面 {platform}/{page_component}/{page_name} 的组件不存在"
                    )
                    continue
                if page_name not in component_pages.get((platform, page_component), set()):
                    unresolved_pages.append({
                        "platform": platform, "component": page_component,
                        "name": page_name, "reason": "page_not_found_in_component",
                    })
                    unresolved_messages.append(
                        f"module {module_id} 页面未在组件库存找到: {platform}/{page_component}/{page_name}"
                    )
                    continue
                component_module_ids.setdefault((platform, page_component), set()).add(module_id)

        if unresolved_components:
            entry["unresolved_components"] = sorted(
                unresolved_components, key=lambda r: (r["platform"], r["component"])
            )
            stats["unresolved_components"] += len(unresolved_components)
        if unresolved_pages:
            entry["unresolved_pages"] = sorted(
                unresolved_pages,
                key=lambda r: (r["platform"], r.get("component") or "", r.get("name") or "", r["reason"]),
            )
            stats["unresolved_pages"] += len(unresolved_pages)

        modules.append(entry)
        stats["source_files"].append(label)

    modules.sort(key=lambda m: m["id"])
    data["modules"] = modules
    for comp in data.get("components", []) or []:
        ids = sorted(component_module_ids.get((comp.get("platform"), comp.get("name")), set()))
        if ids:
            comp["module_ids"] = ids

    stats["modules"] = len(modules)
    data["description"] = (
        "107 版本多端业务组件/页面路由表（v2）：组件/Pod 为一级路由，页面为二级路由；"
        "业务说明取自代码结构、模块文档/索引；页面路由按各端现有静态标记提取；"
        "并合并 route-tables/modules/*.yaml 的模块/能力 ontology（modules）。"
    )
    coverage = data.setdefault("coverage", {})
    coverage["modules"] = (
        f"modules={stats['modules']} from route-tables/modules/*.yaml "
        f"(module/capability ontology; unresolved_components={stats['unresolved_components']}, "
        f"unresolved_pages={stats['unresolved_pages']})"
    )
    for message in unresolved_messages:
        print(f"warning: {message}", file=sys.stderr)
    return stats


def main() -> int:
    parser = argparse.ArgumentParser(description="合并 route-tables/modules/*.yaml 到 current.yaml")
    parser.add_argument("--table", default=str(REPO_ROOT / "route-tables" / "current.yaml"))
    parser.add_argument("--modules-dir", default=str(REPO_ROOT / "route-tables" / "modules"))
    parser.add_argument("--strict", action="store_true", help="存在未解析组件/页面引用时返回非零退出码")
    parser.add_argument("--check", action="store_true", help="只检查 current.yaml 是否已是合并结果，不写文件")
    args = parser.parse_args()

    table_path = Path(args.table)
    data = yaml.safe_load(table_path.read_text(encoding="utf-8"))
    stats = merge_modules(data, Path(args.modules_dir))
    if shutil.which("ruby"):
        raw = subprocess.check_output(
            ["ruby", "-ryaml", "-rjson", "-e", "print YAML.dump(JSON.parse(STDIN.read))"],
            input=json.dumps(data, ensure_ascii=False).encode("utf-8"),
        ).decode("utf-8")
    else:
        raw = yaml.safe_dump(data, allow_unicode=True, sort_keys=False, default_flow_style=False)
    text = raw if raw.startswith("---") else "---\n" + raw

    if args.check:
        if yaml.safe_load(table_path.read_text(encoding="utf-8")) != yaml.safe_load(text):
            print("error: current.yaml 不是 modules/*.yaml 的最新合并结果，请运行 scripts/merge_module_ontology.py", file=sys.stderr)
            return 1
    else:
        table_path.write_text(text, encoding="utf-8")

    print(
        f"modules={stats['modules']} unresolved_components={stats['unresolved_components']} "
        f"unresolved_pages={stats['unresolved_pages']} table={table_path}"
    )
    if args.strict and (stats["unresolved_components"] or stats["unresolved_pages"]):
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
