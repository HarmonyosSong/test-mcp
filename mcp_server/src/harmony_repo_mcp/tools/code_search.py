from __future__ import annotations

from fastmcp import FastMCP

from ..inspector import ProjectInspector
from ..schemas import DEFAULT_SEARCH_LIMIT, SearchPage


def register_code_search_tools(server: FastMCP, inspector: ProjectInspector) -> None:
    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    def list_project_files(
        pattern: str = "**/*",
        limit: int = 100,
        allowed_files: list[str] | None = None,
    ) -> list[str]:
        """List allowed text files inside the authorized repository snapshot.

        allowed_files is an optional exact relative-path allowlist supplied by
        Runtime source routing; normally omit it.
        """
        return inspector.list_project_files(pattern, limit, allowed_files=allowed_files)

    @server.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
    def search_project_text(
        query: str,
        file_glob: str = "**/*",
        limit: int = DEFAULT_SEARCH_LIMIT,
        cursor: str | None = None,
        allowed_files: list[str] | None = None,
    ) -> SearchPage:
        """Search snapshot text files for a literal, case-insensitive string.

        file_glob is matched recursively (e.g. "*.h" matches all subdirectories and
        "**/dir/**" is normalized to "**/dir/**/*"). Pass next_cursor with the same
        query, file_glob and allowed_files to continue, even on an empty page.
        A scan limit or unreadable files leave the search incomplete.
        Excerpts are verbatim slices of at most 500 characters around the
        first match on each line. Read the file to inspect the complete statement.
        allowed_files is an optional exact relative-path allowlist supplied by Runtime
        source routing; normally omit it.
        """
        return inspector.search_project_text(
            query, file_glob, limit, cursor=cursor, allowed_files=allowed_files
        )
