from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
import json
import os
import re
from pathlib import Path
import sys
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from uuid import UUID

import launcher_transport

import anyio
import mcp.types as mcp_types
from mcp.server.lowlevel import Server
from mcp.server.stdio import stdio_server
from mcp.shared.exceptions import MCPError


def _configure_stdio() -> None:
    """Keep MCP stdio traffic UTF-8 on Windows and other non-UTF-8 shells."""
    for stream_name, errors in (
        ("stdin", "replace"),
        ("stdout", "strict"),
        ("stderr", "backslashreplace"),
    ):
        stream = getattr(sys, stream_name, None)
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors=errors)
            except Exception:
                pass


_configure_stdio()


SERVER_NAME = "omi-search-mcp"
SERVER_VERSION = "1.2.0"
SERVER_TITLE = "OMI_search MCP Adapter"
SERVER_INSTRUCTIONS = (
    "Use omi_ask as the canonical read-only OMI entry point. "
    "Use omi_read_refresh_status for a returned background refresh job. "
    "The adapter maps MCP fields to POST /api/ai/ask, fixes "
    "allow_llm=false and allow_write=false, and returns the unchanged "
    "omi.decision.v4 envelope. OMI backend owns all market and answer "
    "judgment. OMI intentionally combines bounded background collection, cached "
    "evidence and on-demand acquisition; full-market real-time coverage is not "
    "guaranteed. Missing, stale or partial cached evidence can be normal and "
    "is not by itself a provider or backend failure. For current instrument "
    "research, request authorized bounded on-demand acquisition when needed; "
    "use require_live when fresh live evidence is essential, and verify the "
    "resulting timestamps, coverage, usability and refresh reconciliation. "
    "Do not diagnose a system failure from a cache miss alone. "
    "For CURRENT Taiwan preopen single-stock quote questions "
    "(盤前/試撮/試搓), callers should explicitly select quote.auction as primary: "
    'selection={"include":["quote.auction"],"optional":["quote.snapshot",'
    '"quote.order_book","data.freshness"]}. Preserve the original question. '
    "When a live update is intended and user authorization and policy permit, "
    "use realtime_policy=prefer_live, refresh_if_missing=true (boolean), and a "
    "bounded tool_budget, e.g. max_calls=3, max_external_fetches=2, "
    "max_total_seconds=20. Keep refresh_if_missing=false for cache-only, "
    "retrospective, or explicit no-refresh requests. It defaults to false; "
    "the adapter never infers refresh permission from question text or target. "
    "Refresh permission does not guarantee an auction value. For NO_SNAPSHOT, "
    "use v4 evidence and execution.refresh_reconciliation to distinguish an "
    "unfetched cache from provider unavailable or indicative match unavailable; "
    "a cache miss alone does not prove no market data. A follow-up refresh "
    "requires the same live intent, user authorization and policy permission. "
    "Use daily.ohlcv for official daily bars and quote.snapshot for intraday observations. After job completion reread cache-only using resume. If resume is null, use the original job.resume or original target, date and interval identified by resume_requirements. For the Taiwan "
    "dashboard, call omi_read_tw_market_dashboard before "
    "omi_open_tw_market_dashboard. For a new workspace use omi_open_tw_workspace_v4, which opens "
    "an immediate shell with optional initial selection and independent cache-only panes. "
    "Its trading workspace creates USER_SPACE/MANUAL records owned by MCP, and preserves legacy AGENT records through "
    "the fixed candidate tools. This is separate from market allow_write=false and SYNTHETIC rehearsal. "
    "Only the Orders page's explicit single confirmation may call exact-version/digest confirm or approve. "
    "Draft/preview and prepare do not send orders. Broker desk routes may be unavailable until Backend adoption. "
    "Candidate writes are never automatically retried; unidentified create timeout remains unknown "
    "even after a successful list read. "
    "Runtime management is a separate protected exception: read status first; only "
    "call omi_restart_backend, omi_start_backend, omi_recover_failed_start or omi_upgrade_db_schema "
    "on explicit chat user intent for that operation, with the observed launcher owner UUID, "
    "a new request UUID and its fixed literal confirmation. No local Windows human approval: "
    "authorization is the remote user instruction plus a dedicated token and OS-pinned same-user Launcher. "
    "Launcher lifecycle, writer and schema safety gates still apply. Accepted/HTTP 202 is not completion. "
    "After an unknown outcome, read omi_read_runtime_operation with the same request "
    "UUID; never automatically resubmit or generate a replacement UUID."
)
API_BASE_URL = (
    os.environ.get("OMI_SEARCH_API_BASE_URL")
    or os.environ.get("OMI_API_BASE_URL")
    or "http://127.0.0.1:8400"
).rstrip("/")
AI_TRUST_TOKEN = (
    os.environ.get("OMI_SEARCH_AI_TRUST_TOKEN")
    or os.environ.get("OMI_MCP_AI_TRUST_TOKEN")
    or os.environ.get("OMI_AI_TRUST_TOKEN")
    or ""
).strip()
AI_TRUST_TOKEN_HEADER = "X-OMI-AI-Trust-Token"
TW_DASHBOARD_RESOURCE_URI = "ui://omi/tw-market-dashboard/v2.html"
TW_WORKSPACE_RESOURCE_URI = "ui://omi/tw-workspace/v1.html"
TW_WORKSPACE_V2_RESOURCE_URI = "ui://omi/tw-workspace/v2.html"
TW_WORKSPACE_V3_RESOURCE_URI = "ui://omi/tw-workspace/v3.html"
TW_WORKSPACE_V4_RESOURCE_URI = "ui://omi/tw-workspace/v4.html"
TW_DASHBOARD_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"
TW_DASHBOARD_SNAPSHOT_PATH = Path(__file__).with_name(
    "tw_market_dashboard_contract_snapshot.json"
)
TW_DASHBOARD_WIDGET_PATH = (
    Path(__file__).resolve().parent
    / "ui"
    / "tw-market-dashboard"
    / "dist"
    / "index.html"
)


def _tw_workspace_v4_resource_uri(widget_bytes: bytes | None = None) -> str:
    """Address the published bytes, not an application or adapter version."""
    if widget_bytes is None:
        try:
            widget_bytes = TW_DASHBOARD_WIDGET_PATH.read_bytes()
        except OSError:
            # Source snapshots do not contain dist until the Owner builds it.
            # Import/discovery remains available; resource reads still fail closed.
            return TW_WORKSPACE_V4_RESOURCE_URI
    return f"ui://omi/tw-workspace/v4/{sha256(widget_bytes).hexdigest()}.html"


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, str(default)))
    except ValueError:
        return default


API_TIMEOUT_SECONDS = _env_int("OMI_SEARCH_API_TIMEOUT_SECONDS", 90)
SCHEMA_TIMEOUT_SECONDS = _env_int("OMI_SEARCH_SCHEMA_TIMEOUT_SECONDS", 2)
ALLOWED_MODES = {"data_only", "brief", "full"}
FORWARDED_FIELDS = (
    "intents",
    "output",
    "realtime_policy",
    "selection",
    "continuation",
    "tool_budget",
    "refresh_policy",
    "strategy_profile",
    "analysis_horizon",
    "branch_days",
    "rank_by",
    "sort_order",
    "market_limit",
    "context_limit",
    "include_children",
    "enabled_only",
    "conversation_context",
    "position_context",
    "market_data_params",
    "payload_level",
    "diagnostics_level",
)


def _has_input_field(schema: Any, name: str) -> bool:
    return (isinstance(schema, dict) and schema.get("type") == "object"
            and isinstance(schema.get("properties"), dict) and name in schema["properties"])


def _load_public_contract_snapshot() -> dict[str, Any]:
    snapshot_path = Path(__file__).with_name("public_contract_snapshot.json")
    try:
        payload = json.loads(snapshot_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {}
    if (
        not isinstance(payload, dict)
        or payload.get("schema_version")
        != "omi.mcp.public_contract_snapshot.v1"
        or not _has_input_field(payload.get("ask_input_schema"), "question")
    ):
        return {}
    return payload


PUBLIC_CONTRACT_SNAPSHOT = _load_public_contract_snapshot()


def _load_tw_dashboard_contract_snapshot() -> dict[str, Any]:
    try:
        payload = json.loads(
            TW_DASHBOARD_SNAPSHOT_PATH.read_text(encoding="utf-8")
        )
    except (OSError, UnicodeError, json.JSONDecodeError):
        return {}
    if (
        not isinstance(payload, dict)
        or payload.get("schema_version")
        != "omi.mcp.tw_market_dashboard_snapshot.v1"
        or not isinstance(payload.get("digest"), str)
    ):
        return {}
    unsigned = {key: value for key, value in payload.items() if key != "digest"}
    encoded = json.dumps(
        unsigned,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    if sha256(encoded).hexdigest() != payload["digest"]:
        return {}
    for key in (
        "dashboard_output_schema",
        "symbol_search_output_schema",
        "stock_detail_output_schema",
    ):
        if not isinstance(payload.get(key), dict):
            return {}
    return payload


TW_DASHBOARD_CONTRACT_SNAPSHOT = _load_tw_dashboard_contract_snapshot()


def _fallback_ask_source() -> dict[str, Any] | None:
    schema = PUBLIC_CONTRACT_SNAPSHOT.get("ask_input_schema")
    if not isinstance(schema, dict):
        return None
    return {
        "name": "omi.ask",
        "title": "Ask OMI",
        "description": "Read the canonical OMI decision envelope.",
        "input_schema": schema,
    }


def _fallback_refresh_status_source() -> dict[str, Any]:
    return {
        "name": "omi.read_refresh_status",
        "title": "Read OMI Refresh Status",
        "description": (
            "Read one redacted ai.tool_refresh background job. Operation "
            "completion requires a cache-only evidence reread. If resume is null, use "
            "the original caller's job.resume or original target and resume_requirements."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "integer",
                    "minimum": 1,
                }
            },
            "required": ["job_id"],
            "additionalProperties": False,
        },
    }


def _adapter_ask_schema(source_schema: Any) -> dict[str, Any]:
    schema = deepcopy(source_schema) if isinstance(source_schema, dict) else {}
    if schema.get("type") != "object":
        raise ValueError("Invalid omi.ask schema")

    properties = schema.setdefault("properties", {})
    if not isinstance(properties, dict):
        properties = {}
        schema["properties"] = properties

    # These are adapter trust-boundary values, not caller-selectable semantics.
    for name in (
        "allow_external_fetch",
        "allow_llm",
        "allow_write",
        "caller_profile",
    ):
        properties.pop(name, None)

    properties["mode"] = {
        "type": "string",
        "enum": sorted(ALLOWED_MODES),
        "default": "data_only",
        "description": (
            "Read-only OMI answer mode. analysis and report are intentionally "
            "not exposed by this adapter."
        ),
    }
    properties["refresh_if_missing"] = {
        "type": "boolean",
        "default": False,
        "description": (
            "Explicitly allow the trusted OMI backend to attempt bounded external "
            "refresh only when a live update is intended and user authorization and "
            "policy permit. Full-market real-time coverage is intentionally not "
            "guaranteed; missing, stale or partial cache data can be expected. "
            "For current instrument research, explicitly enable this flag with "
            "a bounded budget when acquisition is needed; use require_live when "
            "fresh live evidence is essential. Verify refreshed evidence and "
            "execution.refresh_reconciliation before using it or diagnosing failure. "
            "For CURRENT Taiwan preopen single-stock quotes, select "
            "quote.auction as primary (selection.include); optionally add "
            "quote.snapshot, quote.order_book, data.freshness (selection.optional). "
            "Use realtime_policy=prefer_live, literal boolean true and a bounded "
            "tool_budget, e.g. max_calls=3, max_external_fetches=2, max_total_seconds=20. "
            "Keep false for cache-only, retrospective, or explicit no-refresh requests. "
            "Default false; only literal boolean true enables permission. The adapter "
            "never infers this value from the question or target. Permission does not "
            "guarantee an auction value; consult v4 evidence and "
            "execution.refresh_reconciliation for the authoritative reason."
        ),
    }
    properties["include_raw"] = {
        "type": "boolean",
        "default": True,
        "deprecated": True,
        "description": (
            "Compatibility-only transport flag. The adapter always returns the "
            "unchanged canonical omi.decision.v4 envelope."
        ),
    }

    market_data_params = properties.get("market_data_params")
    market_properties = (
        market_data_params.get("properties")
        if isinstance(market_data_params, dict)
        else None
    )
    if isinstance(market_properties, dict):
        include_intraday = market_properties.get("include_intraday")
        intraday_limit = market_properties.get("intraday_limit")
        if isinstance(include_intraday, dict):
            properties["include_intraday"] = {
                **deepcopy(include_intraday),
                "description": (
                    "Compatibility alias for "
                    "market_data_params.include_intraday."
                ),
            }
        if isinstance(intraday_limit, dict):
            properties["intraday_limit"] = {
                **deepcopy(intraday_limit),
                "description": (
                    "Compatibility alias for "
                    "market_data_params.intraday_limit."
                ),
            }

    schema["required"] = ["question"]
    schema["additionalProperties"] = False
    return schema


