import { useState } from "react";
import type { TradePlanSpec, TradePosition } from "./trade-plan-contract";

type FormProps = {
  account: string;
  planId: string;
  symbol?: string;
  position?: TradePosition;
  original?: TradePlanSpec;
  authorized?: boolean;
  entryEditable: boolean;
  protectionOnly: boolean;
  disabled: boolean;
  onSave(spec: TradePlanSpec, reason: string): void;
  onClose(): void;
};

export function TradePlanForm({ account, planId, symbol, position, original, authorized, entryEditable, protectionOnly, disabled, onSave, onClose }: FormProps) {
  const [fields, setFields] = useState(() => ({
    symbol: original?.symbol ?? position?.symbol ?? symbol ?? "",
    venue: original?.venue ?? (position?.venue === "TWSE" || position?.venue === "TPEX" ? position.venue : ""),
    positionType: original?.position_type ?? (position?.position_type === "short_selling" ? "short_selling" : "cash"),
    lot: original?.lot ?? "Common",
    quantity: original ? String(original.quantity) : "",
    validFrom: original?.valid_from ?? "",
    validUntil: original?.valid_until ?? "",
    untilCancelled: original?.until_cancelled === true,
    entry: original?.entry_limit ?? "",
    stop: original?.stop_loss ?? "",
    reason: "",
  }));
  const positionId = original?.position_id ?? position?.position_id;
  const [targets, setTargets] = useState(() => (original?.targets ?? []).map(t => ({
    price: t.limit_price, shares: String(t.quantity),
  })));
  const [issue, setIssue] = useState("");
  const update = <K extends keyof typeof fields>(key: K, value: typeof fields[K]) => setFields(old => ({ ...old, [key]: value }));
  const targetChange = (index: number, key: "price" | "shares", value: string) =>
    setTargets(old => old.map((target, i) => i === index ? { ...target, [key]: value } : target));
  return <form className="workspace-order-form" aria-label={original ? "修訂交易計畫" : positionId ? "持倉保護規劃" : "固定限價進場計畫"}
    onSubmit={event => {
      event.preventDefault();
      if (disabled || (fields.venue !== "TWSE" && fields.venue !== "TPEX")) return;
      if (![fields.quantity, ...targets.map(target => target.shares)].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)))) {
        setIssue("股數需為可精確表示的正整數。"); return;
      }
      setIssue("");
      onSave({
        plan_id: planId, account_ref: account, symbol: fields.symbol.trim(), venue: fields.venue,
        position_type: fields.positionType, lot: fields.lot, quantity: Number(fields.quantity), valid_from: fields.validFrom,
        until_cancelled: fields.untilCancelled,
        ...(fields.untilCancelled ? { valid_until: null } : fields.validUntil ? { valid_until: fields.validUntil } : {}),
        position_id: positionId ?? null, entry_limit: positionId ? null : fields.entry.trim(),
        stop_loss: fields.stop.trim() || null,
        targets: targets.map(target => ({ limit_price: target.price.trim(), quantity: Number(target.shares) })),
        research_id: original?.research_id ?? null,
      }, fields.reason.trim());
    }}>
    <fieldset disabled={disabled} className="workspace-order-inputs">
      <legend>{protectionOnly ? "修訂已成交部位保護" : original ? "修訂交易計畫" : positionId ? "規劃既有持倉保護" : "建立台股固定限價計畫"}</legend>
      <div className="workspace-order-fields">
        <label>股票代碼<input required value={fields.symbol} readOnly={!!positionId || authorized} onChange={e => update("symbol", e.target.value)}/></label>
        <label>市場別<select required value={fields.venue} disabled={authorized}
          onChange={e => update("venue", e.target.value as typeof fields.venue)}>
          <option value="">選擇市場別</option><option value="TWSE">上市</option><option value="TPEX">上櫃</option>
        </select></label>
        <label>部位類型<select value={fields.positionType} disabled={!!positionId || authorized} onChange={e => {
          const next = e.target.value as typeof fields.positionType;
          setFields(old => ({ ...old, positionType: next, lot: next === "short_selling" ? "Common" : old.lot }));
        }}><option value="cash">現股</option><option value="short_selling">融券</option></select></label>
        <label>交易單位<select value={fields.lot} disabled={authorized || fields.positionType === "short_selling"} onChange={e => update("lot", e.target.value as typeof fields.lot)}>
          <option value="Common">整股</option><option value="Odd">零股</option>
        </select></label>
        <label>計畫股數<input required type="number" min="1" step="1" value={fields.quantity} readOnly={!entryEditable} onChange={e => update("quantity", e.target.value)}/></label>
        {!positionId && <label>開倉限價（TWD）<input required type="text" inputMode="decimal" value={fields.entry} readOnly={!entryEditable} onChange={e => update("entry", e.target.value)}/></label>}
      </div>
      <div className="workspace-order-fields">
        <label>開始日期<input required type="date" value={fields.validFrom} readOnly={authorized} onChange={e => update("validFrom", e.target.value)}/></label>
        <label>截止日期<input type="date" value={fields.validUntil} disabled={fields.untilCancelled || protectionOnly} onChange={e => update("validUntil", e.target.value)}/></label>
      </div>
      <label><input type="checkbox" checked={fields.untilCancelled} disabled={protectionOnly} onChange={e => update("untilCancelled", e.target.checked)}/>直到取消或全部成交</label>
      {!fields.untilCancelled && !fields.validUntil && <small>留空時，由交易服務依起始日期設定一週期限。</small>}
      <label>停損觸發價（TWD）<input inputMode="decimal" value={fields.stop} onChange={e => update("stop", e.target.value)}/></label>
      {targets.map((target, index) => <div className="workspace-order-fields" key={index}>
        <label>第 {index + 1} 段停利限價<input required inputMode="decimal" value={target.price} onChange={e => targetChange(index, "price", e.target.value)}/></label>
        <label>停利股數<input required type="number" min="1" step="1" value={target.shares} onChange={e => targetChange(index, "shares", e.target.value)}/></label>
        <button type="button" onClick={() => setTargets(old => old.filter((_, i) => i !== index))}>移除第 {index + 1} 段</button>
      </div>)}
      <button type="button" onClick={() => setTargets(old => [...old, { price: "", shares: "" }])}>增加停利目標</button>
      {original && <label>修訂原因<input required value={fields.reason} onChange={e => update("reason", e.target.value)}/></label>}
      {issue && <p role="alert">{issue}</p>}
      <div className="workspace-order-actions"><button type="submit" className="candidate-primary">{original ? "儲存修訂" : "儲存草稿"}</button>
        <button type="button" onClick={onClose}>關閉表單</button></div>
    </fieldset>
  </form>;
}
