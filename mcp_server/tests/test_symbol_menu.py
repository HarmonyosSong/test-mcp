from pathlib import Path

import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError

from harmony_repo_mcp.server import create_mcp_server


@pytest.mark.asyncio
async def test_symbol_menu_multi_language_spans_and_urls(tmp_path: Path):
    (tmp_path / "OrderPage.ets").write_text(
        """@Entry
@Component
struct OrderPage {
  aboutToAppear() {
    this.loadList();
  }
  loadList() {
    const route = "talxesapp://order/OrderDetail?id=1";
    return route;
  }
}
""",
        encoding="utf-8",
    )
    (tmp_path / "PayActivity.kt").write_text(
        """package demo
class PayActivity {
    fun submitOrder() {
        val url = "talxesapp://pay/result"
    }
    fun onDestroyPay() {}
}
""",
        encoding="utf-8",
    )
    (tmp_path / "PayVC.m").write_text(
        """#import "PayVC.h"
@implementation PayVC
- (void)viewDidLoad {
    [super viewDidLoad];
}
- (void)payNow { }
@end
""",
        encoding="utf-8",
    )
    (tmp_path / "OrderService.java").write_text(
        """package demo;
public class OrderService {
    public String build() { return "talxesapp://confirm"; }
}
""",
        encoding="utf-8",
    )

    async with Client(create_mcp_server(tmp_path)) as client:
        res = await client.call_tool(
            "get_symbol_menu",
            {"relative_paths": ["OrderPage.ets", "PayActivity.kt", "PayVC.m", "OrderService.java"]},
        )
    data = res.data
    assert data["count"] == 4
    by_file = {f["relative_path"]: f for f in data["files"]}

    ets = by_file["OrderPage.ets"]
    names_ets = {s["name"] for s in ets["symbols"]}
    assert "loadList" in names_ets and "aboutToAppear" in names_ets
    load = next(s for s in ets["symbols"] if s["name"] == "loadList")
    assert load["end_line"] >= load["start_line"] + 2
    assert any("talxesapp://order/OrderDetail" in u["url"] for u in ets["route_urls"])

    kt = by_file["PayActivity.kt"]
    assert {"submitOrder", "onDestroyPay"}.issubset({s["name"] for s in kt["symbols"]})

    obj_c = by_file["PayVC.m"]
    assert any(s["kind"] == "method" for s in obj_c["symbols"])

    java = by_file["OrderService.java"]
    assert any(s["name"] == "build" and s["end_line"] >= s["start_line"] for s in java["symbols"])


@pytest.mark.asyncio
async def test_symbol_menu_handles_missing_and_path_escape(tmp_path: Path):
    async with Client(create_mcp_server(tmp_path)) as client:
        res = await client.call_tool(
            "get_symbol_menu",
            {"relative_paths": ["../outside.kt", "missing.ets"]},
            raise_on_error=False,
        )
        bad = res.data["files"]
        assert len(bad) == 2
        assert all(f["outline_degraded"] for f in bad)
        with pytest.raises(ToolError, match="relative_paths"):
            await client.call_tool("get_symbol_menu", {"relative_paths": []}, raise_on_error=True)


@pytest.mark.asyncio
async def test_symbol_menu_recovers_objc_methods_despite_local_parse_errors(tmp_path: Path):
    (tmp_path / "Cashier.m").write_text(
        """#import "Cashier.h"
#define PAY_KEY @"talxesapp://Order/Pay"
@implementation Cashier
- (void)viewDidLoad {
    NSURL *u = [NSURL URLWithString:@"talxesapp://Order/Pay"];
    [super viewDidLoad];
}
- (void)requestList {
    NSString *api = @"/backstage/xes/pay/v1/getTypeList";
}
- (void)payNow:(id)order withType:(NSInteger)kind {
    if (kind == 1) { [self requestList]; }
}
@end
""",
        encoding="utf-8",
    )
    async with Client(create_mcp_server(tmp_path)) as client:
        res = await client.call_tool("get_symbol_menu", {"relative_paths": ["Cashier.m"]})
    f = res.data["files"][0]
    names = {s["name"] for s in f["symbols"]}
    assert {"-viewDidLoad", "-requestList", "-payNow:withType:"}.issubset(names), f
    assert all(s["kind"] == "method" for s in f["symbols"])
    load = next(s for s in f["symbols"] if s["name"] == "-viewDidLoad")
    assert load["start_line"] == 4 and load["end_line"] == 7
    assert any("talxesapp://Order/Pay" in u["url"] for u in f["route_urls"])
    assert f["outline_degraded"] is False


@pytest.mark.asyncio
async def test_symbol_menu_supports_files_larger_than_128kb_and_kotlin_classes(tmp_path: Path):
    padding = "// filler comment line for large page file\n" * 4200
    (tmp_path / "BigWeb.java").write_text(
        "public class BigWeb {\n"
        + padding
        + "    public void openAi() { }\n    public void closeAi() {}\n}\n",
        encoding="utf-8",
    )
    (tmp_path / "AiDialog.kt").write_text(
        """package demo
open class AiDialog : BaseDialog() {
    fun showDialog() {
        connectSocket()
    }
    private fun connectSocket() {}
    companion object {
        fun createTag() = "ai"
    }
}
""",
        encoding="utf-8",
    )
    assert (tmp_path / "BigWeb.java").stat().st_size > 128_000
    async with Client(create_mcp_server(tmp_path)) as client:
        res = await client.call_tool(
            "get_symbol_menu", {"relative_paths": ["BigWeb.java", "AiDialog.kt"]}
        )
    by = {f["relative_path"]: f for f in res.data["files"]}
    big_names = {s["name"] for s in by["BigWeb.java"]["symbols"]}
    assert {"openAi", "closeAi"}.issubset(big_names)
    assert by["BigWeb.java"]["outline_degraded"] is False
    kt_names = {s["name"] for s in by["AiDialog.kt"]["symbols"]}
    assert {"showDialog", "connectSocket", "createTag"}.issubset(kt_names)
    for s in by["AiDialog.kt"]["symbols"]:
        assert s["owner"] == "AiDialog" and s["kind"] == "method"