def _shortcut_input_schema(
    ask_schema: dict[str, Any],
    specific_properties: dict[str, Any],
    *,
    required: list[str] | None = None,
) -> dict[str, Any]:
    ask_properties = ask_schema.get("properties")
    ask_properties = ask_properties if isinstance(ask_properties, dict) else {}
    common_names = (
        "question",
        "realtime_policy",
        "selection",
        "continuation",
        "refresh_if_missing",
        "tool_budget",
        "refresh_policy",
        "payload_level",
        "diagnostics_level",
        "include_intraday",
        "intraday_limit",
        "conversation_context",
        "position_context",
        "market_data_params",
        "include_raw",
    )
    properties = {
        name: deepcopy(ask_properties[name])
        for name in common_names
        if name in ask_properties
    }
    # Existing callers can still forward every selection. The canonical tool
    # advertises the complete registry and Backend validates the selection.
    if "selection" in properties:
        properties["selection"] = {
            "type": "object",
            "description": "Optional Backend selection. Use omi_ask for the full capability and parameter schema.",
        }
    properties.update(deepcopy(specific_properties))
    schema: dict[str, Any] = {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
    }
    if required:
        schema["required"] = list(required)
    return schema


def _read_only_annotations() -> dict[str, bool]:
    return {
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": False,
    }


def _build_tw_dashboard_tools() -> list[dict[str, Any]]:
    snapshot = TW_DASHBOARD_CONTRACT_SNAPSHOT
    if not snapshot:
        return []
    dashboard_schema = deepcopy(snapshot["dashboard_output_schema"])
    symbol_schema = deepcopy(snapshot["symbol_search_output_schema"])
    detail_schema = deepcopy(snapshot["stock_detail_output_schema"])
    annotations = _read_only_annotations()
    return [
        {
            "name": "omi_read_tw_market_dashboard",
            "title": "Read OMI Taiwan Market Dashboard",
            "description": (
                "Read the cache-only backend-owned Taiwan market dashboard. "
                "Returns session, freshness, breadth, groups, watchlist, and "
                "truthfully provisional index estimates without rendering UI."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "watchlist_group_id": {
                        "type": "integer",
                        "minimum": 1,
                    },
                    "include_watchlist_children": {
                        "type": "boolean",
                        "default": True,
                    },
                    "watchlist_limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "default": 40,
                    },
                    "group_limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                        "default": 8,
                    },
                },
                "additionalProperties": False,
            },
            "outputSchema": dashboard_schema,
            "annotations": deepcopy(annotations),
        },
        {
            "name": "omi_open_tw_market_dashboard",
            "title": "Open OMI Taiwan Market Dashboard",
            "description": (
                "Render a dashboard returned by omi_read_tw_market_dashboard. "
                "Call the data tool first, then pass its complete structured "
                "content unchanged as this tool's arguments."
            ),
            "inputSchema": deepcopy(dashboard_schema),
            "outputSchema": deepcopy(dashboard_schema),
            "annotations": deepcopy(annotations),
            "_meta": {
                "ui": {"resourceUri": TW_DASHBOARD_RESOURCE_URI},
                "openai/outputTemplate": TW_DASHBOARD_RESOURCE_URI,
                "openai/toolInvocation/invoking": "Opening Taiwan dashboard…",
                "openai/toolInvocation/invoked": "Taiwan dashboard opened.",
            },
        },
        {
            "name": "omi_search_tw_symbols",
            "title": "Search OMI Taiwan Symbols",
            "description": (
                "Search active Taiwan stock symbols in the OMI local stock "
                "master. This bounded read never refreshes providers."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "keyword": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 80,
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "default": 20,
                    },
                },
                "required": ["keyword"],
                "additionalProperties": False,
            },
            "outputSchema": symbol_schema,
            "annotations": deepcopy(annotations),
        },
        {
            "name": "omi_read_tw_stock_dashboard_detail",
            "title": "Read OMI Taiwan Stock Dashboard Detail",
            "description": (
                "Read cache-only OHLC, backend-computed MA5/20/60, and the "
                "canonical OMI technical report for one active Taiwan stock."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "stock_id": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 20,
                    },
                    "timeframe": {
                        "type": "string",
                        "enum": ["today", "daily", "weekly", "monthly"],
                        "default": "daily",
                    },
                    "bars": {
                        "type": "integer",
                        "minimum": 20,
                        "maximum": 500,
                        "default": 90,
                    },
                },
                "required": ["stock_id"],
                "additionalProperties": False,
            },
            "outputSchema": detail_schema,
            "annotations": deepcopy(annotations),
        },
    ]


TW_DASHBOARD_TOOLS = _build_tw_dashboard_tools()

# Only transport naming differs from the backend-generated catalog. Paths and
# both schemas remain owned by the generator, including future schema changes.
TW_WORKSPACE_ROUTES = {
    tool["name"].replace(".", "_"): deepcopy(tool)
    for tool in TW_DASHBOARD_CONTRACT_SNAPSHOT.get("workspace_tools", [])
}
TW_WORKSPACE_SELECTION_SCHEMA = {
    "type": "object",
    "properties": {
        key: deepcopy(tool["inputSchema"]["properties"][key])
        for tool in TW_WORKSPACE_ROUTES.values()
        for key in ("stock_id", "timeframe", "watchlist_group_id")
        if key in tool["inputSchema"]["properties"]
    },
    "additionalProperties": False,
}


def _build_tw_workspace_tools() -> list[dict[str, Any]]:
    if not TW_WORKSPACE_ROUTES:
        return []
    tools = [
        {**{key: deepcopy(route[key]) for key in (
            "description", "inputSchema", "outputSchema", "annotations"
        )}, "name": name}
        for name, route in TW_WORKSPACE_ROUTES.items()
    ]
    tools.append({
        "name": "omi_open_tw_workspace",
        "title": "Open OMI Taiwan Workspace",
        "description": "Open an immediate Taiwan research shell. Optional initial selection only; no prepared dashboard or backend call is required.",
        "inputSchema": deepcopy(TW_WORKSPACE_SELECTION_SCHEMA),
        "outputSchema": deepcopy(TW_WORKSPACE_SELECTION_SCHEMA),
        "annotations": _read_only_annotations(),
        "_meta": {
            "ui": {"resourceUri": TW_WORKSPACE_RESOURCE_URI},
            "openai/outputTemplate": TW_WORKSPACE_RESOURCE_URI,
        },
    })
    tools.append({
        **deepcopy(tools[-1]),
        "name": "omi_open_tw_workspace_v2",
        "title": "Open OMI Taiwan Workspace v2",
        "_meta": {
            "ui": {"resourceUri": TW_WORKSPACE_V2_RESOURCE_URI},
            "openai/outputTemplate": TW_WORKSPACE_V2_RESOURCE_URI,
        },
    })
    tools.append({
        **deepcopy(tools[-1]),
        "name": "omi_open_tw_workspace_v3",
        "title": "Open OMI Taiwan Workspace v3",
        "_meta": {
            "ui": {"resourceUri": TW_WORKSPACE_V3_RESOURCE_URI},
            "openai/outputTemplate": TW_WORKSPACE_V3_RESOURCE_URI,
        },
    })
    v4_resource_uri = _tw_workspace_v4_resource_uri()
    tools.append({
        **deepcopy(tools[-1]),
        "name": "omi_open_tw_workspace_v4",
        "title": "Open OMI Taiwan Workspace v4",
        "description": "Open the current Taiwan workspace for new tasks, with optional initial selection and independent cache-only panes.",
        "_meta": {
            "ui": {"resourceUri": v4_resource_uri},
            "openai/outputTemplate": v4_resource_uri,
        },
    })
    return tools


def _workspace_response_constants(schema: dict[str, Any]) -> list[dict[str, Any]]:
    """Read envelope constants from generated object/RootModel union schemas.

    Resolve only local definitions; this is a transport identity guard, not a
    replacement for the backend's model validation or the SDK output schema.
    """
    def variants(node: dict[str, Any], seen: frozenset[str]) -> list[dict[str, Any]]:
        if "$ref" in node:
            ref = node["$ref"]
            if not isinstance(ref, str) or not ref.startswith("#/$defs/") or ref in seen:
                raise RuntimeError("Unsupported generated workspace schema reference")
            target = schema.get("$defs", {}).get(ref[len("#/$defs/"):])
            if not isinstance(target, dict):
                raise RuntimeError("Missing generated workspace schema definition")
            return variants(target, seen | {ref})
        if "anyOf" in node:
            return [item for branch in node["anyOf"] for item in variants(branch, seen)]
        constants = {
            key: value["const"] for key, value in node.get("properties", {}).items()
            if "const" in value
        }
        if not all(key in constants for key in ("kind", "version")):
            raise RuntimeError("Generated workspace schema lacks envelope constants")
        return [constants]

    return variants(schema, frozenset())


