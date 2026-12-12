import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startEnglishStudyHttpServer } from "../dist/src/http-server.js";

const root = process.env.ESTUDY_HUB_ROOT;
if (!root) throw new Error("Set ESTUDY_HUB_ROOT to the English Study Hub checkout.");
await mkdir(".tmp", { recursive: true });
const dir = await mkdtemp(resolve(".tmp/coaching-test-"));
const child = spawn(process.env.ESTUDY_TEST_PYTHON ?? resolve(root, ".venv/Scripts/python.exe"),
  ["-B", "-c", `
import socket, uvicorn
from english_study_hub.api import create_app
app = create_app()
sock = socket.socket()
sock.bind(("127.0.0.1", 0))
class Server(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        print(sock.getsockname()[1], flush=True)
Server(uvicorn.Config(app, log_level="error")).run(sockets=[sock])
`], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"], cwd: root, env: {
    ...process.env, PYTHONPATH: resolve(root, "src"), ESTUDY_API_TOKEN: "",
    ESTUDY_DATA_DIR: dir, ESTUDY_REFERENCE_DIR: dir, ESTUDY_DB_PATH: resolve(dir, "personal.db"),
    ESTUDY_REFERENCE_DB_PATH: resolve(dir, "reference.db"),
  } });
const lines = createInterface({ input: child.stdout });
let handle, client;
async function connect(name) {
  const next = new Client({ name, version: "1" });
  await next.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
  return next;
}
async function call(tool, args = {}, error = false) {
  const r = await client.callTool({ name: "english_" + tool, arguments: args });
  assert.equal(Boolean(r.isError), error, JSON.stringify(r.content).slice(0, 350));
  return r.structuredContent;
}
try {
  const [port] = await once(lines, "line", { signal: AbortSignal.timeout(20000) });
  assert.match(port, /^\d+$/);
  handle = await startEnglishStudyHttpServer({ hubBaseUrl: "http://127.0.0.1:" + port,
    hubTimeoutMs: 5000, host: "127.0.0.1", port: 0 });
  client = await connect("first-tutor");
  const id = "coaching-test-001";
  const draft = { practice_id: id, title: "Travel plans", skill: "reading", generator: "first-tutor",
    passage: "The train is delayed until five.", level: "A2", questions: [
      { key: "q1", focus: "departure time", prompt: "When does it leave?", kind: "choice",
        options: { A: "Four", B: "Five" }, accepted: ["B"], explanation: "Hidden solution" },
      { key: "q2", focus: "paraphrase", prompt: "Describe the change.", kind: "open", explanation: "Private rubric" },
    ] };
  const plan = (await call("get_practice_blueprint", { skill: "reading" })).blueprint;
  assert.equal(plan.level_basis, "diagnostic_needed");
  assert.ok((await call("search_materials", { kind: "collocation" })).materials.total > 0);
  const preview = (await call("validate_practice", { draft })).validation;
  assert.ok(preview.valid);
  await call("start_practice", { draft, expectedFingerprint: preview.fingerprint });
  await call("save_practice_answers", { practiceId: id, answers: { q1: { text: "A" } } });
  await client.close();
  client = await connect("second-tutor");
  const ctx = (await call("get_learning_context")).context;
  assert.equal(ctx.unfinished[0].practice_id, id);
  const resumed = (await call("resume_practice", { practiceId: id })).practice;
  assert.equal(resumed.answers.q1.text, "A");
  assert.doesNotMatch(JSON.stringify(resumed), /Hidden solution|Private rubric|accepted/);
  assert.equal((await call("preview_practice_record", { completion: { practice_id: id } }, true)).error.code,
    "INCOMPLETE_PRACTICE");
  await call("save_practice_answers", { practiceId: id, answers: { q2: { text: "It leaves later." } } });
  const completion = { practice_id: id, assessor: "second-tutor",
    grades: { q2: { result: "correct", rationale: "Explains the delay." } } };
  const fp = (await call("preview_practice_record", { completion })).fingerprint;
  const save = { completion, expectedFingerprint: fp };
  assert.equal((await call("record_practice", save)).inserted, true);
  assert.equal((await call("record_practice", save)).replayed, true);
  assert.equal((await call("get_learning_context")).context.unfinished.length, 0);
  assert.equal((await call("get_progress")).progress.by_skill.reading.sessions, 1);
  assert.equal((await call("get_weaknesses")).weaknesses.review_candidates[0].focus, "departure time");
  assert.equal((await call("get_practice_session", { sessionId: id })).session.awarded_points, 1);
  console.log("PASS: isolated Hub, two MCP clients, safe resume, scoring, replay and review.");
} finally {
  await client?.close().catch(() => {});
  await handle?.close();
  lines.close();
  if (child.pid && child.exitCode === null) child.kill();
}
