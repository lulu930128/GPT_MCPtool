import { isRecord, type UnknownRecord } from "./state";
import type { TradePlanAction, TradePlanSpec } from "./trade-plan-contract";

export type TradePlanAttempt = {
  account: string;
  id: string;
  action: "create" | TradePlanAction;
  args: UnknownRecord;
  proposed?: TradePlanSpec;
};

const actions = new Set(["revise", "arm", "pause", "resume", "cancel", "delete", "enable_protection", "disable_protection"]);
const scope = (account: string) => `omi.trade-plans.pending.v1/${encodeURIComponent(account)}/`;
const key = (attempt: TradePlanAttempt) => scope(attempt.account) +
  (attempt.action === "create" ? "create" : `plan/${encodeURIComponent(attempt.id)}`);

function decode(raw: string, account: string, storedKey: string): TradePlanAttempt {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.account !== account || typeof value.id !== "string" || !value.id || !isRecord(value.args))
    throw Error("原計畫操作識別無法讀回。");
  const args = value.args;
  if (value.action === "create") {
    if (!isRecord(args.plan) || args.plan.plan_id !== value.id || args.plan.account_ref !== account
      || JSON.stringify(value.proposed) !== JSON.stringify(args.plan)) throw Error("原草稿內容無法核對。");
  } else if (typeof value.action !== "string" || !actions.has(value.action) || args.id !== value.id
    || typeof args.request_id !== "string" || !args.request_id || !Number.isSafeInteger(args.expected_revision)
    || typeof args.expected_digest !== "string" || !/^[a-f0-9]{64}$/.test(args.expected_digest)) {
    throw Error("原控制操作識別無法核對。");
  }
  const attempt = value as TradePlanAttempt;
  if (key(attempt) !== storedKey) throw Error("原計畫操作與儲存身分不符。");
  return attempt;
}

export function readTradePlanAttempts(storage: Storage, account: string): TradePlanAttempt[] {
  const prefix = scope(account);
  const pending: TradePlanAttempt[] = [];
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i);
    if (!name?.startsWith(prefix)) continue;
    const raw = storage.getItem(name);
    if (raw !== null) pending.push(decode(raw, account, name));
  }
  return pending;
}

export function saveTradePlanAttempt(storage: Storage, attempt: TradePlanAttempt): void {
  const name = key(attempt), body = JSON.stringify(attempt);
  if (storage.getItem(name) !== null) throw Error("原計畫仍有待核對的操作，請先讀回。");
  storage.setItem(name, body);
  if (storage.getItem(name) !== body) throw Error("無法確認原計畫操作已保存。");
}

export function clearTradePlanAttempt(storage: Storage, attempt: TradePlanAttempt): void {
  const name = key(attempt), raw = storage.getItem(name);
  if (raw === JSON.stringify(attempt)) storage.removeItem(name);
}