def _read_tw_workspace(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    route = TW_WORKSPACE_ROUTES[name]
    if route["method"] != "GET":
        raise RuntimeError("Workspace contract must use cache-only GET routes")
    allowed = route["inputSchema"]["properties"]
    if arguments.keys() - allowed.keys():
        raise ValueError("Unknown workspace argument")
    path = route["path"]
    for key in route["path_parameters"]:
        value = arguments.get(key)
        if not isinstance(value, str) or not value:
            raise ValueError(f"Missing path argument: {key}")
        path = path.replace("{" + key + "}", quote(value, safe=""))
    query = {
        key: str(value).lower() if isinstance(value, bool) else value
        for key, value in arguments.items()
        if key not in route["path_parameters"] and value is not None
    }
    if query:
        path += "?" + urlencode(query)
    response = _api_request(route["method"], path)
    if not isinstance(response, dict) or not any(
        all(type(response.get(key)) is type(value) and response[key] == value
            for key, value in constants.items())
        for constants in _workspace_response_constants(route["outputSchema"])
    ):
        raise RuntimeError("OMI backend returned a malformed workspace response")
    return response


RUNTIME_MUTATIONS = {
    "omi_restart_backend": ("RestartBackend", "restart_backend"),
    "omi_start_backend": ("StartBackend", "start_backend"),
    "omi_recover_failed_start": ("RecoverFailedStart", "recover_failed_start"),
    "omi_upgrade_db_schema": ("SchemaUpgrade", "upgrade_schema"),
}


def _build_runtime_tools() -> list[dict[str, Any]]:
    uuid_schema = {"type": "string", "format": "uuid", "pattern": (
        "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
        "[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )}
    tools = [
        {
            "name": "omi_read_runtime_status",
            "title": "Read OMI Runtime Status",
            "description": (
                "Read authoritative omi.runtime-control.v1 status and launcher owner_id UUID. "
                "Preserve serving_backend.writer_preflight, restart.blockers, ownership, readiness "
                "and source loaded identity verbatim. Direct verified Launcher pipe; works without Backend HTTP. "
                "A response does not mean restart ready. No side effects."
            ),
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
            "annotations": _read_only_annotations(),
        },
        {
            "name": "omi_restart_backend",
            "title": "Restart OMI Backend (disruptive)",
            "description": (
                "Disruptive protected operation. Only on an explicit user request to restart "
                "the OMI backend. Read runtime status first and supply its launcher instance "
                "UUID as expected_owner_id, a request UUID and literal confirmation. "
                "A Launcher accepted receipt means queued, not completed. Writer drain or owner mismatch may "
                "block restart. Never auto retry: look up the same request UUID after "
                "timeout/unknown or duplicate requests; do not generate a replacement UUID. "
                "Direct verified Launcher pipe, no Backend HTTP fallback. No local Windows human approval: "
                "explicit chat user intent, dedicated token and OS-pinned same-user Launcher are required. "
                "Launcher owns source compatibility, writer drain and exact stop/start safety gates."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "request_id": deepcopy(uuid_schema),
                    "expected_owner_id": deepcopy(uuid_schema),
                    "confirmation": {"type": "string", "const": "restart_backend"},
                },
                "required": ["request_id", "expected_owner_id", "confirmation"],
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": False, "destructiveHint": True,
                "idempotentHint": True, "openWorldHint": False,
            },
            "_meta": {"omi/runtime-control/disruptive": True},
        },
        {
            "name": "omi_read_runtime_operation",
            "title": "Read OMI Runtime Operation",
            "description": (
                "Read the authoritative durable receipt directly from the verified Launcher pipe, "
                "without Backend HTTP, for an existing request UUID. "
                "Preserve accepted/running/succeeded/failed/blocked/unknown. "
                "Preserve optional backend_preflight, backend_preflight_identity, blockers, null "
                "and opaque extension fields verbatim. Unknown is not permission to resubmit."
            ),
            "inputSchema": {
                "type": "object", "properties": {"request_id": deepcopy(uuid_schema)},
                "required": ["request_id"], "additionalProperties": False,
            },
            "annotations": _read_only_annotations(),
        },
    ]
    for name, title, semantics in (
        ("omi_start_backend", "Start OMI Backend", "Start only an owner-confirmed stopped generation."),
        ("omi_recover_failed_start", "Recover OMI Backend Failed Start",
         "Recover only an owner-confirmed failed-start generation with exact exit proof."),
        ("omi_upgrade_db_schema", "Upgrade OMI DB Schema",
         "Use only the Launcher's configured DB/schema target. Backup, writer lease, migration transaction "
         "and unknown-receipt gates remain owned by Launcher. Caller cannot select paths."),
    ):
        tool = deepcopy(tools[1])
        tool.update(name=name, title=title + " (disruptive)", description=(
            "Disruptive protected operation. Only on explicit chat user intent for this action. "
            "Read runtime status first; supply its expected_owner_id UUID, a new request_id UUID "
            "and the exact literal confirmation. Direct verified Launcher pipe works with Backend absent. "
            "No local Windows human approval: remote user instruction plus dedicated token and "
            "OS-pinned same-user Launcher. " + semantics + " Accepted/HTTP 202 is not completion. "
            "After accepted or unknown, use omi_read_runtime_operation with the same UUID; "
            "never resubmit or generate a replacement UUID. No shell, actor or approval flags."
        ))
        tool["inputSchema"]["properties"]["confirmation"]["const"] = RUNTIME_MUTATIONS[name][1]
        tools.append(tool)
    return tools


CANDIDATE_BASE_PATH = "/api/research/conditional-candidates"
TRADE_PLAN_PATH = "/trade-plans"
TRADE_PLAN_PIN_FIELDS = ("request_id", "expected_revision", "expected_digest")
# Fixed routes only. Backend/Native own validation, journal and broker facts.
CANDIDATE_ROUTES = {
    "omi_list_candidates": ("GET", "", ("after", "limit")),
    "omi_read_candidate": ("GET", "/{id}", ()),
    "omi_read_candidate_revisions": ("GET", "/{id}/revisions", ()),
    "omi_read_candidate_pending": ("GET", "/{id}/pending", ()),
    "omi_read_candidate_monitor_status": ("GET", "/monitor-status", ()),
    "omi_create_candidate": ("POST", "", ("owner_id", "raw")),
    "omi_revise_candidate": ("POST", "/{id}/revisions", ("expected_revision", "raw")),
    "omi_pause_candidate": ("POST", "/{id}/pause", ("expected_revision",)),
    "omi_resume_candidate": ("POST", "/{id}/resume", ("expected_revision",)),
    "omi_cancel_candidate": ("POST", "/{id}/cancel", ("expected_revision",)),
    "omi_revise_candidate_pending": ("POST", "/pending/{id}/revise", ("expected_revision", "price", "quantity")),
    "omi_cancel_candidate_pending": ("POST", "/pending/{id}/cancel", ("expected_revision",)),
    "omi_prepare_candidate_pending": ("POST", "/pending/{id}/prepare", ()),
    "omi_approve_candidate_pending": ("POST", "/pending/{id}/approve", ("expected_revision", "expected_digest")),
    "omi_create_desk_draft": ("POST", "/desk/draft", ("client_intent_id", "symbol", "action", "condition", "lot", "quantity_shares", "price", "market", "protection", "settlement_mode")),
    "omi_read_desk_staged": ("GET", "/desk/staged", ("after", "limit")),
    "omi_read_desk_stage": ("GET", "/desk/staged/{id}", ()),
    "omi_confirm_desk_staged": ("POST", "/desk/staged/{id}/confirm", ("expected_revision", "expected_digest")),
    "omi_read_desk_orders": ("GET", "/desk/order-reports", ()),
    "omi_read_desk_fills": ("GET", "/desk/fills", ()),
    "omi_read_desk_inventory": ("GET", "/desk/inventory", ()),
    "omi_read_desk_status": ("GET", "/desk/status", ()),
    "omi_confirm_desk_review": ("POST", "/desk/reviews/{id}/confirm", ("expected_revision", "expected_digest")),
    "omi_read_desk_order": ("GET", "/desk/executions/{id}", ("market",)),
    "omi_cancel_desk_order": ("POST", "/desk/executions/{id}/cancel-order", ("market",)),
    "omi_revise_order_protection": ("POST", "/desk/executions/{id}/protection", ("market", "rules", "request_id", "expected_revision")),
    "omi_list_trade_plans": ("GET", TRADE_PLAN_PATH, ()),
    "omi_read_trade_plan": ("GET", TRADE_PLAN_PATH + "/{id}", ()),
    "omi_create_trade_plan": ("POST", TRADE_PLAN_PATH, ("plan",)),
    "omi_revise_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/revise", (*TRADE_PLAN_PIN_FIELDS, "plan", "reason")),
    "omi_revise_trade_plan_draft": ("POST", TRADE_PLAN_PATH + "/{id}/revise-draft", (*TRADE_PLAN_PIN_FIELDS, "plan", "reason")),
    "omi_revise_order_protection_draft": ("POST", "/desk/executions/{id}/protection-draft", ("market", "rules", "request_id", "expected_revision")),
    "omi_arm_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/arm", TRADE_PLAN_PIN_FIELDS),
    "omi_pause_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/pause", TRADE_PLAN_PIN_FIELDS),
    "omi_resume_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/resume", TRADE_PLAN_PIN_FIELDS),
    "omi_cancel_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/cancel", TRADE_PLAN_PIN_FIELDS),
    "omi_delete_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/delete", TRADE_PLAN_PIN_FIELDS),
    "omi_enable_protection_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/enable-protection", TRADE_PLAN_PIN_FIELDS),
    "omi_disable_protection_trade_plan": ("POST", TRADE_PLAN_PATH + "/{id}/disable-protection", TRADE_PLAN_PIN_FIELDS),
}


# New writes default to App-only. Visibility relies on the Host enforcing the
# Apps boundary. The two draft routes have narrower Native semantics for all callers.
DRAFT_READBACK = {
    "omi_revise_trade_plan_draft": "omi_read_trade_plan",
    "omi_revise_order_protection_draft": "omi_read_desk_order",
}
MODEL_CANDIDATE_WRITES = frozenset({
    "omi_create_candidate", "omi_revise_candidate", "omi_pause_candidate",
    "omi_resume_candidate", "omi_cancel_candidate", "omi_revise_candidate_pending",
    "omi_cancel_candidate_pending", "omi_prepare_candidate_pending", "omi_create_desk_draft",
    "omi_cancel_desk_order", "omi_create_trade_plan", "omi_pause_trade_plan",
    "omi_cancel_trade_plan", "omi_delete_trade_plan", "omi_disable_protection_trade_plan",
    *DRAFT_READBACK,
})

BROKER_TOOLS = {
    "omi_revise_trade_plan_draft", "omi_revise_order_protection_draft",
    "omi_approve_candidate_pending", "omi_confirm_desk_staged", "omi_confirm_desk_review",
    "omi_read_desk_orders", "omi_read_desk_order", "omi_read_desk_inventory", "omi_read_desk_fills",
    "omi_read_desk_status", "omi_cancel_desk_order", "omi_revise_order_protection",
    "omi_list_trade_plans", "omi_read_trade_plan", "omi_create_trade_plan", "omi_revise_trade_plan",
    "omi_arm_trade_plan", "omi_pause_trade_plan", "omi_resume_trade_plan", "omi_cancel_trade_plan", "omi_delete_trade_plan",
    "omi_enable_protection_trade_plan", "omi_disable_protection_trade_plan",
}


CANDIDATE_DESCRIPTIONS = {
    "omi_list_candidates": "List conditional candidates by cursor. Read a candidate by its returned ID.",
    "omi_read_candidate": "Read one conditional candidate and its current revision.",
    "omi_read_candidate_revisions": "Read the revision history of one conditional candidate.",
    "omi_read_candidate_pending": "Read unsent research pending intents for a candidate.",
    "omi_read_candidate_monitor_status": "Read conditional-candidate monitor status.",
    "omi_create_candidate": "Create a USER_SPACE/MANUAL conditional candidate with MCP provenance.",
    "omi_revise_candidate": "Append a candidate revision using the observed revision and replacement raw intent.",
    "omi_pause_candidate": "Pause monitoring for the specified candidate revision.",
    "omi_resume_candidate": "Resume monitoring for the specified candidate revision.",
    "omi_cancel_candidate": "Cancel this conditional candidate. Broker orders have separate identities.",
    "omi_revise_candidate_pending": "Change price and quantity of an unsent pending intent.",
    "omi_cancel_candidate_pending": "Cancel an unsent pending intent.",
    "omi_prepare_candidate_pending": "Prepare an unsent pending intent and read its revision and digest for review.",
    "omi_approve_candidate_pending": "The single Orders confirmation may submit the prepared pending ID, revision and digest to Native.",
    "omi_create_desk_draft": "Save a local unsent manual stage. Retain client_intent_id for readback.",
    "omi_read_desk_staged": "List local unsent manual stages.",
    "omi_read_desk_stage": "Read a single local stage, current revision and available review information.",
    "omi_confirm_desk_staged": "The single Orders confirmation may submit this stage to Native using its exact revision and digest.",
    "omi_read_desk_orders": "Read Native broker order reports. Use omi_read_desk_order for one execution.",
    "omi_read_desk_fills": "Read broker fill evidence. Preserve partial and unknown observations.",
    "omi_read_desk_inventory": "Read broker account inventory and its completeness by account and position type.",
    "omi_read_desk_status": "Read Native desk readiness and reported availability.",
    "omi_confirm_desk_review": "The single Orders confirmation may submit this Native review ID with its exact revision and digest.",
    "omi_read_desk_order": "Read one broker execution by its original market and ID, including cancellation readback.",
    "omi_cancel_desk_order": "Request broker cancellation once for the exact market and execution ID. Read omi_read_desk_order for the broker outcome. Cancellation leaves plan authorization intact. An active plan may place a replacement. Check the parent plan separately.",
    "omi_revise_trade_plan_draft": "Revise only an unauthorized DRAFT with its exact revision, digest, request ID, full plan and reason. Requires Native draft support. Read the original plan and request receipt.",
    "omi_revise_order_protection_draft": "Edit inactive protection only. Supply complete rules with enabled=false, market, execution ID, request ID and strategy revision. Requires Native draft support. Read the original execution. Never fall back to full revision.",
    "omi_revise_order_protection": "Replace protection rules for one execution using its market, request ID and observed revision. Read back that execution.",
    "omi_list_trade_plans": "Read Taiwan broker-authoritative positions, fixed-limit plans and their reported protection status, including history.",
    "omi_read_trade_plan": "Read a Taiwan trade plan and its broker execution evidence by its original plan ID.",
    "omi_create_trade_plan": "Save an unauthorized Taiwan fixed-limit entry draft or a protection draft for an exact existing position ID. Retain the original plan ID for readback.",
    "omi_revise_trade_plan": "Revise a Taiwan trade plan using its exact revision and digest and a reason.",
    "omi_arm_trade_plan": "Authorize the exact plan revision only from the single explicit user confirmation in the App.",
    "omi_pause_trade_plan": "Pause new entry for this plan. Read back the remaining entry orders and existing protection.",
    "omi_resume_trade_plan": "Resume this exact plan within its existing validity period.",
    "omi_cancel_trade_plan": "Stop entry for the specified plan. Read back remaining entry orders and existing protection.",
    "omi_delete_trade_plan": "Archive the exact plan while preserving trade history and filled-position protection.",
    "omi_enable_protection_trade_plan": "Enable protection for this exact authorized plan. Read back protection readiness and broker orders separately.",
    "omi_disable_protection_trade_plan": "Disable protection for this exact authorized plan. Read back outstanding protection order results.",
}


