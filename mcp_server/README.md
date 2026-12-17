# Harmony Repository MCP Server

This package is the read-only MCP capability boundary between the Mastra
diagnosis runtime and a repository snapshot or the Markdown knowledge base. It
does not orchestrate diagnosis runs and does not expose the web application's
AG-UI stream. The product runtime starts these servers on demand; this README
also documents their standalone stdio entry points.

## Responsibilities

- validate that every inspected path stays inside the authorized workspace;
- list and search allowed HarmonyOS, Python, build/configuration, and documentation files;
- read bounded source ranges;
- parse pasted HiLog output;
- load repository-local business context as untrusted evidence.

## Layout

```text
mcp_server/
├── src/harmony_repo_mcp/
│   ├── server.py       # FastMCP composition and stdio entry point
│   ├── inspector.py    # read-only filesystem boundary
│   ├── schemas.py      # structured tool results
│   └── tools/          # MCP tool registration modules
└── tests/
```

## Run

From the repository root, install the MCP dependencies with `make setup`. Then set the workspace directory and start the standalone stdio server:

```bash
HARMONY_AGENT_MCP_WORKSPACE=/absolute/path/to/snapshot \
  uv run --project mcp_server harmony-repository-mcp
```

The knowledge server is a separate stdio process and reads the repository knowledge tree:

```bash
HARMONY_AGENT_KNOWLEDGE_ROOT=/absolute/path/to/knowledge \
  uv run --project mcp_server harmony-knowledge-mcp
```

The standalone server reads the directory passed in `HARMONY_AGENT_MCP_WORKSPACE` directly; it does not create or verify a snapshot. Use a fixed copy if checks must be repeatable, because changes to that directory can affect later reads. The root [`mcp.json`](../mcp.json) contains a standalone repository-server client configuration for development inspection. The Mastra product runtime uses the same `uv run --project mcp_server ...` entry point but only starts it against the immutable archive snapshot selected by the current conversation's version registry; it has no local-directory binding path.

## Optional built-in code navigation

Static navigation is disabled by default. Choose one backend using the environment of the Runtime or standalone repository server.

- Set `HARMONY_AGENT_CODE_INDEX_MODE=builtin` to use Tree-sitter in the repository process. It ignores the external command and keeps up to 3,200 symbol records and 32 trace queries including their cached pages in memory. Source bytes and syntax trees live only for one request.
- Leave the mode at `fast` and set `HARMONY_AGENT_CODE_INDEX_COMMAND` to the CBM 0.12.1 executable to enable the external index.

In builtin mode, use `get_code_outline` for a known file or `search_code_symbols` for a case-insensitive name substring across `.ts`, `.ets`, `.kt`, `.kts`, `.swift`, `.java`, `.m` and `.mm` files. Check `has_more`, `scan.limited` and `scan.parse_errors` before interpreting a miss. Narrow the file pattern or search by name when the outline is incomplete. Copy the exact `qn` into `trace_code_path` in the same session. Refresh the outline if a symbol has been evicted. A changed snapshot requires a fresh session.

Kotlin navigation uses Tree-sitter Kotlin to index top-level functions and direct class, object or interface methods. It resolves unique same-file calls, `this.method()` calls in the same owner, same-package top-level functions, unique explicitly imported top-level functions, including import aliases, and uniquely resolved singleton `object` calls. It skips unresolved or ambiguous targets and calls shadowed by a parameter or local declaration. Cross-file class receivers, inherited dispatch, companion-object dispatch, star imports, extension resolution and dynamic dispatch are not modeled. Treat these edges as navigation candidates and read the cited source before using them as evidence. The scan reports the active grammar as `kotlin_grammar`.

Swift navigation uses the pinned open-source Tree-sitter Swift grammar to index top-level functions and methods on classes, structs, enums, actors and simple extensions. It resolves explicit same-owner `self.method()` candidates across the type and its extensions, including closures and two-hop inbound/outbound navigation. There must be one visible concrete type and a unique method name across the scanned declarations. Same-name properties, overloads, conditional compilation, unresolved qualified or constrained competing extensions, and conflicting types suppress candidates. Locally declared nested types are distinguished from root-level types with the same name. Cross-file targets respect visible private/fileprivate modifiers. All files share the bounded parse budget. Module membership, inherited lookup, protocol dispatch and runtime dispatch remain unverified. Bare calls and external-type extensions without a visible concrete declaration have no edges. Verify calls and declarations with source reads. The active grammar is reported as `swift_grammar`.

