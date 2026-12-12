import { useEffect, useRef, useState } from "react";
import type { CandidateBridge } from "./candidate-state";
import { deskCall, deskError } from "./desk-contract";
import { isRecord, type UnknownRecord } from "./state";
import { TradeError } from "./TradeFeedback";
import { TradePlanForm } from "./TradePlanForm";
import { clearTradePlanAttempt, readTradePlanAttempts, saveTradePlanAttempt, type TradePlanAttempt } from "./trade-plan-attempts";
import { appliedTradePlanRequest, createdTradePlan, rejectedTradePlan, sameTradePlanPin, tradePlan, tradePlanBook, tradePlanPin,
  type TradePlan, type TradePlanAction, type TradePlanBook, type TradePlanSpec, type TradePosition } from "./trade-plan-contract";

const actionLabels: Record<TradePlanAction, string> = {
  revise: "修訂計畫", arm: "啟用計畫", pause: "暫停開倉", resume: "恢復開倉", cancel: "取消開倉", delete: "刪除並封存",
  enable_protection: "啟用已成交保護", disable_protection: "停用已成交保護",
};
const bookViews = [["entry", "等待開倉"], ["fill", "等待成交"], ["unmanaged", "持倉等待規劃"], ["managed", "持倉管理中"]] as const;
type View = typeof bookViews[number][0];
type Editor = { id: string; account: string; position?: TradePosition; original?: TradePlan };
const lookup = (book: TradePlanBook | null, id: string) => book?.plans.find(row => row.plan.plan_id === id);
const shares = (value: unknown) => typeof value === "number" ? `${value.toLocaleString("zh-TW")} 股` : "待核對";
const enabled = (value: unknown) => value === true ? "已啟用" : value === false ? "未啟用" : "待核對";
const ready = (value: unknown) => value === true ? "已就緒" : value === false ? "未就緒" : "待核對";
const label = (value: unknown) => typeof value === "string" && value ? value : "待核對";
const lifecycleLabels: Record<string, string> = {
  DRAFT: "草稿", ARMED: "已授權", PAUSED: "開倉暫停", CANCELLED: "開倉取消", ARCHIVED: "已封存",
  WAITING_ENTRY: "等待開倉", WAITING_VALID_PRICE: "等待合法價格", WAITING_SESSION: "等待交易時段",
  WAITING_FILL: "等待成交", FILLED: "開倉已成交", HELD: "既有持倉", EXPIRED: "開倉已到期",
  STOP: "停損已觸發", BROKER_POSITION_CLOSED: "券商部位已結清",
  WAITING_PLAN: "等待規劃", MANAGED: "管理中", RECONCILING: "持倉待核對", CLOSED: "已結清",
};
const authorized = (row: TradePlan) => row.requests.some(receipt => receipt.action === "arm" && receipt.outcome === "APPLIED");
const entryEditable = (row: TradePlan | undefined) => !row || !authorized(row)
  || (!!row.plan.entry_limit && !row.stop_triggered && ["WAITING_ENTRY", "WAITING_VALID_PRICE", "WAITING_SESSION", "WAITING_FILL", "PAUSED"].includes(row.entry_state));

const lotLabel = (lot: unknown) => lot === "Common" ? "整股" : lot === "Odd" ? "零股" : "未確認";

