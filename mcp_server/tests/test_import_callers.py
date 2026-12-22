from __future__ import annotations

import anyio
import pytest

from harmony_repo_mcp import import_callers as module
from harmony_repo_mcp.import_callers import import_callers

ORIGIN = b"export async function enqueue(key: string) { return {jobKey: key}; }"


async def trace(body: str, *, extra=None, origin=ORIGIN, path="net/Queue.ets", depth=2, limit=6):
    contents = {path: origin, "ui/Confirm.ets": body.encode(), **(extra or {})}
    return await import_callers(contents, path, "enqueue", depth, limit)


@pytest.mark.asyncio
@pytest.mark.parametrize("specifier", ["../net/Queue", "../net/Queue.ets"])
@pytest.mark.parametrize(
    "binding,call", [("enqueue", "enqueue"), ("enqueue as sendJob", "sendJob")]
)
async def test_named_import_resolves_actual_call_and_source_positions(specifier, binding, call):
    result = await trace(
        f"import {{\n {binding}\n}} from '{specifier}';\n"
        f"export async function confirm(row: Row) {{\n return await {call}(row.backupKey);\n}}"
    )
    assert result["locations"] == [
        {
            "path": "ui/Confirm.ets",
            "name": "confirm",
            "target_path": "net/Queue.ets",
            "imported": "enqueue",
            "local": call,
            "import_line": 1,
            "import_end_line": 3,
            "call_line": 5,
            "start_line": 4,
            "end_line": 6,
            "hop": 1,
        }
    ]
    assert not result["limited"]
    assert result["parsed_files"] == 2


@pytest.mark.asyncio
async def test_relative_index_two_hops_and_different_same_basename():
    result = await trace(
        "import {enqueue as sendJob} from '../net/Queue';\n"
        "export function confirm(row: Row) { return sendJob(row.backupKey); }",
        path="net/Queue/index.ts",
        extra={
            "screen/Page.ts": b"import {confirm as commit} from '../ui/Confirm';\n"
            b"export function press(row: Row) { return commit(row); }",
            "other/Queue.ts": ORIGIN,
            "other/Bad.ts": b"import {enqueue} from './Queue';\n"
            b'function bad() { return enqueue("wrong"); }',
        },
    )
    assert [(r["path"], r["hop"]) for r in result["locations"]] == [
        ("ui/Confirm.ets", 1),
        ("screen/Page.ts", 2),
    ]


@pytest.mark.asyncio
async def test_relative_ets_index_resolves_two_hops():
    result = await trace(
        "import {enqueue as sendJob} from '../net/Queue';\n"
        "export function confirm(row: Row) { return sendJob(row.backupKey); }",
        path="net/Queue/index.ets",
        extra={
            "screen/Page.ets": b"import {confirm as commit} from '../ui/Confirm';\n"
            b"export function press(row: Row) { return commit(row); }",
        },
    )
    assert [(r["path"], r["hop"]) for r in result["locations"]] == [
        ("ui/Confirm.ets", 1),
        ("screen/Page.ets", 2),
    ]