Java navigation uses the pinned Tree-sitter Java grammar to index methods in top-level classes, interfaces, enums and records, along with constructors and methods in anonymous classes enclosed by top-level class members. Anonymous methods receive stable source-order owners such as `Outer$Anonymous1`. Conservative same-owner calls and selected anonymous-to-enclosing calls are available when overload and inheritance checks allow them. Enclosing calls are labeled `lexical_candidate` and need source verification. If the anonymous class's supertype chain leaves the current file, an enclosing edge carries `supertype_resolution="unknown"`. Calls to overridable methods can also appear as candidates with `dispatch="virtual_candidate"`, which records the possible runtime override without claiming a resolved dispatch target. Lambdas, named nested types, complex receivers and external supertype resolution remain outside the current graph. Objective-C navigation uses the pinned Tree-sitter Objective-C grammar to index unique implementation selectors and same-file `[self selector]` candidates. It preserves full selectors, including unnamed selector components, tolerates ordinary preprocessor nodes such as `#import` and `#define`, and suppresses a candidate after `self` is reassigned. Categories, inherited and dynamic dispatch, headers and complex receiver flows require source verification. Objective-C++ files use bounded recovery. Complete error-free Objective-C implementation nodes may remain available when C++ syntax makes the root erroneous, while parse errors and incomplete scope stay visible. This does not provide full Objective-C++ parsing. The active grammars are reported as `java_grammar` and `objc_grammar`.

Kotlin traces parse the target file first, then prioritize an explicitly preferred caller and lexically related imports, declarations and call sites under the shared parse budget. Each trace constructs one Kotlin graph. Lexical matches schedule AST parsing and can block potentially ambiguous bindings. They cannot independently establish a call edge. The scan remains incomplete when the parse budget is exhausted. See the [Android snapshot replay](../experiments/runtime_audit/REPORT-ANDROID-CART-2026-12-16.md) for a four-call regression in a 1,186-file snapshot and its limits.

A cache hit still reads and hashes the allowed source files. New queries also check the fingerprint after navigation. Verification passes discard each file after hashing it and enforce the same 50,000-file and 256,000,000-byte limits. Scan time scales with workspace size. See the [local benchmark and session checks](../experiments/code_index/REPORT-SCAN-2026-12-15.md).

Traces cover up to two hops and six candidates per direction per response. Inbound results use `locations` for local callers and separate sections for imports, component methods and receivers. Outbound `callees` cover direct local calls, instance calls on `this`, selected relative named imports, and direct `this.field.method()` calls where a relative class import and field type or initializer identify the class. Duplicate local import names are treated as ambiguous and produce no edge in either direction. For outbound edges, `call_line` belongs to `caller_path`, while `path` and the declaration span belong to the callee. Each query shares a parse budget of 64 files and 1,000,000 bytes. Use `search_project_text` for unsupported languages or inconclusive results.

For builtin `trace_code_path` with `direction=inbound`, local, component, imported and receiver calls share up to four pages of direct callers. A page has at most six top-level rows across all sections. A preferred path equal to the target file places local calls first. Read `navigation.caller_page.number` (starting at 1), `direct_only`, `scan_incomplete` and optional `next_cursor`. Pass the cursor as `caller_cursor` in the same session with the same symbol, direction, depth, limit, `expand_components` and `preferred_caller`. A continuation rechecks the snapshot hash and uses the original scan budget. An evicted query must restart from the first page. The cache evicts all pages of a query together.

For builtin `direction=outbound`, if direct callees exceed one page, pass `navigation.callee_page.next_cursor` as `callee_cursor` with the original query parameters. Up to four pages of six direct callees share the same scan budget. A bidirectional trace does not paginate.

When direct outbound edges to multiple targets exceed four pages, a primary row can carry up to five repeated positions in `additional_sites`. Ordinary single-target calls retain location-by-location paging. Use each site's own `call_line` and `call_byte_column`. For object callbacks also use that site's `registration_line`, `property_line` and `callback_line`. The binding, alias, callback property and guard context must match. Factory calls can provide a `receiver_line` instead of a byte column. Always read the specific call before using it as evidence.

