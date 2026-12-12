// Run the production widget in an offline iframe. The host replays official
// MCP SDK results from tests/test_trade_plan_sdk.py and checks every mutation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [chrome, widgetPath, transcriptPath, output] = process.argv.slice(2);
if (!output) throw Error("Pass Chromium, isolated widget, SDK fixture transcript and output directory.");
const widget = await readFile(widgetPath, "utf8"), transcript = JSON.parse((await readFile(transcriptPath, "utf8")).replace(/^\uFEFF/, ""));
const sha = createHash("sha256").update(widget).digest("hex");
assert.equal(transcript.uri, `ui://omi/tw-workspace/v4/${sha}.html`);
await mkdir(output, { recursive: true });
const child = widget.replace("<html ", `<html data-omi-workspace="true" data-omi-widget-sha="${sha}" `)
  .replace("<head>", '<head><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; form-action \'none\'; img-src data:">');

async function harness(child, transcript, width) {
  const check = (test, message) => { if (!test) throw Error(message); };
  const wait = async (want, message) => {
    for (let round = 0; round < 200; round++) {
      if (want()) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw Error(message);
  };
  const canonical = value => value && typeof value === "object"
    ? Array.isArray(value) ? value.map(canonical) : Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
    : value;
  const actions = [], errors = [];
  const uuids = ["fixture-plan", "fixture-arm", "fixture-pause", "fixture-revise", "fixture-resume",
    "fixture-disable_protection", "fixture-enable_protection", "fixture-cancel", "fixture-delete", "fixture-archived-revise", "fixture-protection"];
  let frame, fixturePlan, missingReply;
  const mount = () => {
    frame = document.createElement("iframe");
    frame.style.cssText = `border:0;width:${width}px;height:1000px;display:block`;
    frame.srcdoc = child.replace("<head>", `<head><script>Object.defineProperty(crypto,'randomUUID',{value:()=>parent.fixtureUUID()});</` + "script>");
    document.getElementById("fixture").replaceChildren(frame);
  };
  window.fixtureUUID = () => uuids.shift();
  let readbacks = 0, positionCreation = false, archivedRevision = false;
  const stored = () => Object.keys(frame.contentWindow.localStorage).filter(name => name.startsWith("omi.trade-plans.pending.v1/"))
    .map(name => JSON.parse(frame.contentWindow.localStorage.getItem(name)));
  window.addEventListener("message", event => {
    if (event.source !== frame.contentWindow || !event.data?.id) return;
    const request = event.data;
    let result = {};
    if (request.method === "tools/call") {
      const { name, arguments: args } = request.params;
      let key;
      if (name === "omi_list_trade_plans") key = "index";
      else if (name === "omi_read_trade_plan") key = args.id === "fixture-history" ? "history_detail" : missingReply ?? "pause_readback";
      else if (name === "omi_create_trade_plan") key = positionCreation ? "position_create" : "create";
      else if (name === "omi_revise_trade_plan" && archivedRevision) key = "archived_revise";
      else if (/^omi_.+_trade_plan$/.test(name)) key = name.slice(4, -11);
      if (key) {
        if (JSON.stringify(canonical(args)) !== JSON.stringify(canonical(transcript.args[key]))) errors.push(`unexpected arguments: ${name}`);
        result = structuredClone(transcript.wire[key]);
        actions.push(key);
        if (key === "index" && fixturePlan) result.structuredContent.plans.push(fixturePlan);
        if (key === "create" || key === "arm") {
          if (!stored().some(item => item.action === key && JSON.stringify(canonical(item.args)) === JSON.stringify(canonical(args))))
            errors.push(`${key} was dispatched before its complete request was saved`);
          fixturePlan = result.structuredContent;
          missingReply = `${key}_readback`;
          return;
        }
        if (key === "pause_readback" && ++readbacks === 1)
          result.structuredContent.requests.at(-1).request_id = "another-request";
      } else {
        if (!/^omi_(read|list|search)_/.test(name)) errors.push(`unexpected mutation: ${name}`);
        result = { structuredContent: {} };
      }
    }
    event.source.postMessage({ jsonrpc: "2.0", id: request.id, result }, "*");
  });
  mount();
  const doc = () => frame.contentDocument;
  const panel = () => doc().querySelector("#workspace-broker-plans");
  const button = (text, scope = panel()) => [...(scope?.querySelectorAll("button") ?? [])].find(node => node.textContent.trim() === text);
  async function click(text, scope) {
    await wait(() => button(text, scope) && !button(text, scope).disabled, `button unavailable: ${text}`);
    button(text, scope).click();
  }
  async function openPanel() {
    await wait(() => doc().querySelector(".workspace-compact-nav"), "workspace did not load");
    await click("交易", doc().querySelector(".workspace-compact-nav"));
    await click("交易計畫", doc().querySelector(".workspace-trade-tabs"));
  }
  async function recoverAfterRemount(action) {
    await wait(() => actions.includes(action), `${action} was not called`);
    const oldDocument = doc();
    mount();
    await openPanel();
    check(oldDocument !== doc(), "fixture did not replace the widget document");
    await wait(() => button("讀回原計畫"), `${action} lost its pending identity on remount`);
    if (action === "create") check(button("新增固定限價計畫").disabled, "new draft could duplicate a pending create");
    check(actions.filter(value => value === action).length === 1, "remount resent a mutation");
    await click("讀回原計畫");
    await wait(() => !button("讀回原計畫") && actions.includes(`${action}_readback`), `exact ${action} readback did not recover`);
    check(stored().length === 0, "exact readback did not clear the saved operation");
    missingReply = undefined;
  }
  function fill(text, value) {
    const form = panel().querySelector("form");
    const field = [...form.querySelectorAll("label")].find(node => node.firstChild?.textContent.trim() === text)?.querySelector("input,select");
    check(field && !field.readOnly && !field.disabled, `field unavailable: ${text}`);
    const win = frame.contentWindow;
    const proto = field.tagName === "SELECT" ? win.HTMLSelectElement.prototype : win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(field, value);
    field.dispatchEvent(new win.Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  }
  await openPanel();
  await click("新增固定限價計畫");
  fill("股票代碼", "3711");
  fill("市場別", "TWSE");
  fill("交易單位", "Odd");
  fill("計畫股數", "20");
  fill("開倉限價（TWD）", "145.5");
  fill("開始日期", "2026-12-04");
  fill("停損觸發價（TWD）", "137");
  await click("儲存草稿");
  await recoverAfterRemount("create");
  await wait(() => panel().textContent.includes("2026-12-10"), "Backend default date absent");
  await click("啟用計畫");
  await wait(() => doc().querySelector("dialog[open]"), "arm confirmation absent");
  check(!actions.includes("arm"), "opening the dialog must not send");
  await click("確認啟用", doc().querySelector("dialog[open]"));
  await recoverAfterRemount("arm");
  await click("暫停開倉");
  await click("讀回原計畫");
  await wait(() => readbacks === 1 && !button("讀回原計畫")?.disabled, "first readback absent");
  check(panel().textContent.includes("操作結果仍待確認"), "wrong receipt released the lock");
  await click("讀回原計畫");
  await wait(() => readbacks === 2 && !button("讀回原計畫"), "exact receipt did not release the lock");
  await click("持倉管理中");
  await click("修訂計畫");
  fill("計畫股數", "30");
  fill("開倉限價（TWD）", "144.8");
  fill("截止日期", "2026-12-14");
  fill("修訂原因", "explicit revision");
  await click("儲存修訂");
  await wait(() => panel().textContent.includes("2026-12-14"), "revised expiry absent");
  await click("恢復開倉");
  await click("停用已成交保護");
  await click("啟用已成交保護");
  await click("取消開倉");
  await wait(() => panel().querySelector('article[aria-label="3711 交易計畫"]')?.textContent.includes("開倉取消"), "cancel readback absent");
  await wait(() => button("修訂計畫", panel().querySelector('article[aria-label="3711 交易計畫"]'))?.disabled === false,
    "cancelled entry with managed shares lost its protection editor");
  await click("刪除並封存");
  await click("持倉管理中");
  await wait(() => panel().querySelector('article[aria-label="3711 交易計畫"]')?.textContent.includes("已封存"), "archive readback absent");
  const archived = panel().querySelector('article[aria-label="3711 交易計畫"]');
  check(archived?.textContent.includes("已啟用"), "entry archive changed filled protection");
  archivedRevision = true;
  await click("修訂計畫", archived);
  check([...panel().querySelectorAll("form input")].filter(input => input.type === "date").every(input => input.readOnly || input.disabled),
    "archived entry dates are still editable");
  fill("停損觸發價（TWD）", "136");
  fill("修訂原因", "protect remaining position");
  await click("儲存修訂");
  await wait(() => actions.includes("archived_revise") && !panel().querySelector("form"), "archived SL/TP revision not accepted");
  const history = panel().querySelector('article[aria-label="8227 交易計畫"]');
  await click("查詢此計畫", history);
  await wait(() => history.textContent.includes("成交回報 · 1,000 股") && history.textContent.includes("成交回報 · 6 股"),
    "Native Common or Odd fill quantity was not displayed as shares");
  await click("持倉等待規劃");
  await wait(() => panel().querySelector('article[aria-label="2454 券商持倉"]'), "broker position absent");
  const card = panel().querySelector('article[aria-label="2454 券商持倉"]');
  check(/6 股/.test(card.textContent) && /未啟用/.test(card.textContent) && /待核對/.test(card.textContent), "position evidence changed");
  positionCreation = true;
  await click("規劃此持倉", card);
  fill("市場別", "TWSE");
  fill("交易單位", "Odd");
  fill("計畫股數", "6");
  fill("開始日期", "2026-12-04");
  fill("停損觸發價（TWD）", "137");
  await click("儲存草稿");
  await wait(() => actions.includes("position_create") && !panel().querySelector("form"), "position draft not accepted");
  await wait(() => panel().textContent.includes("依原持倉身分規劃保護"), "position draft missing from waiting plans");
  await click("持倉管理中");
  await wait(() => panel().querySelector('article[aria-label="2383 券商持倉"]'), "managed position absent");
  check(panel().querySelector('article[aria-label="2383 券商持倉"]').textContent.includes("未啟用"),
    "managed quantity was presented as enabled protection");
  check(!panel().textContent.includes("依原持倉身分規劃保護"), "unarmed position draft presented as managing the position");
  await click("持倉等待規劃");
  check(errors.length === 0, errors.join(", "));
  check(JSON.stringify(actions.filter(a => !["index", "create_readback", "arm_readback", "pause_readback", "history_detail"].includes(a))) ===
    JSON.stringify(["create", "arm", "pause", "revise", "resume", "disable_protection", "enable_protection", "cancel", "delete", "archived_revise", "position_create"]), "duplicate or unexpected mutation");
  check(doc().documentElement.scrollWidth <= frame.contentWindow.innerWidth, "horizontal overflow");
  document.getElementById("result").textContent = JSON.stringify({ width, actions, protocol: transcript.protocol, readbacks });
  document.body.dataset.outcome = "PASS";
}

for (const width of [390, 1280]) {
  const html = path.resolve(output, `fixture-${width}.html`);
  const script = `(${harness.toString()})(${JSON.stringify(child)},${JSON.stringify(transcript)},${width}).catch(error=>{document.body.dataset.outcome="FAIL";document.getElementById("result").textContent=error.message})`;
  await writeFile(html, `<!doctype html><html><meta charset="utf-8"><body style="margin:0"><div id="fixture"></div><pre id="result"></pre><script>${script.replace(/<\/script/gi, "<\\/script")}</script></body></html>`);
  const result = spawnSync(chrome, ["--headless", "--no-first-run", "--disable-gpu", "--disable-background-networking",
    `--user-data-dir=${path.resolve(output, `profile-${width}`)}`, `--window-size=${width + 80},1100`, "--virtual-time-budget=50000",
    "--dump-dom", `--screenshot=${path.resolve(output, `trade-plans-${width}.png`)}`, pathToFileURL(html).href],
  { encoding: "utf8", timeout: 40000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  await writeFile(path.join(output, `result-${width}.html`), result.stdout ?? "");
  const evidence = result.stdout?.match(/<pre id="result">(.*?)<\/pre>/s)?.[1];
  assert.ok(!result.error && result.status === 0 && /<body[^>]+data-outcome="PASS"/.test(result.stdout),
    `${width}: ${evidence || result.error || result.stderr?.slice(-500) || "no browser result"}`);
  console.log(evidence);
}