def _build_candidate_tools() -> list[dict[str, Any]]:
    fields = {
        "market": {"type": "string", "enum": ["TW", "US"]},
        "rules": {"type": "object", "description": "Complete per-order protection rules returned by Backend; changes apply to this execution only."},
        "request_id": {"type": "string", "minLength": 1},
        "plan": {"type": "object", "description": "Complete Backend Trade Plan Spec. Native owns validation and the default validity period."},
        "reason": {"type": "string", "minLength": 1},
        "id": {"type": "string", "minLength": 1},
        "after": {"type": "string"},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
        "owner_id": {"type": "string", "const": "MCP", "description": "Provenance only, fixed MCP for creation; not authentication."},
        "raw": {"type": "object", "description": "New MCP intent is USER_SPACE / MANUAL. Existing AGENT records keep their provenance. Backend owns validation."},
        "expected_revision": {"type": "integer", "minimum": 1},
        "expected_digest": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
        "symbol": {"type": "string", "minLength": 1},
        "action": {"type": "string", "enum": ["Buy", "Sell"]},
        "condition": {"type": "string", "enum": ["CASH", "CASH_SELLING", "MARGIN", "SHORT_SELLING"]},
        "lot": {"type": "string", "enum": ["Common", "Odd", "Shares"]},
        "protection": {"type": "object"},
        "settlement_mode": {"type": "string", "enum": ["TWD", "MUT"]},
        "quantity_shares": {"type": "integer", "minimum": 1, "maximum": 1_000_000_000},
        "client_intent_id": {"type": "string", "minLength": 1, "maxLength": 128, "pattern": "^[A-Za-z0-9_:.-]+$", "description": "Stable local manual_stage identity; UI creates a UUID once and retains it after timeout. Native submission identity is Backend-owned."},
        "price": {"anyOf": [{"type": "number", "exclusiveMinimum": 0}, {"type": "string", "minLength": 1}]},
        "quantity": {"type": "integer", "minimum": 1},
    }
    tools = []
    for name, (method, suffix, body_fields) in CANDIDATE_ROUTES.items():
        names = (["id"] if "{id}" in suffix else []) + list(body_fields)
        properties = {key: deepcopy(fields[key]) for key in names}
        if name == "omi_revise_order_protection_draft":
            properties["rules"].update(properties={"enabled": {"type": "boolean", "const": False}}, required=["enabled"])
        visibility = ["model", "app"] if name in MODEL_CANDIDATE_WRITES else ["app"]
        tools.append({
            "name": name,
            "description": CANDIDATE_DESCRIPTIONS[name] + (
                " UNKNOWN requires original-identity readback. Never resend." if method != "GET" else ""
            ),
            "inputSchema": {
                "type": "object", "properties": properties,
                "required": [key for key in names if key != "owner_id" and not (name == "omi_create_desk_draft" and key in {"market", "protection", "settlement_mode"})] if method == "POST" or "{id}" in suffix else [],
                "additionalProperties": False,
            },
            "annotations": {
                "readOnlyHint": method == "GET", "destructiveHint": method != "GET" and name not in {
                    "omi_create_candidate", "omi_create_desk_draft", "omi_prepare_candidate_pending", "omi_create_trade_plan",
                },
                "idempotentHint": method == "GET", "openWorldHint": name in BROKER_TOOLS,
            },
            **({"_meta": {"ui": {"visibility": visibility}}} if method != "GET" else {}),
        })
    return tools


RESEARCH_JOURNAL_PATH = "/api/research/trade-proposals"
RESEARCH_BASE_PATH = RESEARCH_JOURNAL_PATH + "/ai"
FIXED_ROSTER_PATH = "/api/settings/observation-screening/fixed-stocks"
FIXED_ROSTER_UPDATE = "omi_update_fixed_research_roster"
RESEARCH_ROUTES = {
    "omi_read_fixed_research_roster": ("GET", FIXED_ROSTER_PATH, ("market", "basis")),
    FIXED_ROSTER_UPDATE: ("PUT", FIXED_ROSTER_PATH, ("stocks", "expected_revision")),
    "omi_list_fixed_research_groups": ("GET", RESEARCH_JOURNAL_PATH + "?view=stock_grouped_summary&watchlist=fixed&market=TW",
        ("origin", "direction", "screening_family", "research_category", "event_subtype", "latest_events", "as_of", "limit", "offset")),
    "omi_read_fixed_postclose": ("GET", RESEARCH_JOURNAL_PATH + "/fixed-postclose", ("market", "basis", "stock_id", "limit", "offset")),
    "omi_read_research_schema": ("GET", "/schema", ()),
    "omi_list_research_proposals": ("GET", "", ("market", "origin", "direction", "limit", "offset", "view", "screening_family", "research_category", "event_subtype", "latest_events")),
    "omi_read_research_proposal": ("GET", "/{id}", ()),
    "omi_read_research_revisions": ("GET", "/{id}/revisions", ()),
    "omi_create_research_proposal": ("POST", "", ("data",)),
    "omi_nominate_research_stocks": ("POST", "/nominations", ("data",)),
    "omi_revise_research_proposal": ("POST", "/{id}/revisions", ("data",)),
    "omi_move_research_proposal": ("POST", "/{id}/move", ("expected_revision_id", "origin")),
    "omi_delete_research_proposal": ("DELETE", "/{id}", ("expected_revision_id",)),
    "omi_revise_research_order": ("POST", "/{id}/stage-revision", ("data",)),
    "omi_stage_research_order": ("POST", "/{id}/stage", ("data",)),
}


RESEARCH_DESCRIPTIONS = {
    FIXED_ROSTER_UPDATE: (
        "Replace the entire ordered TW (default) or US fixed research roster. First call omi_read_fixed_research_roster for the same market. "
        "Pass its revision as expected_revision and all desired stocks, including disabled members. "
        "Append a member to add, omit one to remove, or set enabled to toggle. An empty list removes all members. "
        "On conflict, service unavailable or uncertain outcome, read the fixed roster again and compare; do not resend automatically."
    ),
    "omi_read_fixed_research_roster": "Read the TW (default) or US fixed post-close research roster as of the optional basis date (我的自選股), including revision, member order and enabled state. For industry watchlists use omi_read_tw_workspace_watchlist.",
    "omi_list_fixed_research_groups": "Read saved journal scenarios grouped by currently enabled Taiwan fixed research stocks, including empty groups. Limit/offset page stocks. Omit latest_events to include saved history. as_of pins journal evidence; membership stays current. Read a scenario creation_id with omi_read_research_proposal, read_scope=journal.",
    "omi_read_fixed_postclose": "Read TW (default) or US fixed post-close research: omit basis and stock_id for the latest recorded session, give basis for a day, stock_id alone for cross-session history, or both for the complete saved report in structuredContent. NO_SETUP can still have research.",
    "omi_read_research_schema": "Read the Backend request schemas for creation, nomination, revision, classification and unsent staging.",
    "omi_list_research_proposals": "List Backend research summaries by market, origin and screening filters. Read a proposal ID for full evidence.",
    "omi_read_research_proposal": "Read one research proposal. structuredContent contains the complete Backend detail, evidence and strategy. Text contains the proposal identity and revision summary. Default scope is the AI journal. For a grouped scenario including USER_NOMINATION, pass read_scope=journal for the same read-only detail as the research page. Pass the grouped as_of as decision_at to keep that evidence cutoff.",
    "omi_read_research_revisions": "Read the revision history of one research proposal.",
    "omi_create_research_proposal": "Create a research proposal with market, symbol, evidence, strategy and costs. The AI route accepts AI_NOMINATION or OMI_SCREEN workflow origin.",
    "omi_nominate_research_stocks": "Request Backend research nominations for the supplied market, symbols and trade date. Inspect per-symbol outcomes.",
    "omi_revise_research_proposal": "Revise the selected research proposal using its current revision ID and proposed strategy and costs.",
    "omi_move_research_proposal": "Change workflow classification while preserving original evidence.",
    "omi_delete_research_proposal": "Delete the selected research proposal using its current revision ID.",
    "omi_revise_research_order": "Revise an unsent research-linked stage with raw and the exact revisions. Omitting raw or passing null cancels the stage.",
    "omi_stage_research_order": "Create an unsent stage from an AI nomination. Retain its client intent ID for readback.",
}


def _build_research_tools():
    fields = {
        "view": {"type": "string", "enum": ["summary", "full"], "description": "Backend defaults to versioned list summaries. Use full for frozen evidence or read one proposal by ID. Summary is not execution evidence."},
        "id": {"type": "string", "minLength": 1},
        "as_of": {"type": "string", "format": "date-time", "description": "Journal cutoff including timezone, for example the as_of returned by the previous page."},
        "basis": {"type": "string", "format": "date", "description": "Research session date (YYYY-MM-DD)."},
        "stock_id": {"type": "string", "pattern": "^(?:[0-9]{4}|[A-Z][A-Z0-9.$-]{0,31})$"},
        "market": {"type": "string", "enum": ["TW", "US"]},
        "origin": {"type": "string", "enum": ["AI_NOMINATION", "OMI_SCREEN"]},
        "direction": {"type": "string", "enum": ["long", "short", "neutral"]},
        "screening_family": {"type": "string", "enum": ["reversal", "trend", "range", "volume"]},
        "event_subtype": {"type": "string", "enum": ["volume_anomaly", "accumulation_launch"]},
        "research_category": {"type": "string", "enum": ["LEFT_LONG", "LEFT_SHORT", "RIGHT_LONG", "RIGHT_SHORT", "CONSOLIDATION_LONG", "CONSOLIDATION_SHORT", "CONSOLIDATION_UNDECIDED"]},
        "latest_events": {"type": "boolean"},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100},
        "offset": {"type": "integer", "minimum": 0},
        "expected_revision": {"type": "string", "minLength": 64, "maxLength": 64},
        "stocks": {"type": "array", "items": {"type": "object", "required": ["stock_id"],
            "properties": {"stock_id": {"type": "string", "pattern": "^(?:[0-9]{4}|[A-Z][A-Z0-9.$-]{0,31})$"},
                           "enabled": {"type": "boolean", "default": True}},
            "additionalProperties": False}},
        "expected_revision_id": {"type": "string", "minLength": 1},
        "data": {"type": "object", "description": "Use the corresponding request body from omi_read_research_schema."},
    }
    result = []
    for name, (method, suffix, body_fields) in RESEARCH_ROUTES.items():
        names = (["id"] if "{id}" in suffix else []) + list(body_fields)
        properties = {k: deepcopy(fields[k]) for k in names}
        if name == FIXED_ROSTER_UPDATE:
            properties["market"] = deepcopy(fields["market"])
        if name in {"omi_list_research_proposals", "omi_list_fixed_research_groups"}:
            properties["origin"]["enum"].append("PROGRAM_NOMINATION")
        if name == "omi_list_fixed_research_groups":
            properties["origin"]["enum"].append("USER_NOMINATION")
        if name == "omi_read_research_proposal":
            properties["read_scope"] = {"type": "string", "enum": ["ai", "journal"]}
            properties["decision_at"] = {"type": "string", "format": "date-time",
                "description": "Only with read_scope=journal. Pass the as_of from the grouped page, including timezone."}
        result.append({"name": name, "description": RESEARCH_DESCRIPTIONS[name] + (
            " Read back the Backend journal after UNKNOWN. Never resend or submit a broker order."
            if method != "GET" and name != FIXED_ROSTER_UPDATE else ""
        ),
            "inputSchema": {"type": "object", "properties": properties,
                "required": names if method != "GET" or "{id}" in suffix else [], "additionalProperties": False},
            "annotations": {"readOnlyHint": method == "GET", "destructiveHint": name in {
                "omi_delete_research_proposal", "omi_move_research_proposal", "omi_revise_research_order",
                "omi_revise_research_proposal", FIXED_ROSTER_UPDATE,
            },
                "idempotentHint": method == "GET" or name == FIXED_ROSTER_UPDATE, "openWorldHint": False}})
    return result


def _research_route_path(path):
    return path if path.startswith("/api/") else RESEARCH_BASE_PATH + path