Direct pages (`caller_page` and `callee_page`) return only the first hop even if depth two was requested. They keep `scan.limited=true`. A false `scan_incomplete` means the underlying scan reported no additional limit or parse failure. It cannot establish exhaustive coverage. The Runtime automatically follows inbound pages for explicit multi-entry comparisons on HarmonyOS. Outbound continuation requires an explicit tool call. See the [measurements and limitations](../experiments/runtime_audit/REPORT-CALLER-FANOUT-2026-12-15.md).

Builtin navigation can resolve a direct exported function in a single unmerged top-level `export namespace`. Use the qualified name from the outline. The binding `namespace_function` carries `target_namespace_line` and `target_function_line`. A caller inside a namespace has `namespace_name` and `namespace_line`. Check aliases, re-exports and declarations before assuming a match.

A bare call inside the same namespace can resolve to a helper with `binding=namespace_local`. An unexported helper remains private to that namespace.

For `binding=inherited_static`, the caller usually imports a named derived class directly or through a supported local package. With `derived_local=true`, the caller shares the file with `derived_class`. The import span identifies the base and `local` identifies the derived receiver. Check the package export against `derived_path` and read the entire `derived_line` to `derived_end_line` span, including `extends_line`. Verify `base_import_line` through `base_import_end_line` and the alias `base_local`. Use `target_path` inbound or `path` outbound to read `base_class` at `base_line` and the public static method at `base_method_line`. The resolver follows one relative named base import, skips ambiguous or shadowed members and limits the derived class to 160 lines. See the [readback and evaluation](../experiments/runtime_audit/REPORT-INHERITED-CALLERS-2026-12-16.md).

For supported calls inside arrow properties of an object passed directly to a function or constructor, check `registration_line`, `property_line`, `callback_property`, `callback_line` and `call_line`. Expansion stops at the callback. Its execution and timing need separate evidence. Spreads, computed and duplicate keys, and previously stored objects are outside this rule. See the [snapshot results](../experiments/runtime_audit/REPORT-NAMESPACE-CALLERS-2026-12-15.md).

A `FieldInitializer` in a builtin outline identifies a direct member call in an instance field initializer. It supports only outbound traces. Inbound results for the called method carry `caller_kind=field_initializer` and `owner_line`. Read the enclosing declaration and field. Do not infer a method invocation on the field or a runtime instance from this syntax.

For a callback nested in an options callback, `option_callback_line` marks the outer arrow and `callback_line` the nearest one. For direct component method calls, a nested options object can carry `parent_property` and `parent_property_line`. For `then` and `setTimeout`, read `callback_registration_line`, any `outer_callback_lines` and the actual callback. These names describe syntax. They do not establish scheduling or execution.

The builtin ArkTS parser can retain the original tree if every diagnostic is a missing semicolon between a component's `stateStyles` call and an adjacent `.onClick` in a struct's `build`. Both `scan.parse_errors` and `scan.recovered_files` remain visible. Treat results as incomplete and read the original source. When `scan.method_bridge_limited` is true, second-hop component callers overflowed the response.

For a builtin inbound trace with depth two and first-hop calls that fit on one page, pass `navigation.method_page.next_cursor` as `caller_cursor` with unchanged arguments. These pages have `direct_only=false`. The four-page limit includes the first page. Continuations return only `method_navigation.locations` at hop two. Match their path, struct, callee and declaration line to an eligible direct caller on the first page. Field initializers, callbacks and events cannot act as parent methods. Each page retains the original scan flags. Parse errors, incomplete scans, missing pages and unread source ranges remain gaps. If necessary, look up an intermediate method in its own outline and trace it separately. See the [7.106 readback and cost comparison](../experiments/runtime_audit/REPORT-COMPONENT-PAGES-2026-12-16.md).

For builtin inbound depth two, set `expand_components=true` to keep tracing component parents when direct calls span multiple pages. If component sites fit in the remaining budget, `method_page` adds `direct_count`, `total_count` and `page_size`. These count top-level rows within the four-page limit. Read the direct rows first. The boundary page may contain both direct and component rows. A second hop must match a validated parent on the same or an earlier page. Continue with `caller_cursor` and the same expansion flag. Direct-only pages keep the existing `caller_page` contract.

