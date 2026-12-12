from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

import httpx
from mcp.server.fastmcp import FastMCP
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Mount, Route

from memory_core import __version__
from memory_core.build import STARTUP_BUILD_ID
from memory_core.mcp.client import MemoryCoreApiClient
from memory_core.mcp.settings import McpSettings
from memory_core.mcp.tools import register_tools

SERVER_INSTRUCTIONS = (
    "Use search before fetch when an item id is unknown. Use "
    "memory_fetch_record_revision when a Record Link pins target_revision_no or an exact "
    "historical snapshot is required. Read tools never change data. "
    "Call the matching memory_propose_* tool only after the user explicitly asks to save, "
    "update, or archive something in Memory Core; proposal tools create pending candidates "
    "and cannot approve them. New domain data should use its matching typed Batch tool, even "
    "for one item; use memory_propose_media_experience_batch for one or more Galgame, Anime, "
    "or Manga experiences. Batch Items commit independently, so a partially_applied Batch can "
    "contain both verified formal writes and failed Items. Use memory_propose_change_set only "
    "when the user explicitly needs all operations to commit or roll back as one transaction; "
    "prefer memory_propose_cocktail_change_set for typed Cocktail Recipe, Tasting, and "
    "user-confirmed Preference operations until a Cocktail Batch profile exists. Use only "
    "registered op:<op_id> references and do not infer preference records from unrelated "
    "facts. Before approval, "
    "show the exact candidate and review digest, prepare a short-lived review challenge, "
    "then call memory_approve_candidate only after a separate explicit user instruction "
    "to apply that exact candidate. Viewing, editing, summarizing, or creating a candidate "
    "is not approval. After approval, inspect Batch execution counts and verify every returned "
    "formal result_ref; partially_applied never means that successful Items were rolled back. "
    "A permanent failed Item such as version_conflict requires a new Batch. "
    "Never place secrets in Memory Core."
)


@dataclass(slots=True)
class MemoryCoreMcpRuntime:
    server: FastMCP
    api_client: MemoryCoreApiClient
    review_api_client: MemoryCoreApiClient | None


def build_runtime(
    settings: McpSettings,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> MemoryCoreMcpRuntime:
    api_client = MemoryCoreApiClient(settings, transport=transport)
    review_api_client = (
        MemoryCoreApiClient(
            settings,
            client_token=settings.review_client_token,
            transport=transport,
        )
        if settings.review_client_token is not None
        else None
    )
    server = FastMCP(
        name="memory-core-mcp",
        instructions=SERVER_INSTRUCTIONS,
        host=settings.host,
        port=settings.port,
        streamable_http_path="/mcp",
        json_response=True,
        stateless_http=True,
        log_level=settings.log_level,
    )
    register_tools(
        server,
        api_client,
        review_client=review_api_client,
        max_content_chars=settings.max_content_chars,
        expose_legacy_candidate_tool=settings.expose_legacy_candidate_tool,
    )
    return MemoryCoreMcpRuntime(
        server=server,
        api_client=api_client,
        review_api_client=review_api_client,
    )


def create_http_app(runtime: MemoryCoreMcpRuntime) -> Starlette:
    @asynccontextmanager
    async def lifespan(_app: Starlette) -> AsyncIterator[None]:
        try:
            async with runtime.server.session_manager.run():
                yield
        finally:
            await runtime.api_client.close()
            if runtime.review_api_client is not None:
                await runtime.review_api_client.close()

    async def health(_request: Request) -> JSONResponse:
        backend_ok = await runtime.api_client.health()
        return JSONResponse(
            {
                "status": "ok" if backend_ok else "degraded",
                "service": "memory-core-mcp",
                "version": __version__,
                "build_id": STARTUP_BUILD_ID,
                "buildId": STARTUP_BUILD_ID,
                "backend": "ok" if backend_ok else "unavailable",
                "mcp_endpoint": "/mcp",
                "review_tools": "enabled" if runtime.review_api_client is not None else "disabled",
            },
            status_code=200 if backend_ok else 503,
        )

    return Starlette(
        routes=[
            Route("/health", health, methods=["GET"]),
            Mount("/", app=runtime.server.streamable_http_app()),
        ],
        lifespan=lifespan,
    )