def _call_research_tool(name, arguments):
    method, suffix, fields = RESEARCH_ROUTES[name]
    schema = next(t["inputSchema"] for t in _build_research_tools() if t["name"] == name)
    if arguments.keys() - schema["properties"].keys() or set(schema["required"]) - arguments.keys():
        raise ValueError("Unexpected or missing Research arguments")
    path = _research_route_path(suffix)
    body = {k: arguments[k] for k in fields if k in arguments}
    if name == FIXED_ROSTER_UPDATE and "market" in arguments:
        path += "?" + urlencode({"market": arguments["market"]})
        if arguments["market"] == "US":
            body["market"] = "US"  # A legacy TW-only Backend rejects this field even on an empty roster.
    if name == "omi_read_research_proposal":
        scope = arguments.get("read_scope", "ai")
        if scope not in ("ai", "journal"):
            raise ValueError("Unknown research read scope")
        if scope == "journal":
            path = RESEARCH_JOURNAL_PATH + "/{id}"
        if "decision_at" in arguments:
            if scope != "journal":
                raise ValueError("decision_at requires read_scope=journal")
            body["decision_at"] = arguments["decision_at"]
    path = path.replace("{id}", quote(arguments.get("id", ""), safe=""))
    if "data" in body:
        if not isinstance(body["data"], dict):
            raise ValueError("Research data must be an object")
        body = body["data"]
    if method == "GET":
        if body:
            path += ("&" if "?" in path else "?") + urlencode(body)
        response = _api_request(method, path)
    else:
        response = _api_request(method, path, payload=body)
    if arguments.get("market") == "US" and name in {
            FIXED_ROSTER_UPDATE, "omi_read_fixed_research_roster", "omi_read_fixed_postclose"}:
        if not isinstance(response, dict) or response.get("market") != "US":
            raise RuntimeError("Backend did not confirm US fixed research market.")
    if name == FIXED_ROSTER_UPDATE and not (isinstance(response, dict) and
            isinstance(response.get("revision"), str) and len(response["revision"]) == 64 and
            isinstance(response.get("stocks"), list)):
        raise RuntimeError("Fixed roster update returned no verifiable roster receipt.")
    return response


def _call_candidate_tool(name: str, arguments: dict[str, Any]) -> Any:
    method, suffix, fields = CANDIDATE_ROUTES[name]
    schema = next(t["inputSchema"] for t in _build_candidate_tools() if t["name"] == name)
    if arguments.keys() - schema["properties"].keys() or set(schema["required"]) - arguments.keys():
        raise ValueError("Unexpected or missing Candidate arguments")
    for key, value in arguments.items():
        if key in {"id", "owner_id", "after", "reason"} and not isinstance(value, str):
            raise ValueError(f"{key} must be a string")
        if key in {"id", "owner_id", "reason"} and not value:
            raise ValueError(f"{key} must not be empty")
        if key in {"expected_revision", "quantity", "quantity_shares", "limit"} and (type(value) is not int or value <= 0):
            raise ValueError(f"{key} must be a positive integer")
        if key == "limit" and value > 100:
            raise ValueError("limit must be at most 100")
        if key == "owner_id" and len(value) > 128:
            raise ValueError("owner_id must be at most 128 characters")
        if key == "owner_id" and value != "MCP":
            raise ValueError("MCP creation owner_id is fixed to MCP")
        if key == "expected_digest" and (not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value)):
            raise ValueError("expected_digest must be a lowercase SHA256 digest")
        if key == "client_intent_id":
            if not isinstance(value, str) or not 1 <= len(value) <= 128 or not re.fullmatch(r"[A-Za-z0-9_:.-]+", value):
                raise ValueError("client_intent_id must be a stable Native identifier")
        if key == "quantity_shares" and value > 1_000_000_000:
            raise ValueError("quantity_shares exceeds the Backend input bound")
        if key in {"symbol", "action", "condition", "lot"} and (not isinstance(value, str) or not value):
            raise ValueError(f"{key} must be a nonempty string")
        if key in {"action", "condition", "lot"} and value not in schema["properties"][key]["enum"]:
            raise ValueError(f"Unexpected {key}")
        if key in {"raw", "plan"} and not isinstance(value, dict):
            raise ValueError(f"{key} must be an object")
        if key == "price" and (type(value) not in {str, int, float} or value == ""):
            raise ValueError("price must be a number or decimal string")
    # ASGI decodes escaped slashes before routing. Keep model writes on one fixed route.
    if name in MODEL_CANDIDATE_WRITES and "id" in arguments:
        identity = arguments["id"]
        if identity in {".", ".."} or re.search(r"[/\\%\x00-\x1f]", identity):
            raise ValueError("id must be a single path segment")
    if name == "omi_revise_order_protection_draft":
        rules = arguments["rules"]
        if not isinstance(rules, dict) or rules.get("enabled") is not False:
            raise ValueError("Draft protection requires enabled=false")
    path = CANDIDATE_BASE_PATH + suffix.replace("{id}", quote(arguments.get("id", ""), safe=""))
    body = {key: arguments[key] for key in fields if key in arguments}
    if name == "omi_create_candidate":
        body["owner_id"] = "MCP"
    if name == "omi_create_trade_plan":
        body = body["plan"]
    if method == "GET":
        if body:
            path += "?" + urlencode(body)
        return _api_request("GET", path)
    # One write, no retry/fallback. Return Backend objects and validation reasons unchanged.
    return _api_request(method, path, **({"payload": body} if body else {}))


def _schema_digest(schema: dict[str, Any]) -> str:
    encoded = json.dumps(schema, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return sha256(encoded.encode("utf-8")).hexdigest()


def _refresh_status_tool(refresh_status_source):
    status_source = refresh_status_source or _fallback_refresh_status_source()
    status_schema = status_source.get("input_schema")
    if not isinstance(status_schema, dict):
        status_schema = status_source.get("inputSchema")
    if not isinstance(status_schema, dict):
        status_schema = _fallback_refresh_status_source()["input_schema"]
    refresh_status_tool = {
        "name": "omi_read_refresh_status",
        "title": str(status_source.get("title") or "Read OMI Refresh Status"),
        "description": str(
            status_source.get("description")
            or _fallback_refresh_status_source()["description"]
        ),
        "inputSchema": deepcopy(status_schema),
    }
    refresh_status_tool["annotations"] = _read_only_annotations()
    refresh_status_tool["_meta"] = {"omi/schema": {
        "origin": "backend_live" if refresh_status_source else "adapter_status_compatibility",
        "sourceSchemaSha256": _schema_digest(status_schema),
    }}
    return refresh_status_tool


def _decision_tools(ask_source, origin, fallback_reason):
    source_schema = ask_source.get("input_schema")
    if not isinstance(source_schema, dict):
        source_schema = ask_source.get("inputSchema")
    ask_schema = _adapter_ask_schema(source_schema)
    ask_tool = {
        "name": "omi_ask",
        "title": str(ask_source.get("title") or "Ask OMI"),
        "description": (
            "Use for market questions, explicit capability selection and authorized bounded refresh. "
            "OMI combines bounded background collection, cached evidence and on-demand acquisition. "
            "Full-market real-time coverage is intentionally not guaranteed; missing, stale or partial "
            "cached evidence can be normal and does not by itself indicate a system failure. "
            "For current instrument research requiring fresher or more complete evidence, explicitly "
            "enable refresh_if_missing=true and a bounded tool_budget when authorized and permitted. "
            "Use prefer_live for ordinary live requests and require_live when fresh live evidence "
            "is essential. If prefer_live returns insufficient cached evidence, reassess the live "
            "requirement and use authorized on-demand acquisition before diagnosing failure. "
            "Keep cache-only and no-refresh requests within their stated scope. Verify as-of, "
            "session, coverage, freshness, decision_usable and execution.refresh_reconciliation; "
            "refresh completion alone does not establish usable evidence. Distinguish expected cache "
            "limitations from acquisition, provider or backend failures. Return the unchanged "
            "omi.decision.v4 envelope. OMI backend owns target resolution, question understanding, "
            "freshness, refresh policy, evidence, and answers."
        ),
        "inputSchema": ask_schema,
    }
    market_schema = {
        "type": "string",
        "description": "Market identifier such as tw, us, jp, kr, or crypto.",
    }
    tools = [
        ask_tool,
        {
            "name": "omi_read_market_overview",
            "title": "Read OMI Market Overview",
            "description": "Read a market-wide overview for one market. Use omi_ask for custom capability selection.",
            "inputSchema": _shortcut_input_schema(
                ask_schema,
                {"market": {**market_schema, "default": "tw"}},
            ),
        },
        {
            "name": "omi_read_stock_context",
            "title": "Read OMI Stock Context",
            "description": "Read Backend stock context for one known symbol and market. Use omi_ask for custom capability selection.",
            "inputSchema": _shortcut_input_schema(
                ask_schema,
                {
                    "market": {
                        "type": "string",
                        "enum": ["tw", "us", "jp", "kr"],
                        "default": "tw",
                    },
                    "symbol": {"type": "string", "minLength": 1},
                },
                required=["symbol"],
            ),
        },
        {
            "name": "omi_read_data_freshness",
            "title": "Read OMI Data Freshness",
            "description": (
                "Map a freshness shortcut to canonical OMI ask without hiding "
                "stale, partial, missing, or provider-error states."
            ),
            "inputSchema": _shortcut_input_schema(
                ask_schema,
                {"market": market_schema},
            ),
        },
        {
            "name": "omi_read_source_health",
            "title": "Read OMI Source Health",
            "description": "Inspect provider incidents with diagnostics.source_health. source.health is a deprecated capability alias.",
            "inputSchema": _shortcut_input_schema(
                ask_schema,
                {
                    "market": market_schema,
                    "provider": {"type": "string"},
                    "resource": {"type": "string"},
                    "target_id": {"type": "string"},
                    "status_filter": {
                        "oneOf": [
                            {"type": "string"},
                            {
                                "type": "array",
                                "items": {"type": "string"},
                                "maxItems": 16,
                                "uniqueItems": True,
                            },
                        ]
                    },
                    "problems_only": {"type": "boolean", "default": False},
                    "include_healthy": {"type": "boolean", "default": True},
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "default": 100,
                    },
                },
            ),
        },
        {
            "name": "omi_read_capability_status",
            "title": "Read OMI Capability Status",
            "description": "Inspect implementation coverage. capability_count counts filtered provider contracts; registry_capability_count counts capabilities and registry_resolution_count counts scope/capability pairs.",
            "inputSchema": _shortcut_input_schema(
                ask_schema,
                {
                    "capability_id": {"type": "string"},
                    "market": market_schema,
                    "status": {"type": "string"},
                    "enabled_only": deepcopy(
                        ask_schema.get("properties", {}).get(
                            "enabled_only", {"type": "boolean", "default": True}
                        )
                    ),
                    "include_children": deepcopy(
                        ask_schema.get("properties", {}).get(
                            "include_children", {"type": "boolean", "default": True}
                        )
                    ),
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "default": 100,
                    },
                },
            ),
        },
    ]
    snapshot_schema = PUBLIC_CONTRACT_SNAPSHOT.get("ask_input_schema")
    live = origin == "backend_live"
    schema_info = {
        "origin": origin,
        "contractVersion": source_schema.get("properties", {}).get("contract_version", {}).get("default"),
        "registryVersion": source_schema.get("x-omi-capability-registry-version"),
        "registryDigest": source_schema.get("x-omi-capability-registry-digest"),
        "contractDigest": source_schema.get("x-omi-public-contract-digest"),
        "selectionVersion": source_schema.get("x-omi-capability-selection-version"),
        "snapshotVersion": PUBLIC_CONTRACT_SNAPSHOT.get("schema_version"),
        "sourceSchemaSha256": _schema_digest(source_schema),
        "snapshotSchemaSha256": _schema_digest(snapshot_schema) if snapshot_schema else None,
        "snapshotComparison": ("match" if source_schema == snapshot_schema else "drift") if live and snapshot_schema else "unknown",
        "fallbackReason": fallback_reason,
    }
    for tool in tools:
        # A caller can authorize bounded provider IO and a background job.
        tool["annotations"] = {"readOnlyHint": False, "destructiveHint": False,
                               "idempotentHint": False, "openWorldHint": True}
        tool["_meta"] = {"omi/schema": dict(schema_info)}
    return tools


def _build_public_tools(ask_source, refresh_status_source=None, *, origin="generated_snapshot", fallback_reason=None):
    tools = _decision_tools(ask_source, origin, fallback_reason) if ask_source else []
    tools.insert(1, _refresh_status_tool(refresh_status_source if origin == "backend_live" else None))
    return [
        *tools, *deepcopy(TW_DASHBOARD_TOOLS), *_build_tw_workspace_tools(),
        *_build_runtime_tools(), *_build_candidate_tools(), *_build_research_tools(),
    ]


