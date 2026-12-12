# Japanese Study MCP Tool Contract

Release `1.5.0`, MCP contract `learning-content-v8.3`, 2026-12-12.

## Contract principles

- Read tools are `readOnlyHint=true`, `destructiveHint=false`, `openWorldHint=false`.
- Retry-safe write tools are `readOnlyHint=false`, `destructiveHint=false`,
  `openWorldHint=false`, `idempotentHint=true`.
- Exact stable item ids are required for mutations.
- Search text and selectors produce candidates only; ambiguous matches never auto-apply.
- Hub error code, status, retryability, and bounded details cross the adapter unchanged.

## Public tools

| Tool | Kind | Contract |
| --- | --- | --- |
| `study_get_summary` | Read | Return bounded item, label, and attempt counts |
| `study_search_items` | Read | Search item-level candidates across canonical content, proposals, aliases, and components; limit 1–50 |
| `study_get_item` | Read | Fetch one exact item with bounded canonical/proposal/alias/component detail |
| `study_preview_item_creation` | Read | Compute identity and return exact/possible duplicates |
| `study_create_item` | Idempotent write | Create the unchanged previewed vocab/grammar draft |
| `study_preview_item_revision` | Read | Compare editable meaning/content/tags before and after |
| `study_apply_item_revision` | Idempotent write | Apply the requested fingerprinted revision and record audit metadata |
| `study_preview_item_lifecycle` | Read | Preview reversible retire/restore and replacement relation |
| `study_apply_item_lifecycle` | Idempotent write | Apply confirmed retire/restore without deletion |
| `study_get_quality_inbox` | Read | List missing/incomplete/proposed meaning/alias/component/unresolved quality work |
| `study_get_due_reviews` | Read | List bounded SRS due items without marking reviewed |
| `study_list_study_lists` | Read | List imported, inbox, and custom lists |
| `study_open_review` | Read | Open the ChatGPT library and flashcards or use optional `page="coach"` for 學習桌 |
| `study_read_review_workspace` | Read (App) | Read the Hub bookmark and deck positions or hydrate an ordered card batch |
| `study_update_review_workspace` | Write (App) | Save a bookmark, start an exact session, or submit one exact grade/skip with atomic progress |
| `study_create_study_list` | Idempotent write | Create one typed custom list |
| `study_add_study_list_items` | Idempotent write | Add exact same-kind item ids to a list |
| `study_preview_question_candidates` | Read | Generate deterministic candidate payloads |
| `study_save_question_candidate` | Idempotent write | Save a candidate in pending state |
| `study_promote_question_candidate` | Idempotent write | Promote one manually reviewed candidate |
| `study_retire_question_candidate` | Idempotent write | Retire a rejected candidate while preserving audit |
| `study_get_plan` | Read | Return prioritized study items with optional explicit catalog `targetLevels`; limit 1–50, default 20 |
| `study_get_learner_policy` | Read | Read the current learner-owned generation and recording policy |
| `study_set_learner_policy` | Idempotent write | Replace that policy after an explicit user request and stable `operationId` |
| `study_get_practice_blueprint` | Read | Plan ready targets, weak skills and ability dimensions |
| `study_preview_question_set` | Preview | Check answer keys, target scope, conflicts and recent repeats |
| `study_get_ability_profile` | Read | Read active scored questions or per-item evidence by dimension |
| `study_get_language_reference` | Read | Consult offline grammar, verb and usage candidates |
| `study_analyze_reading` | Read | Analyze supplied Japanese text locally without persisting it |
| `study_preview_listening_result` | Preview | Validate a complete set of Japanese Trainer answer batches |
| `study_record_listening_result` | Write | Save one authorized attempt by exact preview fingerprint |
| `study_get_learning_context` | Read | Return bounded item targets, skill weaknesses, strengths, observations, recent practice, and explicit level scope |
| `study_get_diagnosis_catalog` | Read | Search up to 100 Hub-owned canonical diagnosis definitions without mutation |
| `study_set_manual_labels` | Idempotent write | Upsert known/unknown/uncertain/suspended labels for exact item ids |
| `study_record_attempt` | Idempotent write | Append one attempt using a caller-stable event id |
| `study_preview_practice_record` | Read | Validate and score a complete practice submission without writing |
| `study_record_practice` | Idempotent write | Atomically save the complete previewed submission using `submissionId` |
| `study_record_practice_revision` | Idempotent write | Atomically save a complete corrected submission and supersede the original |
| `study_preview_target_resolution` | Read | Normalize selectors and return bounded item candidates |
| `study_list_practice_sessions` | Read | List immutable sessions with filters, summaries, and cursor pagination |
| `study_preview_practice_target_resolution` | Read | Return session fingerprint, unresolved targets, candidates, evidence impact, and duplicates |
| `study_apply_practice_target_overrides` | Idempotent write | Apply exact item-id overrides bound to fingerprint and `operationId` |
| `study_supersede_practice_session` | Idempotent write | Link an immutable corrected session as the current revision |
| `study_get_practice_session` | Read | Read immutable questions, responses, targets, evidence, and score |

