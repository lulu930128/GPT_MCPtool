import { CallError } from "./candidate-state";
import { isRecord, type UnknownRecord } from "./state";

export type TradePlanSpec = UnknownRecord & {
  plan_id: string;
  account_ref: string;
  symbol: string;
  venue: "TWSE" | "TPEX";
  position_type: "cash" | "short_selling";
  lot: "Common" | "Odd";
  quantity: number;
  valid_from: string;
  valid_until?: string | null;
  until_cancelled?: boolean;
  entry_limit?: string | null;
  position_id?: string | null;
  stop_loss?: string | null;
  targets?: { limit_price: string; quantity: number }[];
  research_id?: string | null;
};

export type TradePlan = UnknownRecord & {
  plan: TradePlanSpec;
  created_spec: UnknownRecord;
  revision: number;
  digest: string;
  state: string;
  entry_state: string;
  archived: boolean;
  reasons: string[];
  orders: UnknownRecord[];
  requests: UnknownRecord[];
};

export type TradePosition = UnknownRecord & {
  position_id: string;
  account_ref: string | null;
  symbol: string;
  position_type: string;
  state: string;
};

export type TradePlanBook = { account_ref: string | null; positions: TradePosition[]; plans: TradePlan[] };
export type TradePlanAction = "revise" | "arm" | "pause" | "resume" | "cancel" | "delete" | "enable_protection" | "disable_protection";

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const nullableText = (value: unknown) => value == null || nonempty(value);
const isDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

export function tradePlan(value: unknown, account?: string, id?: string): TradePlan {
  const row = isRecord(value) ? value : {};
  const spec = isRecord(row.plan) ? row.plan : {};
  const created = isRecord(row.created_spec) ? row.created_spec : {};
  if (!nonempty(spec.plan_id) || (id !== undefined && spec.plan_id !== id) || !nonempty(spec.account_ref)
    || (account !== undefined && spec.account_ref !== account)
    || created.plan_id !== spec.plan_id || created.account_ref !== spec.account_ref
    || !nonempty(spec.symbol) || !["TWSE", "TPEX"].includes(String(spec.venue))
    || !["cash", "short_selling"].includes(String(spec.position_type)) || !["Common", "Odd"].includes(String(spec.lot))
    || !Number.isSafeInteger(spec.quantity) || Number(spec.quantity) < 1 || !isDate(spec.valid_from)
    || !(spec.valid_until == null || isDate(spec.valid_until)) || typeof spec.until_cancelled !== "boolean"
    || !nullableText(spec.entry_limit) || !nullableText(spec.position_id) || nonempty(spec.entry_limit) === nonempty(spec.position_id)
    || !nullableText(spec.stop_loss) || !nullableText(spec.research_id)
    || !Array.isArray(spec.targets) || !spec.targets.every(target => isRecord(target)
      && nonempty(target.limit_price) && Number.isSafeInteger(target.quantity) && Number(target.quantity) > 0)
    || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1 || typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest)
    || !nonempty(row.state) || !nonempty(row.entry_state) || typeof row.archived !== "boolean"
    || !Array.isArray(row.reasons) || !row.reasons.every(reason => typeof reason === "string")
    || !Array.isArray(row.orders) || !row.orders.every(isRecord)
    || !Array.isArray(row.requests) || !row.requests.every(isRecord)) throw Error("計畫讀回格式或身分不符。");
  return row as TradePlan;
}

export function tradePlanBook(value: unknown): TradePlanBook {
  if (!isRecord(value) || value.contract !== "omi.trade-plans.v1" || !Array.isArray(value.positions) || !Array.isArray(value.plans)
    || !(nonempty(value.account_ref) || value.account_ref === null))
    throw Error("券商持倉與計畫回覆格式不符。");
  const account = value.account_ref;
  const positions = value.positions.map(row => {
    if (!isRecord(row) || !nonempty(row.position_id) || row.account_ref !== account
      || !nonempty(row.symbol) || !nonempty(row.position_type) || !nonempty(row.state))
      throw Error("券商持倉身分不符。");
    return row as TradePosition;
  });
  const plans = value.plans.map(row => tradePlan(row));
  if (new Set(plans.map(row => row.plan.plan_id)).size !== plans.length
    || new Set(positions.map(row => row.position_id)).size !== positions.length) throw Error("計畫或持倉身分重複。");
  return { account_ref: account, positions, plans };
}

export function tradePlanPin(row: TradePlan) {
  return { id: row.plan.plan_id, expected_revision: row.revision, expected_digest: row.digest };
}

export function sameTradePlanPin(a: TradePlan | undefined, b: TradePlan) {
  return a?.plan.plan_id === b.plan.plan_id && a.plan.account_ref === b.plan.account_ref
    && a.revision === b.revision && a.digest === b.digest;
}

// The writer supplies absent defaults. Recognize only the same client plan ID
// and the inputs actually supplied, including ordered take-profit legs.
function matchingSpec(read: UnknownRecord, proposed: UnknownRecord) {
  return Object.entries(proposed).every(([key, value]) => {
    const received = read[key];
    if (key !== "targets") return received === value;
    return Array.isArray(value) && Array.isArray(received) && received.length === value.length
      && value.every((target, index) => isRecord(target) && isRecord(received[index])
        && target.limit_price === received[index].limit_price && target.quantity === received[index].quantity);
  });
}

export function createdTradePlan(row: TradePlan, proposed: TradePlanSpec) {
  return matchingSpec(row.created_spec, proposed);
}

export function appliedTradePlanRequest(row: TradePlan, action: TradePlanAction, args: UnknownRecord) {
  const appliedRevision = Number(args.expected_revision) + 1;
  const matches = row.requests.filter(receipt => receipt.request_id === args.request_id);
  return row.plan.plan_id === args.id && row.revision >= appliedRevision && matches.length === 1 && matches.some(receipt =>
    receipt.action === action.replace("_", "-") && receipt.outcome === "APPLIED"
    && receipt.expected_revision === args.expected_revision && receipt.expected_digest === args.expected_digest && receipt.revision === appliedRevision
    && (action !== "revise" || (receipt.reason === args.reason && isRecord(receipt.plan) && isRecord(args.plan)
      && matchingSpec(receipt.plan, args.plan))));
}

export function rejectedTradePlan(error: unknown, tool: string) {
  return error instanceof CallError && error.tool === tool && error.uncertain === false
    && [400, 403, 404, 405, 409, 422].includes(error.httpStatus ?? 0);
}
