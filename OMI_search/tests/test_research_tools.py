"""Scope is Backend-owned; execution mutations are MCP Apps-only."""
import json
import unittest
from unittest.mock import patch

import anyio
from mcp import Client

import server


class ResearchToolsTests(unittest.TestCase):
    def test_fixed_research_get_routes_and_discovery(self):
        tools = {t["name"]: t for t in server._build_research_tools()}
        from urllib.parse import parse_qs, urlsplit
        stamp = "2026-11-27T18:32:15+08:00"
        grouped = dict(origin="USER_NOMINATION", direction="short", event_subtype="volume_anomaly",
                       screening_family="volume", research_category="LEFT_SHORT", latest_events=False,
                       limit=1, offset=14, as_of=stamp)
        rows = [
            ("omi_read_fixed_research_roster", {"market": "US", "basis": "2026-12-10"}, "/api/settings/observation-screening/fixed-stocks", {"market": "US", "basis": "2026-12-10"}),
            ("omi_read_fixed_research_roster", {}, "/api/settings/observation-screening/fixed-stocks", {}),
            ("omi_list_fixed_research_groups", grouped, "/api/research/trade-proposals",
             dict(grouped, view="stock_grouped_summary", watchlist="fixed", market="TW")),
        ]
        for args in ({"market": "US", "stock_id": "BRK.B", "basis": "2026-12-10"}, {}, {"basis": "2026-11-27"}, {"stock_id": "2327", "offset": 1, "limit": 2},
                     {"basis": "2026-11-27", "stock_id": "2327"}):
            rows.append(("omi_read_fixed_postclose", args, "/api/research/trade-proposals/fixed-postclose", args))
        for name, args, path, query in rows:
            result = {"items": [], **({"market": "US"} if args.get("market") == "US" else {})}
            with self.subTest(name=name, args=args), patch.object(server, "_api_request", return_value=result) as send:
                self.assertEqual(tools[name]["annotations"], dict(readOnlyHint=True, destructiveHint=False,
                                                                  idempotentHint=True, openWorldHint=False))
                self.assertEqual(server._call_tool(name, args), result)
                send.assert_called_once()
                method, url = send.call_args.args
                self.assertEqual((method, urlsplit(url).path, send.call_args.kwargs), ("GET", path, {}))
                self.assertEqual(parse_qs(urlsplit(url).query), {k: [str(v)] for k, v in query.items()})
        with patch.object(server, "_api_request") as send:
            for name, args in [("omi_read_fixed_research_roster", {"enabled": False}),
                               ("omi_list_fixed_research_groups", {"watchlist": "all"}),
                               ("omi_read_research_proposal", {"id": "id", "read_scope": "other"}),
                               ("omi_delete_research_proposal", {"id": "id", "expected_revision_id": "r", "read_scope": "journal"})]:
                with self.assertRaises(ValueError):
                    server._call_tool(name, args)
            send.assert_not_called()
        with patch.object(server, "_api_request") as send:
            server._call_tool("omi_read_research_proposal", {"id": "user/id", "read_scope": "journal"})
            send.assert_called_once_with("GET", "/api/research/trade-proposals/user%2Fid")

    def test_us_fixed_read_rejects_legacy_tw_projection(self):
        with patch.object(server, "_api_request", return_value={"stocks": [], "revision": "a"*64}):
            with self.assertRaisesRegex(RuntimeError, "confirm US"):
                server._call_tool("omi_read_fixed_research_roster", {"market": "US"})

    def test_fixed_roster_replacement_contract(self):
        from jsonschema import Draft202012Validator
        name = "omi_update_fixed_research_roster"
        tool = next(t for t in server.PUBLIC_TOOLS if t["name"] == name)
        self.assertEqual(tool["annotations"], dict(readOnlyHint=False, destructiveHint=True, idempotentHint=True, openWorldHint=False))
        self.assertNotIn("journal", tool["description"].lower())
        schema = Draft202012Validator(tool["inputSchema"])
        rev = "x" * 64
        for stocks in ([], [{"stock_id": "2454"}], [{"stock_id": "2454", "enabled": False}]):
            self.assertTrue(schema.is_valid(dict(stocks=stocks, expected_revision=rev)))
        for args in ({"stocks": []}, {"expected_revision": rev}, dict(stocks=[], expected_revision="short"),
                     dict(stocks=[{"stock_id": "234"}], expected_revision=rev),
                     dict(stocks=[{"stock_id": "2454", "enabled": 1}], expected_revision=rev),
                     dict(stocks=[{"stock_id": "2454", "enabled": "false"}], expected_revision=rev)):
            self.assertFalse(schema.is_valid(args))

    def test_fixed_roster_sdk_once_only_and_readback(self):
        name = "omi_update_fixed_research_roster"
        path = "/api/settings/observation-screening/fixed-stocks"
        args = {"stocks": [{"stock_id": "2454"}, {"stock_id": "2454", "enabled": True}], "expected_revision": "a" * 64}
        saved = {"revision": "b" * 64, "stocks": [{"stock_id": "2454", "enabled": True}], "stock_names": {}}
        async def run():
            with patch.object(server, "_tools_for_client", return_value=server.PUBLIC_TOOLS):
                async with Client(server.build_mcp_server(), mode="auto") as client:
                    with patch.object(server, "_api_request", return_value=saved) as api:
                        value = await client.call_tool(name, args)
                        self.assertFalse(value.is_error)
                        self.assertEqual(value.structured_content, saved)
                        api.assert_called_once_with("PUT", path, payload=args)
                    with patch.object(server, "_api_request", return_value=dict(saved, market="US")) as api:
                        body = dict(args, stocks=[{"stock_id": "MCD", "enabled": False}])
                        value = await client.call_tool(name, dict(body, market="US"))
                        self.assertFalse(value.is_error)
                        api.assert_called_once_with("PUT", path + "?market=US", payload=dict(body, market="US"))
                    for code, detail in ((409, "FIXED_ROSTER_REVISION_CONFLICT"), (503, "FIXED_ROSTER_WRITE_BUSY"),
                                         (422, "CONFLICTING_FIXED_STOCK_ENABLED")):
                        body = dict(args)
                        if code == 422:
                            body["stocks"] = [{"stock_id": "2454", "enabled": True}, {"stock_id": "2454", "enabled": False}]
                        error = server.BackendHTTPError(code, json.dumps({"detail": detail}))
                        with patch.object(server, "_api_request", side_effect=error) as api:
                            value = await client.call_tool(name, body)
                            self.assertTrue(value.is_error)
                            self.assertEqual(value.structured_content["http_status"], code)
                            self.assertEqual(value.structured_content["backend_error"], {"detail": detail})
                            self.assertEqual(value.structured_content["readback_tool"], "omi_read_fixed_research_roster")
                            self.assertFalse(value.structured_content["automatic_retry"])
                            api.assert_called_once_with("PUT", path, payload=body)
                    for options in ({"side_effect": TimeoutError("receipt lost")}, {"return_value": {}}):
                        with patch.object(server, "_api_request", **options) as api:
                            value = await client.call_tool(name, args)
                            self.assertTrue(value.is_error)
                            self.assertEqual(value.structured_content["outcome"], "UNKNOWN")
                            self.assertFalse(value.structured_content["automatic_retry"])
                            api.assert_called_once_with("PUT", path, payload=args)
        anyio.run(run)

    def test_grouped_cutoff_pins_journal_detail_only(self):
        stamp = "2026-11-27T17:32:19.123456+08:00"
        payload = {"workflow_origin": "USER_NOMINATION", "proposal": {"revision_id": "at-cutoff"}}
        async def run():
            with patch.object(server, "_tools_for_client", return_value=server.PUBLIC_TOOLS), \
                    patch.object(server, "_api_request", return_value=payload) as send:
                async with Client(server.build_mcp_server(), mode="auto") as client:
                    result = await client.call_tool("omi_read_research_proposal", {
                        "id": "user/id", "read_scope": "journal", "decision_at": stamp})
                    self.assertFalse(result.is_error)
                    self.assertEqual(result.structured_content, payload)
                    send.assert_called_once_with("GET", "/api/research/trade-proposals/user%2Fid"
                        "?decision_at=2026-11-27T17%3A32%3A19.123456%2B08%3A00")
                    send.reset_mock()
                    for args in ({}, {"read_scope": "ai"}):
                        result = await client.call_tool("omi_read_research_proposal", {
                            "id": "user/id", "decision_at": stamp, **args})
                        self.assertTrue(result.is_error)
                    send.assert_not_called()
        anyio.run(run)

    def test_fixed_sdk_complete_reports_no_session_and_errors(self):
        report = {"execution_ready": False, "items": [{"report": {"evidence": "x" * 190000}, "status": "NO_SETUP"}]}
        empty = {"basis": "2026-11-29", "session": None, "session_recorded": False, "items": [], "has_more": False}
        async def run():
            with patch.object(server, "_tools_for_client", return_value=server.PUBLIC_TOOLS):
                async with Client(server.build_mcp_server(), mode="auto") as client:
                    for payload, args in [(report, {"stock_id": "2327", "basis": "2026-11-27"}),
                                          (empty, {"basis": "2026-11-29"})]:
                        with patch.object(server, "_api_request", return_value=payload):
                            result = await client.call_tool("omi_read_fixed_postclose", args)
                        self.assertFalse(result.is_error)
                        self.assertEqual(result.structured_content, payload)
                        self.assertNotIn("items", json.loads(result.content[0].text))
                    with patch.object(server, "_api_request", side_effect=server.BackendHTTPError(422, '{"detail":"invalid date"}')):
                        result = await client.call_tool("omi_read_fixed_postclose", {"basis": "not-a-date"})
                    self.assertTrue(result.is_error)
                    self.assertEqual(result.structured_content["http_status"], 422)
        anyio.run(run)

    def test_full_detail_has_one_frozen_payload_and_a_text_readback(self):
        # Production tunnel rejected duplicate text + structured JSON at 10 MiB.
        frozen = json.dumps({"canonical_receipt": "x" * 5_300_000})
        payload = {"status": "proposed", "workflow_origin": "OMI_SCREEN", "proposal": {
            "creation_id": "fixture/id", "revision_id": "revision-2", "symbol": "3017", "market": "TW",
            "strategy": {"direction": -1, "paper_eligibility": "ineligible"},
            "evidence": {"as_of_trade_date": "2026-11-27", "cutoff": "2026-11-27T15:45:00+08:00",
                         "items": [{"data_revision": "fixture-hash", "snapshot_json": frozen}]}}}

        async def scenario():
            with patch.object(server, "_tools_for_client", return_value=server.PUBLIC_TOOLS), \
                    patch.object(server, "_api_request", return_value=payload) as api:
                async with Client(server.build_mcp_server(), mode="auto") as client:
                    result = await client.call_tool("omi_read_research_proposal", {"id": "fixture/id"})
            api.assert_called_once_with("GET", server.RESEARCH_BASE_PATH + "/fixture%2Fid")
            return result

        result = anyio.run(scenario)
        self.assertFalse(result.is_error)
        self.assertEqual(result.structured_content, payload)
        text = json.loads(result.content[0].text)
        self.assertEqual(text["full_detail_location"], "structuredContent")
        self.assertEqual(text["proposal"]["creation_id"], "fixture/id")
        self.assertEqual(text["proposal"]["revision_id"], "revision-2")
        self.assertEqual(text["proposal"]["strategy"], payload["proposal"]["strategy"])
        self.assertEqual(text["proposal"]["evidence"]["as_of_trade_date"], "2026-11-27")
        self.assertNotIn("items", text["proposal"]["evidence"])
        before = server._mcp_tool_result(payload).model_dump_json(by_alias=True, exclude_none=True)
        after = result.model_dump_json(by_alias=True, exclude_none=True)
        self.assertGreater(len(before.encode()), 10 * 1024 * 1024)
        self.assertLess(len(after.encode()), 10 * 1024 * 1024)

    def test_detail_http_error_and_neighbor_tool_keep_existing_envelopes(self):
        async def scenario():
            with patch.object(server, "_tools_for_client", return_value=server.PUBLIC_TOOLS):
                async with Client(server.build_mcp_server(), mode="auto") as client:
                    with patch.object(server, "_api_request", side_effect=server.BackendHTTPError(404, '{"detail":"missing"}')):
                        error = await client.call_tool("omi_read_research_proposal", {"id": "absent"})
                    with patch.object(server, "_api_request", return_value={"items": [], "has_more": False}):
                        other = await client.call_tool("omi_list_research_proposals", {})
            return error, other

        error, other = anyio.run(scenario)
        self.assertTrue(error.is_error)
        self.assertEqual(error.structured_content["http_status"], 404)
        self.assertEqual(error.structured_content, json.loads(error.content[0].text))
        self.assertFalse(other.is_error)
        self.assertEqual(other.structured_content, {"items": [], "has_more": False})
        self.assertEqual(other.structured_content, json.loads(other.content[0].text))

    def test_volume_event_subtype_and_history_forward_unchanged(self):
        properties = next(t for t in server._build_research_tools() if t["name"] == "omi_list_research_proposals")["inputSchema"]["properties"]
        self.assertEqual(properties["event_subtype"]["enum"], ["volume_anomaly", "accumulation_launch"])
        payload = {"screening": {"event_subtype": "accumulation_launch", "event_history": {
            "status": "insufficient_samples", "warnings": ["HISTORICAL_GIVEBACK_RISK_5D"]}}, "execution_ready": False}
        with patch.object(server, "_api_request", return_value=payload) as api:
            self.assertIs(server._call_research_tool("omi_list_research_proposals", {
                "event_subtype": "accumulation_launch", "latest_events": True}), payload)
            self.assertIn("event_subtype=accumulation_launch", api.call_args.args[1])

    def test_seven_direction_filters_forward_without_market_judgment(self):
        properties = next(t for t in server._build_research_tools() if t["name"] == "omi_list_research_proposals")["inputSchema"]["properties"]
        self.assertIn("neutral", properties["direction"]["enum"])
        self.assertIn("trend", properties["screening_family"]["enum"])
        for category in properties["research_category"]["enum"]:
            payload = {"screening": {"research_category": category}, "execution_ready": False}
            with patch.object(server, "_api_request", return_value=payload) as api:
                self.assertIs(server._call_research_tool("omi_list_research_proposals", {
                    "research_category": category, "latest_events": True}), payload)
                self.assertIn("research_category=" + category, api.call_args.args[1])
                self.assertIn("latest_events=True", api.call_args.args[1])

    def test_program_origin_is_readable_but_not_a_mutation_target(self):
        tools = {t["name"]: t for t in server._build_research_tools()}
        self.assertIn("PROGRAM_NOMINATION", tools["omi_list_research_proposals"]["inputSchema"]["properties"]["origin"]["enum"])
        self.assertNotIn("PROGRAM_NOMINATION", tools["omi_move_research_proposal"]["inputSchema"]["properties"]["origin"]["enum"])
        with patch.object(server, "_api_request", return_value={}) as api:
            server._call_research_tool("omi_list_research_proposals", {"origin": "PROGRAM_NOMINATION"})
            api.assert_called_once_with("GET", server.RESEARCH_BASE_PATH + "?origin=PROGRAM_NOMINATION")

    def test_list_projection_is_backend_owned_and_forwarded_unchanged(self):
        for args, query in [({}, ""), ({"view": "summary"}, "?view=summary"), ({"view": "full"}, "?view=full")]:
            payload = {"projection": "research.proposal_list.summary.v1", "items": []}
            with patch.object(server, "_api_request", return_value=payload) as api:
                self.assertIs(server._call_research_tool("omi_list_research_proposals", args), payload)
                api.assert_called_once_with("GET", server.RESEARCH_BASE_PATH + query)

    def test_only_reviewed_management_writes_and_research_are_model_visible(self):
        tools = {tool["name"]: tool for tool in server.PUBLIC_TOOLS}
        shared = {
            "omi_create_candidate", "omi_revise_candidate", "omi_pause_candidate", "omi_resume_candidate",
            "omi_cancel_candidate", "omi_revise_candidate_pending", "omi_cancel_candidate_pending",
            "omi_prepare_candidate_pending", "omi_create_desk_draft", "omi_cancel_desk_order",
            "omi_create_trade_plan", "omi_pause_trade_plan", "omi_cancel_trade_plan", "omi_delete_trade_plan",
            "omi_disable_protection_trade_plan", "omi_revise_trade_plan_draft", "omi_revise_order_protection_draft",
        }
        writes = {n for n, (method, _, _) in server.CANDIDATE_ROUTES.items() if method == "POST"}
        self.assertEqual({n for n in writes if tools[n]["_meta"]["ui"]["visibility"] == ["model", "app"]}, shared)
        for name in writes - shared:
            self.assertEqual(tools[name]["_meta"]["ui"]["visibility"], ["app"])
        for name in server.RESEARCH_ROUTES:
            self.assertNotIn("_meta", tools[name])
            self.assertFalse(any(word in name for word in ("confirm", "approve", "protection", "broker")))

    def test_journal_mutations_forward_once_to_ai_routes(self):
        for name, (method, suffix, fields) in server.RESEARCH_ROUTES.items():
            if method == "GET" or name == "omi_update_fixed_research_roster":
                continue
            body = {"expected_revision_id": "fixture-revision", "origin": "AI_NOMINATION"}
            args = {"data": body} if fields == ("data",) else {key: body[key] for key in fields}
            if "{id}" in suffix:
                args["id"] = "test/id"
            with self.subTest(name=name), patch.object(server, "_api_request", return_value={"ok": True}) as api:
                server._call_research_tool(name, args)
                api.assert_called_once_with(method, server.RESEARCH_BASE_PATH + suffix.replace("{id}", "test%2Fid"), payload=body if "data" in args else {k: body[k] for k in fields})

    def test_manual_us_fields_are_optional_for_legacy_tw_and_preserved(self):
        args = {"client_intent_id": "fixture", "symbol": "NVDA", "action": "Buy", "condition": "CASH", "lot": "Shares", "quantity_shares": 1, "price": "10", "market": "US", "settlement_mode": "MUT", "protection": {"enabled": True}}
        with patch.object(server, "_api_request", return_value={}) as api:
            server._call_candidate_tool("omi_create_desk_draft", args)
            api.assert_called_once_with("POST", server.CANDIDATE_BASE_PATH + "/desk/draft", payload=args)
