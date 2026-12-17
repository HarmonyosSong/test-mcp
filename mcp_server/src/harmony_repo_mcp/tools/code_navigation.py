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
    ) -> dict:
        """Search the snapshot's optional code graph for symbol/text candidates.

        Results locate code only. Always call read_project_file before treating a
        result as an observed source fact or citing it in a diagnosis report.
        """
        return await backend.search_symbols(query, file_pattern=file_pattern, limit=limit)

    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    async def get_code_outline(relative_path: str, limit: int = 100) -> dict:
        """List indexed symbols in one snapshot file; this is navigation, not evidence."""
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
        """Find static callers or callees. Builtin inbound traces may prioritize
        one exact relative TS/ETS/Kotlin preferred_caller path without excluding other files.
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
