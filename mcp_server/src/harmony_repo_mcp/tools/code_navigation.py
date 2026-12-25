from __future__ import annotations

from fastmcp import FastMCP

from ..code_index import CodeIndexBackend

CODE_NAVIGATION_TOOL_NAMES = [
    "search_code_symbols",
    "get_code_outline",
    "trace_code_path",
]


def register_code_navigation_tools(server: FastMCP, backend: CodeIndexBackend) -> None:
    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    async def search_code_symbols(
        query: str,
        file_pattern: str = "**/*",
        limit: int = 20,
        allowed_files: list[str] | None = None,
    ) -> dict:
        """Search the snapshot's optional code graph for callable symbol candidates.

        Builtin search indexes callable declarations and field initializers only;
        class/interface/struct/enum declarations are not searchable here. An empty
        result does not mean the class or file is absent: use search_project_text
        to locate a class/file, then get_code_outline for exact qn values. Copy a
        returned qn directly into trace_code_path.function_name. Results locate
        code only; always call read_project_file before treating a result as an
        observed source fact or citing it in a diagnosis report.
        allowed_files is an optional exact relative-path allowlist supplied by Runtime
        source routing; normally omit it.
        """
        return await backend.search_symbols(
            query, file_pattern=file_pattern, limit=limit, allowed_files=allowed_files
        )

    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    async def get_code_outline(relative_path: str, limit: int = 100) -> dict:
        """List indexed callable symbols in one snapshot file; navigation only.

        The returned qn values are session-scoped identifiers accepted directly by
        trace_code_path.function_name. If parse_errors are reported or the result is
        empty, fall back to search_project_text and read_project_file.
        """
        return await backend.file_outline(relative_path, limit=limit)

    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    async def trace_code_path(
        function_name: str,
        direction: str = "inbound",
        depth: int = 1,
        limit: int = 20,
        preferred_caller: str | None = None,
        caller_cursor: str | None = None,
        callee_cursor: str | None = None,
        expand_components: bool = False,
    ) -> dict:
        """Find static callers or callees. function_name must be the exact qn
        returned by search_code_symbols or get_code_outline in this session;
        bare method names and file names are not accepted. Builtin inbound traces may prioritize
        one exact relative supported-source preferred_caller path (not a basename)
        without excluding other files.
        For more direct callers pass navigation.caller_page.next_cursor
        or for component upstream calls pass navigation.method_page.next_cursor
        as caller_cursor. For outbound use navigation.callee_page.next_cursor as
        callee_cursor. Keep all other arguments unchanged. Check additional_sites
        for repeated calls and their own callback and registration lines.
        For inherited_static verify derived_path, the base import and the
        declaring class. FieldInitializer symbols support outbound only.
        For builtin inbound depth 2, expand_components also follows component
        callers when direct calls span several pages. Check component_site on
        direct rows for a same-struct caller of that method. Match each second hop to
        a direct parent on this or an earlier page. Recovered syntax is partial.
        If incomplete, trace the intermediate method separately. For variable
        arguments, argument_spans may locate preceding statements. Check the
        method body for missing context if argument_context_incomplete is set.
        Verify every call in source.
        """
        return await backend.trace(
            function_name, direction=direction, depth=depth, limit=limit,
            preferred_caller=preferred_caller,
            caller_cursor=caller_cursor,
            callee_cursor=callee_cursor,
            expand_components=expand_components,
        )
