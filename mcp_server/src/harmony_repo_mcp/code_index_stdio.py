"""Private, sequential MCP transport for one repository's optional index."""

from __future__ import annotations

import asyncio
import json
import os
import signal
from pathlib import Path
from typing import Any

import anyio

MAX_PROCESS_OUTPUT_BYTES = 512_000
PROTOCOL_VERSION = "2025-03-26"


class CodeIndexUnavailable(RuntimeError):
    """Optional backend failure; never interpret it as no code matches."""


class IndexWorker:
    """Only the backend may issue requests, serialized by its snapshot lock.

    Each exchange is newline-delimited JSON-RPC with a bounded response. Do
    not pass through server instructions, prompts, or requests to the client.
    """

    def __init__(self) -> None:
        self._process: asyncio.subprocess.Process | None = None
        self._sequence = 0

    @property
    def running(self) -> bool:
        return self._process is not None and self._process.returncode is None

    async def start(self, command: tuple[str, ...], cwd: Path, env: dict[str, str]) -> None:
        try:
            self._process = await asyncio.create_subprocess_exec(
                *command, cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                limit=MAX_PROCESS_OUTPUT_BYTES, start_new_session=os.name != "nt",
            )
        except OSError as exc:
            raise CodeIndexUnavailable("code_index_unavailable: cannot start backend") from exc
        hello = await self._request("initialize", {
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {},
            "clientInfo": {"name": "harmony-repository-mcp", "version": "0.1.0"},
        })
        info = hello.get("serverInfo")
        if (hello.get("protocolVersion") != PROTOCOL_VERSION or not isinstance(info, dict)
                or info.get("name") != "codebase-memory-mcp" or info.get("version") != "0.12.1"):
            raise CodeIndexUnavailable("code_index_unsupported: unexpected MCP handshake")
        await self._send({"method": "notifications/initialized", "params": {}})

    async def call(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return await self._request("tools/call", {"name": name, "arguments": arguments})

    async def _send(self, body: dict[str, Any]) -> None:
        proc = self._process
        if not self.running or not proc or not proc.stdin:
            raise CodeIndexUnavailable("code_index_unavailable: worker stopped")
        message = json.dumps({"jsonrpc": "2.0", **body}, ensure_ascii=False)
        proc.stdin.write(message.encode() + b"\n")
        await proc.stdin.drain()

    async def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._sequence += 1
        await self._send({"id": self._sequence, "method": method, "params": params})
        assert self._process and self._process.stdout
        remaining = MAX_PROCESS_OUTPUT_BYTES
        while remaining:
            try:
                raw = await self._process.stdout.readline()
            except ValueError as exc:
                raise CodeIndexUnavailable("code_index_output_limit: oversized response") from exc
            remaining -= len(raw)
            if remaining < 0:
                break
            if not raw or not raw.endswith(b"\n"):
                raise CodeIndexUnavailable("code_index_protocol_error: unexpected EOF")
            try:
                message = json.loads(raw)
            except (ValueError, RecursionError) as exc:
                raise CodeIndexUnavailable("code_index_protocol_error: invalid JSON") from exc
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
                raise CodeIndexUnavailable("code_index_protocol_error: invalid envelope")
            if "id" not in message and str(message.get("method", "")).startswith("notifications/"):
                continue
            if (type(message.get("id")) is not int or message["id"] != self._sequence
                    or "method" in message or "error" in message
                    or not isinstance(message.get("result"), dict)):
                raise CodeIndexUnavailable("code_index_protocol_error: invalid RPC response")
            return message["result"]
        raise CodeIndexUnavailable("code_index_output_limit: response budget exceeded")

    async def close(self) -> None:
        proc, self._process = self._process, None
        if proc is None:
            return
        with anyio.CancelScope(shield=True):
            if proc.stdin:
                proc.stdin.close()
            # Drain pending output so a full pipe cannot block process.wait().
            async def drain() -> None:
                if proc.stdout:
                    while await proc.stdout.read(16_384):
                        pass

            reader = asyncio.create_task(drain())
            try:
                for force in (False, True):
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=0.4 if not force else 1)
                        return
                    except TimeoutError:
                        try:
                            if os.name != "nt":
                                os.killpg(proc.pid, signal.SIGKILL if force else signal.SIGTERM)
                            elif force:
                                proc.kill()
                            else:
                                proc.terminate()
                        except ProcessLookupError:
                            pass
                await proc.wait()
            finally:
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
