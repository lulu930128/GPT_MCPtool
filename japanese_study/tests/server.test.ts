import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startJapaneseStudyHttpServer } from "../src/http-server.js";

const expectedToolNames = [
  "study_add_study_list_items",
  "study_apply_item_lifecycle",
  "study_apply_item_revision",
  "study_apply_practice_target_overrides",
  "study_create_item",
  "study_create_study_list",
  "study_get_due_reviews",
  "study_get_diagnosis_catalog",
  "study_get_item",
  "study_get_practice_blueprint",
  "study_preview_question_set",
  "study_get_ability_profile",
  "study_analyze_reading",
  "study_get_language_reference",
  "study_preview_listening_result",
  "study_record_listening_result",
  "study_get_learner_policy",
  "study_get_learning_context",
  "study_get_plan",
  "study_get_practice_session",
  "study_get_quality_inbox",
  "study_get_summary",
  "study_list_practice_sessions",
  "study_list_study_lists",
  "study_open_review",
  "study_read_review_workspace",
  "study_update_review_workspace",
  "study_preview_item_creation",
  "study_preview_item_lifecycle",
  "study_preview_item_revision",
  "study_preview_practice_record",
  "study_preview_practice_target_resolution",
  "study_preview_question_candidates",
  "study_preview_target_resolution",
  "study_promote_question_candidate",
  "study_record_attempt",
  "study_record_practice",
  "study_record_practice_revision",
  "study_retire_question_candidate",
  "study_save_question_candidate",
  "study_search_items",
  "study_set_manual_labels",
  "study_set_learner_policy",
  "study_supersede_practice_session",
].sort();

