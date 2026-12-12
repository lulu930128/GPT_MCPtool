"""Trade plan HTTP forwarding through the official MCP SDK, with a fake Backend."""
from contextlib import ExitStack
from copy import deepcopy
from datetime import date, timedelta
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlsplit

import anyio
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
import server
from test_http_server import app_client, TEST_BASE_URL


BASE = "/api/research/conditional-candidates/trade-plans"
ACCOUNT = "fixture-account-ref"
PLAN_ID = "fixture-plan"
SPEC = {
    "plan_id": PLAN_ID, "account_ref": ACCOUNT, "symbol": "3711", "venue": "TWSE",
    "position_type": "cash", "lot": "Odd", "quantity": 20, "valid_from": "2026-12-04",
    "entry_limit": "145.5", "position_id": None, "stop_loss": "137",
    "targets": [], "research_id": None, "until_cancelled": False,
}
POSITION = {
    "position_id": "fixture-position-verified", "account_ref": ACCOUNT, "symbol": "2454", "position_type": "cash",
    "broker_reported_quantity": 6, "managed_quantity": 0, "unmanaged_quantity": 6,
    "open_order_reserved_quantity": None, "executable_quantity": None, "state": "WAITING_PLAN",
    "protection_enabled": False, "reconciliation_status": "OBSERVED",
    "unmanaged_state": "WAITING_PLAN", "unmanaged_protection_enabled": False,
    "source_as_of": None, "reasons": ["ORDER_CAPACITY_UNAVAILABLE"],
}
MANAGED_POSITION = {
    **POSITION, "position_id": "fixture-position-managed", "symbol": "2383",
    "broker_reported_quantity": 2, "managed_quantity": 2, "unmanaged_quantity": 0,
    "state": "MANAGED", "unmanaged_state": None,
}
HISTORY_SPEC = {**SPEC, "plan_id": "fixture-history", "symbol": "8227", "lot": "Common", "quantity": 2000, "valid_until": "2026-12-10"}
HISTORY_ORDERS = [
    {"purpose": purpose, "execution_id": f"fixture-{lot}", "trade_date": "2026-12-04",
     "action": action, "condition": "CASH", "lot": lot, "price": "145.5",
     "quantity": quantity, "filled_shares": quantity, "state": "FILLED",
     "submit_stage": "RETURNED", "cancel_stage": None, "broker_order_id": None, "reconcile_required": False,
     "fills": [{"fill_id": f"fixture-fill-{lot}", "quantity": quantity, "price": "145.5", "source_time": None}]}
    for purpose, lot, action, quantity in (("ENTRY", "Common", "Buy", 1000), ("TP:0", "Odd", "Sell", 6))
]