## Read behavior

Search returns candidates. A mutation requires an explicit write request and an unambiguous stable
item id. Show candidates when identity is ambiguous. Use the returned cursors or pagination fields
for bounded list endpoints.

`study_get_item` and `study_get_practice_session` are the exact readback tools after a write.

`meaning_tc` remains canonical. A
`meaning_tc_proposal` is always accompanied by proposal status and must not be
presented as accepted content. Verified aliases may resolve exact grammar
identities; proposed aliases and all search matches remain candidate-only.
Component detail is bounded and preserves stable `component_key` values for
sense/collocation evidence.

## Item authoring and lifecycle

An explicit instruction to add, revise, or supplement authorizes the corresponding write. Preview
first and apply in the same turn when the request and target are clear. Preview-only and no-write
requests end after the read. Exact duplicates block creation. Report the existing item, and move to
revision only if the user asked to supplement or revise it. If possible duplicates make the intended
identity ambiguous, show the candidates before writing. Create a distinct sense only when requested.

Use `study_preview_item_creation` before `study_create_item`. Supply the exact same `draft` and the
returned `fingerprint` as `expectedFingerprint`. Ordinary explicit additions use
`acceptedForLearning: true` with at least one complete bilingual example. Use `false` for a
proposal-only request. Keep the actual source in `provenance`, including `chatgpt_proposed` for
AI-authored material. The Hub owns review eligibility and proofreading status. Reviewed material
and material accepted for learning have independent state. Accepted AI-authored material can be
eligible for review while still awaiting human proofreading. Use the Hub's `review_content` and
quality inbox to report those states.

The create pair exposes these typed fields under `draft`, and the revision pair exposes the same
fields under `changes`.

| MCP field | Hub content key | Partial revision behavior |
| --- | --- | --- |
| `examples: [{ ja, zhTw }]` | `examples: [{ ja, zh_tw }]` | Hub appends new Japanese sentences, deduplicates by normalized Japanese sentence, and fills missing translations. A different existing translation returns `EXAMPLE_TRANSLATION_CONFLICT`. Send only the pairs to add or fill. |
| `usageNote` | `usage_note` | Replaces the note if supplied. |
| `collocations: string[]` | `collocations` | Replaces the list if supplied. Include entries to keep. |
| `relatedWords: string[]` | `related_words` | Replaces the list if supplied. Include entries to keep. |
| `acceptedForLearning: boolean` | `accepted_for_learning` | Sets learning acceptance if supplied. Human proofreading and provenance retain their existing status. |

Each supplied typed example requires nonblank Japanese and Traditional Chinese text. The Hub's
review projection can show an excerpt of stored content. MCP applies no array count limit to these
authoring fields. Legacy example fields such as `exampleSentence` and `exampleMeaningTc` are read
through the Hub's `review_content` projection.

Create preview posts `{ draft }` to `/api/v1/items/creation/preview`. Create posts
`{ draft, expected_fingerprint, operation_id, actor }` to `/api/v1/items`. The adapter sends the
typed fields inside `draft.content` with the Hub keys above, merged over any caller-provided legacy
`draft.content`. If typed fields are omitted, legacy content and defaults retain the previous wire.