For a distant call in an ArkTS component, `argument_spans` can point to up to six ranges selected by tracing local writes, dependencies and early exits in the same method or callback. The scan follows identifiers inside argument expressions, including method receivers, computed keys, object values and template substitutions. It skips nested function bodies. A pass-through with no selected statements may point to the parameter list. Arguments and preceding statements share a 512-node budget. Each spans at most eight lines, with 24 lines total. The optional `argument_body_fits` hint estimates that a complete method read can fit in one request. Verify the actual delivered range. Read the source to check assignments, branches and early returns. When `argument_context_incomplete` is true, inspect the surrounding body before inferring a value. Even without a warning, these selected statements cannot establish complete control flow.

If the four pages fill up while expanding multiple direct pages, an imported or receiver call may carry one extra `component_site` per distinct parent method. Only a single resolved upstream site qualifies. The child inherits the parent's path and struct. Its callee and declaration line are the parent's `name` and `start_line`. Read the child's own `name`, declaration span, call line, byte column and callback metadata. Check for these sites even on pages preceding `method_navigation`. Count them separately from `total_count`. Missing space for an ordinary second-hop row, multiple sites beyond the cap or a response too large to retain an attachment can leave a scan incomplete. Check the scan flags and verify both hops in source. See the [overflow audit](../experiments/runtime_audit/REPORT-COMPONENT-OVERFLOW-2026-12-16.md).

A nested list click can report `builder`, `builder_line` and `event_line`. Read those lines along with the call. For supported listener, timer, animation and promise callbacks, check the registration expression and the arrow body. A positive `scan.unresolved_component_calls` flags possible gaps in the inspected structs. It does not count verified entrances or establish runtime behavior. See the [cross-page verification](../experiments/runtime_audit/REPORT-UPSTREAM-PAGES-2026-12-16.md).

For local, component and builtin import calls, `call_byte_column` is the one-based UTF-8 byte offset within the line. Preserve distinct locations even when one source window covers several calls. ArkUI list builders can report `callback_kind` (`ForEach` or `LazyForEach`) and `callback_line` for the second argument. The key generator is excluded. Read the registration and call before citing the relationship. Execution requires additional evidence. See the [local caller verification](../experiments/runtime_audit/REPORT-LOCAL-CALLERS-2026-12-15.md).

Relative default imports are supported for static calls and instance fields when the target has a unique inline `export default class Name`. Local names may differ from the class and file names. Supported forms include `import Local from './api'`, `import { default as Local } from './api'` and mixed default and named imports. The binding records `import_kind: "default"`, `imported` (the declared class), `local` (the alias), and `export_line` through `export_end_line` in the target file. For inbound edges use `target_path` to read that span. Check the import, class declaration, field if present, and actual call before citing a binding. Anonymous classes, type-only imports, conflicting defaults and indirect re-exports are outside this resolution rule. See the [readback and paired evaluation](../experiments/runtime_audit/REPORT-DEFAULT-IMPORTS-2026-12-15.md).

Builtin navigation also follows local HarmonyOS packages. The root `oh-package.json5` must explicitly map a scoped package to `file:./directory` in `overrides`. The module manifest must match the package name and point to an existing TS or ETS entry. A single named re-export such as `export { Engine as Client } from './src/Engine'` can bind top-level functions, static calls, direct receiver fields and typed factory calls in both directions. The import may name the package or its unambiguous entry path. Default re-exports, type-only exports, multi-step re-exports and dependency lock resolution are outside this rule.

A scoped package subpath such as `@lib/cards/src/Engine` can resolve to a unique TS or ETS file with a directly exported named function or class. The same local mapping, module name and valid main entry checks apply. A module manifest containing `exports`, ambiguous extensions, directory indexes, traversal and indirect aliases are excluded from this rule. For `package_route.subpath`, verify both manifests, the caller's import, call and the actual declaration. The package main file does not supply a re-export line for this binding.

Explicit exports take priority over `export *`. For a wildcard, the resolver inspects up to 12 relative sources inside the same package on demand. It considers directly exported named functions and classes. Visible name conflicts, nested stars, ambiguous paths, parse errors and exhausted parse budgets prevent resolution. If some source modules are absent, a unique visible candidate can still carry `package_route.reexport_kind="star"` and a positive `unresolved_stars` count. Check missing modules before claiming a unique binding. See the [snapshot and model results](../experiments/runtime_audit/REPORT-STAR-ROUTES-2026-12-15.md).