PUBLIC_TOOLS = _build_public_tools(
    _fallback_ask_source(),
    _fallback_refresh_status_source(),
)
TOOLS = PUBLIC_TOOLS
ASK_TOOL = next((tool for tool in PUBLIC_TOOLS if tool["name"] == "omi_ask"), None)
LEGACY_TOOL_ALIASES = {"omi.search": "omi.ask"}


def _json_default(value: Any) -> str:
    return str(value)


def _replace_surrogates(value: str) -> str:
    return value.encode("utf-8", errors="replace").decode("utf-8")


def _sanitize_json_value(value: Any) -> Any:
    if isinstance(value, str):
        return _replace_surrogates(value)
    if isinstance(value, list):
        return [_sanitize_json_value(item) for item in value]
    if isinstance(value, tuple):
        return [_sanitize_json_value(item) for item in value]
    if isinstance(value, dict):
        return {
            _replace_surrogates(str(key)): _sanitize_json_value(item)
            for key, item in value.items()
        }
    return value


def _tool_result(value: Any, *, is_error: bool = False, text_projection: dict | None = None) -> dict[str, Any]:
    safe_value = _sanitize_json_value(value)
    text_value = json.dumps(
        safe_value if text_projection is None else _sanitize_json_value(text_projection),
        ensure_ascii=False,
        default=_json_default,
        allow_nan=False,
    )
    return {
        "content": [{"type": "text", "text": text_value}],
        "structuredContent": (
            safe_value if isinstance(safe_value, dict) else {"result": safe_value}
        ),
        "isError": bool(is_error),
    }


class BackendHTTPError(RuntimeError):
    """Transport metadata only; Backend owns the unchanged JSON error envelope."""

    def __init__(self, status: int, body: str, *, request_id: str | None = None):
        super().__init__(f"OMI API HTTP {status}: {body}")
        self.status = status
        self.request_id = request_id
        try:
            self.backend_error = json.loads(body)
        except json.JSONDecodeError:
            self.backend_error = None


def _api_request(
    method: str,
    path: str,
    *,
    payload: dict[str, Any] | None = None,
    timeout_seconds: int | None = None,
) -> Any:
    data = None
    headers = {
        "Accept": "application/json",
        "User-Agent": f"{SERVER_NAME}/{SERVER_VERSION}",
    }
    if payload is not None:
        data = json.dumps(
            _sanitize_json_value(payload), ensure_ascii=False
        ).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if AI_TRUST_TOKEN:
        headers[AI_TRUST_TOKEN_HEADER] = AI_TRUST_TOKEN

    request = Request(
        f"{API_BASE_URL}{path}",
        data=data,
        headers=headers,
        method=method,
    )
    try:
        with urlopen(
            request,
            timeout=timeout_seconds or API_TIMEOUT_SECONDS,
        ) as response:
            body = response.read().decode("utf-8", errors="replace")
    except HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise BackendHTTPError(exc.code, body, request_id=exc.headers.get("x-request-id") if exc.headers else None) from exc
    except URLError as exc:
        raise RuntimeError(f"OMI API unavailable at {API_BASE_URL}: {exc}") from exc

    if not body:
        return {}
    try:
        return json.loads(body)
    except json.JSONDecodeError as exc:
        raise RuntimeError(
            f"OMI API returned non-JSON response: {body[:500]}"
        ) from exc


def _api_post(path: str, payload: dict[str, Any]) -> Any:
    return _api_request("POST", path, payload=payload)


def _backend_public_tools() -> list[dict[str, Any]]:
    payload = _api_request(
        "GET",
        "/api/ai/tools",
        timeout_seconds=SCHEMA_TIMEOUT_SECONDS,
    )
    backend_tools = (
        payload.get("tools")
        if isinstance(payload, dict) and isinstance(payload.get("tools"), list)
        else []
    )
    ask_source = next(
        (
            item
            for item in backend_tools
            if isinstance(item, dict) and item.get("name") == "omi.ask"
        ),
        None,
    )
    if ask_source is None:
        raise RuntimeError("OMI backend tool catalog did not expose omi.ask.")
    refresh_status_source = next(
        (
            item
            for item in backend_tools
            if isinstance(item, dict)
            and item.get("name") == "omi.read_refresh_status"
        ),
        None,
    )
    if not _has_input_field(ask_source.get("input_schema") or ask_source.get("inputSchema"), "question"):
        raise ValueError("Invalid backend omi.ask schema")
    if refresh_status_source and not _has_input_field(
        refresh_status_source.get("input_schema") or refresh_status_source.get("inputSchema"), "job_id"
    ):
        refresh_status_source = None
    return _build_public_tools(ask_source, refresh_status_source, origin="backend_live")


RESEARCH_BODY_SCHEMAS = {
    "omi_create_research_proposal": "create", "omi_nominate_research_stocks": "nominate",
    "omi_revise_research_proposal": "revise", "omi_move_research_proposal": "move",
    "omi_stage_research_order": "stage", "omi_revise_research_order": "stage_revision",
}


def _backend_research_schemas():
    return _api_request("GET", RESEARCH_BASE_PATH + "/schema", timeout_seconds=SCHEMA_TIMEOUT_SECONDS)


def _tools_for_client() -> list[dict[str, Any]]:
    try:
        tools = _backend_public_tools()
    except (RuntimeError, OSError, ValueError) as exc:
        tools = _build_public_tools(_fallback_ask_source(), fallback_reason=type(exc).__name__)

    try:
        schemas = _backend_research_schemas()
    except (RuntimeError, OSError, ValueError) as exc:
        schemas = {}
        research_error = type(exc).__name__
    else:
        research_error = "schema_missing_or_invalid"
    for tool in tools:
        key = RESEARCH_BODY_SCHEMAS.get(tool["name"])
        if not key:
            continue
        body = schemas.get(key) if isinstance(schemas, dict) else None
        info = {"origin": "adapter_envelope", "backendSchema": key}
        if isinstance(body, dict) and body.get("type") == "object" and isinstance(body.get("properties"), dict):
            body = deepcopy(body)
            info.update(origin="backend_research_live", sourceSchemaSha256=_schema_digest(body))
            envelope = tool["inputSchema"]
            if "data" in envelope["properties"]:
                if "$defs" in body:
                    envelope["$defs"] = body.pop("$defs")
                envelope["properties"]["data"] = body
            else:
                # Move uses flat arguments with the route ID outside the HTTP body.
                envelope.update(body, properties={"id": envelope["properties"]["id"], **body["properties"]},
                                required=["id", *body.get("required", [])])
        else:
            info["fallbackReason"] = research_error
        tool.setdefault("_meta", {})["omi/schema"] = info
    return tools


def _tw_dashboard_resources_for_client() -> list[dict[str, Any]]:
    return [
        {
            "uri": TW_DASHBOARD_RESOURCE_URI,
            "name": "omi-tw-market-dashboard",
            "title": "OMI Taiwan Market Dashboard",
            "description": (
                "Interactive Taiwan preopen and regular-session market dashboard."
            ),
            "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
        },
        {
            "uri": TW_WORKSPACE_RESOURCE_URI,
            "name": "omi-tw-workspace",
            "title": "OMI Taiwan Workspace",
            "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
        },
        {
            "uri": TW_WORKSPACE_V2_RESOURCE_URI,
            "name": "omi-tw-workspace-v2",
            "title": "OMI Taiwan Workspace v2",
            "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
        },
        {
            "uri": TW_WORKSPACE_V3_RESOURCE_URI,
            "name": "omi-tw-workspace-v3",
            "title": "OMI Taiwan Workspace v3",
            "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
        },
        {
            "uri": _tw_workspace_v4_resource_uri(),
            "name": "omi-tw-workspace-v4",
            "title": "OMI Taiwan Workspace v4",
            "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
        },
    ]


def _read_tw_dashboard_resource(uri: str) -> dict[str, Any]:
    addressed = re.fullmatch(r"ui://omi/tw-workspace/v4/([0-9a-f]{64})\.html", uri)
    if uri not in {TW_DASHBOARD_RESOURCE_URI, TW_WORKSPACE_RESOURCE_URI, TW_WORKSPACE_V2_RESOURCE_URI, TW_WORKSPACE_V3_RESOURCE_URI, TW_WORKSPACE_V4_RESOURCE_URI} and not addressed:
        raise KeyError(f"Unknown resource: {uri}")
    try:
        widget_bytes = TW_DASHBOARD_WIDGET_PATH.read_bytes()
    except OSError as exc:
        raise RuntimeError(
            "Taiwan dashboard widget bundle is unavailable. Run its production build."
        ) from exc
    widget_sha = sha256(widget_bytes).hexdigest()
    if addressed and addressed.group(1) != widget_sha:
        # An old content address must never silently serve different bytes.
        raise KeyError(f"Widget content is no longer published at resource: {uri}")
    widget_html = widget_bytes.decode("utf-8")
    if uri in {TW_WORKSPACE_RESOURCE_URI, TW_WORKSPACE_V2_RESOURCE_URI, TW_WORKSPACE_V3_RESOURCE_URI, TW_WORKSPACE_V4_RESOURCE_URI} or addressed:
        attributes = 'data-omi-workspace="true"'
        if uri == TW_WORKSPACE_V4_RESOURCE_URI or addressed:
            attributes += f' data-omi-widget-sha="{widget_sha}"'
        widget_html = widget_html.replace('<html ', f'<html {attributes} ', 1)
    return {
        "contents": [
            {
                "uri": uri,
                "mimeType": TW_DASHBOARD_RESOURCE_MIME_TYPE,
                "text": widget_html,
                "_meta": {
                    "ui": {
                        "prefersBorder": True,
                        "csp": {
                            "connectDomains": [],
                            "resourceDomains": [],
                        },
                    },
                    "openai/widgetDescription": (
                        "OMI Taiwan market dashboard with truthful freshness, "
                        "coverage, watchlist, and provisional index limitations."
                    ),
                    "openai/widgetPrefersBorder": True,
                    "openai/widgetCSP": {
                        "connect_domains": [],
                        "resource_domains": [],
                    },
                },
            }
        ]
    }


def _bounded_integer(
    arguments: dict[str, Any],
    key: str,
    *,
    default: int,
    minimum: int,
    maximum: int,
) -> int:
    value = arguments.get(key, default)
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value < minimum
        or value > maximum
    ):
        raise ValueError(f"{key} must be an integer from {minimum} to {maximum}")
    return value


DASHBOARD_GET_PATHS = {
    "omi_read_tw_market_dashboard": "/api/market/tw-dashboard/snapshot",
    "omi_search_tw_symbols": "/api/market/tw-dashboard/symbols/search",
    "omi_read_tw_stock_dashboard_detail": "/api/market/tw-dashboard/stocks/{stock_id}",
}
ASK_PATH = "/api/ai/ask"
REFRESH_STATUS_PATH = "/api/ai/refresh-status/{job_id}"


def _read_tw_market_dashboard(arguments: dict[str, Any]) -> dict[str, Any]:
    group_id = arguments.get("watchlist_group_id")
    if group_id is not None and (
        isinstance(group_id, bool)
        or not isinstance(group_id, int)
        or group_id < 1
    ):
        raise ValueError("watchlist_group_id must be a positive integer")
    include_children = arguments.get("include_watchlist_children", True)
    if not isinstance(include_children, bool):
        raise ValueError("include_watchlist_children must be a boolean")
    query: dict[str, Any] = {
        "include_watchlist_children": str(include_children).lower(),
        "watchlist_limit": _bounded_integer(
            arguments,
            "watchlist_limit",
            default=40,
            minimum=1,
            maximum=100,
        ),
        "group_limit": _bounded_integer(
            arguments,
            "group_limit",
            default=8,
            minimum=1,
            maximum=30,
        ),
    }
    if group_id is not None:
        query["watchlist_group_id"] = group_id
    response = _api_request(
        "GET",
        DASHBOARD_GET_PATHS["omi_read_tw_market_dashboard"] + "?" + urlencode(query),
    )
    if (
        not isinstance(response, dict)
        or response.get("kind") != "omi.tw_market_dashboard"
        or response.get("version") != "omi.tw_market_dashboard.v1"
    ):
        raise RuntimeError(
            "OMI backend returned a malformed Taiwan dashboard response."
        )
    return response


