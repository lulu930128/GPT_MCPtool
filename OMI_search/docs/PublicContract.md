# OMI Search Public Contract

## Responsibility

`OMI_search` is a thin MCP adapter with read-only market tools, a narrow protected runtime-control exception, and Backend-owned research Candidate/Pending management. It owns MCP protocol handling, the public tool
surface, safe schema projection, compatibility aliases, HTTP transport, and forwarding to the OMI
backend.

```text
MCP client
  -> OMI_search
  -> GET  /api/ai/tools      (schema owner)
  -> POST /api/ai/ask        (decision owner)
  -> GET  /api/ai/refresh-status/{job_id} (redacted job status)
  -> unchanged omi.decision.v4 response
```

The OMI backend owns target resolution, market semantics, trading calendars, freshness,
provider fallback, evidence, limitations, warnings, decision logic, refresh orchestration, tool
budget enforcement, and response shaping. The adapter must not duplicate or reinterpret them.

## Public tools

Run `.\.venv\Scripts\python.exe -B tool_inventory.py` from OMI_search for the complete native list and derived model/App visibility, HTTP/Launcher/render bindings, annotations, schema origins and call-only aliases. The [trading write matrix](#trading-writes) defines the fixed model and App routes. Research tools manage Backend journal entries and unsent stages. Broker submission requires the existing single user confirmation. On UNKNOWN, read back the original identity.

Use `omi_ask` for market questions, freshness and bounded fill. A shortcut forwards to the same decision v4 endpoint. The full selection schema is advertised on `omi_ask`. Only boolean true in `refresh_if_missing` authorizes external fetching. After a completed job use the cache-only resume and inspect evidence and refresh reconciliation. Dashboard, chart and technical panes are cache-only.

Ask tools expose the schema source, contract version, upstream schema SHA-256 and snapshot comparison in `_meta["omi/schema"]`. Offline discovery reports a generated snapshot with unknown drift. Research body schemas come from GET `/api/research/trade-proposals/ai/schema`; unavailable definitions retain the adapter envelope. Provider contract count, registry capability count and scope/capability resolution count measure distinct sets.

The runtime exception is specified in [RuntimeControl.md](RuntimeControl.md). Only explicit chat user intent for the selected operation
may invoke a disruptive tool. No local Windows human approval is required: authorization uses that
remote instruction, the dedicated token and an OS-pinned same-user Launcher. Accepted/202 does not
mean completed; unknown requires same-UUID receipt lookup, never resubmission. Management credentials are local environment only, never MCP inputs or outputs.
The adapter forwards to the existing Launcher Controller without Backend HTTP. It verifies OS process
identity but never owns process lifecycle, DB access or provider calls. New offline actions use exactly
five string keys (action/request_id/expected_owner_id/token/confirmation); Restart retains four wire keys.
No caller paths, actor, approval flags or shell. All lifecycle and migration safety gates stay with Launcher.

`omi.search` remains callable only as a legacy compatibility alias and is omitted from
`tools/list`. Only that alias may translate `query`, `stock_id`, or `symbol` into canonical
fields.

## Fixed trust fields

Every forwarded `omi.ask` request fixes:

```json
{
  "contract_version": "omi.decision.v4",
  "caller_profile": "omi_search",
  "allow_llm": false,
  "allow_write": false
}
```

The caller cannot override those fields. The adapter accepts `mode=data_only|brief|full`, but it
does not expose backend analysis/report modes that require LLM execution or write permission.

`refresh_if_missing` defaults to `false`. Only the literal boolean `true` maps to
`allow_external_fetch=true`; strings, inferred intent, stale-looking output, or a question asking
for live data do not enable refresh.

### Caller choice for current Taiwan preopen quotes

For a user-authorized CURRENT Taiwan preopen single-stock quote question (盤前, 試撮,
or 試搓), the MCP AI caller should explicitly choose `quote.auction` as the primary
capability in `selection.include`. Supporting `quote.snapshot`, `quote.order_book`,
and `data.freshness` may be requested via `selection.optional`. Preserve the user's
original `question`; this is caller guidance, not adapter semantic routing.

When a live update is intended and both user authorization and policy permit it, make
the first `omi_ask` call explicit, for example:

```json
{
  "question": "台股 2221 現在盤前試撮報價？",
  "target": {"type": "tw_stock", "id": "2221"},
  "selection": {
    "include": ["quote.auction"],
    "optional": ["quote.snapshot", "quote.order_book", "data.freshness"]
  },
  "realtime_policy": "prefer_live",
  "refresh_if_missing": true,
  "tool_budget": {
    "max_calls": 3,
    "max_external_fetches": 2,
    "max_total_seconds": 20
  }
}
```

These budget values are a bounded caller example, not new adapter defaults or a
guarantee of completion. Keep `refresh_if_missing=false` for cache-only, retrospective,
or explicit no-refresh requests; use `realtime_policy=cache_only` for cache-only reads.
`prefer_live`, the question text, or missing cached evidence never grants fetch authority
by itself. The adapter mechanically maps only the explicit boolean alias; OMI owns
budget enforcement and refresh execution. No LLM, write, or broker permission is granted.

After `NO_SNAPSHOT`, callers must distinguish cached data not yet fetched from a provider
being unavailable or a valid indicative match being unavailable. The authoritative reason
comes from OMI v4 evidence and `execution.refresh_reconciliation`; a cache miss alone
does not prove provider failure or that no market data exists. A follow-up with explicit
refresh is appropriate only when a live update is intended and user/policy permission
exists. Refresh permission or completion does not guarantee an auction value: order-book
evidence may be available while a valid indicative match is unavailable. Report only what
the returned evidence supports, retaining uncertainty when no reason is established.
The adapter forwards the canonical v4 response unchanged and never rephrases these states.

## Schema ownership and fallback

At runtime, the adapter reads the canonical `omi.ask` and `omi.read_refresh_status` schemas from OMI backend
`GET /api/ai/tools`. It removes caller-selectable trust flags and adds only adapter-owned
compatibility fields.

`public_contract_snapshot.json` is an offline fallback, not a second schema authority. It must be
generated by the OMI repository script and must not be hand-edited. Contract review should compare
the live digest, generated snapshot, and adapter projection.

`include_intraday` and `intraday_limit` are structural aliases for nested
`market_data_params`. Existing nested values win; the adapter does not clamp or semantically
validate backend-owned parameters.

`include_raw` is deprecated and compatibility-only. The adapter always returns the canonical
`omi.decision.v4` response unchanged.

## Response and error semantics

The following v4 rules apply to market tools. Runtime tools return the unchanged safe Launcher object inside
`response`, with `transport_status=pipe_response` and no fabricated `http_status`. No runtime output schema
is added to backend-generated market snapshots. Accepted (including historical HTTP 202) is queue acceptance
only. Controller forbidden/blocked/unknown remain inspectable business responses; adapter/transport errors
use `isError=true` and fixed safe codes.

- A valid backend response must be an object with `contract_version=omi.decision.v4`.
- The response is returned in MCP `structuredContent` and as a text JSON fallback.
- Business outcomes such as `TARGET_NOT_FOUND`, missing evidence, partial data, stale data, or a
  blocked refresh remain structured v4 results with `isError=false`.
- Adapter input errors, transport failures, serialization failures, or a non-v4 backend response
  are MCP failures with `isError=true`.
- Freshness, `status`, `limitations`, `warnings`, `missing`, and
  `execution.refresh_reconciliation` must remain visible. The adapter must not turn an attempted
  refresh into a claim that data became current.
- Refresh operation completion and rebuilt evidence are separate states. Consumers must use the
  returned cache-only resume template to rebuild evidence before claiming that data is current.

## HTTP transport

The local Streamable HTTP endpoint is `/mcp`, implemented by the official Python MCP SDK. The SDK
owns initialization, protocol negotiation, JSON-RPC framing, request validation, and transport
lifecycle. The adapter does not maintain a second handwritten dispatcher.

The current generated research union includes its root object type and validates on both wires.
For older generated unions without an explicit root type, the legacy projection adds the object
type and retains the union branches and references. Modern clients receive the generated schema.
The SDK still owns version sieving; restart annotations and its disruptive `_meta`
survive both tested versions. See [the offline reproduction](RuntimeControl.md#toolslist-協定修復驗證2026-10-14).

- Current clients negotiate the SDK's current protocol and use the sessionless Streamable HTTP flow.
- Exact legacy `2025-06-18` clients remain supported. They must preserve the returned
  `Mcp-Session-Id` and reuse it for later requests.
- Both flows expose the same resources, tools, structured business results, and adapter failures.

## MCP Apps UI resource

- URI: `ui://omi/tw-market-dashboard/v2.html`
- MIME: `text/html;profile=mcp-app`
- new tasks use `omi_open_tw_workspace_v4`. Its tool metadata points to the SHA-addressed published bundle, with v1–v3 openers and the v4 read alias retained;
- render bindings and current resource URIs are discoverable via the inventory and `resources/list`;
- data/search/detail tools remain independently useful without UI;
- the resource has no direct network allowlist and calls backend-owned tools through the MCP Apps bridge;
- `tw_market_dashboard_contract_snapshot.json` is generated from OMI backend Pydantic models and supplies exact tool `outputSchema` values.

The generated `workspace_tools` entries own progressive tool paths, path parameters, GET methods,
input/output schemas, descriptions and annotations. The adapter only replaces dots in tool names
with underscores, URI-encodes path parameters and serializes explicitly supplied query parameters.
It does not supply omitted backend defaults, clamp values, or reinterpret business outcomes.
Null optional query values are omitted. Returned envelopes and evidence remain unchanged.

The new opener accepts `{}` or optional `stock_id`, `timeframe`, `watchlist_group_id` selection.
These field schemas are selected mechanically from the generated tools; the opener owns only
the render selection envelope. Both resources share a bundle; a server-provided HTML marker
selects the progressive app, leaving the legacy dashboard flow available.

Workspace panes call the bridge directly and independently without an LLM or a whole-dashboard
prerequisite. Header/watchlist/chart use 30-second completion-based polling; hot groups/research
use 120 seconds. Each pane retains its own loading, failure, retry and evidence state. Old chart
data stays visible with explicit identity while the pending target loads; request generations
and abort signals discard late completions. Research never blocks chart paint. Pane timestamps
may differ and must never be presented as an atomic snapshot.

Chart creation/removal depends only on symbol/timeframe identity or mount/unmount. Points and
backend MA changes use series refs/setData, preserving visible range. Latest/All are explicit
range controls. Host fullscreen support and the legacy 20-second bridge timeout are retained.
Workspace additionally offers the research candidate surface below. SYNTHETIC order rehearsal remains client-only and unchanged.

## Trading writes

All paths below are POST relative to `/api/research/conditional-candidates`. The 23 existing names and routes stay valid. Only the two restricted revisions are new. New writes default to App-only.

| Tool | Relative path | Visibility |
| --- | --- | --- |
| `omi_create_candidate` | `(root)` | Model + App |
| `omi_revise_candidate` | `/{id}/revisions` | Model + App |
| `omi_pause_candidate` | `/{id}/pause` | Model + App |
| `omi_resume_candidate` | `/{id}/resume` | Model + App |
| `omi_cancel_candidate` | `/{id}/cancel` | Model + App |
| `omi_revise_candidate_pending` | `/pending/{id}/revise` | Model + App |
| `omi_cancel_candidate_pending` | `/pending/{id}/cancel` | Model + App |
| `omi_prepare_candidate_pending` | `/pending/{id}/prepare` | Model + App |
| `omi_approve_candidate_pending` | `/pending/{id}/approve` | App only (consent) |
| `omi_create_desk_draft` | `/desk/draft` | Model + App |
| `omi_confirm_desk_staged` | `/desk/staged/{id}/confirm` | App only (consent) |
| `omi_confirm_desk_review` | `/desk/reviews/{id}/confirm` | App only (consent) |
| `omi_cancel_desk_order` | `/desk/executions/{id}/cancel-order` | Model + App |
| `omi_revise_order_protection` | `/desk/executions/{id}/protection` | App only (full revision) |
| `omi_create_trade_plan` | `/trade-plans` | Model + App |
| `omi_revise_trade_plan` | `/trade-plans/{id}/revise` | App only (full revision) |
| `omi_revise_trade_plan_draft` | `/trade-plans/{id}/revise-draft` | Model + App (new, restricted) |
| `omi_revise_order_protection_draft` | `/desk/executions/{id}/protection-draft` | Model + App (new, restricted) |
| `omi_arm_trade_plan` | `/trade-plans/{id}/arm` | App only (consent) |
| `omi_pause_trade_plan` | `/trade-plans/{id}/pause` | Model + App |
| `omi_resume_trade_plan` | `/trade-plans/{id}/resume` | App only (consent) |
| `omi_cancel_trade_plan` | `/trade-plans/{id}/cancel` | Model + App |
| `omi_delete_trade_plan` | `/trade-plans/{id}/delete` | Model + App |
| `omi_enable_protection_trade_plan` | `/trade-plans/{id}/enable-protection` | App only (consent) |
| `omi_disable_protection_trade_plan` | `/trade-plans/{id}/disable-protection` | Model + App |

The Host must enforce MCP Apps visibility and retain the single explicit App consent. Visibility metadata does not authenticate a raw MCP client. Never infer consent from request fields. Keep full revisions on their original App routes. The draft routes have fixed semantics even for an App caller.

Both restricted routes require Native `omi.draft-revisions.v1`. An older owner yields HTTP 503 `NATIVE_DRAFT_REVISIONS_UNAVAILABLE` before dispatch. Never substitute the full action. Native checks current state under the Journal writer lock and reuses replay, pins and receipts without waking effects.

* Plan drafts require an unauthorized DRAFT. Use the full spec, reason, original plan ID, request ID, revision and digest. Read the original plan and match the `revise` receipt and submitted fields. A later arm requires the new pin.
* Order protection requires explicit `rules.enabled=false`, inactive existing rules and legacy effects, and no pending exit target or unresolved child. Use the exact market, execution ID, strategy revision and request ID. Read the original execution and match strategy revision, rules and source snapshot. Missing evidence stays UNKNOWN. Never retry automatically.
* Cancelling one order can leave an authorized plan placing a replacement. Check both the broker result and parent plan. Pause, cancel and archive stop new entry while filled-position protection may remain active. Disabling protection leaves entry authorization unchanged. An applied control receipt alone proves no broker outcome.

## Research Candidate/Pending V1

The fixed routes mechanically forward commands to the existing Backend owner. New MCP candidates use USER_SPACE / MANUAL and creation owner_id is injected as MCP; existing AGENT records retain their provenance. Backend alone owns CandidateSpec validation, conditions, qualification, lifecycle and persistence. Desk draft stores a local manual_stage Candidate; staged list/detail remain local reads and staged confirm enters Native only after the existing single modal confirmation. The Pending/Desk tools, exact bodies, immutable selections and real broker readback contracts are specified in [MCP user trading contract](McpUserTradingContract.md).

GET arrays use the existing MCP `structuredContent={"result":[...]}` envelope and text JSON fallback; objects are returned unchanged. HTTP validation/revision/database errors retain Backend detail inside an MCP `isError=true` error, while saved research objects with `validation_reasons` remain `isError=false`. No invented fallback rows or fill receipts. Failed reads retain the previous data with an explicit stale/error label.

Workspace uses the existing resource URI, empty network CSP and bridge `tools/call`, without LLM or direct Backend access. Candidate drafts pin their editable revision; background reads only update persisted views while dirty. Pending editors likewise pin their own revision until the operator explicitly loads the newer version. No automatic mutation retry. On timeout the UI reads records/list/history back and retains UNKNOWN. A successful list cannot establish whether an unidentified create succeeded: `adopt()` cannot unlock that create. The operator explicitly selects an existing record to view or abandons the original draft and starts a blank one; no idempotency store or new approval flow is introduced.

The editable 2330 example is Odd 1 share, long Buy/CASH with `last_trade < 2180 AND completed 1d RSI14 <= 1 AND MACD(12,26,9) histogram >= 9999`. It never auto-creates. The 3481 short Sell/SHORT_SELLING Common 1000-share draft has no market price or trigger conditions; `upper` is only a reference note and borrow remains UNKNOWN. Neither example supplies real market prices or implies order readiness.

Pending prepare/approve and Desk draft/confirm mechanically delegate to the existing ExecutionApplication/ExecutionRuntime owner. Draft/preview and prepare do not send. Only the Orders page's single modal confirmation sends one exact version/digest call; cancel sends none. Stable client_intent_id binds creation/readback across timeout; UNKNOWN never automatically resends. Broker orders include EXTERNAL/MANAGED, fills retain known history/completeness, and inventory retains PARTIAL/UNKNOWN rather than research holdings. No SDK import, parallel journal, broker cancellation UI, fabricated fill, runtime start/restart/publish, migration or production DB operation is added here. Source/isolated HTTP/UI tests do not establish loaded or live adoption.

`/health` identifies the adapter build. `/upstream-health` performs a bounded check of the selected
OMI backend without exposing credentials or full upstream errors.

## Explicit non-goals

The public adapter does not provide LLM reports, streaming ask, memory mutation, save/persist,
database access, provider calls, arbitrary HTTP, market-data reconciliation, or direct write tools.
Those capabilities must not be added by expanding the adapter surface.
# 按需技術資料（Backend-owned v2 projection）

`omi_ask` 仍轉送唯一 `omi.decision.v4`。TW stock 可在
`selection.parameters["technical.indicators"]` 明示 `intervals`、原 method catalog 的
`indicators`、`view`、`page_size`、`cursor`、`expected_read_revision`。例如
`{"intervals":["1d"],"indicators":["atr_dmi_adx","obv"],"view":"snapshot","include_partial":false}`。
省略週期的舊 indicators caller 保留日／週／月；horizon 不代替週期。其他市場只保留原能力，
不從 Adapter 套用 TW 語意。

Snapshot 的 `projection_version=tw.technical.read.v2` 明示共用品質／audit 引用；
`shared_evidence[shared_ref]` 在同一包內解析，完整原始 audit 透過 `detail_read.parameters`
回同一 capability 讀取。Series／detail 的 `read_page` 回 `items`、`offset`、`total_count`、
`returned_count`、`has_more` 與 `next_cursor`；下一頁可只帶 cursor。Cursor 是資料讀取，
不是 refresh continuation，不觸發補值。資料／參數／basis revision 變更時由 Backend 明確回
`TECHNICAL_VERSION_CONFLICT`；Adapter 不重算、重試、改預算或偽造舊版本。

既有 `omi_read_tw_stock_research` 新增 opt-in `projection=technical`，回
`omi.tw_stock_research.technical.v2`；full／workspace v1 保留。日／週／月 Widget 使用 bounded
數值並可明確讀取完整研究；today 維持原路徑。成功及 business rejection 仍保留 text／
structuredContent 鏡像；技術唯讀 HTTP error 保留 Backend error、code、stage、request_id
與 http_status。Backend transport failure／timeout 顯示不同 code，沒有自動重送。

Schema 與 outputSchema 只由原 Backend generators 同步；SDK roundtrip、installed source、
loaded Build／Ready 與 ChatGPT Host 分開驗證。本段不宣稱已部署。
