# English Study MCP

This is the independent bounded MCP adapter for
`C:\project\english-study-hub`. It does not share source, data, runtime,
ports, or tool identity with Japanese Study.

The current application release is `0.5.0`. The `english-learning-v1`
contract version evolves independently from the package release.

The compatible V1 envelope exposes 26 tools. [Coaching](docs/Coaching.md) describes the
cross-client text workflow, answer visibility, duplicate handling, and source limits.
Use Hub 0.4.0 (personal schema 3). Run `npm run smoke:coaching` with
`ESTUDY_HUB_ROOT` set to the Hub checkout. The test launches an ephemeral Hub
and two MCP clients against disposable databases and never invokes audio services.

- `english_get_learning_context`
- `english_get_progress`
- `english_get_weaknesses`
- `english_get_practice_blueprint`
- `english_search_materials`
- `english_validate_practice`
- `english_start_practice`
- `english_resume_practice`
- `english_save_practice_answers`

- `english_get_summary`
- `english_search_items`
- `english_get_item`
- `english_search_reference_entries`
- `english_get_reference_entry`
- `english_preview_item_enrichment`
- `english_preview_item_creation`
- `english_create_item`
- `english_get_due_reviews`
- `english_get_plan`
- `english_set_manual_labels`
- `english_record_attempt`
- `english_preview_practice_record`
- `english_record_practice`
- `english_get_practice_session`
- `english_list_practice_sessions`
- `english_get_ielts_progress`

There are intentionally no file, SQL, shell, delete/reset, bulk import, audio,
speech-recognition, Anki, or migration/admin tools.

The three reference tools read the separately rebuildable catalog owned by the
Hub. Search results preserve source version, license, and attribution and never
authorize an automatic study-item write. Source downloads and catalog rebuilds
remain local Hub administration commands and are not exposed through MCP.
`npm run smoke:reference` performs initialize, tools/list, bounded reference
search, and exact reference detail against the live managed component.

## Setup

The component-owned source update entry is `scripts/update-from-source.ps1`.
Its optional `control-center/update.json` sidecar leaves the lifecycle descriptor
compatible with older Control Center versions. `-Action Preview` returns a source
digest. Submit `-Action Update -RequestId <uuid> -VersionId <new-id>
-ExpectedSourceDigest <digest>` to build an isolated candidate, preserve the prior
`dist`, and adopt through the existing `runtime-control.ps1 ReloadRuntime` owner.
The loaded build/version/contract/tool count and owner Ready state must match the
prepared identity. This updates only the adapter; Hub source and data stay owned
by the Hub. Mechanical capture/staging helpers are shared from
`project_reading/scripts`. Reuse the same request id after a timeout.
Before reload dispatch, `-Action Recover` may restore the pinned prior artifact
and record `UPDATE_NOT_APPLIED` after proving the original updater and tracked
build scopes have stopped. After reload may have been dispatched, it verifies
the original published candidate and loaded identity without repeating reload;
later source edits do not invalidate that receipt. Candidate, receipt and
rollback artifacts stay in `.local/source-updates/`.

Start the Hub first:

```powershell
cd C:\project\english-study-hub
uv run python -m english_study_hub serve
```

Then run the adapter:

```powershell
cd C:\GPT_MCPtool\english_study
npm install
npm test
npm run start:http
```

Defaults:

- Hub: `http://127.0.0.1:18887`
- MCP: `http://127.0.0.1:18886/mcp`
- MCP health: `http://127.0.0.1:18886/health`
- Tunnel readiness: `http://127.0.0.1:18888/readyz`

Health reports version, contract version, tool count, and build id. A 200 alone
does not prove the current MCP artifact is loaded.

The Control Center component is enabled and auto-starts Hub, MCP, and its own
Secure MCP Tunnel. The ignored `.tunnel-client` profile and `.secrets` key are
component-local runtime state. The key is encrypted with Windows DPAPI for the
current user and is injected only into the tunnel child process.

The component also declares the read-only English Study desktop as its primary
UI. Use `Open English Study` from the Control Center tray, or run
`scripts\start-english-study-desktop.vbs`. The launcher injects the managed Hub
endpoint `http://127.0.0.1:18887` into the desktop child process; the UI reads
only the Hub API and never opens the SQLite database.

Tunnel operations use the same component-owned pattern as the other MCPs:

```powershell
npm run tunnel:selftest
npm run tunnel:key:save
npm run tunnel:init
npm run tunnel:doctor
npm run tunnel:health
```

Do not put the control-plane key in `.env`, the generated YAML profile, source,
logs, or Git. Local `/readyz`, remote registration, and ChatGPT connector proof
are separate validation scopes.

## IELTS assessment and listening results

Hub schema 2 adds typed assessments, practice history, and evidence-linked progress. Completed English Listening results use the same preview/record path. See [AssessmentContract.md](docs/AssessmentContract.md) for fields, score limits, migration and isolated MCP verification.