def _search_tw_symbols(arguments: dict[str, Any]) -> dict[str, Any]:
    keyword = _required_text(arguments, "keyword")
    if len(keyword) > 80:
        raise ValueError("keyword must be at most 80 characters")
    limit = _bounded_integer(
        arguments,
        "limit",
        default=20,
        minimum=1,
        maximum=50,
    )
    response = _api_request(
        "GET",
        DASHBOARD_GET_PATHS["omi_search_tw_symbols"] + "?"
        + urlencode({"keyword": keyword, "limit": limit}),
    )
    if (
        not isinstance(response, dict)
        or response.get("kind") != "omi.tw_symbol_search"
        or response.get("version") != "omi.tw_symbol_search.v1"
    ):
        raise RuntimeError(
            "OMI backend returned a malformed Taiwan symbol-search response."
        )
    return response


def _read_tw_stock_dashboard_detail(
    arguments: dict[str, Any],
) -> dict[str, Any]:
    stock_id = _required_text(arguments, "stock_id")
    if len(stock_id) > 20:
        raise ValueError("stock_id must be at most 20 characters")
    timeframe = str(arguments.get("timeframe") or "daily").strip().lower()
    if timeframe not in {"today", "daily", "weekly", "monthly"}:
        raise ValueError(
            "timeframe must be one of: today, daily, weekly, monthly"
        )
    bars = _bounded_integer(
        arguments,
        "bars",
        default=90,
        minimum=20,
        maximum=500,
    )
    response = _api_request(
        "GET",
        DASHBOARD_GET_PATHS["omi_read_tw_stock_dashboard_detail"].format(stock_id=quote(stock_id, safe="")) + "?"
        + urlencode({"timeframe": timeframe, "bars": bars}),
    )
    if (
        not isinstance(response, dict)
        or response.get("kind") != "omi.tw_stock_dashboard_detail"
        or response.get("version") != "omi.tw_stock_dashboard_detail.v2"
    ):
        raise RuntimeError(
            "OMI backend returned a malformed Taiwan stock-detail response."
        )
    return response


def _open_tw_market_dashboard(arguments: dict[str, Any]) -> dict[str, Any]:
    if (
        arguments.get("kind") != "omi.tw_market_dashboard"
        or arguments.get("version") != "omi.tw_market_dashboard.v1"
    ):
        raise ValueError(
            "Pass the complete omi_read_tw_market_dashboard structuredContent unchanged."
        )
    return deepcopy(arguments)


def _required_question(
    arguments: dict[str, Any], *, allow_legacy_aliases: bool
) -> str:
    if "question" in arguments:
        value = arguments["question"]
    elif allow_legacy_aliases and "query" in arguments:
        value = arguments["query"]
    else:
        raise ValueError("Missing required argument: question")
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Missing required argument: question")
    return value


def _explicit_refresh(arguments: dict[str, Any]) -> bool:
    if "refresh_if_missing" not in arguments:
        return False
    value = arguments["refresh_if_missing"]
    if not isinstance(value, bool):
        raise ValueError("refresh_if_missing must be a boolean")
    return value


def _search_payload(
    arguments: dict[str, Any], *, allow_legacy_aliases: bool = False
) -> dict[str, Any]:
    mode = arguments.get("mode", "data_only")
    if not isinstance(mode, str) or mode not in ALLOWED_MODES:
        raise ValueError("mode must be one of: data_only, brief, full")

    payload: dict[str, Any] = {
        "contract_version": "omi.decision.v4",
        "question": _required_question(
            arguments, allow_legacy_aliases=allow_legacy_aliases
        ),
        "mode": mode,
        "caller_profile": "omi_search",
        "allow_llm": False,
        "allow_write": False,
        "allow_external_fetch": _explicit_refresh(arguments),
    }

    if "target" in arguments:
        payload["target"] = deepcopy(arguments["target"])
    elif allow_legacy_aliases:
        stock_id = arguments.get("stock_id")
        symbol = arguments.get("symbol")
        if isinstance(stock_id, str) and stock_id.strip():
            payload["target"] = {"type": "tw_stock", "id": stock_id}
        elif isinstance(symbol, str) and symbol.strip():
            payload["target"] = {"type": "us_stock", "id": symbol}

    for name in FORWARDED_FIELDS:
        if name in arguments:
            payload[name] = deepcopy(arguments[name])

    alias_values = {
        name: arguments[name]
        for name in ("include_intraday", "intraday_limit")
        if name in arguments
    }
    if alias_values:
        params = payload.get("market_data_params")
        if params is None:
            params = {}
        if not isinstance(params, dict):
            raise ValueError(
                "market_data_params must be an object when compatibility aliases are used"
            )
        params = deepcopy(params)
        for name, value in alias_values.items():
            params.setdefault(name, deepcopy(value))
        payload["market_data_params"] = params

    return payload


def _search(
    arguments: dict[str, Any], *, allow_legacy_aliases: bool = False
) -> dict[str, Any]:
    payload = _search_payload(
        arguments, allow_legacy_aliases=allow_legacy_aliases
    )
    response = _api_post(ASK_PATH, payload)
    if (
        not isinstance(response, dict)
        or response.get("contract_version") != "omi.decision.v4"
    ):
        raise RuntimeError("OMI backend returned a non-v4 public ask response.")
    return response


def _read_refresh_status(arguments: dict[str, Any]) -> dict[str, Any]:
    job_id = arguments.get("job_id")
    if isinstance(job_id, bool) or not isinstance(job_id, int) or job_id < 1:
        raise ValueError("job_id must be a positive integer")
    response = _api_request("GET", REFRESH_STATUS_PATH.format(job_id=job_id))
    if not isinstance(response, dict):
        raise RuntimeError("OMI backend returned a malformed refresh-status response.")
    return response


def _required_text(arguments: dict[str, Any], key: str) -> str:
    value = arguments.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"Missing required argument: {key}")
    return value


def _shortcut_arguments(
    arguments: dict[str, Any],
    *,
    target: dict[str, Any],
    default_question: str,
    market_data_fields: dict[str, str] | None = None,
) -> dict[str, Any]:
    forwarded = dict(arguments)
    forwarded["target"] = deepcopy(target)
    forwarded["mode"] = "data_only"
    if "question" not in forwarded:
        forwarded["question"] = default_question

    if market_data_fields:
        raw_params = arguments.get("market_data_params")
        if raw_params is None:
            market_data_params: dict[str, Any] = {}
        elif isinstance(raw_params, dict):
            market_data_params = deepcopy(raw_params)
        else:
            raise ValueError("market_data_params must be an object")
        for argument_name, parameter_name in market_data_fields.items():
            if argument_name in arguments and arguments[argument_name] is not None:
                market_data_params[parameter_name] = deepcopy(
                    arguments[argument_name]
                )
        if market_data_params:
            forwarded["market_data_params"] = market_data_params
    return forwarded


def _market_overview_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    market = str(arguments.get("market") or "tw").strip().lower() or "tw"
    return _shortcut_arguments(
        arguments,
        target={"type": "market", "market": market},
        default_question=f"Read {market} market overview",
        market_data_fields={"market": "market"},
    )


def _stock_context_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    market = str(arguments.get("market") or "tw").strip().lower() or "tw"
    target_types = {
        "tw": "tw_stock",
        "us": "us_stock",
        "jp": "jp_stock",
        "kr": "kr_stock",
    }
    if market not in target_types:
        raise ValueError("market must be one of: tw, us, jp, kr")
    symbol = _required_text(arguments, "symbol")
    return _shortcut_arguments(
        arguments,
        target={"type": target_types[market], "id": symbol},
        default_question=f"Read {market} stock context {symbol}",
    )


def _data_freshness_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    market = str(arguments.get("market") or "").strip().lower()
    target: dict[str, Any] = {"type": "data_freshness"}
    if market:
        target["market"] = market
    return _shortcut_arguments(
        arguments,
        target=target,
        default_question=(
            f"Read OMI data freshness for {market}"
            if market
            else "Read OMI data freshness"
        ),
        market_data_fields={"market": "market"},
    )


def _source_health_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    market = str(arguments.get("market") or "").strip().lower()
    target: dict[str, Any] = {"type": "source_health"}
    if market:
        target["market"] = market
    target_id = arguments.get("target_id")
    if isinstance(target_id, str) and target_id.strip():
        target["id"] = target_id
    return _shortcut_arguments(
        arguments,
        target=target,
        default_question="Read OMI source health",
        market_data_fields={
            "market": "market",
            "provider": "provider",
            "resource": "resource",
            "target_id": "target",
            "status_filter": "status_filter",
            "problems_only": "problems_only",
            "include_healthy": "include_healthy",
            "limit": "health_limit",
        },
    )


def _capability_status_arguments(arguments: dict[str, Any]) -> dict[str, Any]:
    capability_id = arguments.get("capability_id")
    market = str(arguments.get("market") or "").strip().lower()
    target: dict[str, Any] = {"type": "capability_status"}
    if isinstance(capability_id, str) and capability_id.strip():
        target["id"] = capability_id
    if market:
        target["market"] = market
    return _shortcut_arguments(
        arguments,
        target=target,
        default_question="Read OMI capability status",
        market_data_fields={
            "capability_id": "capability_id",
            "market": "market",
            "status": "status",
            "limit": "limit",
        },
    )


class RuntimeControlError(RuntimeError):
    """Only fixed, credential-free adapter diagnostics may cross the MCP boundary."""

    def __init__(self, code: str, *, request_id: str | None = None, unknown: bool = False):
        super().__init__(code)
        self.payload = {"error": code, "transport_status": "error"}
        if request_id is not None:
            self.payload["request_id"] = request_id
        if unknown:
            self.payload.update(outcome="unknown", next_action="read_runtime_operation_same_request_id")


def _runtime_uuid(arguments: dict[str, Any], key: str) -> str:
    value = arguments.get(key)
    try:
        if not isinstance(value, str) or str(UUID(value)) != value.lower():
            raise ValueError
    except (ValueError, AttributeError):
        raise RuntimeControlError("INVALID_RUNTIME_UUID") from None
    return value.lower()


def _runtime_contains_secret(value: Any, secret: str) -> bool:
    if not secret:
        return False
    if isinstance(value, str):
        return secret in value
    if isinstance(value, list):
        return any(_runtime_contains_secret(item, secret) for item in value)
    if isinstance(value, dict):
        return any(_runtime_contains_secret(item, secret) for pair in value.items() for item in pair)
    return False


def _runtime_request(action: str, *, request_id: str = "", expected_owner_id: str = "") -> dict[str, Any]:
    """Fixed Launcher wire grammar; no Backend HTTP, actor or preflight claims."""
    is_mutation = action in launcher_transport.ACTION_CONFIRMATIONS
    secret = os.environ.get("OMI_SEARCH_RUNTIME_CONTROL_TOKEN", "") if is_mutation else ""
    if is_mutation and (len(secret) != 64 or any(char not in "0123456789abcdef" for char in secret)):
        raise RuntimeControlError("RUNTIME_CONTROL_TOKEN_MISSING_OR_INVALID", request_id=request_id)
    message = {"action": action, "request_id": request_id, "expected_owner_id": expected_owner_id, "token": secret}
    if is_mutation and action != "RestartBackend":
        message["confirmation"] = launcher_transport.ACTION_CONFIRMATIONS[action]
    try:
        body = launcher_transport.request(message)
    except launcher_transport.PipeError as exc:
        raise RuntimeControlError(exc.code, request_id=request_id or None,
                                  unknown=is_mutation and exc.sent) from None
    except Exception:
        raise RuntimeControlError("RUNTIME_TRANSPORT_ERROR", request_id=request_id or None,
                                  unknown=is_mutation) from None
    if _runtime_contains_secret(body, secret):
        raise RuntimeControlError("RUNTIME_RESPONSE_REDACTED", request_id=request_id or None, unknown=is_mutation)
    # Dispatch's fail-closed store exception has no request_id on the wire.
    # Preserve that authoritative unknown; it never permits resubmission.
    store_unknown = ("request_id" not in body and body.get("state") == "unknown"
                     and body.get("reason") == "STORE_UNAVAILABLE")
    if request_id and "error" not in body and not store_unknown and body.get("request_id") != request_id:
        raise RuntimeControlError("INVALID_RUNTIME_RESPONSE", request_id=request_id, unknown=is_mutation)
    return {"transport_status": "pipe_response", "response": body}