Revision preview posts `{ changes, reason }` to `/api/v1/items/{item_id}/revision/preview`. Apply
adds `expected_fingerprint`, `operation_id`, and `actor` at `/api/v1/items/{item_id}/revision/apply`.
The adapter places only supplied typed content fields under `changes.content_patch`. An explicit
`changes.content` is still a full replacement, and the adapter rejects combining it with the typed
patch fields. Omitted patch fields keep their Hub values. If translation needs a deliberate
correction after a conflict, read back the full content and use the replacement path only for an
explicitly requested correction.

Retry an uncertain create or revision with the original operation ID, fingerprint, and payload.
Hub replay can return the original receipt even if a new preview would now see the created item.
After a definitive stale preview, re-read the target and preview the intended change again. Stop
when scope or identity changed. Use a new operation ID for a new write payload.

Use the revision preview/apply pair for meaning, content, and tags. Title, reading, grammar
pattern, and sense identity are stable. Correct a bad identity by creating the right item, then
previewing and applying retirement of the old item with an optional same-kind replacement.

All lifecycle operations retain the item and revision history. They are not delete tools.

## Lists, due review, and question bank

An explicit request is sufficient to create a list or add unambiguous stable item ids to it.
Custom lists declare one `kind`; adding mismatched item ids is rejected. The due tool only reads
the Hub-owned SRS projection. Attempts and practice evidence update schedules through the Hub;
MCP callers do not calculate intervals.

Question generation is staged: preview deterministic candidates, save selected candidates as
`pending`, then promote only after a human review note. Retirement records rejection without
deleting the candidate. No model-generated candidate becomes formal merely because it was saved.

## Manual labels

An explicit request is sufficient to apply the specified label to unambiguous items.
`study_set_manual_labels` changes only the explicitly supplied stable item ids and labels. It does
not infer labels from search rank, practice evidence, score, or answer result. Retry the same
operation with the same idempotency input; changed content requires a new operation.

## Learner policy and generation context

`study_get_learner_policy` is the single learner-owned source of truth for question-generation and
automatic-recording preferences. `study_set_learner_policy` requires an explicit user request;
the adapter must not infer a policy change from one answer, score, or generated exercise.

`study_get_learning_context` is the bounded input for AI question generation. It returns policy,
item-level recommended targets, Hub-calculated cross-item skill weaknesses, strengths,
observations, explicit canonical/proposal status, verified components, and active recent practice.
`requestedLevel` remains a practice profile. Explicit `targetLevels` override it; when omitted, the Hub
expands a known profile such as `N4_N3_BRIDGE` to canonical catalog levels. Unknown planning profiles
fail explicitly instead of becoming an unrestricted catalog. The context read does not
dump the full catalog, generate questions inside the Hub, or authorize a later write. Generated
practice is recorded only when the returned policy and the current user instruction allow it.

`study_get_diagnosis_catalog` is an optional bounded lookup for canonical diagnosis codes. The Hub
returns code, skill, polarity, severity, planning default, title, and active state. The adapter only
forwards filters and never creates aliases or decides diagnosis semantics. Unknown submitted codes
remain safe non-planning observations when a client skips the lookup.

## Attempts

`study_record_attempt` appends one explicit attempt with a caller-stable event id. The event id
prevents duplicate counting after an uncertain response. An attempt does not silently change
manual labels.

## Complete practice submissions

Use `study_preview_practice_record` before `study_record_practice`. Preserve the complete question
set, void/partial outcomes, answers, targets, scoring evidence, and the same `submissionId` on
retry.

For practice contract v2, set `practiceContractVersion=2`, use question-scoped
`diagnosisEvents`, and provide an `assessment` for every target, including an explicit
`unassessed` result when no target judgment exists. Only target-specific, planning-eligible
assessments create item evidence or reach SRS. Legacy v1 remains readable but multi-target v1
questions do not fan one overall result across every item.

If `answerResult` and `awardedPoints` disagree with the default score policy, recording requires a
non-empty per-question `gradingOverrideReason`. The adapter must not synthesize that reason.

See [PracticeLifecycle.md](PracticeLifecycle.md) for the complete flow.