class FakeTradeBackend:
    def __init__(self):
        self.requests = []
        self.plans = {"fixture-history": {
            "plan": HISTORY_SPEC, "created_spec": HISTORY_SPEC, "revision": 3, "digest": self.digest(HISTORY_SPEC), "state": "ARCHIVED",
            "entry_state": "ARCHIVED", "archived": True, "managed_quantity": 994, "entry_filled": 1000,
            "entry_remaining": 0, "entry_reserved": 0, "orders": HISTORY_ORDERS, "protection_enabled": False,
            "protection_ready": False, "stop_triggered": False, "requests": [], "reasons": [],
        }}

    def __call__(self, request, **_options):
        path = urlsplit(request.full_url).path
        body = json.loads(request.data) if request.data is not None else None
        method = request.get_method()
        self.requests.append((method, path, body))
        segments = path.removeprefix(BASE).strip("/").split("/")
        assert path == BASE or path.startswith(BASE + "/"), path
        if method == "GET":
            return self.response({
                "contract": "omi.trade-plans.v1", "account_ref": ACCOUNT,
                "plans": list(self.plans.values()), "positions": [POSITION, MANAGED_POSITION],
            } if path == BASE else self.plans[segments[0]])
        assert method == "POST"
        if path == BASE:
            assert "plan" not in body and "valid_until" not in body
            assert body.get("position_id") in (None, POSITION["position_id"])
            spec = {**body, "valid_until": (date.fromisoformat(body["valid_from"]) + timedelta(days=6)).isoformat()}
            row = {"plan": spec, "created_spec": body, "revision": 1, "digest": self.digest(spec), "state": "DRAFT", "entry_state": "DRAFT",
                   "entry_filled": 0, "entry_reserved": 0, "entry_remaining": spec["quantity"] if spec["entry_limit"] else 0,
                   "managed_quantity": None, "protection_enabled": False, "protection_ready": False, "stop_triggered": False,
                   "archived": False, "requests": [], "reasons": [], "orders": []}
            self.plans[spec["plan_id"]] = row
            return self.response(row)
        plan_id, action = segments
        row = self.plans[plan_id]
        assert (body["expected_revision"], body["expected_digest"]) == (row["revision"], row["digest"])
        assert "id" not in body
        row["revision"] += 1
        row["requests"].append({**body, "action": action, "revision": row["revision"], "outcome": "APPLIED"})
        if action == "revise":
            row["plan"] = body["plan"]
            row["digest"] = self.digest(row["plan"])
        if action in ("arm", "resume", "pause", "cancel", "delete"):
            row["state"] = {"arm": "ARMED", "resume": "ARMED", "pause": "PAUSED", "cancel": "CANCELLED", "delete": "ARCHIVED"}[action]
            row["entry_state"] = "WAITING_VALID_PRICE" if row["state"] == "ARMED" else row["state"]
            row["archived"] = action == "delete"
        if action in ("arm", "enable-protection", "disable-protection"):
            row["protection_enabled"] = action != "disable-protection"
        if action == "arm":
            row.update(managed_quantity=10, entry_filled=10, entry_remaining=10)
        if action == "pause":
            raise HTTPError(request.full_url, 503, "fixture response unavailable", {},
                            self.response({"detail": {"code": "EXECUTOR_RESPONSE_UNKNOWN"}}))
        return self.response(row)

    @staticmethod
    def digest(spec):
        return sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()

    @staticmethod
    def response(value):
        return BytesIO(json.dumps(value).encode())


async def round_trip():
    fake = FakeTradeBackend()
    with ExitStack() as stack:
        stack.enter_context(patch.object(server, "urlopen", side_effect=fake))
        stack.enter_context(patch.object(server, "_backend_public_tools", side_effect=RuntimeError("Offline fixture")))
        stack.enter_context(patch.object(server, "_backend_research_schemas", return_value={}))
        if build := os.environ.get("OMI_TEST_WIDGET_PATH"):
            stack.enter_context(patch.object(server, "TW_DASHBOARD_WIDGET_PATH", Path(build)))
        async with app_client() as http, Client(streamable_http_client(f"{TEST_BASE_URL}/mcp", http_client=http), mode="2026-07-28") as client:
            tools = {tool.name: tool.model_dump(by_alias=True) for tool in (await client.list_tools()).tools}
            opener = tools["omi_open_tw_workspace_v4"]
            uri = opener["_meta"]["ui"]["resourceUri"]
            assert opener["_meta"]["openai/outputTemplate"] == uri
            assert any(str(resource.uri) == uri for resource in (await client.list_resources()).resources)
            html = (await client.read_resource(uri)).contents[0].text
            assert f'data-omi-widget-sha="{uri.rsplit("/", 1)[1][:-5]}"' in html

            report = {"protocol": client.protocol_version, "uri": uri, "wire": {}, "args": {}}
            async def call(key, name, args, *, error=False):
                tool = tools[name]
                assert tool["annotations"]["readOnlyHint"] == (name.startswith("omi_read") or name.startswith("omi_list"))
                if not tool["annotations"]["readOnlyHint"]:
                    shared = name in {"omi_create_trade_plan", "omi_pause_trade_plan", "omi_cancel_trade_plan",
                                      "omi_delete_trade_plan", "omi_disable_protection_trade_plan"}
                    assert tool["_meta"]["ui"]["visibility"] == (["model", "app"] if shared else ["app"])
                result = await client.call_tool(name, args)
                assert result.is_error is error
                report["wire"][key] = result.model_dump(by_alias=True, exclude_none=True)
                report["args"][key] = args
                return result.structured_content

            await call("index", "omi_list_trade_plans", {})
            row = await call("create", "omi_create_trade_plan", {"plan": SPEC})
            assert row["plan"]["valid_until"] == "2026-12-10" and row["state"] == "DRAFT"
            await call("create_readback", "omi_read_trade_plan", {"id": PLAN_ID})
            for action in ("arm", "pause", "revise", "resume", "disable_protection", "enable_protection", "cancel", "delete"):
                pin = {"id": PLAN_ID, "expected_revision": row["revision"], "expected_digest": row["digest"],
                       "request_id": f"fixture-{action}"}
                if action == "revise":
                    pin.update(plan={**row["plan"], "valid_until": "2026-12-14", "entry_limit": "144.8", "quantity": 30}, reason="explicit revision")
                result = await call(action, f"omi_{action}_trade_plan", pin, error=action == "pause")
                if action == "pause":
                    assert result["http_status"] == 503 and result["backend_error"]["detail"]["code"] == "EXECUTOR_RESPONSE_UNKNOWN"
                    row = await call("pause_readback", "omi_read_trade_plan", {"id": PLAN_ID})
                    assert row["requests"][-1]["request_id"] == pin["request_id"]
                else:
                    row = result
                    if action == "arm":
                        await call("arm_readback", "omi_read_trade_plan", {"id": PLAN_ID})
                if action in ("resume", "cancel", "delete"):
                    assert row["protection_enabled"] is True and row["plan"]["valid_until"] == "2026-12-14"
            assert row["archived"] is True
            pin = {"id": PLAN_ID, "expected_revision": row["revision"], "expected_digest": row["digest"],
                   "request_id": "fixture-archived-revise", "plan": {**row["plan"], "stop_loss": "136"},
                   "reason": "protect remaining position"}
            revised = await call("archived_revise", "omi_revise_trade_plan", pin)
            assert revised["archived"] is True and revised["plan"]["valid_until"] == row["plan"]["valid_until"]
            await call("history_detail", "omi_read_trade_plan", {"id": "fixture-history"})
            direct = {**SPEC, "plan_id": "fixture-protection", "symbol": POSITION["symbol"],
                      "position_id": POSITION["position_id"], "entry_limit": None, "quantity": 6}
            result = await call("position_create", "omi_create_trade_plan", {"plan": direct})
            assert result["plan"]["position_id"] == POSITION["position_id"] and not result["orders"]
            report["http"] = deepcopy(fake.requests)
            return report


