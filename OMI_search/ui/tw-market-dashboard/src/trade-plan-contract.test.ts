import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlanOrders, PlanTerms } from "./TradePlans";
import { appliedTradePlanRequest, createdTradePlan, tradePlan, tradePlanBook } from "./trade-plan-contract";
import { clearTradePlanAttempt, readTradePlanAttempts, saveTradePlanAttempt, type TradePlanAttempt } from "./trade-plan-attempts";

const account = "fixture-account", id = "fixture-plan";
const digest = "a".repeat(64);
const spec = { plan_id: id, account_ref: account, symbol: "3711", position_type: "cash", lot: "Odd", venue: "TWSE",
  quantity: 12, valid_from: "2026-12-04", valid_until: "2026-12-10", until_cancelled: false,
  entry_limit: "19.2", position_id: null, stop_loss: "18", targets: [] };
const request = { id, request_id: "fixture-request", expected_revision: 2, expected_digest: digest };
const receipt = { action: "disable-protection", outcome: "APPLIED", request_id: request.request_id,
  expected_revision: 2, expected_digest: digest, revision: 3 };
const row = { plan: { ...spec, quantity: 30 }, created_spec: spec, state: "ARCHIVED", entry_state: "ARCHIVED", revision: 4, digest, archived: true,
  reasons: [], orders: [], requests: [receipt], protection_enabled: false };

test("only the exact APPLIED receipt resolves a control request across later revisions", () => {
  assert.equal(appliedTradePlanRequest(tradePlan(row, account, id), "disable_protection", request), true);
  for (const changed of [
    { request_id: "other" }, { action: "enable-protection" }, { expected_revision: 1 },
    { expected_digest: "b".repeat(64) }, { revision: 4 }, { outcome: "UNKNOWN" },
  ]) {
    const observed = tradePlan({ ...row, requests: [{ ...receipt, ...changed }] }, account, id);
    assert.equal(appliedTradePlanRequest(observed, "disable_protection", request), false);
  }
  for (const requests of [[], [receipt, receipt]])
    assert.equal(appliedTradePlanRequest(tradePlan({ ...row, requests }, account, id), "disable_protection", request), false);
  assert.throws(() => tradePlan(row, "different-account", id));
  assert.throws(() => tradePlan(row, account, "different-plan"));
});

test("creation matches the exact user-supplied intent while accepting the Backend default date", () => {
  const { valid_until: _, ...original } = spec;
  const proposed = { ...original, position_type: "cash", venue: "TWSE", lot: "Odd" } as const;
  assert.equal(createdTradePlan(tradePlan(row, account, id), proposed), true);
  assert.equal(createdTradePlan(tradePlan(row, account, id), { ...proposed, position_id: "different-position" }), false);
  assert.equal(createdTradePlan(tradePlan(row, account, id), { ...proposed, quantity: 20 }), false);
  assert.throws(() => tradePlan({ ...row, plan: { ...spec, targets: "malformed" } }, account, id));
});

test("an unavailable account does not synthesize positions or discard valid journal history", () => {
  const result = tradePlanBook({ contract: "omi.trade-plans.v1", account_ref: null, positions: [], plans: [row] });
  assert.equal(result.account_ref, null);
  assert.equal(result.plans[0], row);
  assert.equal(result.positions.length, 0);
  assert.throws(() => tradePlanBook({ contract: "omi.trade-plans.v1", account_ref: null, positions: [], plans: [row, row] }));
});

test("pending storage binds account and full original payload, and a different request cannot clear it", () => {
  const entries = new Map<string, string>();
  const storage: Storage = {
    get length() { return entries.size; },
    key: index => [...entries.keys()][index] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value); },
    removeItem: key => { entries.delete(key); },
    clear: () => entries.clear(),
  };
  const trial: TradePlanAttempt = { id, account, action: "arm", args: request };
  saveTradePlanAttempt(storage, trial);
  assert.deepEqual(readTradePlanAttempts(storage, account), [trial]);
  assert.deepEqual(readTradePlanAttempts(storage, "other-account"), []);
  const wrongRequest = { ...trial, args: { ...request, request_id: "different-request" } };
  assert.throws(() => saveTradePlanAttempt(storage, wrongRequest));
  clearTradePlanAttempt(storage, wrongRequest);
  assert.deepEqual(readTradePlanAttempts(storage, account), [trial]);
  clearTradePlanAttempt(storage, trial);
  assert.deepEqual(readTradePlanAttempts(storage, account), []);
});

function stopSummary(extra: Record<string, unknown>) {
  const plan = { ...spec, symbol: "2345", quantity: 23, entry_limit: null, position_id: "fixture-position", stop_loss: "1595" };
  const observed = tradePlan({ ...row, plan, created_spec: plan, archived: false, state: "ARMED", entry_state: "HELD",
    protection_enabled: true, protection_ready: true, ...extra }, account, id);
  return renderToStaticMarkup(createElement(PlanTerms, { row: observed }));
}

test("2345 monitors Common trades independently of the original Odd 23 shares and the historical trigger", () => {
  const evidence = { quote_lot: "Common", execution_lot: "Odd", lot: "Odd", qualified_within_5s: true };
  const html = stopSummary({ stop_monitoring_evidence: evidence, stop_monitoring_ready: true });
  assert.match(html, /原計畫委託單位與數量<\/dt><dd>零股 · 23 股/);
  assert.match(html, /停損訊號市場<\/dt><dd>整股成交價/);
  assert.match(html, /停損預定委託單位<\/dt><dd>零股/);
  assert.match(html, /停損監看<\/dt><dd>已就緒/);
  const triggered = stopSummary({ stop_triggered: true, trigger: evidence, stop_monitoring_evidence: { lot: "Odd" } });
  assert.match(triggered, /停損訊號市場<\/dt><dd>未確認/);
  assert.match(triggered, /已觸發.*觸發當時訊號市場／預定委託單位<\/dt><dd>整股 ／ 零股/);
});

test("ARMED and legacy lot cannot establish a stop signal or override unqualified ticks", () => {
  for (const evidence of [undefined, { lot: "Odd", execution_lot: "Odd" }, { quote_lot: "unexpected" }]) {
    const html = stopSummary({ stop_monitoring_evidence: evidence, stop_monitoring_ready: true });
    assert.match(html, /停損訊號市場<\/dt><dd>未確認/);
    assert.doesNotMatch(html, /已就緒|零股成交價/);
  }
  for (const reasons of [[], ["STOP_TICK_UNQUALIFIED"]]) {
    const html = stopSummary({ reasons, stop_monitoring_ready: true,
      stop_monitoring_evidence: { quote_lot: "Common", qualified_within_5s: reasons.length > 0 } });
    assert.match(html, /整股成交價.*目前無可用的合格成交訊號/);
    assert.doesNotMatch(html, /已就緒/);
  }
});

test("each actual order and fill displays its own order lot and share count", () => {
  for (const [lot, label, quantity] of [["Odd", "零股", 23], ["Common", "整股", 1000], [undefined, "未確認", 23]] as const) {
    const orders = [{ execution_id: "fixture", action: "Sell", lot, quantity, price: "1595", fills: [{ quantity: 11, price: "1595" }] }];
    const html = renderToStaticMarkup(createElement(PlanOrders, { orders }));
    assert.ok(html.includes(`${label} · 限價 1595 · ${quantity.toLocaleString("zh-TW")} 股`));
    assert.ok(html.includes(`成交回報 · ${label} · 11 股`));
  }
});