def _call_runtime_tool(name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    if name == "omi_read_runtime_status":
        if arguments:
            raise RuntimeControlError("UNEXPECTED_RUNTIME_ARGUMENTS")
        return _runtime_request("Status")
    keys = {"request_id", "expected_owner_id", "confirmation"} if name in RUNTIME_MUTATIONS else {"request_id"}
    if arguments.keys() != keys:
        raise RuntimeControlError("INVALID_RUNTIME_ARGUMENTS")
    request_id = _runtime_uuid(arguments, "request_id")
    if name == "omi_read_runtime_operation":
        return _runtime_request("ReadOperation", request_id=request_id)
    owner_id = _runtime_uuid(arguments, "expected_owner_id")
    action, confirmation = RUNTIME_MUTATIONS[name]
    if arguments["confirmation"] != confirmation:
        raise RuntimeControlError("INVALID_RUNTIME_CONFIRMATION", request_id=request_id)
    return _runtime_request(action, request_id=request_id, expected_owner_id=owner_id)


ASK_SHORTCUTS = {
    "omi_read_market_overview": _market_overview_arguments,
    "omi_read_stock_context": _stock_context_arguments,
    "omi_read_data_freshness": _data_freshness_arguments,
    "omi_read_source_health": _source_health_arguments,
    "omi_read_capability_status": _capability_status_arguments,
}


def public_inventory(tools):
    """Describe each advertised binding and the retained unlisted alias."""
    routes = {name: ("POST", ASK_PATH, "ask_projection") for name in ("omi_ask", *ASK_SHORTCUTS)}
    routes["omi_read_refresh_status"] = ("GET", REFRESH_STATUS_PATH, "adapter_status_compatibility")
    routes.update({name: (method, CANDIDATE_BASE_PATH + path, "adapter_envelope") for name, (method, path, _) in CANDIDATE_ROUTES.items()})
    routes.update({name: (method, _research_route_path(path), "adapter_envelope") for name, (method, path, _) in RESEARCH_ROUTES.items()})
    routes.update({name: ("GET", path, "adapter_input_generated_output") for name, path in DASHBOARD_GET_PATHS.items()})
    routes.update({name: (v["method"], v["path"], "generated_workspace_snapshot") for name, v in TW_WORKSPACE_ROUTES.items()})
    for name, action in (("omi_read_runtime_status", "Status"), ("omi_read_runtime_operation", "ReadOperation"),
                         *((name, value[0]) for name, value in RUNTIME_MUTATIONS.items())):
        routes[name] = ("PIPE", action, "adapter_launcher_contract")
    rows = []
    for tool in tools:
        name = tool["name"]
        meta = tool.get("_meta", {})
        ui = meta.get("ui", {})
        method, route, origin = (("RENDER", ui["resourceUri"], "render_binding") if "resourceUri" in ui else routes[name])
        compatibility = "shortcut" if name in ASK_SHORTCUTS else "current"
        if name in {"omi_open_tw_workspace", "omi_open_tw_workspace_v2", "omi_open_tw_workspace_v3"}:
            compatibility = "retained_opener"
        rows.append(dict(name=name, method=method, route=route, listed=True, visibility=ui.get("visibility", ["model", "app"]),
                         annotations=tool["annotations"], schema=meta.get("omi/schema", {"origin": origin}),
                         compatibility=compatibility))
        if name == "omi_read_research_proposal":
            rows[-1]["routeByReadScope"] = {"ai": route, "journal": RESEARCH_JOURNAL_PATH + "/{id}"}
    for alias in LEGACY_TOOL_ALIASES:
        rows.append(dict(name=alias, method="POST", route=ASK_PATH, listed=False, visibility=[],
                         annotations=None, schema={"origin": "ask_compatibility"}, compatibility="call_only_alias"))
    return rows


def _call_tool(name: str, arguments: dict[str, Any]) -> Any:
    if name in RESEARCH_ROUTES:
        return _call_research_tool(name, arguments)
    if name in CANDIDATE_ROUTES:
        return _call_candidate_tool(name, arguments)
    if name in {"omi_read_runtime_status", "omi_read_runtime_operation", *RUNTIME_MUTATIONS}:
        return _call_runtime_tool(name, arguments)
    if name in TW_WORKSPACE_ROUTES:
        return _read_tw_workspace(name, arguments)
    if name in {"omi_open_tw_workspace", "omi_open_tw_workspace_v2", "omi_open_tw_workspace_v3", "omi_open_tw_workspace_v4"}:
        if arguments.keys() - TW_WORKSPACE_SELECTION_SCHEMA["properties"].keys():
            raise ValueError("Only initial workspace selection is accepted")
        return deepcopy(arguments)
    if name == "omi_read_tw_market_dashboard":
        return _read_tw_market_dashboard(arguments)
    if name == "omi_open_tw_market_dashboard":
        return _open_tw_market_dashboard(arguments)
    if name == "omi_search_tw_symbols":
        return _search_tw_symbols(arguments)
    if name == "omi_read_tw_stock_dashboard_detail":
        return _read_tw_stock_dashboard_detail(arguments)
    if name == "omi_ask":
        return _search(arguments)
    if name == "omi_read_refresh_status":
        return _read_refresh_status(arguments)
    if name in LEGACY_TOOL_ALIASES:
        return _search(arguments, allow_legacy_aliases=True)
    if name in ASK_SHORTCUTS:
        return _search(ASK_SHORTCUTS[name](arguments))
    raise KeyError(f"Unknown tool: {name}")


def _mcp_tool(tool: dict[str, Any], *, protocol_version: str) -> mcp_types.Tool:
    if (
        protocol_version in {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}
        and tool["name"] == "omi_read_tw_stock_research"
        and "type" not in tool["outputSchema"]
    ):
        # Both generated anyOf branches are objects. Legacy MCP requires that
        # redundant root type explicitly; retain every $ref/$defs and leave the
        # backend-owned catalog and modern wire schema untouched.
        tool = deepcopy(tool)
        tool["outputSchema"]["type"] = "object"
    return mcp_types.Tool.model_validate(tool)


def _research_detail_text(value: Any) -> dict | None:
    if not isinstance(value, dict) or not isinstance(value.get("proposal"), dict):
        return None
    proposal = value["proposal"]
    summary = {k: proposal[k] for k in ("creation_id", "revision_id", "symbol", "market", "evidence_hash") if k in proposal}
    for section, fields in (
        ("strategy", ("version", "direction", "mode", "paper_eligibility")),
        ("evidence", ("as_of_trade_date", "cutoff", "price_basis")),
    ):
        if isinstance(proposal.get(section), dict):
            summary[section] = {k: proposal[section][k] for k in fields if k in proposal[section]}
    return {
        **{k: value[k] for k in ("status", "workflow_origin", "valid_from_date", "valid_until_date") if k in value},
        "proposal": summary,
        "full_detail_location": "structuredContent",
    }


def _mcp_tool_result(value: Any, *, is_error: bool = False, text_projection: dict | None = None) -> mcp_types.CallToolResult:
    return mcp_types.CallToolResult.model_validate(
        _tool_result(value, is_error=is_error, text_projection=text_projection)
    )


async def _on_list_tools(
    context: Any,
    _params: mcp_types.PaginatedRequestParams | None,
) -> mcp_types.ListToolsResult:
    tools = await anyio.to_thread.run_sync(_tools_for_client)
    return mcp_types.ListToolsResult(tools=[
        _mcp_tool(tool, protocol_version=context.protocol_version) for tool in tools
    ])


async def _on_call_tool(
    _context: Any,
    params: mcp_types.CallToolRequestParams,
) -> mcp_types.CallToolResult:
    name = params.name
    arguments = params.arguments or {}
    if not isinstance(arguments, dict):
        return _mcp_tool_result(
            {"error": "Tool arguments must be an object.", "tool": name},
            is_error=True,
        )
    try:
        payload = await anyio.to_thread.run_sync(
            lambda: _call_tool(name, arguments)
        )
        if name in DRAFT_READBACK and (not isinstance(payload, dict) or not payload):
            raise RuntimeError("Missing draft revision readback")
        # Research detail carries a frozen journal snapshot. Mirroring it to
        # text as well can exceed the tunnel response limit.
        text_projection = _research_detail_text(payload) if name == "omi_read_research_proposal" else None
        if name in {"omi_list_fixed_research_groups", "omi_read_fixed_postclose"} and isinstance(payload, dict):
            text_projection = {k: payload[k] for k in ("watchlist", "basis", "as_of", "limit", "offset", "has_more",
                               "session_recorded", "execution_ready", "evidence_included") if k in payload}
            text_projection["full_result_location"] = "structuredContent"
        return _mcp_tool_result(payload, text_projection=text_projection)
    except RuntimeControlError as exc:
        return _mcp_tool_result(exc.payload, is_error=True)
    except BackendHTTPError as exc:
        payload = {"error": str(exc), "tool": name}
        if name in CANDIDATE_ROUTES or name in RESEARCH_ROUTES:
            payload.update(http_status=exc.status, backend_error=exc.backend_error)
        if name in DRAFT_READBACK:
            payload.update(readback_tool=DRAFT_READBACK[name], automatic_retry=False)
            detail = exc.backend_error.get("detail") if isinstance(exc.backend_error, dict) else None
            if exc.status >= 500 and not (isinstance(detail, dict) and
                    detail.get("code") == "NATIVE_DRAFT_REVISIONS_UNAVAILABLE"):
                payload["outcome"] = "UNKNOWN"
        if name == FIXED_ROSTER_UPDATE:
            payload.update(readback_tool="omi_read_fixed_research_roster", automatic_retry=False)
        if name == "omi_ask" or name in TW_WORKSPACE_ROUTES:
            body = exc.backend_error if isinstance(exc.backend_error, dict) else {}
            detail = body.get("error") or body.get("detail") or {}
            detail = detail if isinstance(detail, dict) else {"message": detail}
            payload.update(http_status=exc.status, backend_error=exc.backend_error,
                code=detail.get("code") or "OMI_BACKEND_HTTP_ERROR", stage="backend_http",
                request_id=detail.get("request_id") or body.get("request_id") or exc.request_id,
                retryable=detail.get("retryable"), suggestion=detail.get("suggestion"))
        return _mcp_tool_result(payload, is_error=True)
    except Exception as exc:
        if name in DRAFT_READBACK and not isinstance(exc, ValueError):
            return _mcp_tool_result({"error": str(exc), "tool": name, "outcome": "UNKNOWN",
                "readback_tool": DRAFT_READBACK[name], "automatic_retry": False}, is_error=True)
        if name == FIXED_ROSTER_UPDATE and not isinstance(exc, ValueError):
            return _mcp_tool_result({"error": str(exc), "tool": name, "outcome": "UNKNOWN",
                "readback_tool": "omi_read_fixed_research_roster", "automatic_retry": False}, is_error=True)
        if name == "omi_ask" or name in TW_WORKSPACE_ROUTES:
            cause = exc.__cause__ or exc
            if isinstance(cause, (URLError, TimeoutError)):
                timed_out = isinstance(cause, TimeoutError) or isinstance(getattr(cause, "reason", None), TimeoutError)
                return _mcp_tool_result({"error": str(exc), "tool": name,
                    "code": "OMI_BACKEND_TIMEOUT" if timed_out else "OMI_BACKEND_TRANSPORT_FAILURE",
                    "stage": "backend_transport", "http_status": None, "request_id": None,
                    "retryable": True, "automatic_retry": False}, is_error=True)
        return _mcp_tool_result(
            {"error": str(exc), "tool": name},
            is_error=True,
        )


async def _on_list_resources(
    _context: Any,
    _params: mcp_types.PaginatedRequestParams | None,
) -> mcp_types.ListResourcesResult:
    return mcp_types.ListResourcesResult(
        resources=[
            mcp_types.Resource.model_validate(resource)
            for resource in _tw_dashboard_resources_for_client()
        ]
    )


async def _on_read_resource(
    _context: Any,
    params: mcp_types.ReadResourceRequestParams,
) -> mcp_types.ReadResourceResult:
    try:
        result = await anyio.to_thread.run_sync(
            lambda: _read_tw_dashboard_resource(str(params.uri))
        )
    except KeyError as exc:
        raise MCPError(mcp_types.INVALID_PARAMS, str(exc)) from exc
    return mcp_types.ReadResourceResult.model_validate(result)


def build_mcp_server() -> Server[Any]:
    """Build the official low-level MCP server over the thin adapter core."""
    return Server(
        SERVER_NAME,
        version=SERVER_VERSION,
        title=SERVER_TITLE,
        instructions=SERVER_INSTRUCTIONS,
        on_list_tools=_on_list_tools,
        on_call_tool=_on_call_tool,
        on_list_resources=_on_list_resources,
        on_read_resource=_on_read_resource,
    )


async def _run_stdio() -> None:
    mcp_server = build_mcp_server()
    async with stdio_server() as (read_stream, write_stream):
        await mcp_server.run(
            read_stream,
            write_stream,
            mcp_server.create_initialization_options(),
        )


def main() -> int:
    anyio.run(_run_stdio)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