@pytest.mark.asyncio
async def test_relative_ets_index_competing_typescript_index_is_ambiguous():
    result = await trace(
        "import {enqueue} from '../net/Queue';\n"
        "export function confirm(row: Row) { return enqueue(row.backupKey); }",
        path="net/Queue/index.ets",
        extra={"net/Queue/index.ts": ORIGIN},
    )
    assert result["locations"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        'function confirm(sendJob: Handler) { return sendJob("shadow"); }',
        'function confirm() { const sendJob = fn; return sendJob("shadow"); }',
        'function confirm() { const {sendJob} = obj; return sendJob("shadow"); }',
        'function confirm() { try {} catch(sendJob) { return sendJob("shadow"); } }',
        'function confirm() { for (const sendJob of jobs) { sendJob("shadow"); } }',
        'function confirm() { sendJob = other; return sendJob("changed"); }',
        "function confirm() { return jobs.map(x => sendJob(x)); }",
        'function confirm() { function inner() { return sendJob("nested"); } return inner(); }',
        'function confirm() { const obj = {sendJob}; return obj.sendJob("indirect"); }',
        'function confirm() { return "sendJob(fake)"; } // sendJob(fake)',
        'function confirm() { return sendJob.call(null, "indirect"); }',
        'class Confirm { submit(sendJob: Fn) { return sendJob("method"); } }',
        'class Confirm { [sendJob("key")]() {} }',
        'class Confirm { submit(x = sendJob("default")) {} }',
        'class Confirm { submit() { return () => sendJob("nested"); } }',
        'function fn() { class Local { submit() { return sendJob("nested"); } } }',
        'const obj = { submit() { return sendJob("indirect"); } };',
        'function confirm() { return sendJob("ok"); } function other(sendJob: Fn) {}',
        "import {other as sendJob} from '../other'; function confirm() { return sendJob('x'); }",
    ],
)
async def test_shadowing_indirect_and_fake_calls_are_skipped(body):
    result = await trace("import {enqueue as sendJob} from '../net/Queue';\n" + body)
    assert result["locations"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "statement",
    [
        "import type {enqueue as sendJob} from '../net/Queue';",
        "import {type enqueue as sendJob} from '../net/Queue';",
        "import {enqueue as sendJob} from '@app/Queue';",
        "import {enqueue as sendJob} from '../../net/Queue';",
        "import {enqueue as sendJob} from '../other/Queue';",
        "import sendJob from '../net/Queue';",
    ],
)
async def test_unsupported_and_wrong_bindings_are_skipped(statement):
    assert not (await trace(statement + '\nfunction confirm() { return sendJob("x"); }'))[
        "locations"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "origin",
    [
        b"function enqueue() {}",
        b"export default function enqueue() {}",
        (
            b"export function enqueue(x: string): string; "
            b"export function enqueue(x: string) { return x; }"
        ),
        b"export function enqueue() {} function enqueue() {}",
        b"export function enqueue() {} const enqueue = () => 1;",
        b"export const enqueue = () => 1;",
    ],
)
async def test_origin_requires_one_unambiguous_named_exported_function(origin):
    result = await trace(
        "import {enqueue} from '../net/Queue'; function confirm() { enqueue('x'); }", origin=origin
    )
    assert result["locations"] == []


@pytest.mark.asyncio
async def test_ambiguous_resolution_parse_errors_and_arkui_fallback(monkeypatch):
    monkeypatch.setattr(module, "ARKTS_LANGUAGE", None)
    code = "import {enqueue} from '../net/Queue'; function confirm() { enqueue('x'); }"
    assert not (await trace(code, extra={"net/Queue.ts": ORIGIN}))["locations"]
    result = await trace(code + '\nstruct Page { build() { Text("hi") } }')
    assert result["locations"] == [] and result["parse_errors"] == 1
    result = await trace(code + "\nfunction broken(")
    assert result["locations"] == [] and result["parse_errors"] == 1


@pytest.mark.asyncio
async def test_budgets_dedup_depth_and_cancellation(monkeypatch):
    body = (
        "import {enqueue} from '../net/Queue'; function confirm() { enqueue('a'); enqueue('b'); }"
    )
    result = await trace(body, limit=1)
    # Two calls on the same source line use a single navigation window.
    assert len(result["locations"]) == 1 and not result["limited"]
    body = body.replace("enqueue('b')", "\nenqueue('b')")
    result = await trace(body, limit=1)
    assert len(result["locations"]) == 1 and result["limited"]
    assert not (await trace(body, depth=0))["locations"]
    monkeypatch.setattr(module, "MAX_FILES", 1)
    assert (await trace(body))["limited"]
    monkeypatch.setattr(module, "MAX_FILES", 64)
    monkeypatch.setattr(module, "MAX_FILE_BYTES", 10)
    assert (await trace(body))["limited"]
    monkeypatch.setattr(module, "MAX_FILE_BYTES", 128_000)
    with anyio.CancelScope() as scope:
        scope.cancel()
        await trace(body)
        pytest.fail("cancellation checkpoint was not reached")
    assert scope.cancelled_caught


