import base64
import json
from pathlib import Path

import pytest
from fastmcp import Client

from harmony_repo_mcp import InspectionBoundaryError, ProjectInspector, create_mcp_server
from harmony_repo_mcp.schemas import MAX_READ_CHARS, ReadRange


def _fixed_width_file(path: Path, lines: int, line_cost: int) -> None:
    """生成每行「行号 + 正文 + 换行」交付成本恒为 line_cost 的测试文件。"""
    content = "".join(
        "x" * (line_cost - len(str(number)) - 3) + "\n" for number in range(1, lines + 1)
    )
    path.write_text(content, encoding="utf-8")


def test_inspector_searches_text_and_blocks_symlink_escape(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    page = project / "LoginPage.ets"
    page.write_text("const reason = 'TypeError';\n", encoding="utf-8")
    outside = tmp_path / "secret.txt"
    outside.write_text("do not read", encoding="utf-8")
    (project / "escape.txt").symlink_to(outside)
    inspector = ProjectInspector(project)

    result = inspector.search_project_text("TypeError")

    assert [match.model_dump() for match in result.matches] == [
        {"path": "LoginPage.ets", "line": 1, "excerpt": "const reason = 'TypeError';"}
    ]
    assert not result.truncated and result.next_cursor is None
    assert not result.scan_limit_reached and result.scanned_files == 1
    assert "escape.txt" not in inspector.list_project_files()
    with pytest.raises(InspectionBoundaryError, match="escapes"):
        inspector.read_project_file("escape.txt")


def test_inspector_includes_build_files_and_python_source_but_rejects_binary(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "Makefile").write_text("setup:\n\tuv sync\n", encoding="utf-8")
    (project / "service.py").write_text("def run(): return 'ready'\n", encoding="utf-8")
    (project / "image.bin").write_bytes(b"\x00\x01\x02")
    inspector = ProjectInspector(project)

    assert inspector.list_project_files() == ["Makefile", "service.py"]
    matches = inspector.search_project_text("uv sync").matches
    assert [match.path for match in matches] == ["Makefile"]
    assert "def run()" in inspector.read_project_file("service.py").content
    with pytest.raises(InspectionBoundaryError, match="file type is not allowed"):
        inspector.read_project_file("image.bin")


def test_read_paginates_by_character_budget_and_continuation_loses_no_line(
    tmp_path: Path,
) -> None:
    """字符预算只容 1-95 时:end_line=95、next_line=96;续读不漏行、不重行。"""
    project = tmp_path / "project"
    project.mkdir()
    line_cost = 59
    _fixed_width_file(project / "a.ets", lines=200, line_cost=line_cost)
    inspector = ProjectInspector(project)

    page = inspector.read_project_file("a.ets", 1, 200, max_chars=line_cost * 95)

    assert (page.start_line, page.end_line) == (1, 95)
    assert page.truncated and page.truncation_reason == "character_budget"
    assert page.next_line == 96
    assert page.requested_end_line == 200 and page.total_lines == 200
    assert page.has_more_in_file

    rest = inspector.read_project_file("a.ets", page.next_line, 200, max_chars=MAX_READ_CHARS)

    assert (rest.start_line, rest.end_line) == (96, 200)
    assert not rest.truncated and rest.next_line is None
    assert not rest.has_more_in_file
    delivered = [
        int(line.split(":", 1)[0]) for line in (page.content + "\n" + rest.content).splitlines()
    ]
    assert delivered == list(range(1, 201))


@pytest.mark.asyncio
async def test_same_file_ranges_deliver_separate_numbered_pages(tmp_path: Path) -> None:
    (tmp_path / "App.ets").write_text("import\nnever delivered\n回调\ncall\n")
    async with Client(create_mcp_server(tmp_path)) as client:
        args = {"relative_path": "App.ets", "start_line": 1, "end_line": 1}
        single = await client.call_tool("read_project_file", args)
        assert "additional_pages" not in single.structured_content
        args["additional_ranges"] = [{"start_line": 3, "end_line": 9}]
        result = (await client.call_tool("read_project_file", args)).structured_content
        assert result["content"] == "1: import"
        assert result["end_line"] == 1 and result["has_more_in_file"]
        (extra,) = result["additional_pages"]
        assert extra["path"] == "App.ets" and extra["content"] == "3: 回调\n4: call"
        assert extra["end_line"] == 4 and not extra["truncated"]
        assert "never delivered" not in str(result)


def test_multiple_ranges_share_line_and_utf16_limits(tmp_path: Path) -> None:
    (tmp_path / "App.ets").write_text("😀\nx\ny\n" + "z\n" * 420)
    read = ProjectInspector(tmp_path).read_project_file
    final = ReadRange(start_line=3, end_line=3)
    assert read("App.ets", 1, 1, 11, [final]).additional_pages[0].content == "3: y"
    with pytest.raises(ValueError, match="max_chars"):
        read("App.ets", 1, 1, 10, [final])
    with pytest.raises(ValueError, match="line limit"):
        read("App.ets", 1, 1, 6000, [ReadRange(start_line=3, end_line=402)])
    with pytest.raises(ValueError, match="at most"):
        read("App.ets", 1, 1, 6000, [final] * 6)
    for ranges in [[(1, 3)], [(3, 2)], [(424, 425)], [(3, 4), (4, 5)], [(9, 12), (5, 6)]]:
        with pytest.raises(ValueError, match="disjoint"):
            read("App.ets", 1, 1, 6000, [ReadRange(start_line=a, end_line=b) for a, b in ranges])


def test_read_defaults_to_bounded_budget(tmp_path: Path) -> None:
    """默认预算 6000:请求 1-200 的等宽行文件会在预算处截断并给出续读游标。"""
    project = tmp_path / "project"
    project.mkdir()
    line_cost = 59
    _fixed_width_file(project / "a.ets", lines=200, line_cost=line_cost)
    inspector = ProjectInspector(project)

    page = inspector.read_project_file("a.ets", 1, 200)

    assert page.truncated and page.truncation_reason == "character_budget"
    assert page.end_line == 6000 // line_cost
    assert page.next_line == page.end_line + 1
    assert len(page.content) <= 6000


def test_read_line_too_long_is_disclosed_and_cursor_moves_forward(tmp_path: Path) -> None:
    """单行超过硬上限:结构化 line_too_long 披露并越过该行,不出现原地游标循环。"""
    project = tmp_path / "project"
    project.mkdir()
    rows = ["normal"] * 5
    rows[2] = "y" * (MAX_READ_CHARS + 100)
    (project / "b.ets").write_text("\n".join(rows) + "\n", encoding="utf-8")
    inspector = ProjectInspector(project)

    page = inspector.read_project_file("b.ets", 1, 5, max_chars=MAX_READ_CHARS)

    assert (page.start_line, page.end_line) == (1, 2)
    assert page.truncated and page.truncation_reason == "line_too_long"
    assert page.skipped_lines == [3]
    assert page.next_line == 4  # 越过超长行,不是停在 3

    rest = inspector.read_project_file("b.ets", page.next_line, 5)
    assert (rest.start_line, rest.end_line) == (4, 5)
    assert not rest.truncated and rest.next_line is None

    # 起点本身就是超长行:空交付但游标越过,绝不返回 next_line == start_line
    first = inspector.read_project_file("b.ets", 3, 5)
    assert first.content == "" and first.end_line == 2
    assert first.skipped_lines == [3] and first.next_line == 4

    # 超长行恰好在请求范围末尾:范围已清点完毕,不再给续读游标
    last = inspector.read_project_file("b.ets", 3, 3)
    assert last.skipped_lines == [3] and last.next_line is None and last.truncated


def test_read_edge_cases_are_explicit(tmp_path: Path) -> None:
    """空文件、起点超 EOF、非法范围、预算容不下一行:行为明确,无伪造完整页。"""
    project = tmp_path / "project"
    project.mkdir()
    (project / "empty.ets").write_text("", encoding="utf-8")
    (project / "short.ets").write_text("alpha\nbeta\n", encoding="utf-8")
    inspector = ProjectInspector(project)

    empty = inspector.read_project_file("empty.ets", 1, 200)
    assert empty.total_lines == 0 and empty.content == ""
    assert empty.end_line == empty.start_line - 1  # 空页标记,不标成正常页
    assert not empty.truncated and empty.next_line is None
    assert not empty.has_more_in_file

    with pytest.raises(InspectionBoundaryError, match="超出文件末尾"):
        inspector.read_project_file("short.ets", 10, 20)
    with pytest.raises(ValueError, match="非法行范围"):
        inspector.read_project_file("short.ets", 2, 1)
    with pytest.raises(ValueError, match="max_chars"):
        inspector.read_project_file("short.ets", 1, 2, max_chars=3)


def test_read_line_range_limit_is_disclosed(tmp_path: Path) -> None:
    """请求超过 400 行窗口:窗口内全量交付仍标 truncated,reason=line_range_limit。"""
    project = tmp_path / "project"
    project.mkdir()
    (project / "long.ets").write_text("".join(f"l{n}\n" for n in range(1, 501)), encoding="utf-8")
    inspector = ProjectInspector(project)

    page = inspector.read_project_file("long.ets", 1, 1000, max_chars=MAX_READ_CHARS)

    assert (page.start_line, page.end_line) == (1, 400)
    assert page.truncated and page.truncation_reason == "line_range_limit"
    assert page.next_line == 401 and page.requested_end_line == 1000
    assert page.has_more_in_file


def test_search_pages_with_cursor_bound_to_conditions(tmp_path: Path) -> None:
    """搜索有界分页:游标续查不漏不重;跨 query/file_glob/快照复用被拒绝。"""
    project = tmp_path / "project"
    project.mkdir()
    for index in range(15):
        (project / f"file{index:02d}.ets").write_text(f"// target hit {index}\n", encoding="utf-8")
    inspector = ProjectInspector(project)

    first = inspector.search_project_text("target hit")

    assert len(first.matches) == 10 and first.truncated
    assert first.next_cursor is not None
    assert [match.path for match in first.matches] == sorted(match.path for match in first.matches)

    second = inspector.search_project_text("target hit", cursor=first.next_cursor)

    assert len(second.matches) == 5 and not second.truncated
    assert second.next_cursor is None
    paths = [match.path for match in [*first.matches, *second.matches]]
    assert len(paths) == len(set(paths)) == 15

    # 游标绑定 query/file_glob/快照:跨条件复用显式报错
    with pytest.raises(ValueError, match="不能跨条件复用"):
        inspector.search_project_text("other", cursor=first.next_cursor)
    with pytest.raises(ValueError, match="不能跨条件复用"):
        inspector.search_project_text("target hit", "*.ts", cursor=first.next_cursor)
    other = ProjectInspector(tmp_path)
    with pytest.raises(ValueError, match="另一个工作区快照"):
        other.search_project_text("target hit", cursor=first.next_cursor)
    with pytest.raises(ValueError, match="无法解析"):
        inspector.search_project_text("target hit", cursor="not-a-cursor")


@pytest.mark.parametrize(
    ("prefix", "literal", "suffix", "query"),
    [
        ("a" * 800, "targetValue", "b" * 800, "targetvalue"),
        ("a" * 800, "targetValue", "", "targetvalue"),
        ("", "targetValue", "b" * 800, "targetvalue"),
        ("ß" * 800, "Straße", "b" * 800, "STRASSE"),
        ("İ" * 800, "目标字段", "b" * 800, "目标字段"),
        ("a" * 800, "ß", "b" * 800, "s"),
        ("a" * 800, "x" * 500, "b" * 800, "x" * 500),
    ],
)
def test_long_search_excerpt_contains_match_verbatim(
    tmp_path: Path, prefix: str, literal: str, suffix: str, query: str
) -> None:
    line = "  " + prefix + literal + suffix + "  "
    (tmp_path / "long.js").write_text("// heading\n" + line + "\n")
    page = ProjectInspector(tmp_path).search_project_text(query)
    assert len(page.matches) == 1
    match = page.matches[0]
    assert match.path == "long.js" and match.line == 2
    assert len(match.excerpt) == 500
    assert query.casefold() in match.excerpt.casefold()
    assert match.excerpt in line


def test_search_excerpt_preserves_short_lines_and_bounds_long_literals(tmp_path: Path) -> None:
    inspector = ProjectInspector(tmp_path)
    assert inspector._search_excerpt("  Straße  ", "strasse") == "Straße"
    long = "a" * 700 + "X" * 600 + "b" * 700
    excerpt = inspector._search_excerpt(long, "x" * 600)
    assert len(excerpt) == 500 and excerpt == "X" * 500


def test_search_discloses_scan_limit_and_empty_page(tmp_path: Path) -> None:
    """达到 max_search_files 必须披露;局部无命中不得被误当全仓无命中。"""
    project = tmp_path / "project"
    project.mkdir()
    for index in range(5):
        (project / f"f{index}.ets").write_text("hit\n", encoding="utf-8")
    inspector = ProjectInspector(project, max_search_files=3)

    page = inspector.search_project_text("hit")

    assert page.scan_limit_reached and page.scanned_files == 3
    assert len(page.matches) == 3

    none = inspector.search_project_text("absent-term")
    assert none.matches == [] and none.scan_limit_reached
    last = inspector.search_project_text("absent-term", cursor=none.next_cursor)
    assert last.scanned_files == 2 and not last.scan_limit_reached and last.next_cursor is None


def test_empty_window_then_hit_pages(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    files = [tmp_path / f"{i}.ts" for i in range(6)]
    for path, content in zip(files, ["", "", "hit\nhit", "hit", "", "hit"], strict=True):
        path.write_text(content)
    inspector = ProjectInspector(tmp_path, max_search_files=2)
    monkeypatch.setattr(inspector, "_iter_project_files", lambda _: iter(files))
    first = inspector.search_project_text("hit")
    assert not first.matches and first.next_cursor and not first.truncated
    assert first.scanned_files == 2 and first.scan_limit_reached
    with pytest.raises(ValueError, match="文件窗口"):
        ProjectInspector(tmp_path, max_search_files=1).search_project_text(
            "hit", cursor=first.next_cursor
        )
    middle = inspector.search_project_text("hit", limit=2, cursor=first.next_cursor)
    assert middle.truncated and middle.scan_limit_reached and middle.next_cursor
    rest = inspector.search_project_text("hit", cursor=middle.next_cursor)
    assert not rest.truncated and rest.scan_limit_reached and rest.next_cursor
    last = inspector.search_project_text("hit", cursor=rest.next_cursor)
    assert not last.scan_limit_reached and last.next_cursor is None
    assert all(0 < page.scanned_files <= 2 for page in [middle, rest, last])
    assert [(m.path, m.line) for page in [middle, rest, last] for m in page.matches] == [
        ("2.ts", 1), ("2.ts", 2), ("3.ts", 1), ("5.ts", 1)
    ]


def test_legacy_cursor_and_read_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "a.ts"
    path.write_text("hit\nhit")
    inspector = ProjectInspector(tmp_path)
    monkeypatch.setattr(inspector, "_iter_project_files", lambda _: iter([path, tmp_path / "b.ts"]))
    first = inspector.search_project_text("hit", limit=1)
    assert first.next_cursor
    payload = json.loads(base64.urlsafe_b64decode(first.next_cursor))
    del payload["offset"], payload["window"]
    payload["v"] = 1
    legacy = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()
    last = inspector.search_project_text("hit", cursor=legacy)
    assert [match.line for match in last.matches] == [2]
    assert last.scanned_files == 1 and last.unreadable_files == 1


def test_business_context_prefers_matching_repository_contract(tmp_path: Path) -> None:
    contract_dir = tmp_path / "harness_Engineering" / "knowledge" / "contracts"
    contract_dir.mkdir(parents=True)
    (contract_dir / "transactions.md").write_text(
        "# Transaction Contract\n订单支付状态必须关联 orderNo。\n",
        encoding="utf-8",
    )
    (tmp_path / "README.md").write_text("# App\n", encoding="utf-8")
    inspector = ProjectInspector(tmp_path)

    documents = inspector.load_business_context("学生订单支付状态有问题")

    assert documents[0].path == "harness_Engineering/knowledge/contracts/transactions.md"
    assert "orderNo" in documents[0].excerpt


@pytest.mark.asyncio
async def test_mcp_server_exposes_and_calls_read_only_tools(tmp_path: Path) -> None:
    (tmp_path / "Index.ets").write_text("@Entry\n@Component\n", encoding="utf-8")
    server = create_mcp_server(tmp_path)

    async with Client(server) as client:
        tools = await client.list_tools()
        names = {tool.name for tool in tools}
        result = await client.call_tool("search_project_text", {"query": "@Entry"})
        read = await client.call_tool(
            "read_project_file",
            {"relative_path": "Index.ets", "start_line": 1, "end_line": 10, "max_chars": 6000},
        )

    assert names == {
        "list_project_files",
        "search_project_text",
        "read_project_file",
        "get_symbol_menu",
        "snapshot_file_index",
        "parse_hilog",
        "load_business_context",
    }
    assert "Index.ets" in str(result)
    assert "matches" in str(result)
    assert "next_line" in str(read)


@pytest.mark.asyncio
async def test_mcp_search_delivers_long_line_match_and_preserves_pagination(tmp_path: Path) -> None:
    lines = ["x" * 800 + "needle" + "y" * 800, "  needle short  "]
    (tmp_path / "long.js").write_text("\n".join(lines))
    async with Client(create_mcp_server(tmp_path)) as client:
        first = (await client.call_tool(
            "search_project_text", {"query": "needle", "limit": 1}
        )).data
        second = (await client.call_tool(
            "search_project_text", {"query": "needle", "cursor": first.next_cursor}
        )).data
    assert first.truncated and first.next_cursor
    assert first.matches[0].line == 1
    assert len(first.matches[0].excerpt) == 500
    assert "needle" in first.matches[0].excerpt
    assert first.matches[0].excerpt in lines[0]
    assert second.matches[0].line == 2 and second.matches[0].excerpt == "needle short"
    assert not second.truncated and second.next_cursor is None


def test_search_file_glob_normalizes_to_recursive(tmp_path: Path) -> None:
    """file_glob 宽容化：无斜杠 pattern 补 **/ 前缀；尾部 /** 或 / 补递归文件匹配，
    避免 pathlib 只返回目录、经 is_file 过滤后 scanned_files=0 造成目录假空。"""
    project = tmp_path / "project"
    (project / "components" / "CompCode").mkdir(parents=True)
    (project / "root.h").write_text("// root target\n", encoding="utf-8")
    (project / "components" / "CompCode" / "Impl.h").write_text(
        "// nested target\n", encoding="utf-8"
    )
    (project / "components" / "CompCode" / "sub").mkdir(parents=True)
    (project / "components" / "CompCode" / "sub" / "Deep.h").write_text(
        "// deep target\n", encoding="utf-8"
    )
    inspector = ProjectInspector(project)

    glob_cases = (
        "*", "*.h", "null", None,
        "**/CompCode/**", "components/CompCode/**", "components/CompCode/", "**",
    )
    for glob_value in glob_cases:
        page = inspector.search_project_text("target", glob_value)  # type: ignore[arg-type]
        paths = {match.path for match in page.matches}
        assert "components/CompCode/Impl.h" in paths, (
            f"file_glob={glob_value!r} 应递归命中子目录文件"
        )
        assert page.scanned_files >= 2, f"file_glob={glob_value!r} 应扫描多个文件而非根目录一层"
        if isinstance(glob_value, str) and glob_value.endswith(("/**", "/")):
            assert "components/CompCode/sub/Deep.h" in paths, (
                f"file_glob={glob_value!r} 应递归命中多层子目录文件而非只扫一层"
            )

    # 已含斜杠的 pattern 保持原语义不改动
    nested = inspector.search_project_text("target", "**/*.h")
    assert {m.path for m in nested.matches} == {
        "components/CompCode/Impl.h", "components/CompCode/sub/Deep.h", "root.h",
    }


def test_hilog_retains_request_status_without_displacing_errors() -> None:
    text = "\n".join([
        "INFO started",
        'INFO {"requestId":"p-22","state":"SENT"}',
        "WARN trace_id=t-7 RETRY",
        "ERROR requestId=p-21 DENIED",
        "INFO requestId=p-23 ERROR failed",
        "INFO other_requestId=p-24",
    ])
    parsed = ProjectInspector.parse_hilog(text)
    assert [line.line for line in parsed.request_lines] == [2, 3]
    assert [line.line for line in parsed.error_lines] == [4, 5]
    limited = ProjectInspector.parse_hilog(text, limit=3)
    assert [line.line for line in limited.request_lines] == [2]
    assert [line.line for line in limited.error_lines] == [4, 5]
    assert not ProjectInspector.parse_hilog(text, limit=1).request_lines


def test_allowed_files_limits_list_and_search_and_cursor(tmp_path) -> None:
    project = tmp_path / "project"
    (project / "comp" / "a").mkdir(parents=True)
    (project / "comp" / "b").mkdir(parents=True)
    (project / "comp" / "a" / "One.ets").write_text("target one\n", encoding="utf-8")
    (project / "comp" / "b" / "Two.ets").write_text("target two\n", encoding="utf-8")
    inspector = ProjectInspector(project)

    assert inspector.list_project_files(allowed_files=["comp/a/One.ets"]) == ["comp/a/One.ets"]
    page = inspector.search_project_text("target", allowed_files=["comp/a/One.ets"])
    assert [m.path for m in page.matches] == ["comp/a/One.ets"]
    assert page.scanned_files == 1

    # 游标绑定 allowed_files：同条件续查可用，换范围必须报错
    first = inspector.search_project_text(
        "target", limit=1, allowed_files=["comp/a/One.ets", "comp/b/Two.ets"]
    )
    assert first.next_cursor
    continued = inspector.search_project_text(
        "target", limit=1, cursor=first.next_cursor,
        allowed_files=["comp/a/One.ets", "comp/b/Two.ets"],
    )
    assert len(continued.matches) == 1
    with pytest.raises(ValueError, match="allowed_files"):
        inspector.search_project_text(
            "target", limit=1, cursor=first.next_cursor, allowed_files=["comp/a/One.ets"]
        )
    with pytest.raises(ValueError, match="allowed_files"):
        inspector.search_project_text("target", allowed_files=["../escape.ets"])


@pytest.mark.asyncio
async def test_all_project_files_and_snapshot_file_index_return_full_sorted_index(
    tmp_path: Path,
) -> None:
    # Create >600 text files so filesystem glob order cannot fit all pages in first 500.
    for group in ["z_dir", "a_dir", "m_dir"]:
        d = tmp_path / group
        d.mkdir()
        for i in range(210):
            (d / f"Page{i:03d}.ets").write_text("@Entry\nstruct Page {}\n", encoding="utf-8")
    inspector = ProjectInspector(tmp_path)
    legacy = inspector.list_project_files(pattern="**/*", limit=500)
    assert len(legacy) == 500

    full = inspector.all_project_files(pattern="**/*")
    assert full["total"] == 630
    assert full["truncated"] is False
    files = full["files"]
    assert isinstance(files, list) and len(files) == 630
    assert files == sorted(files)

    server = create_mcp_server(tmp_path)
    async with Client(server) as client:
        res = await client.call_tool("snapshot_file_index", {"pattern": "**/*"})
    payload = res.structured_content or {}
    assert payload.get("total") == 630
    assert len(payload.get("files") or []) == 630