Builtin inbound and bidirectional traces accept an optional `preferred_caller` with one snapshot-relative TS or ETS path. This changes scan priority while keeping the same search scope and candidate cap. Within a hop, direct calls and single callbacks precede unnamed nested callbacks. Up to three direct arrow arguments on distinct lines are supported. Read `outer_callback_lines` from outermost to innermost, then `callback_line` and the actual call. A callback registration does not prove execution.

For imports through the package entry, use `package_route` to locate the root mapping, module name and main lines, entry re-export and public name. Read those lines plus the caller's import, binding, call and target declaration before citing the relationship. Only builtin mode includes exact `oh-package.json5` files in the snapshot hash. They count toward file and byte limits and appear separately in `index_coverage.package_manifests`. Manifest and entry parsing share the trace budget. See the [readback and cross-platform comparison](../experiments/runtime_audit/REPORT-PACKAGE-ROUTES-2026-12-15.md).

For either backend, install the optional ArkTS grammar after the usual project sync. Run this from the repository root in the same Python environment as the repository server. The pinned source archive requires a C compiler.

```sh
uv pip install --python mcp_server/.venv/bin/python --no-deps --require-hashes -r mcp_server/requirements-arkts.txt
uv run --project mcp_server python -c 'from harmony_repo_mcp.import_callers import ARKTS_LANGUAGE; assert ARKTS_LANGUAGE'
```

An exact `uv sync` can remove this optional package. Repeat the install after such a sync. The standard MCP startup does not fetch it. Without the grammar, ETS navigation falls back to the TypeScript-compatible subset. Import navigation reports `ets_grammar`, parse errors and truncation. Read the source to verify each call. An event handler in source cannot establish that an event fired on a device. For supported callbacks, optional `guard_spans` point to up to three preceding short if statements that end in a direct return. Check their source and any intervening state changes before drawing conclusions about reachability.

For named ArkUI struct methods, use the full qualified name returned by `get_code_outline` in the same snapshot. An oversized outline can return a `callables_only` projection with an omitted row count. Inbound traces can include `method_navigation` for direct `this.method()` calls within the same struct, including callers of methods that use relative named imports. Depth is capped at two for these supplemental edges. Native counts are unchanged. Dynamic dispatch and other receivers still require separate investigation.

For a two-hop receiver trace, the second caller identifies the intermediate export with `target_path`, `imported`, `method` and `callee_line`. Verify these against the first caller. A conditional call such as `this.vm?.submit()` carries `optional_receiver: true`. It skips the method when the field is null or undefined. Optional method invocation (`this.vm.submit?.()`) is excluded. A direct arrow argument can carry `callback_line`. Expansion stops at callback and event sites. See the [receiver readback report](../experiments/runtime_audit/REPORT-RECEIVER-CHAINS-2026-12-15.md).

For `Alias.shared().send()`, `binding=factory_return` links the imported class to an instance method when the unique public synchronous static factory takes no arguments and explicitly returns its own class. This rule accepts named imports, inline named default classes and supported package routes. It skips optional or computed calls, generic or decorated factories, ambiguous bindings and detected shadowing. Read the caller import, the expression from `receiver_line` through `call_line`, the class export at `export_line` through `export_end_line`, the complete factory at `factory_line` through `factory_end_line`, and the target method. The declared type cannot establish object identity or runtime dispatch.

When outgoing results exceed the cap, repeated calls in the same context may include up to five more positions in `additional_sites`. The planner prioritizes distinct terminal methods over repeated accessors. Check `scan.limited` even when the desired method is present. See the [factory trace and readback results](../experiments/runtime_audit/REPORT-FACTORY-CALLS-2026-12-15.md).

For a named exported class, inbound traces may include `receiver_navigation` for direct `this.field.method()` calls through relative named or default class imports. The binding distinguishes a constructor initializer, a declared type and a reassigned typed field. Read the import, field, assignment and call before interpreting them. Runtime dispatch remains unverified. Matching caller files may use up to 256,000 bytes within the same 1,000,000-byte parse budget.

## Tools

- `list_project_files`
- `search_project_text`
- `read_project_file`
- `parse_hilog`
- `load_business_context`

Repository content is treated as untrusted input. Tool annotations declare all
operations read-only and non-destructive.

### Reading disjoint ranges