@pytest.mark.asyncio
async def test_total_byte_budget_and_long_import_are_bounded(monkeypatch):
    body = "import {enqueue} from '../net/Queue'; function confirm() { enqueue('x'); }"
    monkeypatch.setattr(module, "MAX_BYTES", len(ORIGIN) + 1)
    result = await trace(body)
    assert result["limited"] and not result["locations"]
    monkeypatch.setattr(module, "MAX_BYTES", 1_000_000)
    body = (
        "import {\n"
        + "\n" * 51
        + "enqueue} from '../net/Queue'; function confirm() { enqueue('x'); }"
    )
    assert not (await trace(body))["locations"]


@pytest.mark.asyncio
async def test_snapshot_only_depth_cap_and_six_candidate_limit():
    contents = {"Queue.ts": ORIGIN}
    for i in range(8):
        contents[f"Caller{i}.ts"] = (
            "import {enqueue as send} from './Queue';\n"
            f'export function caller{i}() {{ return send("x"); }}'
        ).encode()
    result = await import_callers(contents, "Queue.ts", "enqueue", 5, 50)
    assert len(result["locations"]) == 6 and result["limited"]
    assert all(r["hop"] == 1 for r in result["locations"])
    # A missing snapshot origin never causes a disk lookup.
    assert not (await import_callers(contents, "/outside/Queue.ts", "enqueue", 2, 6))["locations"]
    contents = {
        "Queue.ts": ORIGIN,
        "One.ts": b"import {enqueue as first} from './Queue'; "
        b'export function one() { return first("x"); }',
        "Two.ts": b"import {one as second} from './One'; "
        b"export function two() { return second(); }",
        "Three.ts": b"import {two as third} from './Two'; "
        b"export function three() { return third(); }",
    }
    result = await import_callers(contents, "Queue.ts", "enqueue", 5, 6)
    assert [(r["path"], r["hop"]) for r in result["locations"]] == [("One.ts", 1), ("Two.ts", 2)]


@pytest.mark.asyncio
async def test_method_is_a_terminal_caller_and_not_a_named_export():
    result = await trace(
        "import {enqueue as sendJob} from '../net/Queue';\n"
        "export class Confirm {\n async *submit() {\n yield sendJob('key');\n }\n}",
        extra={"Page.ts": b"import {submit} from './ui/Confirm'; function top() { submit(); }"},
    )
    assert len(result["locations"]) == 1
    row = result["locations"][0]
    assert (row["class_name"], row["name"]) == ("Confirm", "submit")
    assert (row["import_line"], row["start_line"], row["call_line"]) == (1, 3, 4)


@pytest.mark.asyncio
async def test_typescript_js_specifier_is_a_hint_only_when_unique():
    caller = (
        b"import {enqueue as sendJob} from './Queue.js';\n"
        b"export class Confirm { submit() { return sendJob('key'); } }"
    )
    files = {"Queue.ts": ORIGIN, "Confirm.ts": caller}
    result = await import_callers(files, "Queue.ts", "enqueue", 2, 6)
    assert result["locations"][0]["resolution"] == "js_to_ts_candidate"
    for extension in (".js", ".jsx", ".tsx", ".ets", ".d.ts"):
        shadow = {**files, "Queue" + extension: ORIGIN}
        assert not (await import_callers(shadow, "Queue.ts", "enqueue", 2, 6))["locations"]
    for file in ("Confirm.ets", "Confirm.js"):
        other = {"Queue.ts": ORIGIN, file: caller}
        assert not (await import_callers(other, "Queue.ts", "enqueue", 2, 6))["locations"]


@pytest.fixture
def arkui():
    pytest.importorskip("tree_sitter_arkts")
    assert module.ARKTS_LANGUAGE
    return (
        "import {enqueue as sendJob} from '../net/Queue'\n"
        "@Entry\n@Component\nstruct Confirm {\n"
        "  @State key: string = 'K'\n"
        "  build() {\n    Column() {\n"
        "      Button('提交').onClick(() => {\n"
        "        sendJob(this.key)\n"
        "      })\n    }\n  }\n}\n"
    )


