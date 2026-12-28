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
            await client.call_tool(
                "get_symbol_menu", {"relative_paths": []}, raise_on_error=True
            )