test("published MCP contract exposes the complete learning-content v8.3 surface", async () => {
  const handle = await startJapaneseStudyHttpServer({
    hubBaseUrl: "http://127.0.0.1:1",
    hubTimeoutMs: 2_000,
    host: "127.0.0.1",
    port: 0,
  });
  const client = new Client({ name: "contract-test", version: "1.3.0" });
  const transport = new StreamableHTTPClientTransport(new URL(handle.url));

  try {
    const healthResponse = await fetch(new URL("/health", handle.url));
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as Record<string, unknown>;
    assert.equal(health.service, "japanese-study-mcp");
    assert.equal(health.version, "1.5.0");
    assert.equal(health.contractVersion, "learning-content-v8.3");
    assert.equal(health.toolCount, 44);
    assert.match(String(health.buildId), /^[0-9a-f]{16}$/);

    await client.connect(transport);
    const response = await client.listTools();
    assert.deepEqual(
      response.tools.map((tool) => tool.name).sort(),
      expectedToolNames,
    );
    const authoringTools = [
      ["study_preview_item_creation", "draft"],
      ["study_create_item", "draft"],
      ["study_preview_item_revision", "changes"],
      ["study_apply_item_revision", "changes"],
    ];
    for (const [name, inputKey] of authoringTools) {
      const tool = response.tools.find((entry) => entry.name === name)!;
      const { properties } = tool.inputSchema.properties?.[inputKey] as Record<string, any>;
      assert.equal(properties.examples.type, "array", name);
      assert.equal(properties.examples.maxItems, undefined, name);
      assert.deepEqual(properties.examples.items.required, ["ja", "zhTw"], name);
      assert.equal(properties.examples.items.properties.ja.type, "string", name);
      assert.equal(properties.examples.items.properties.zhTw.type, "string", name);
      assert.equal(properties.usageNote.type, "string", name);
      assert.equal(properties.collocations.items.type, "string", name);
      assert.equal(properties.collocations.maxItems, undefined, name);
      assert.equal(properties.relatedWords.items.type, "string", name);
      assert.equal(properties.relatedWords.maxItems, undefined, name);
      assert.match(properties.examples.description, /EXAMPLE_TRANSLATION_CONFLICT/, name);
      assert.equal(properties.acceptedForLearning.type, "boolean", name);
      assert.ok(properties.content, name);
      assert.match(tool.description ?? "", /preview-only/i, name);
      if (tool.annotations?.idempotentHint) {
        for (const field of ["expectedFingerprint", "operationId"]) {
          assert.ok(tool.inputSchema.required?.includes(field), name);
        }
      }
    }
    const openReview = response.tools.find(tool => tool.name === "study_open_review")!;
    assert.equal((openReview._meta?.ui as Record<string, unknown>).resourceUri, "ui://japanese-study/review-v1.html");
    assert.equal(openReview.annotations?.readOnlyHint, true);
    for (const name of ["study_get_practice_blueprint","study_preview_question_set","study_get_ability_profile","study_analyze_reading","study_get_language_reference","study_list_practice_sessions","study_get_practice_session"]) {
      const tool = response.tools.find(entry => entry.name === name)!;
      assert.deepEqual((tool._meta?.ui as Record<string, unknown>).visibility, ["model", "app"]);
      assert.equal(tool.annotations?.readOnlyHint, true);
    }
    assert.equal(response.tools.find(tool => tool.name === "study_record_listening_result")?._meta?.["openai/widgetAccessible"], undefined);
    assert.ok(openReview.inputSchema.properties?.page);
    for (const name of ["study_search_items", "study_get_item", "study_get_due_reviews", "study_set_manual_labels", "study_record_attempt"]) {
      const meta = response.tools.find(tool => tool.name === name)!._meta!;
      assert.deepEqual((meta.ui as Record<string, unknown>).visibility, ["model", "app"]);
      assert.equal(meta["openai/widgetAccessible"], true);
      assert.equal(meta["openai/outputTemplate"], undefined);
    }
    for (const name of ["study_read_review_workspace", "study_update_review_workspace"]) {
      const tool = response.tools.find(entry => entry.name === name)!;
      assert.deepEqual((tool._meta?.ui as Record<string, unknown>).visibility, ["app"]);
      assert.equal(tool.annotations?.readOnlyHint, name === "study_read_review_workspace");
    }
    const attempt = response.tools.find(tool => tool.name === "study_record_attempt")!;
    assert.ok((attempt.inputSchema.properties?.result as { enum: string[] }).enum.includes("hard"));
    const resource = await client.readResource({ uri: "ui://japanese-study/review-v1.html" });
    const widget = resource.contents[0];
    assert.equal(widget.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual((widget._meta?.ui as Record<string, unknown>).csp, { connectDomains: [], resourceDomains: [] });
    assert.ok("text" in widget);
    assert.match(widget.text, /id="jstudy-app"/);
    assert.match(widget.text, /ui\/initialize/);
    assert.doesNotMatch(widget.text, /<!--STUDY_|<script[^>]+src=|<link[^>]+href=|localStorage|fetch\(/);

    const preview = response.tools.find(
      (tool) => tool.name === "study_preview_practice_record",
    );
    assert.ok(preview);
    const inputSchema = preview.inputSchema as Record<string, any>;
    const selector =
      inputSchema.properties.questions.items.properties.targets.items.properties.selector;
    assert.equal(selector.anyOf.length, 4);
    assert.deepEqual(
      selector.anyOf
        .map((branch: Record<string, any>) => branch.properties.type.const)
        .sort(),
      ["grammar_identity", "item_id", "search", "vocab_identity"],
    );
    assert.ok(inputSchema.properties.practiceContractVersion);
    assert.ok(
      inputSchema.properties.questions.items.properties.targets.items.properties.assessment,
    );
    const responseDiagnosisEvents =
      inputSchema.properties.questions.items.properties.response.properties.diagnosisEvents;
    assert.equal(responseDiagnosisEvents.items.type, "object");
    assert.equal(responseDiagnosisEvents.items.properties.code.type, "string");
    assert.deepEqual(responseDiagnosisEvents.items.properties.sourceType.enum, [
      "ai_grading",
      "deterministic",
      "manual",
    ]);

    const retrySafeWrites = [
      "study_add_study_list_items",
      "study_apply_item_lifecycle",
      "study_apply_item_revision",
      "study_apply_practice_target_overrides",
      "study_create_item",
      "study_create_study_list",
      "study_promote_question_candidate",
      "study_record_attempt",
      "study_record_practice",
      "study_record_practice_revision",
      "study_retire_question_candidate",
      "study_save_question_candidate",
      "study_set_manual_labels",
      "study_set_learner_policy",
      "study_supersede_practice_session",
    ];
    for (const name of retrySafeWrites) {
      const tool = response.tools.find((entry) => entry.name === name);
      assert.equal(tool?.annotations?.idempotentHint, true, `${name} idempotentHint`);
    }

    const requiredOutputFields: Record<string, string[]> = {
      study_search_items: ["total", "offset", "limit", "has_more"],
      study_preview_item_creation: ["contract_version", "possible_duplicate_ids"],
      study_preview_item_revision: ["contract_version", "reason"],
      study_preview_item_lifecycle: [
        "contract_version",
        "expected_revision",
        "action",
        "reason",
        "replacement_item_id",
      ],
      study_get_quality_inbox: ["offset", "limit", "has_more"],
      study_add_study_list_items: ["items_changed"],
      study_preview_question_candidates: ["contract_version"],
      study_promote_question_candidate: ["question_item"],
      study_get_learner_policy: ["policy", "version", "persisted"],
      study_set_learner_policy: ["policy", "version", "operation_id"],
      study_get_learning_context: [
        "recommended_targets",
        "active_weaknesses",
        "recent_strengths",
        "recent_observations",
        "recent_diagnoses",
        "recent_practice",
        "level_scope",
        "limits",
      ],
      study_get_diagnosis_catalog: ["contract_version", "count", "limit", "items"],
      study_record_practice_revision: [
        "replacement_session_id",
        "affected_item_ids",
        "rebuilt_srs_count",
      ],
    };
    for (const [name, fields] of Object.entries(requiredOutputFields)) {
      const tool = response.tools.find((entry) => entry.name === name);
      assert.ok(tool, `${name} exists`);
      const properties = (tool.outputSchema as Record<string, any>).properties;
      for (const field of fields) {
        assert.ok(properties[field], `${name} declares ${field}`);
      }
    }
  } finally {
    await client.close().catch(() => undefined);
    await handle.close();
  }
});

test("practice tools enforce contract-version invariants before Hub I/O", async () => {
  const handle = await startJapaneseStudyHttpServer({
    hubBaseUrl: "http://127.0.0.1:1",
    hubTimeoutMs: 2_000,
    host: "127.0.0.1",
    port: 0,
  });
  const client = new Client({ name: "practice-contract-test", version: "1.3.0" });
  const transport = new StreamableHTTPClientTransport(new URL(handle.url));
  const invalidV2Submission = {
    submissionId: "submission-contract-0001",
    practiceContractVersion: 2,
    session: {
      sessionId: "session-contract-0001",
      title: "Contract validation",
      practiceType: "multiple_choice",
      startedAt: "2026-08-28T10:00:00+08:00",
      completedAt: "2026-08-28T10:01:00+08:00",
    },
    questions: [{
      questionKey: "question-1",
      position: 1,
      snapshot: { prompt: "test" },
      targets: [{ targetKey: "target-1", targetKind: "vocab", itemId: "vocab:test" }],
      response: {
        answer: { value: "test" },
        answerResult: "wrong",
        submittedAt: "2026-08-28T10:01:00+08:00",
      },
    }],
  };

  try {
    await client.connect(transport);
    for (const name of ["study_preview_practice_record", "study_record_practice"]) {
      const response = await client.callTool({
        name,
        arguments: invalidV2Submission,
      });
      assert.equal(response.isError, true, name);
      assert.equal(
        (response.structuredContent as Record<string, any>)?.error?.code,
        "INVALID_PRACTICE_CONTRACT",
        name,
      );
      assert.equal(
        (response.structuredContent as Record<string, any>)?.error?.status,
        400,
        name,
      );
    }
  } finally {
    await client.close().catch(() => undefined);
    await handle.close();
  }
});

test("learning-workbench projections satisfy their published output schemas", async () => {
  const hubServer = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v1/quality/inbox?limit=3&offset=0") {
      res.end(JSON.stringify({
        ok: true,
        count: 1,
        total: 4,
        offset: 0,
        limit: 3,
        has_more: true,
        summary: { missing_translation: 4 },
        items: [{ item_id: "vocab:test", issue_type: "missing_translation" }],
      }));
      return;
    }
    if (req.url === "/api/v1/items/creation/preview" && req.method === "POST") {
      res.end(JSON.stringify({
        ok: true,
        contract_version: "learning-content-v8.0",
        candidate: { item_id: "vocab:test" },
        can_create: true,
        exact_duplicate_item_id: null,
        possible_duplicate_ids: [],
        possible_duplicates: [],
        warnings: [],
        fingerprint: "a".repeat(64),
      }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubAddress = hubServer.address();
  assert.ok(hubAddress && typeof hubAddress === "object");

  const handle = await startJapaneseStudyHttpServer({
    hubBaseUrl: `http://127.0.0.1:${hubAddress.port}`,
    hubTimeoutMs: 2_000,
    host: "127.0.0.1",
    port: 0,
  });
  const client = new Client({ name: "projection-schema-test", version: "1.3.0" });
  const transport = new StreamableHTTPClientTransport(new URL(handle.url));

  try {
    await client.connect(transport);
    const quality = await client.callTool({
      name: "study_get_quality_inbox",
      arguments: { limit: 3, offset: 0 },
    });
    assert.notEqual(quality.isError, true);
    assert.equal((quality.structuredContent as Record<string, any>)?.has_more, true);

    const preview = await client.callTool({
      name: "study_preview_item_creation",
      arguments: { draft: { kind: "vocab", title: "test" } },
    });
    assert.notEqual(preview.isError, true);
    assert.deepEqual(
      (preview.structuredContent as Record<string, any>)?.possible_duplicate_ids,
      [],
    );
  } finally {
    await client.close().catch(() => undefined);
    await handle.close();
    await new Promise<void>((resolve, reject) =>
      hubServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("same-turn authoring uses canonical Hub payloads, read-only previews, and exact retries", async () => {
  const itemId = "vocab:test/authoring";
  const createPreviewPath = "/api/v1/items/creation/preview";
  const createPath = "/api/v1/items";
  const revisionPath = `/api/v1/items/${encodeURIComponent(itemId)}/revision`;
  const requests: Array<{ path: string; body: Record<string, any> }> = [];
  const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const operations = new Map<string, { bodyHash: string; receipt: Record<string, unknown> }>();
  type HubExample = { ja: string; zh_tw: string };
  let content: Record<string, unknown> | undefined;
  let revision = 0;

  const hubServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const path = req.url ?? "";
    requests.push({ path, body });
    const send = (value: object, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const conflict = (code: string) => send({
      error: { code, message: code, retryable: false, details: { item_id: itemId } },
    }, 409);

    const creating = path === createPreviewPath || path === createPath;
    const expected = creating
      ? fingerprint({ draft: body.draft, exists: content !== undefined })
      : fingerprint({ changes: body.changes, reason: body.reason, revision });
    if (path === createPreviewPath) {
      return send({ ok: true, can_create: !content, exact_duplicate_item_id: content ? itemId : null, fingerprint: expected });
    }
    const previewingRevision = path === `${revisionPath}/preview`;
    if (!previewingRevision && path !== createPath && path !== `${revisionPath}/apply`) return send({}, 404);

    const bodyHash = fingerprint(body);
    const previous = operations.get(body.operation_id);
    if (previous) {
      if (previous.bodyHash !== bodyHash) return conflict("IDEMPOTENCY_CONFLICT");
      return send({ ...previous.receipt, duplicate: true });
    }
    if (!previewingRevision && body.expected_fingerprint !== expected) return conflict("STALE_ITEM_PREVIEW");
    if (creating && content) return conflict("ITEM_ALREADY_EXISTS");

    let nextContent = body.draft?.content;
    if (!creating) {
      const { examples: additions, ...fields } = body.changes.content_patch ?? {};
      const examples = new Map((content?.examples as HubExample[] ?? []).map((example) => [example.ja, example]));
      for (const example of additions ?? []) {
        const existing = examples.get(example.ja);
        if (existing?.zh_tw && existing.zh_tw !== example.zh_tw) {
          return send({ error: {
            code: "EXAMPLE_TRANSLATION_CONFLICT", message: "Different existing translation.",
            retryable: false, details: { ja: example.ja },
          } }, 422);
        }
        examples.set(example.ja, existing?.zh_tw ? existing : example);
      }
      nextContent = { ...content, ...fields, examples: [...examples.values()] };
    }
    if (previewingRevision) {
      return send({
        ok: true, item_id: itemId, expected_revision: revision, fingerprint: expected,
        before: { content }, after: { content: nextContent },
      });
    }

    content = nextContent;
    const receipt = {
      ok: true, operation_id: body.operation_id, item_id: itemId, revision_number: ++revision,
      ...(creating ? { created: true } : { updated: true }), duplicate: false, item: { content },
    };
    operations.set(body.operation_id, { bodyHash, receipt });
    if (creating) return res.destroy(); // Commit succeeds but the original reply is lost.
    send(receipt);
  });
  await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubAddress = hubServer.address();
  assert.ok(hubAddress && typeof hubAddress === "object");
  const handle = await startJapaneseStudyHttpServer({
    hubBaseUrl: `http://127.0.0.1:${hubAddress.port}`, hubTimeoutMs: 2_000, host: "127.0.0.1", port: 0,
  });
  const client = new Client({ name: "authoring-contract-test", version: "1.0.0" });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError, structuredContent: result.structuredContent as Record<string, unknown> | undefined };
  };

  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
    const draft = {
      kind: "vocab", title: "見落とす", reading: "みおとす", meaningTc: "漏看", provenance: "chatgpt_proposed",
      examples: [
        { ja: " 小さな誤りを見落とした。 ", zhTw: " 我漏看了一個小錯誤。 " },
        { ja: "注意書きを見落とした。", zhTw: "我漏看了注意事項。" },
      ],
      usageNote: " 常用來描述沒注意到細節。 ", collocations: [" 誤りを見落とす "], relatedWords: ["見逃す"],
      acceptedForLearning: true, content: { local_extension: "preserve", exampleSentence: "一行目を見落とした。" },
    };
    const invalidDrafts = [undefined, [], [{ ja: "例文。" }], [{ ja: " ", zhTw: "例句。" }], [{ ja: "例文。", zhTw: " " }]];
    for (const examples of invalidDrafts) {
      assert.equal((await call("study_preview_item_creation", { draft: { ...draft, examples } })).isError, true);
    }
    assert.equal((await call("study_create_item", {
      draft: { ...draft, examples: [] }, operationId: "bad-create", expectedFingerprint: "a".repeat(64),
    })).isError, true);
    assert.equal(requests.length, 0);

    const preview = await call("study_preview_item_creation", { draft });
    assert.equal(preview.structuredContent?.can_create, true);
    assert.deepEqual(requests.map(({ path }) => path), [createPreviewPath]);
    assert.equal(revision, 0);
    const createArgs = { draft, operationId: "create-authoring-001", expectedFingerprint: preview.structuredContent?.fingerprint };
    const lost = await call("study_create_item", createArgs);
    assert.equal(lost.isError, true);
    assert.equal(revision, 1);
    const replay = await call("study_create_item", createArgs);
    assert.equal(replay.structuredContent?.duplicate, true);
    assert.equal(replay.structuredContent?.item_id, itemId);
    assert.equal(revision, 1);
    assert.deepEqual(requests[1].body, requests[2].body);
    assert.deepEqual(requests[0].body.draft, requests[1].body.draft);
    assert.equal(requests[1].body.draft.provenance, "chatgpt_proposed");
    assert.deepEqual(content, {
      examples: [
        { ja: "小さな誤りを見落とした。", zh_tw: "我漏看了一個小錯誤。" },
        { ja: "注意書きを見落とした。", zh_tw: "我漏看了注意事項。" },
      ],
      usage_note: "常用來描述沒注意到細節。", collocations: ["誤りを見落とす"], related_words: ["見逃す"],
      accepted_for_learning: true, local_extension: "preserve", exampleSentence: "一行目を見落とした。",
    });

    const proposal = await call("study_preview_item_creation", { draft: { ...draft, acceptedForLearning: false } });
    assert.equal(requests.at(-1)?.body.draft.content.accepted_for_learning, false);
    assert.equal(proposal.structuredContent?.can_create, false);
    assert.equal(proposal.structuredContent?.exact_duplicate_item_id, itemId);
    assert.equal(revision, 1); // Preview does not create or silently revise the duplicate.
    const blocked = await call("study_create_item", {
      draft: { ...draft, acceptedForLearning: false }, operationId: "create-blocked-001",
      expectedFingerprint: proposal.structuredContent?.fingerprint,
    });
    assert.equal((blocked.structuredContent?.error as { code: string })?.code, "ITEM_ALREADY_EXISTS");
    assert.equal(revision, 1);

    const largePreview = await call("study_preview_item_creation", { draft: {
      ...draft,
      examples: Array.from({ length: 21 }, (_, i) => ({ ja: `例文${i}。`, zhTw: `例句${i}。` })),
      collocations: Array.from({ length: 31 }, (_, i) => `搭配${i}`),
      relatedWords: Array.from({ length: 31 }, (_, i) => `関連語${i}`),
    } });
    assert.notEqual(largePreview.isError, true);
    assert.equal(requests.at(-1)?.body.draft.content.examples.length, 21);
    assert.equal(requests.at(-1)?.body.draft.content.collocations.length, 31);
    assert.equal(requests.at(-1)?.body.draft.content.related_words.length, 31);

    const patch = {
      examples: [draft.examples[0], { ja: "一行目を見落とした。", zhTw: "我漏看了第一行。" }],
      usageNote: " 補充使用時機。 ", collocations: [], relatedWords: ["見過ごす"], acceptedForLearning: true,
    };
    const revisionArgs = { itemId, changes: patch, reason: "補充用法" };
    const beforeInvalid = requests.length;
    assert.equal((await call("study_preview_item_revision", {
      ...revisionArgs, changes: { content: {}, ...patch },
    })).isError, true);
    assert.equal((await call("study_apply_item_revision", {
      ...revisionArgs, changes: { examples: [{ ja: "例文。" }] }, operationId: "bad-revision", expectedFingerprint: "b".repeat(64),
    })).isError, true);
    assert.equal(requests.length, beforeInvalid);

    const translationConflict = await call("study_preview_item_revision", {
      ...revisionArgs, changes: { examples: [{ ...draft.examples[0], zhTw: "另一個譯文。" }] },
    });
    assert.equal(translationConflict.isError, true);
    assert.deepEqual(translationConflict.structuredContent?.error, {
      code: "EXAMPLE_TRANSLATION_CONFLICT", message: "Different existing translation.",
      status: 422, retryable: false, details: { ja: "小さな誤りを見落とした。" },
    });
    assert.equal(revision, 1);

    const revisionPreview = await call("study_preview_item_revision", revisionArgs);
    const previewBody = requests.at(-1)?.body;
    assert.equal(revision, 1);
    assert.deepEqual(previewBody, {
      changes: { content_patch: {
        examples: [
          { ja: "小さな誤りを見落とした。", zh_tw: "我漏看了一個小錯誤。" },
          { ja: "一行目を見落とした。", zh_tw: "我漏看了第一行。" },
        ],
        usage_note: "補充使用時機。", collocations: [], related_words: ["見過ごす"], accepted_for_learning: true,
      } },
      reason: "補充用法",
    });
    const applyArgs = {
      ...revisionArgs, operationId: "revise-authoring-001", expectedFingerprint: revisionPreview.structuredContent?.fingerprint,
    };
    const applied = await call("study_apply_item_revision", applyArgs);
    assert.equal(applied.structuredContent?.updated, true);
    assert.deepEqual(applied.structuredContent?.item, { content: {
      local_extension: "preserve", exampleSentence: "一行目を見落とした。",
      ...previewBody?.changes.content_patch,
      examples: [
        { ja: "小さな誤りを見落とした。", zh_tw: "我漏看了一個小錯誤。" },
        { ja: "注意書きを見落とした。", zh_tw: "我漏看了注意事項。" },
        { ja: "一行目を見落とした。", zh_tw: "我漏看了第一行。" },
      ],
    } });
    assert.deepEqual(requests.at(-1)?.body.changes, previewBody?.changes);
    assert.equal((await call("study_apply_item_revision", applyArgs)).structuredContent?.duplicate, true);
    assert.deepEqual(requests.at(-1)?.body, requests.at(-2)?.body);
    const changedRetry = await call("study_apply_item_revision", { ...applyArgs, reason: "其他理由" });
    assert.equal((changedRetry.structuredContent?.error as { code: string })?.code, "IDEMPOTENCY_CONFLICT");
    const stale = await call("study_apply_item_revision", { ...applyArgs, operationId: "revise-authoring-002" });
    assert.equal((stale.structuredContent?.error as { code: string })?.code, "STALE_ITEM_PREVIEW");
    assert.equal(revision, 2);
  } finally {
    await client.close().catch(() => undefined);
    await handle.close();
    await new Promise<void>((resolve, reject) => hubServer.close((error) => (error ? reject(error) : resolve())));
  }
});

test("Hub domain errors remain typed across the MCP boundary", async () => {
  const hubServer = createServer((req, res) => {
    assert.equal(req.url, "/api/v1/practice/sessions/missing-session");
    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: false,
        error: {
          code: "PRACTICE_SESSION_NOT_FOUND",
          message: "Practice session not found.",
          retryable: false,
          details: { session_id: "missing-session" },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => hubServer.listen(0, "127.0.0.1", resolve));
  const hubAddress = hubServer.address();
  assert.ok(hubAddress && typeof hubAddress === "object");

  const handle = await startJapaneseStudyHttpServer({
    hubBaseUrl: `http://127.0.0.1:${hubAddress.port}`,
    hubTimeoutMs: 2_000,
    host: "127.0.0.1",
    port: 0,
  });
  const client = new Client({ name: "typed-error-test", version: "1.3.0" });
  const transport = new StreamableHTTPClientTransport(new URL(handle.url));

  try {
    await client.connect(transport);
    const response = await client.callTool({
      name: "study_get_practice_session",
      arguments: { sessionId: "missing-session" },
    });
    assert.equal(response.isError, true);
    assert.deepEqual(response.structuredContent, {
      ok: false,
      error: {
        code: "PRACTICE_SESSION_NOT_FOUND",
        message: "Practice session not found.",
        status: 404,
        retryable: false,
        details: { session_id: "missing-session" },
      },
    });
  } finally {
    await client.close().catch(() => undefined);
    await handle.close();
    await new Promise<void>((resolve, reject) =>
      hubServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