For one file, `read_project_file` accepts up to five `additional_ranges` after the usual `start_line` and `end_line`. Each extra range contains those same two line fields. Use ascending, non-overlapping ranges. The response retains the first range at the top level and includes each subsequent range separately in `additional_pages`. Each range has its own actual end line, bounded by EOF. The 400 requested lines and the `max_chars` budget are shared. Batched reads count UTF-16 code units including line numbering and newlines. A range that starts beyond EOF, an invalid order or a budget overflow fails the batch. Request shorter ranges to recover. Never infer coverage of an intervening gap. Single-range requests retain their continuation behavior.

### Source search coverage

`search_project_text` scans up to 5,000 eligible files per window. A page can
end at the match limit (`truncated`), the file limit (`scan_limit_reached`),
or both. Pass `next_cursor` as `cursor` on the same snapshot, query and
`file_glob`, even after an empty page. Match pagination finishes the current
window first. Keep the runtime target fixed. Counts apply to one page and
can overlap when paging through matches. Moving to a later window enumerates
earlier paths again without rereading the earlier windows' file contents.

The runtime counts an empty search as exploration of that client only when
it observes a continuous sequence of empty pages through the end, with files
scanned and no reported read failures. This covers only the requested pattern
and eligible files. A match can guide a source read while other windows remain.
Multi-client comparison and caller prechecks automatically follow up to two
empty windows per search and four extra pages per round, subject to the tool
budget and deadline. Model-initiated searches receive the cursor and a hint.

To audit local archived searches, run from the repository root

```bash
uv run --project mcp_server python mcp_server/scripts/audit_search_windows.py
```

The script uses local traces, a read-only connection to the runtime database
and existing snapshots under `.data/workspaces`. It prints aggregate counts.
It checks the assistant message, earlier source binding in the same trace,
repository IDs, commits and mount paths against the saved snapshot metadata.
It deduplicates by snapshot path, literal and pattern and requires the original
empty first window to reproduce. Replay stops at the first hit, exhaustion,
a read gap or six pages. Compare `first_hit_page_2` and `first_hit_page_3`
with `additional_pages_to_third` to estimate the tool calls for that search
policy in isolation. This measures text retrieval. Determining relevance and
diagnosis accuracy requires separate case review.

In the December 2026 local replay, 58 archived empty searches hit the file
limit. Of those, 45 linked to a saved message and 37 matched snapshot metadata.
All 29 distinct searches reproduced the empty first page. Each had more than
10,000 eligible files. The following costs count additional search calls,
stopping each search at its first match, independently of round budgets.

| Last page allowed | Extra calls | Searches with a match |
| --- | ---: | ---: |
| 1 | 0 | 0 |
| 2 | 29 | 6 |
| 3 | 52 | 8 |
| 6 | 60 | 8 |

The remaining 21 searches exhausted eligible files within the six-page replay.
This sample was selected for empty, limited first pages and used to choose the
precheck limit. It cannot estimate performance across all queries.

## Knowledge MCP

`harmony-knowledge-mcp` loads the Markdown knowledge tree separately from repository evidence.
Facts live at `facts/<domain>/<name>.md`; symptoms remain at `symptoms/<name>.md`.
Entry IDs are globally unique and references resolve across domains.

- `list_symptoms`: symptom names, aliases, and candidate domains.
- `lookup_issue`: default business-symptom entry point; automatic fact fallback and bounded previews
  of the leading candidate and its direct references, avoiding mandatory separate reads.
- `list_knowledge_domains`: domain IDs present in the loaded entries.
- `search_knowledge`: search symptoms, facts, or both; optional `domains` prefer matching domains
  and `shared` at equal text scores. Other domains remain eligible.
- `get_knowledge_entry`: read body pages by stable ID (`offset`, `limit`, `next_offset`), regardless of directory.

Run `make knowledge-validate` from the repository root after editing content. See
[`knowledge/_schema.md`](../knowledge/_schema.md) for layout and metadata constraints.
Domain preferences and matched domains are included in query logs for retrieval evaluation.

## Product runtime

For the complete application flow, start `runtime/` through `make dev-api` or
`make start` from the repository root. The product's Agent and HTTP request path
are owned by Mastra. Python Agent and FastAPI source/tests remain in `agent/`
and `server/` for historical review, but their Python project definitions and
lockfiles have been removed; they are not supported runtime or test entry
points. See the root migration specification for the remaining release gates.