export function PlanTerms({ row }: { row: TradePlan }) {
  const spec = row.plan;
  const evidence = isRecord(row.stop_monitoring_evidence) ? row.stop_monitoring_evidence : {};
  const triggered = row.stop_triggered === true;
  const trigger = isRecord(row.trigger) ? row.trigger : {};
  const signal = lotLabel(evidence.quote_lot);
  const unqualified = row.reasons.includes("STOP_TICK_UNQUALIFIED") || evidence.qualified_within_5s === false;
  return <dl className="workspace-order-facts workspace-plan-facts">
    <div><dt>部位</dt><dd>{spec.position_type === "cash" ? "現股" : "融券"} · {spec.venue}</dd></div>
    <div><dt>原計畫委託單位與數量</dt><dd>{lotLabel(spec.lot)} · {shares(spec.quantity)}</dd></div>
    <div><dt>開倉方式</dt><dd>{spec.position_id ? "依原持倉身分規劃保護" : `固定限價 ${label(spec.entry_limit)} TWD · LIMIT / ROD`}</dd></div>
    {spec.position_id && <div><dt>原持倉識別</dt><dd>{spec.position_id}</dd></div>}
    <div><dt>計畫期間</dt><dd>{spec.valid_from} ～ {spec.until_cancelled ? "取消或全部成交" : label(spec.valid_until)}</dd></div>
    <div><dt>停損觸發價</dt><dd>{spec.stop_loss ?? "未設定"}</dd></div>
    {(spec.stop_loss || triggered) && <>
      <div><dt>停損訊號市場</dt><dd>{signal === "未確認" ? signal : `${signal}成交價`}</dd></div>
      <div><dt>停損預定委託單位</dt><dd>{lotLabel(evidence.execution_lot)}</dd></div>
      <div><dt>停損監看</dt><dd>{triggered ? "已觸發，請核對實際委託與成交"
        : unqualified ? "目前無可用的合格成交訊號"
        : signal === "未確認" && row.stop_monitoring_ready === true ? "訊號市場未確認"
        : ready(row.stop_monitoring_ready)}</dd></div>
      {triggered && <div><dt>觸發當時訊號市場／預定委託單位</dt><dd>{lotLabel(trigger.quote_lot)} ／ {lotLabel(trigger.execution_lot)}</dd></div>}
    </>}
    <div><dt>停利限價與數量</dt><dd>{spec.targets?.length ? spec.targets.map((target, index) => <span className="workspace-plan-line" key={index}>
      {target.limit_price} TWD · {shares(target.quantity)}
    </span>) : "未設定"}</dd></div>
    {spec.research_id && <div><dt>研究來源</dt><dd>{spec.research_id}</dd></div>}
  </dl>;
}

function ArmTradePlan({ row, onConfirm, onClose }: { row: TradePlan; onConfirm(): void; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    return () => { if (node?.open) node.close(); };
  }, []);
  return <dialog ref={dialog} className="workspace-send-modal" aria-labelledby="workspace-plan-confirmation"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <h3 id="workspace-plan-confirmation">確認啟用 {row.plan.symbol} 交易計畫</h3>
    <PlanTerms row={row}/>
    <p className="workspace-ticket-note">確認後依此版本執行。開倉停止後，已成交部位的保護仍沿原計畫處理。</p>
    <div className="workspace-order-actions"><button type="button" autoFocus onClick={onClose}>返回核對</button>
      <button type="button" className="candidate-primary" onClick={onConfirm}>確認啟用</button></div>
  </dialog>;
}

function PositionCard({ row, canPlan, onPlan }: { row: TradePosition; canPlan: boolean; onPlan(): void }) {
  return <article className="workspace-order-card" aria-label={`${row.symbol} 券商持倉`}>
    <header className="workspace-order-card-heading"><strong>{row.symbol} · {row.position_type === "cash" ? "現股" : row.position_type === "short_selling" ? "融券" : row.position_type}</strong>
      <span className="workspace-order-status">{lifecycleLabels[row.state] ?? row.state}</span></header>
    <dl className="workspace-order-facts workspace-plan-facts">
      <div><dt>券商確認持倉</dt><dd>{shares(row.broker_reported_quantity)}</dd></div>
      <div><dt>已分配管理</dt><dd>{shares(row.managed_quantity)}</dd></div>
      <div><dt>未分配</dt><dd>{shares(row.unmanaged_quantity)}</dd></div>
      {"disputed_quantity" in row && <div><dt>歸屬待對帳</dt><dd>{shares(row.disputed_quantity)}</dd></div>}
      <div><dt>委託占用</dt><dd>{shares(row.open_order_reserved_quantity)}</dd></div>
      <div><dt>可執行</dt><dd>{shares(row.executable_quantity)}</dd></div>
      <div><dt>持倉保護</dt><dd>{enabled(row.protection_enabled)}</dd></div>
      {row.unmanaged_state === "WAITING_PLAN" && <div><dt>未分配部位</dt><dd>等待規劃 · 保護{enabled(row.unmanaged_protection_enabled)}</dd></div>}
      <div><dt>對帳狀態</dt><dd>{label(row.reconciliation_status)}</dd></div>
      <div><dt>券商資料時間</dt><dd>{label(row.source_as_of)}</dd></div>
      <div><dt>回報接收時間</dt><dd>{label(row.received_at)}</dd></div>
      <div><dt>股數依據</dt><dd>{label(row.quantity_basis)}</dd></div>
      <div><dt>券商平均成本／來源</dt><dd>{typeof row.average_cost === "number" ? String(row.average_cost) : label(row.average_cost)} ／ {label(row.cost_basis)}</dd></div>
    </dl>
    {Array.isArray(row.reasons) && <p className="workspace-ticket-note">{row.reasons.filter(v => typeof v === "string").join(" · ")}</p>}
    {canPlan && <button type="button" onClick={onPlan}>規劃此持倉</button>}
  </article>;
}