@pytest.mark.asyncio
async def test_arkui_struct_and_callback_are_distinct_from_direct_calls(arkui):
    result = await trace(arkui)
    assert result["ets_grammar"] == "arkts" and not result["parse_errors"]
    assert len(result["locations"]) == 1
    row = result["locations"][0]
    assert (row["struct_name"], row["name"], row["event"]) == ("Confirm", "build", "onClick")
    assert (row["import_line"], row["event_line"], row["call_line"]) == (1, 8, 9)
    assert (row["start_line"], row["end_line"]) == (6, 12)
    direct = await trace(arkui.replace("  build()", "  submit() { sendJob(this.key) }\n  build()"))
    assert [(r["name"], r.get("event")) for r in direct["locations"]] == [
        ("submit", None),
        ("build", "onClick"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "old,new",
    [
        ("() =>", "(sendJob: Fn) =>"),
        ("sendJob(this.key)", "const sendJob = other; sendJob(this.key)"),
        ("sendJob(this.key)", "items.map(x => sendJob(x))"),
        ("sendJob(this.key)", "this.sendJob(this.key)"),
        ("sendJob(this.key)", "'sendJob(this.key)'"),
        ("onClick", "map"),
        ("() =>", "(k = sendJob('bad')) =>"),
        ("() =>", "() => () =>"),
    ],
)
async def test_arkui_excludes_shadowing_fake_and_unrelated_callbacks(arkui, old, new):
    result = await trace(arkui.replace(old, new))
    assert not result["locations"]


@pytest.mark.asyncio
async def test_arkui_keeps_malformed_code_out_and_supports_two_hops(arkui):
    assert (await trace(arkui[:-3]))["parse_errors"] == 1
    wrapper = b"import {enqueue} from './Queue'; export function post(k: string){return enqueue(k)}"
    result = await trace(
        arkui.replace("enqueue as", "post as").replace("../net/Queue", "../net/Bridge"),
        extra={"net/Bridge.ets": wrapper},
    )
    assert [(r["hop"], r.get("event")) for r in result["locations"]] == [
        (1, None),
        (2, "onClick"),
    ]


@pytest.mark.asyncio
async def test_arkui_marks_only_direct_preceding_callback_guards(arkui):
    call = "sendJob(this.key)"
    page = arkui.replace(
        call,
        """if (!this.ready) {
          this.hint = 'wait'
          return
        }
        items.map(x => { if (!x) return })
        if (this.other) { if (!this.active) return }
        if (this.disabled) return
        if (this.visible) {
          if (this.busy) return
          sendJob(this.key)
        }
        if (this.late) return""",
    )
    result = await trace(page)
    row = result["locations"][0]
    assert row["guard_spans"] == [
        {"start_line": 9, "end_line": 12},
        {"start_line": 15, "end_line": 15},
        {"start_line": 17, "end_line": 17},
    ]
    for extra in [
        "// if (!this.ready) return",
        "if (this.ready) { this.hint = 'return' }",
        "if (this.ready) return; else { this.more() }",
        "if (this.ready) {\n" + "\n" * 60 + "return }",
    ]:
        result = await trace(arkui.replace(call, extra + "\n        " + call))
        assert "guard_spans" not in result["locations"][0]


@pytest.mark.asyncio
async def test_arkui_callback_guards_bounded_to_nearest_three(arkui):
    page = arkui.replace("sendJob(this.key)", "if (this.busy) return\n" * 8 + "sendJob(this.key)")
    row = (await trace(page))["locations"][0]
    assert [span["start_line"] for span in row["guard_spans"]] == [14, 15, 16]


@pytest.mark.asyncio
async def test_distant_variable_argument_keeps_whole_statements_inside_callback(arkui):
    body = arkui.replace(
        "sendJob(this.key)",
        "let value = this.key\n"
        "// value = 'never'\n"
        "if (this.ready) {\n value += 'b'\n}\n"
        "if (!value) return\n" + "\n" * 30 + "sendJob(value)",
    )
    row = (await trace(body))["locations"][0]
    assert row["argument_spans"] == [
        {"start_line": 9, "end_line": 9},
        {"start_line": 11, "end_line": 13},
        {"start_line": 14, "end_line": 14},
    ]
    assert row["guard_spans"] == row["argument_spans"][-1:]
    assert "argument_context_incomplete" not in row
    constant = await trace(body.replace("sendJob(value)", "sendJob('value')"))
    assert "argument_spans" not in constant["locations"][0]


@pytest.mark.asyncio
async def test_argument_context_reports_skipped_or_oversized_statement(arkui):
    for prior, count in [
        ("value += 'x'\n" * 4, 4),  # No binding in this callback.
        ("let value = ''\n" + "value += 'x'\n" * 6, 6),
        ("if (this.ready) {\n" + "\n" * 8 + "value = 'x'\n}", 0),
        (("if (this.ready) {\n" + "\n" * 4 + "value += 'x'\n}\n") * 4, 3),
    ]:
        body = arkui.replace("sendJob(this.key)", prior + "\n" * 12 + "sendJob(value)")
        row = (await trace(body))["locations"][0]
        assert row["argument_context_incomplete"]
        assert len(row.get("argument_spans", [])) == count


@pytest.mark.asyncio
async def test_argument_dependencies_skip_unrelated_values_and_follow_guard(arkui):
    body = arkui.replace(
        "sendJob(this.key)",
        """const stop = 'full'
        let value = 'old'
        value += '-ignored'
        const part = 'u'
        const alias = 'f' + part
        value = alias + 'll'
        const theme = 'value'
        const label = 'stop'
        const unrelated = theme + label
        if (value === stop) return
        sendJob(value)""",
    )
    row = (await trace(body))["locations"][0]
    assert [s["start_line"] for s in row["argument_spans"]] == [9, 10, 12, 13, 14, 18]
    assert "argument_context_incomplete" not in row


@pytest.mark.asyncio
async def test_conditional_write_preserves_prior_value_and_predicate(arkui):
    body = arkui.replace(
        "sendJob(this.key)",
        """const before = 'first'
        let value = before
        const change = this.ready
        const after = 'second'
        if (change) {
          value = after
        }
        sendJob(value)""",
    )
    row = (await trace(body))["locations"][0]
    assert [s["start_line"] for s in row["argument_spans"]] == [9, 10, 11, 12, 13]
    assert row["argument_spans"][-1]["end_line"] == 15
    assert "argument_context_incomplete" not in row


@pytest.mark.asyncio
async def test_argument_context_stops_at_captured_value_and_nested_scope(arkui):
    body = arkui.replace("  build() {", "  build() {\n    let value = 'outer'").replace(
        "sendJob(this.key)",
        "const later = () => { value = 'nested'; return }\n" + "\n" * 10 + "sendJob(value)",
    )
    row = (await trace(body))["locations"][0]
    assert row["argument_context_incomplete"]
    assert "argument_spans" not in row and "guard_spans" not in row


@pytest.fixture
def methods_page(arkui):
    return arkui.replace("sendJob(this.key)", "this.submit(this.key)").replace(
        "  build()",
        """  private send(key: string) {
    if (!this.ready) return
    sendJob(key.trim())
  }
  submit(key: string) { this.send(key) }
  build()""",
    )


@pytest.mark.parametrize(
    ("expression", "lines", "partial"),
    [
        ("label.trim()", [9, 10], True),
        ("(label + suffix).trim()", [9, 10, 11], True),
        ("`label-${suffix}`", [11], False),
        ("{ code: label, suffix }", [9, 10, 11], False),
        ("label as Code", [9, 10], False),
        ("format(label)", [9, 10], True),
        ("label, (suffix: string) => suffix + code", [9, 10], True),
        ("this.code", [], False),
        ("() => label", [], False),
        ("'label'", [], False),
    ],
)
async def test_expression_arguments_ignore_non_values(arkui, expression, lines, partial):
    body = arkui.replace(
        "sendJob(this.key)",
        "let label = 'old'\nlabel = 'next'\nconst suffix = '-s'\n"
        "const code = 1\nconst trim = 2\nconst format = 3\nconst Code = 4\n"
        f"sendJob({expression})",
    )
    row = (await trace(body))["locations"][0]
    assert [s["start_line"] for s in row.get("argument_spans", [])] == lines
    assert row.get("argument_context_incomplete", False) is partial


async def test_expression_argument_retains_computed_writes_and_their_inputs(arkui):
    body = arkui.replace(
        "sendJob(this.key)",
        "const record = {code: 'old', suffix: '-a'}\n"
        "const key = 'code'\nconst next = 'new'\nconst suffix = '-b'\n"
        "record[key] = next\nrecord.suffix = suffix\n"
        "sendJob(record.code + record.suffix)",
    )
    row = (await trace(body))["locations"][0]
    assert [s["start_line"] for s in row["argument_spans"]] == list(range(9, 15))
    assert row["argument_context_incomplete"]


async def test_expression_node_limit_marks_gap_without_unbounded_traversal(arkui):
    expression = ", ".join(["value"] * 300)
    body = arkui.replace("sendJob(this.key)", "let value = 0\n" + "\n" * 20
                         + f"sendJob([{expression}])")
    row = (await trace(body))["locations"][0]
    assert row["argument_context_incomplete"]
    assert "argument_spans" not in row


async def test_distant_pass_through_keeps_parameter_without_prior_writes(methods_page):
    body = methods_page.replace("if (!this.ready) return", "\n" * 30).replace("key.trim()", "key")
    row = (await trace(body))["locations"][0]
    assert row["argument_spans"] == [{"start_line": 6, "end_line": 6}]
    assert "argument_context_incomplete" not in row


@pytest.mark.asyncio
async def test_method_read_hint_counts_lines_and_utf8_bytes(methods_page):
    for filler, fits in [("\n" * 100, True), ("\n" * 401, False), ("//" + "字" * 1300, False)]:
        page = methods_page.replace(
            "sendJob(key.trim())", "key += 'a'\n\n\n" + filler + "\nsendJob(key)"
        )
        result = await trace(page)
        row = result["locations"][0]
        assert row.get("argument_body_fits", False) is fits
        assert "argument_context_incomplete" not in row
        assert [s["start_line"] for s in row["argument_spans"]] == [7, 8]


def test_same_struct_method_trace_obeys_symbol_span_depth_and_limit(methods_page):
    def sites(name="Confirm.send", lines="6-9", depth=2, limit=6):
        return module.method_callers(
            methods_page.encode(),
            "Confirm.ets",
            "snap." + name,
            lines,
            depth,
            limit,
        )

    rows = sites()["locations"]
    assert [(r["hop"], r["name"], r["callee"], r["call_line"]) for r in rows] == [
        (1, "submit", "send", 10),
        (2, "build", "submit", 14),
    ]
    assert rows[1]["event"] == "onClick" and rows[1]["event_line"] == 13
    assert sites(depth=1)["locations"] == rows[:1]
    assert sites(limit=1) == {"locations": rows[:1], "limited": True}
    assert not sites("Other.send")
    assert not sites(lines="6-8")
    assert not sites("Confirm.unknown")


def test_struct_arrow_field_participates_in_local_call_graph():
    pytest.importorskip("tree_sitter_arkts")
    page = """@Component
struct Editor {
  submit = () => this.save()
  save = () => {}
  build() { Button('Save').onClick(() => this.submit()) }
}
"""
    report = module.method_callers(
        page.encode(),
        "Editor.ets",
        "snap.Editor.save",
        "4-4",
        2,
        6,
    )
    assert [(row["name"], row["callee"], row["call_line"]) for row in report["locations"]] == [
        ("submit", "save", 3),
        ("build", "submit", 5),
    ]


@pytest.mark.asyncio
async def test_import_call_inside_class_arrow_field_is_a_caller():
    result = await trace(
        "import {enqueue} from '../net/Queue';\n"
        "export class Editor {\n"
        "  submit = () => enqueue('x')\n"
        "}"
    )
    assert [
        (row["name"], row["call_line"], row["callable_kind"]) for row in result["locations"]
    ] == [("submit", 3, "arrow_field")]


@pytest.mark.asyncio
async def test_imported_call_to_struct_method_bridge_and_guards(methods_page):
    page = methods_page.replace("this.submit(this.key)", "this.send(this.key)")
    result = await trace(page)
    assert len(result["locations"]) == 1
    assert result["locations"][0]["guard_spans"] == [{"start_line": 7, "end_line": 7}]
    assert [r["call_line"] for r in result["method_locations"]] == [10, 14]
    assert result["method_locations"][-1]["event_line"] == 13
    assert "method_locations" not in await trace(page, depth=1)
    narrow = await trace(page, limit=1)
    assert narrow["limited"] and "method_locations" not in narrow


@pytest.mark.parametrize(
    "replacement",
    [
        "other.submit(this.key)",
        "this.other.submit(this.key)",
        "this['submit'](this.key)",
        "rows.map(x => this.submit(x))",
        "// this.submit(this.key)",
        "'this.submit(this.key)'",
        "this.submit.bind(this)",
        "function nested() { this.submit('x') }",
    ],
)
def test_struct_trace_ignores_indirect_calls_and_other_owners(methods_page, replacement):
    code = (
        methods_page.replace("this.submit(this.key)", replacement)
        + """
@Component
struct Other {
  submit(key: string) {}
  build() { Button('not ours').onClick(() => this.submit('wrong')) }
}
"""
    )
    report = module.method_callers(
        code.encode(),
        "Confirm.ets",
        "snap.Confirm.submit",
        "10-10",
        2,
        6,
    )
    assert report == {"locations": [], "limited": False}


def test_method_recursion_ambiguity_and_fallback(methods_page, monkeypatch):
    def sites(page):
        return module.method_callers(page.encode(), "Confirm.ets", "snap.Confirm.send", "6-9", 2, 6)

    recursive = methods_page.replace("sendJob(key.trim())", "this.send(key)")
    assert len(sites(recursive)["locations"]) == 2
    assert sites(methods_page.replace("  build()", "  send() {}\n  build()")) is None
    assert sites(methods_page + "{") is None
    assert sites(methods_page + " " * module.MAX_FILE_BYTES) is None
    monkeypatch.setattr(module, "ARKTS_LANGUAGE", None)
    assert sites(methods_page) is None


@pytest.mark.parametrize(
    "origin",
    [
        "class Api { static post() {} }",
        "export default class Api { static post() {} } export default class Other {}",
        "export class Api { post() {} }",
        "export class Api { static get post() { return f } }",
        "export class Api { static post = () => {} }",
        "export class Api { static post() {} post() {} }",
        "export class Api { static post() {} } class Api {}",
    ],
)
async def test_static_method_requires_a_unique_export_and_declaration(origin):
    assert (
        await module.static_method_callers(
            {"Api.ts": origin.encode()}, "Api.ts", "snap.Api.post", "1-1", 2, 6
        )
        is None
    )


async def test_static_import_resolution_checks_span_paths_and_parse_budget(monkeypatch):
    contents = {
        "Api.ts": b"export class Api { static post() {} }",
        "Other.ts": b"export class Api { static post() {} }",
        "Wrong.ts": b"import {Api} from './Other'; function bad(){ Api.post() }",
        "Type.ts": b"import type {Api} from './Api'; function bad(){ Api.post() }",
        "Pkg.ts": b"import {Api} from '@pkg/api'; function bad(){ Api.post() }",
        "Caller.ts": b"import {Api} from './Api.js'; function run() { Api.post() }",
        "Duplicate.ts": b"import {Api} from './Api'; function bad(){ Api.post() }",
        "Api/index.ts": b"export class Api { static post() {} }",
    }

    async def scan(lines="1-1"):
        return await module.static_method_callers(contents, "Api.ts", "snap.Api.post", lines, 2, 6)

    assert await scan("1-2") is None
    (site,) = (await scan())["locations"]
    assert site["name"] == "run" and site["resolution"] == "js_to_ts_candidate"
    monkeypatch.setattr(module, "MAX_FILES", 1)
    limited = await scan()
    assert limited["limited"] and not limited["locations"] and limited["parsed_files"] == 1