class TradePlanSdkTests(unittest.TestCase):
    def test_restricted_sdk_routes_preserve_unknown_without_full_retry(self):
        async def exercise():
            pin = {"id": PLAN_ID, "request_id": "edit", "expected_revision": 1}
            cases = [
                ("omi_revise_trade_plan_draft", dict(pin, plan=SPEC, reason="edit", expected_digest="a" * 64),
                 "omi_read_trade_plan", "/revise-draft", TimeoutError()),
                ("omi_revise_order_protection_draft", dict(pin, market="TW", rules={"enabled": False, "exit_limit_price": "90"}),
                 "omi_read_desk_order", "/protection-draft",
                 server.BackendHTTPError(503, '{"detail":{"code":"EXECUTOR_RESPONSE_UNKNOWN"}}')),
            ]
            with patch.object(server, "_backend_public_tools", side_effect=RuntimeError("offline")), \
                    patch.object(server, "_backend_research_schemas", return_value={}):
                async with app_client() as http, Client(streamable_http_client(f"{TEST_BASE_URL}/mcp", http_client=http), mode="2026-07-28") as client:
                    tools = {t.name: t.model_dump(by_alias=True) for t in (await client.list_tools()).tools}
                    for name, args, readback, suffix, error in cases:
                        self.assertEqual(tools[name]["_meta"]["ui"]["visibility"], ["model", "app"])
                        with patch.object(server, "_api_request", side_effect=error) as api:
                            result = await client.call_tool(name, args)
                            self.assertTrue(result.is_error)
                            self.assertEqual(result.structured_content["outcome"], "UNKNOWN")
                            self.assertIs(result.structured_content["automatic_retry"], False)
                            self.assertEqual(result.structured_content["readback_tool"], readback)
                            api.assert_called_once()
                            self.assertTrue(api.call_args.args[1].endswith(suffix))

        anyio.run(exercise)

    def test_real_sdk_http_forwarding_and_widget_identity(self):
        observed = anyio.run(round_trip)
        self.assertEqual(observed["protocol"], "2026-07-28")
        self.assertEqual([item[0] for item in observed["http"]].count("POST"), 11)
        self.assertEqual([item[0] for item in observed["http"]].count("GET"), 5)


if __name__ == "__main__":
    print(json.dumps(anyio.run(round_trip)))