export function PlanOrders({ orders }: { orders: UnknownRecord[] }) {
  if (!orders.length) return <p className="workspace-ticket-note">目前沒有此計畫的委託紀錄。</p>;
  return <div className="workspace-readback-entries">{orders.map(order => <section key={String(order.execution_id)} className="workspace-readback-entry">
    <strong>{label(order.purpose)} · {label(order.trade_date)} · {label(order.state)}</strong>
    <p>{order.action === "Buy" ? "買進" : order.action === "Sell" ? "賣出" : label(order.action)} · {label(order.condition)} · {lotLabel(order.lot)} · 限價 {label(order.price)} · {shares(order.quantity)}</p>
    <p>已成交 {shares(order.filled_shares)} · 送單 {label(order.submit_stage)} · 撤單 {label(order.cancel_stage)}</p>
    <p>券商單號 {label(order.broker_order_id)}{order.reconcile_required === true && " · 結果待核對"}</p>
    {Array.isArray(order.fills) && order.fills.filter(isRecord).map((fill, i) =>
      <p key={String(fill.fill_id ?? i)}>成交回報 · {lotLabel(order.lot)} · {shares(fill.quantity)} · {label(fill.price)}</p>)}
  </section>)}</div>;
}

export function TradePlans({ bridge, active, symbol }: { bridge: CandidateBridge; active: boolean; symbol?: string }) {
  const [book, setBook] = useState<TradePlanBook | null>(null), current = useRef<TradePlanBook | null>(null);
  const [view, setView] = useState<View>("entry"), [editor, setEditor] = useState<Editor | null>(null);
  const [confirmation, setConfirmation] = useState<TradePlan | null>(null), selected = useRef<TradePlan | null>(null);
  const [busy, setBusy] = useState(false), lock = useRef(false);
  const [loading, setLoading] = useState(false), generation = useRef(0);
  const [loadError, setLoadError] = useState(""), [notice, setNotice] = useState(""), [failure, setFailure] = useState("");
  const [attempts, setAttempts] = useState<TradePlanAttempt[]>([]), [storageError, setStorageError] = useState("");
  const [detail, setDetail] = useState("");
  const publish = (next: TradePlanBook) => { current.current = next; setBook(next); };
  const blocked = (account: string, id: string) => attempts.some(attempt => attempt.account === account && attempt.id === id);
  const pendingCreate = attempts.some(attempt => attempt.account === book?.account_ref && attempt.action === "create");
  const loadAttempts = (account: string | null) => {
    setAttempts([]);
    setStorageError("");
    if (!account) return;
    try { setAttempts(readTradePlanAttempts(window.localStorage, account)); }
    catch { setStorageError("此工作台無法核對保存的操作識別，暫不能送出計畫操作。"); }
  };
  const refresh = async (signal?: AbortSignal) => {
    if (lock.current) return;
    const token = ++generation.current;
    setLoading(true);
    try {
      const next = tradePlanBook(await deskCall(bridge, "omi_list_trade_plans", {}, signal));
      if (signal?.aborted || token !== generation.current) return;
      const before = current.current;
      if (before?.account_ref === next.account_ref) {
        next.plans = next.plans.map(row => {
          const prior = lookup(before, row.plan.plan_id);
          if (prior && (prior.revision > row.revision || (prior.revision === row.revision && prior.digest !== row.digest)))
            throw Error("清單回覆落後或與已讀回版本不符，請更新後核對。");
          return row;
        });
      }
      publish(next); loadAttempts(next.account_ref); setLoadError("");
    } catch (err) { if (!signal?.aborted && token === generation.current) setLoadError(deskError(err)); }
    finally { if (token === generation.current) setLoading(false); }
  };
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    const sync = () => loadAttempts(current.current?.account_ref ?? null);
    window.addEventListener("storage", sync);
    return () => { controller.abort(); window.removeEventListener("storage", sync); };
  }, [bridge, active]);
  const replace = (row: TradePlan) => {
    const before = current.current;
    if (!before || before.account_ref !== row.plan.account_ref) return;
    const prior = lookup(before, row.plan.plan_id);
    if (prior && (prior.revision > row.revision || (prior.revision === row.revision && prior.digest !== row.digest)))
      throw Error("計畫讀回晚於目前版本核對，請重新查詢。");
    publish({ ...before, plans: prior ? before.plans.map(item => item === prior ? row : item) : [...before.plans, row] });
  };
  const start = () => {
    lock.current = true; generation.current++; setLoading(false); setBusy(true); setFailure(""); setNotice("");
  };
  const finish = () => { lock.current = false; setBusy(false); };
  const read = async (account: string, id: string) => {
    if (lock.current) return;
    const attempt = current.current?.account_ref === account ? attempts.find(item => item.account === account && item.id === id) : undefined;
    start();
    try {
      const row = tradePlan(await deskCall(bridge, "omi_read_trade_plan", { id }), account, id);
      replace(row); setDetail(id);
      const applied = !!attempt && (attempt.action === "create"
        ? !!attempt.proposed && createdTradePlan(row, attempt.proposed)
        : appliedTradePlanRequest(row, attempt.action, attempt.args));
      if (applied) {
        clearTradePlanAttempt(window.localStorage, attempt);
        loadAttempts(account);
        setEditor(old => old?.id === id ? null : old);
      }
      setNotice(attempt && !applied ? "已讀回原計畫，操作結果仍待確認。" : "已讀回原計畫詳情。");
    } catch (err) { setFailure(deskError(err)); }
    finally { finish(); }
  };
  const send = async (attempt: TradePlanAttempt, pin?: TradePlan) => {
    const { id, account, action, args, proposed } = attempt;
    if (lock.current || blocked(account, id) || loadError || storageError || loading || current.current?.account_ref !== account) return;
    if (pin && !sameTradePlanPin(lookup(current.current, id), pin)) {
      setFailure("計畫版本已變更，請核對目前版本。"); return;
    }
    const tool = `omi_${action}_trade_plan`;
    start();
    try {
      saveTradePlanAttempt(window.localStorage, attempt);
      loadAttempts(account);
    } catch (err) {
      setFailure(deskError(err));
      loadAttempts(account);
      finish();
      return;
    }
    try {
      const row = tradePlan(await deskCall(bridge, tool, args), account, id);
      if (action === "create" ? !proposed || !createdTradePlan(row, proposed)
        : !appliedTradePlanRequest(row, action, args)) throw Error("回覆未能確認本次計畫操作。");
      replace(row);
      clearTradePlanAttempt(window.localStorage, attempt);
      loadAttempts(account);
      setEditor(old => old?.id === id ? null : old);
      setDetail(id); setNotice("已取得計畫回覆，請核對目前委託與保護狀態。");
    } catch (err) {
      if (rejectedTradePlan(err, tool)) {
        try { clearTradePlanAttempt(window.localStorage, attempt); loadAttempts(account); }
        catch { setNotice("已取得拒絕回覆，保存的操作識別仍待核對。"); }
      } else setNotice("結果待確認，請讀回原計畫。");
      setFailure(deskError(err));
    } finally { finish(); }
  };
  const control = (row: TradePlan, action: TradePlanAction, proposed?: TradePlanSpec, reason?: string) => {
    const pin = tradePlanPin(row);
    void send({ id: pin.id, account: row.plan.account_ref, action, args: {
      ...pin, request_id: crypto.randomUUID(), ...(proposed ? { plan: proposed, reason } : {}),
    } }, row);
  };
  const edit = (row?: TradePlan, position?: TradePosition) => {
    const account = current.current?.account_ref;
    if (lock.current || !account || (!row && pendingCreate)) return;
    setEditor({ id: row?.plan.plan_id ?? crypto.randomUUID(), account, original: row, position });
  };
  const canWrite = !busy && !loading && !loadError && !storageError && !!book?.account_ref;
  const canPlan = (row: TradePosition) => canWrite && row.account_ref === book?.account_ref && !editor && !pendingCreate && ["cash", "short_selling"].includes(row.position_type)
    && (row.state === "WAITING_PLAN" || row.unmanaged_state === "WAITING_PLAN");
  const positions = book?.positions ?? [];
  const unmanaged = positions.filter(row => row.state === "WAITING_PLAN" || row.unmanaged_state === "WAITING_PLAN");
  const managed = positions.filter(row => row.state === "MANAGED" || (row.state === "RECONCILING"
    && typeof row.managed_quantity === "number" && row.managed_quantity > 0));
  const plans = book?.plans ?? [];
  const entry = plans.filter(row => !row.archived && !!row.plan.entry_limit
    && ["DRAFT", "WAITING_ENTRY", "WAITING_VALID_PRICE", "WAITING_SESSION"].includes(row.entry_state));
  const fill = plans.filter(row => !row.archived && row.entry_state === "WAITING_FILL");
  const positionDrafts = plans.filter(row => !!row.plan.position_id && row.state === "DRAFT");
  const managedPlans = plans.filter(row => typeof row.managed_quantity === "number" && row.managed_quantity > 0);
  const shown = view === "entry" ? entry : view === "fill" ? fill : view === "managed" ? managedPlans : positionDrafts;
  const history = plans.filter(row => !entry.includes(row) && !fill.includes(row) && !managedPlans.includes(row) && !positionDrafts.includes(row));
  const planCard = (row: TradePlan) => {
    const id = row.plan.plan_id;
    const allow = canWrite && book?.account_ref === row.plan.account_ref && !blocked(row.plan.account_ref, id) && editor?.id !== id;
    const actions: TradePlanAction[] = row.state === "DRAFT" ? ["revise", "arm", "cancel", "delete"]
      : row.state === "ARMED" ? ["revise", "pause", "cancel", "delete"]
        : row.state === "PAUSED" ? ["revise", "resume", "cancel", "delete"] : row.state === "CANCELLED" ? ["delete"] : [];
    if (authorized(row) && (row.archived || row.state === "CANCELLED")
      && typeof row.managed_quantity === "number" && row.managed_quantity > 0) actions.unshift("revise");
    if (authorized(row)) actions.push(row.protection_enabled === true ? "disable_protection" : "enable_protection");
    return <article className="workspace-order-card" key={id} aria-label={`${row.plan.symbol} 交易計畫`}>
      <header className="workspace-order-card-heading"><strong>{row.plan.symbol}</strong>
        <span className="workspace-order-status">{[...new Set([row.state, row.entry_state])].map(state => lifecycleLabels[state] ?? state).join(" · ")}</span></header>
      <PlanTerms row={row}/>
      <dl className="workspace-order-facts workspace-plan-facts">
        <div><dt>開倉已成交／剩餘</dt><dd>{shares(row.entry_filled)} ／ {shares(row.entry_remaining)}</dd></div>
        <div><dt>開倉委託占用</dt><dd>{shares(row.entry_reserved)}</dd></div>
        <div><dt>計畫管理量</dt><dd>{shares(row.managed_quantity)}</dd></div>
        {"managed_quantity_upper" in row && <div><dt>可能管理上界</dt><dd>{shares(row.managed_quantity_upper)}</dd></div>}
        <div><dt>保護開關／整體就緒（含停利）</dt><dd>{enabled(row.protection_enabled)} ／ {ready(row.protection_ready)}</dd></div>
        {"tp_working_quantity" in row && <div><dt>停利掛量</dt><dd>{shares(row.tp_working_quantity)}</dd></div>}
      </dl>
      {!!row.reasons.length && <p className="workspace-ticket-note">{row.reasons.join(" · ")}</p>}
      {blocked(row.plan.account_ref, id) && <p role="status">操作結果待確認，請讀回原計畫。</p>}
      {row.plan.entry_limit && !row.archived && <p className="workspace-ticket-note">暫停、取消及封存會停止開倉，既有成交的保護繼續。</p>}
      <div className="workspace-order-actions">
        <button type="button" disabled={busy} onClick={() => void read(row.plan.account_ref, id)}>查詢此計畫</button>
        {actions.map(action => <button type="button" key={action} disabled={!allow || (action === "revise" && !!editor)} onClick={() => {
          if (action === "revise") edit(row);
          else if (action === "arm") { selected.current = row; setConfirmation(row); }
          else control(row, action);
        }}>{actionLabels[action]}</button>)}
      </div>
      {detail === id && <PlanOrders orders={row.orders}/>}
    </article>;
  };
  const chosenPositions = view === "unmanaged" ? unmanaged : view === "managed" ? managed : [];
  const otherPositions = positions.filter(row => !unmanaged.includes(row) && !managed.includes(row));
  return <section className="workspace-trade-plans" aria-label="台股交易計畫">
    <div className="candidate-heading"><h3>交易計畫與券商持倉</h3>
      <button type="button" disabled={loading || busy} onClick={() => void refresh()}>{loading ? "讀取中…" : "更新計畫與持倉"}</button></div>
    <TradeError error={loadError || storageError || failure} message={storageError || undefined}/>
    {notice && <p role="status">{notice}</p>}
    {attempts.filter(attempt => attempt.account === book?.account_ref).map(attempt => <div className="workspace-ticket-retained" key={attempt.id}>
      <span>{attempt.proposed?.symbol ?? lookup(book, attempt.id)?.plan.symbol ?? "原計畫"} · 結果待確認</span>
      <button type="button" disabled={busy} onClick={() => void read(attempt.account, attempt.id)}>讀回原計畫</button>
    </div>)}
    {book && !book.account_ref && <p>尚未確認台股帳戶，請更新後再核對。</p>}
    {book && <><div className="workspace-plan-tabs" role="group" aria-label="交易計畫檢視">{bookViews.map(([key, title]) =>
      <button type="button" key={key} aria-pressed={view === key} onClick={() => setView(key)}>{title}</button>)}</div>
      <button type="button" disabled={!canWrite || !!editor || pendingCreate} onClick={() => { setView("entry"); edit(); }}>新增固定限價計畫</button>
      {editor && <TradePlanForm key={editor.id} account={editor.account} planId={editor.id} symbol={symbol} position={editor.position}
        original={editor.original?.plan} authorized={!!editor.original && authorized(editor.original)} entryEditable={entryEditable(editor.original)}
        protectionOnly={!!editor.original && (editor.original.archived || editor.original.state === "CANCELLED")}
        disabled={!canWrite || book.account_ref !== editor.account || blocked(editor.account, editor.id)}
        onClose={() => setEditor(null)} onSave={(spec, reason) => {
          if (editor.original) control(editor.original, "revise", spec, reason);
          else void send({ id: editor.id, account: editor.account, action: "create", args: { plan: spec }, proposed: spec });
        }}/>}
      {!shown.length && !chosenPositions.length && <p className="workspace-ticket-note">此檢視目前沒有可顯示的紀錄。</p>}
      {chosenPositions.map(row => <PositionCard key={row.position_id} row={row} canPlan={canPlan(row)}
        onPlan={() => edit(undefined, row)}/>)}
      {shown.map(planCard)}
      {!!history.length && <details className="workspace-order-details"><summary>其他狀態與歷史 · {history.length} 筆</summary>{history.map(planCard)}</details>}
      {!!otherPositions.length && <details className="workspace-order-details"><summary>持倉待核對與歷史 · {otherPositions.length} 筆</summary>
        {otherPositions.map(row => <PositionCard key={row.position_id} row={row} canPlan={false} onPlan={() => {}}/>)}</details>}
    </>}
    {confirmation && <ArmTradePlan row={confirmation} onClose={() => {
      if (selected.current === confirmation) { selected.current = null; setConfirmation(null); }
    }} onConfirm={() => {
      if (selected.current !== confirmation) return;
      selected.current = null; setConfirmation(null);
      if (!sameTradePlanPin(lookup(current.current, confirmation.plan.plan_id), confirmation)) {
        setFailure("計畫版本已變更，請重新讀取後核對。"); return;
      }
      control(confirmation, "arm");
    }}/>}
  </section>;
}