When a correction is already known, use `study_record_practice_revision` with the full corrected
submission. The Hub records the replacement, creates the supersession link, and rebuilds affected
SRS projections in one transaction. Do not call `study_record_practice` first for that correction.
The older record-then-supersede pair remains for compatibility and deliberate administration.

## Target repair

Target repair is intentionally two-stage:

1. `study_preview_practice_target_resolution` returns the current session fingerprint and bounded
   candidate evidence.
2. After explicit user confirmation, `study_apply_practice_target_overrides` accepts only exact
   item ids, the unchanged fingerprint, and a retry-stable `operationId`.

The apply tool cannot search, guess, rebuild evidence, or replace a target that is already resolved.

## Error classes

Clients should distinguish:

- validation or malformed input;
- unknown stable id or session;
- ambiguous/candidate-only resolution;
- stale fingerprint or version conflict;
- idempotency conflict;
- score-policy mismatch requiring an override reason;
- Hub authentication/authorization failure;
- Hub unavailable or timeout;
- adapter protocol/serialization failure.

Only the last category is inherently an MCP transport failure. Preserve the Hub's structured domain
error for expected business conditions.

## Verification after write

Do not treat HTTP success alone as completion:

- read the exact item after label/attempt changes;
- fetch the session after recording or superseding;
- confirm the same `submissionId` or `operationId` retry did not duplicate state;
- read the exact item/list/candidate after workbench mutations;
- verify target refs and evidence after override;
- confirm health `contractVersion`, `toolCount`, and `buildId` when a schema changed.

## GPT 日文教學流程

Hub 0.7.0 的 `study-coach-v1` 回應使用 `{ok, contract_version, result}`。預覽與查詢不新增教材、題目、標籤或學習紀錄。

學習桌使用五個唯讀教學工具和兩個練習歷史查詢，透過 Host 的 tools/call 讀取資料。
不開放聽力寫入給介面。驗題表單只送出選定的一題，跨題重複及整組順序需要由 GPT 送完整題組。
精讀原文和驗題內容不寫入 widgetState。手動複製練習指示包含所選教材 ID、名稱與能力。

1. 先取得 learner policy。使用 `study_get_practice_blueprint` 指定 `requestedLevel` 或 `targetLevels`、可選的 `kind`、`dimensions` 和 1–20 題。跨級範圍含 N4 時一併納入 N4-5，單一級別仍精確匹配。遇到 shortfall 先告知使用者，勿拿待審翻譯當答案。
2. GPT 自行撰題。把 slots 的 item_id 和 dimension 依序放入 plannedItemIds 及 plannedDimensions。每題提供 prompt、itemId、dimension、rubric、acceptedAnswers，選擇題用選項原文。把題組送進 `study_preview_question_set`。修正 errors，檢視 warnings，另行判斷自然度、歧義及可接受答案。歷史比對限最近 200 道有效題的 prompt 或 stem，不能判定語意重複。
3. 批改時再次預覽，帶 learnerAnswer、result、confidence 和適用的 partialCredit。原有 practice 工具仍沿用既有契約。在 snapshot 保留 prompt、dimension、acceptedAnswers、rubric 等，response.grading 留 confidence、rationale。低信心或有爭議時用 unscored、0 分，關閉 target 和 assessment 的 affectsPlanning。正式寫入前使用 practice preview，僅在授權下記錄。結構預覽不會強制所有舊客戶端呼叫。
4. `study_get_ability_profile` 不帶 itemIds 時回傳有效題目次數。指定最多 20 個 ID 則讀取有效單項證據。未分類、沒有紀錄和錯誤各自獨立。閱讀分析僅處理使用者提供的片段，不讀檔。外部例句、短語和同形文法都是候選。
5. 日文聽力完成後，呼叫方收齊同一 setId、attemptId 的所有 `listening_submit_answer` 原始回傳，填入 results。附上有時區的實際 startedAt、completedAt，先預覽，授權後用完全相同輸入及 previewFingerprint 記錄。缺漏時不猜測，不得另寫一般 practice。這是呼叫方轉交的結果，無 Trainer 簽章。保留逐字稿、正解與說明，依 questionId 排序，不推定個別單字能力。受 Hub 原有 256 KiB 上限約束。
