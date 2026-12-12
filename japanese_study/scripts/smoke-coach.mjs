import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startJapaneseStudyHttpServer } from "../dist/src/http-server.js";

const fixture = process.argv[2] === "--fixture";
const port = Number(process.argv[3]);
if (fixture) {
  assert.ok(Number.isInteger(port) && port >= 49152 && port <= 65535);
  assert.equal(process.env.JSTUDY_ALLOW_TEST_WRITE, "1");
}
const handle = fixture ? await startJapaneseStudyHttpServer({
  hubBaseUrl: "http://127.0.0.1:" + port, hubTimeoutMs: 10000, host: "127.0.0.1", port: 0,
}) : undefined;
const url = new URL(handle?.url ?? process.env.JSTUDY_MCP_URL ?? "http://127.0.0.1:18790/mcp");
assert.equal(url.hostname, "127.0.0.1");
const client = new Client({ name: "coach-smoke", version: "1" });
async function call(name, args = {}) {
  const response = await client.callTool({name, arguments: args});
  const payload = response.structuredContent;
  assert.equal(payload?.ok, true, name + " " + (payload?.error?.code ?? "invalid response"));
  return payload.result ?? payload;
}
try {
  await client.connect(new StreamableHTTPClientTransport(url));
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 44);
  assert.equal(tools.find(t => t.name === "study_record_listening_result").annotations.idempotentHint, true);
  const desk = await call("study_open_review", { page: "coach" });
  assert.equal(desk.page, "coach");
  const resource = await client.readResource({ uri: "ui://japanese-study/review-v1.html" });
  assert.match(resource.contents[0].text, /id="study-coach"/);
  assert.match(resource.contents[0].text, /window\.createStudyCoach/);
  assert.deepEqual(tools.find(t => t.name === "study_analyze_reading")._meta.ui.visibility, ["model", "app"]);
  const original = await call("study_get_summary");
  const plan = await call("study_get_practice_blueprint", {kind:"vocab", requestedLevel:"N5_N4_BRIDGE", count:5});
  assert.equal(plan.slots.length, fixture ? 1 : 5);
  assert.ok(plan.slots.some(x => x.item.jlpt_level === "N4-5"));
  const slot = plan.slots[0];
  const check = await call("study_preview_question_set", {questions:[{
    prompt:"請寫出這個詞的讀音", itemId:slot.item.item_id, dimension:"reading",
    rubric:"假名讀音", acceptedAnswers:[slot.item.reading],
  }]});
  assert.equal(check.structurally_valid, true);
  const info = await call("study_get_language_reference", {kind:"grammar",title:"～にもかかわらず"});
  assert.ok(info.candidates[0].examples.length >= 2);
  const reading = await call("study_analyze_reading", {text:"窓を開けた。雨にもかかわらず、家を出た。"});
  assert.ok(reading.tokens.some(t => t.lemma === "開ける" && t.candidate_count > 0));
  const ability = await call("study_get_ability_profile");
  assert.ok(Object.hasOwn(ability.counts.overall,"listening"));
  const attempt = {startedAt:"2026-11-12T10:00:00+08:00",completedAt:"2026-11-12T10:05:00+08:00",
    results:[{ok:true,setId:"synthetic-coach",attemptId:"demo",submissionId:"sample",score:1,answeredCount:1,
      questionCount:1,details:[{questionId:"q1",chosen:1,correctOption:1,correct:true,transcript:"テスト",
        explanation:{summary:"",evidence:"",translation:""}}]}]};
  const preview = await call("study_preview_listening_result", attempt);
  assert.equal(preview.score,1);
  if (fixture) {
    const args = {...attempt, previewFingerprint:preview.fingerprint};
    await call("study_record_listening_result", args);
    assert.equal((await call("study_record_listening_result",args)).duplicate,true);
    assert.equal((await call("study_get_ability_profile")).counts.overall.listening.correct,1);
  } else {
    const grammar = await call("study_get_practice_blueprint",{kind:"grammar",targetLevels:["N2","N3"],count:5});
    assert.equal(grammar.slots.length,5);
    assert.ok(grammar.slots.every(s => s.examples.length > 0));
    assert.ok(grammar.slots.every(s => !s.skill || s.skill.startsWith("grammar.")));
    const mixed = await call("study_get_practice_blueprint", {requestedLevel:"N3_N2_BRIDGE", count:5});
    assert.equal(mixed.shortfall,0);
    const invalid = await call("study_preview_question_set", {targetLevels:["N2"], questions:[{
      prompt:"測試選項", itemId:slot.item.item_id, dimension:"reading", choices:["例","例"],
      acceptedAnswers:["例"], rubric:"正解", result:"wrong", learnerAnswer:"例", confidence:"disputed",
    }]});
    assert.equal(invalid.structurally_valid,false);
    assert.ok(invalid.checks[0].errors.includes("use_unscored"));
    assert.ok(invalid.checks[0].errors.includes("accepted_answer_marked_wrong"));
    assert.deepEqual((await call("study_get_summary")).summary,original.summary);
  }
  console.log(JSON.stringify({ok:true,fixture,tools:tools.length,slots:plan.slots.length,lemmas:reading.tokens.length}));
} finally {
  await client.close();
  await handle?.close();
}
