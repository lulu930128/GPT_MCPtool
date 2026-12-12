import { createHash } from "node:crypto";
import { redactString, sanitizeForStorage } from "./redaction.js";
import { modelRerouteSchema, threadTokenUsageSchema } from "./control-plane.js";
import type {
  ConversationFreshness,
  CommandFailureDiagnostics,
  ConversationItemProjection,
  ConversationMessage,
  ConversationThreadProjection,
  ConversationTurnProjection,
} from "./types.js";

const MAX_MESSAGE_CHARS = 100_000;
const MAX_ACTIVITY_TEXT_CHARS = 20_000;
const MAX_COMMAND_OUTPUT_CHARS = 2_000;
const MAX_FILE_DIFF_CHARS = 8_000;
const MAX_PROJECTED_TEXT_CHARS = 2_000_000;
const TRUNCATION_MARKER = "\n[truncated]";

export interface ConversationNotification {
  method: string;
  params?: Record<string, unknown>;
}

// Inspect only the saved projection supplied by JobStore, never command/output text.
// Absence of entries is not proof of successful execution or complete history.
export function projectCommandFailures(
  jobId: string,
  threadId: string | undefined,
  conversation: ConversationThreadProjection,
): CommandFailureDiagnostics {
  const result: CommandFailureDiagnostics = {
    evidenceStatus: "UNVERIFIED", cause: "UNKNOWN", permissionAttribution: "UNVERIFIED",
    scope: "bounded_saved_conversation", scannedItems: 0, truncated: false, failures: [],
  };
  const safeId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id) && sanitizeForStorage(id) === id;
  if (!safeId(jobId) || !threadId || conversation.threadId !== threadId) return result;
  result.truncated = conversation.turns.length > 200;
  outer: for (const turn of conversation.turns.slice(-200).reverse()) {
    for (let index = turn.items.length - 1; index >= 0; index--) {
      if (result.scannedItems === 2000 || result.failures.length === 50) {
        result.truncated = true;
        break outer;
      }
      result.scannedItems++;
      const item = turn.items[index]!;
      if (item.type !== "commandExecution" || item.commandCompletionObserved !== true ||
          item.commandCompletionThreadId !== threadId ||
          item.status !== "completed" || item.isStreaming || item.turnId !== turn.turnId ||
          !safeId(turn.turnId) || !safeId(item.id) ||
          !Number.isSafeInteger(item.exitCode) || item.exitCode === 0) continue;
      result.failures.push({
        jobId, turnId: turn.turnId, itemId: item.id, exitCode: item.exitCode!,
        observedStatus: "completed", evidenceStatus: "OBSERVED_NONZERO",
        cause: "UNKNOWN", permissionAttribution: "UNVERIFIED",
      });
    }
  }
  if (result.failures.length) result.evidenceStatus = "OBSERVED_NONZERO";
  return result;
}

export function createConversationProjection(threadId?: string, at?: string): ConversationThreadProjection {
  return {
    schemaVersion: 1,
    threadId,
    status: "unknown",
    turns: [],
    revision: 0,
    createdAt: at,
    updatedAt: at,
  };
}

export function hydrateConversationProjection(
  current: ConversationThreadProjection,
  response: Record<string, unknown>,
  at = new Date().toISOString(),
  freshness?: ConversationFreshness,
): ConversationThreadProjection {
  const thread = isObject(response.thread) ? response.thread : response;
  const threadId = stringValue(thread.id) ?? current.threadId;
  const hydratedTurns = Array.isArray(thread.turns)
    ? thread.turns.flatMap((turn) => isObject(turn) ? [normalizeTurn(turn, undefined, stringValue(thread.id))] : [])
    : [];
  const currentTurns = new Map(current.turns.map((turn) => [turn.turnId, turn]));
  const merged = hydratedTurns.map((turn) => mergeHydratedTurn(currentTurns.get(turn.turnId), turn));
  return applyProjectionLimits({
    schemaVersion: 1,
    threadId,
    status: threadStatus(thread.status) ?? current.status,
    turns: merged,
    revision: current.revision + 1,
    createdAt: timestamp(thread.createdAt) ?? merged.find((turn) => turn.startedAt)?.startedAt,
    updatedAt: timestamp(thread.updatedAt) ?? merged.flatMap((turn) => [turn.completedAt, turn.startedAt, ...turn.items.map((item) => item.updatedAt ?? item.createdAt)])
      .filter((value): value is string => Boolean(value)).sort().at(-1),
    hydratedAt: at,
    freshness: freshness ? structuredClone(freshness) : current.freshness,
    tokenUsage: current.tokenUsage,
    modelRouting: current.modelRouting,
  });
}

export function reduceConversationNotification(
  current: ConversationThreadProjection,
  notification: ConversationNotification,
  at = new Date().toISOString(),
): ConversationThreadProjection {
  const params = notification.params ?? {};
  const next = { ...current, turns: current.turns.slice() };
  const targetTurn = notification.method === "turn/started" || notification.method === "turn/completed"
    ? stringValue((isObject(params.turn) ? params.turn : params).id) ?? stringValue(params.turnId)
    : stringValue(params.turnId) ?? nestedId(params, "turn");
  const turnIndex = targetTurn ? current.turns.findIndex(turn => turn.turnId === targetTurn) : -1;
  if (turnIndex >= 0) {
    const original = current.turns[turnIndex];
    if (notification.method === "turn/completed" || notification.method === "turn/started") {
      next.turns[turnIndex] = structuredClone(original);
    } else {
      const items = original.items.slice();
      const targetItem = notification.method === "turn/diff/updated" ? `diff:${targetTurn}` :
        stringValue(params.itemId) ?? (notification.method === "bridge/approval" ? `approval:${stringValue(params.approvalId) ?? targetTurn}` : undefined);
      const index = targetItem ? items.findIndex(item => item.id === targetItem) : -1;
      if (index >= 0) items[index] = { ...items[index] };
      next.turns[turnIndex] = { ...original, items };
    }
  }
  next.threadId = stringValue(params.threadId) ?? nestedId(params, "thread") ?? next.threadId;

  if (notification.method === "thread/status/changed") {
    next.status = threadStatus(params.status) ?? next.status;
    return changed(next, at);
  }
  if (notification.method === "turn/started") {
    const rawTurn = isObject(params.turn) ? params.turn : params;
    const turnId = stringValue(rawTurn.id) ?? stringValue(params.turnId);
    if (turnId) upsertTurn(next, normalizeTurn({ ...rawTurn, id: turnId, startedAt: rawTurn.startedAt ?? at }, at));
    next.status = "active";
    return changed(next, at);
  }
  if (notification.method === "turn/completed") {
    const rawTurn = isObject(params.turn) ? params.turn : params;
    const turnId = stringValue(rawTurn.id) ?? stringValue(params.turnId);
    if (turnId) {
      const normalized = normalizeTurn({ ...rawTurn, id: turnId, completedAt: rawTurn.completedAt ?? at }, at);
      const turn = upsertTurn(next, normalized);
      turn.status = stringValue(rawTurn.status) ?? "completed";
      turn.completedAt = timestamp(rawTurn.completedAt) ?? at;
      turn.durationMs = numberValue(rawTurn.durationMs) ?? turn.durationMs;
      for (const item of turn.items) {
        if (!item.isStreaming) continue;
        item.isStreaming = false;
        item.status = turn.status === "completed" ? "completed" : turn.status;
        item.updatedAt = at;
        delete item.lastDelta;
      }
    }
    next.status = "idle";
    return changed(next, at);
  }

  const turnId = stringValue(params.turnId) ?? nestedId(params, "turn");
  if (!turnId) return current;
  const turn = ensureTurn(next, turnId, at);

  if (notification.method === "turn/plan/updated") {
    if (!Array.isArray(params.plan)) return current;
    const steps: NonNullable<ConversationTurnProjection["plan"]>["steps"] = [];
    for (const row of params.plan.slice(0, 60)) {
      if (!isObject(row) || typeof row.step !== "string" ||
          (row.status !== "pending" && row.status !== "inProgress" && row.status !== "completed")) return current;
      steps.push({step: bounded(row.step, 400), status: row.status});
    }
    turn.plan = { steps, truncated: params.plan.length > steps.length,
      explanation: typeof params.explanation === "string" ? bounded(params.explanation, 1000) : undefined };
    return changed(next, at);
  }
  if (notification.method === "thread/tokenUsage/updated") {
    const parsed = threadTokenUsageSchema.safeParse(params.tokenUsage);
    if (!parsed.success) return current;
    turn.tokenUsage = parsed.data;
    next.tokenUsage = { ...parsed.data, turnId };
    return changed(next, at);
  }
  if (notification.method === "model/rerouted") {
    const parsed = modelRerouteSchema.safeParse(params);
    if (!parsed.success) return current;
    turn.modelRouting = {
      ...parsed.data,
      requestedModel: turn.modelRouting?.requestedModel ?? (typeof params.requestedModel === "string" ? bounded(params.requestedModel, 160) : null),
      executedModel: parsed.data.toModel,
      source: "model/rerouted",
    };
    next.modelRouting = { ...turn.modelRouting, turnId };
    return changed(next, at);
  }

  if (notification.method === "bridge/approval") {
    const itemId = stringValue(params.itemId) ?? `approval:${stringValue(params.approvalId) ?? turnId}`;
    const existing = turn.items.find((item) => item.id === itemId);
    const item = existing ?? ensureItem(turn, itemId, "approval", at);
    item.approvalId = stringValue(params.approvalId) ?? item.approvalId;
    item.approvalState = approvalState(params.state) ?? item.approvalState;
    item.status = item.approvalState ?? item.status;
    item.isStreaming = item.approvalState === "pending";
    item.activityType = existing ? item.activityType : stringValue(params.kind) ?? "approval";
    item.updatedAt = at;
    return changed(next, at);
  }

  if (notification.method === "item/started" || notification.method === "item/completed") {
    const rawItem = isObject(params.item) ? params.item : params;
    const phase = notification.method === "item/completed" ? "completed" : "started";
    const item = normalizeItem(rawItem, turnId, phase, at);
    if (item) {
      if (item.type === "commandExecution") item.commandCompletionThreadId = stringValue(params.threadId);
      upsertItem(turn, item, phase === "completed");
    }
    return changed(next, at);
  }

  const itemId = stringValue(params.itemId);
  if (notification.method === "item/agentMessage/delta" && itemId) {
    appendDelta(turn, itemId, "agentMessage", stringValue(params.delta) ?? "", at, MAX_MESSAGE_CHARS);
    return changed(next, at);
  }
  if (notification.method === "item/plan/delta" && itemId) {
    appendDelta(turn, itemId, "plan", stringValue(params.delta) ?? "", at, MAX_MESSAGE_CHARS);
    return changed(next, at);
  }
  if (notification.method === "item/reasoning/summaryTextDelta" && itemId) {
    appendDelta(turn, itemId, "reasoningSummary", stringValue(params.delta) ?? "", at, MAX_ACTIVITY_TEXT_CHARS);
    return changed(next, at);
  }
  if (notification.method === "item/commandExecution/outputDelta" && itemId) {
    const item = ensureItem(turn, itemId, "commandExecution", at);
    appendItemOutput(item, stringValue(params.delta) ?? "", at);
    return changed(next, at);
  }
  if (notification.method === "item/fileChange/patchUpdated" && itemId) {
    const item = ensureItem(turn, itemId, "fileChange", at);
    item.status = "inProgress";
    item.isStreaming = true;
    item.changes = normalizeChanges(params.changes);
    item.updatedAt = at;
    return changed(next, at);
  }
  if (notification.method === "item/mcpToolCall/progress" && itemId) {
    const item = ensureItem(turn, itemId, "mcpToolCall", at);
    item.status = "inProgress";
    item.isStreaming = true;
    item.progress = bounded(stringValue(params.message) ?? "", MAX_ACTIVITY_TEXT_CHARS);
    item.updatedAt = at;
    return changed(next, at);
  }
  if (notification.method === "turn/diff/updated") {
    const item = ensureItem(turn, `diff:${turnId}`, "diff", at);
    item.status = "inProgress";
    item.isStreaming = true;
    item.text = bounded(stringValue(params.diff) ?? stringValue(params.unifiedDiff) ?? "", MAX_ACTIVITY_TEXT_CHARS);
    item.updatedAt = at;
    return changed(next, at);
  }
  if (notification.method === "error") {
    const message = errorText(params);
    const id = `error:${turnId}:${createHash("sha256").update(message).digest("hex").slice(0, 16)}`;
    upsertItem(turn, {
      id,
      turnId,
      type: "error",
      status: "failed",
      text: bounded(message, MAX_ACTIVITY_TEXT_CHARS),
      isStreaming: false,
      createdAt: at,
      updatedAt: at,
      timestampSource: "live",
    }, true);
    return changed(next, at);
  }

  return current;
}

export function mergeConversationMessages(
  projection: ConversationThreadProjection,
  messages: ConversationMessage[],
  metadataOnly = false,
): ConversationThreadProjection {
  const next = structuredClone(projection);
  // Legacy checkpoints predate lineage. Their item clocks may be hydration time;
  // only recover native turn-level time until a fresh native item can prove more.
  for (const turn of next.turns) for (const item of turn.items) {
    if (item.timestampSource) continue;
    const turnAt = item.type === "agentMessage"
      ? timestamp(turn.completedAt) ?? timestamp(turn.startedAt)
      : item.type === "userMessage" ? timestamp(turn.startedAt)
      : timestamp(turn.startedAt) ?? timestamp(turn.completedAt);
    item.createdAt = turnAt;
    item.updatedAt = turnAt;
    item.timestampSource = turnAt ? "turn" : undefined;
  }
  const projectedItems = flattenItems(next);
  const projectedUsersByClientId = new Map(
    projectedItems
      .filter((item) => item.type === "userMessage" && item.clientMessageId)
      .map((item) => [item.clientMessageId!, item]),
  );
  const matchedMessageIds = new Set<string>();

  for (const message of messages) {
    if (message.role !== "user" || !message.clientMessageId) continue;
    const item = projectedUsersByClientId.get(message.clientMessageId);
    if (!item) continue;
    matchedMessageIds.add(message.id);
    const durableAt = timestamp(message.at);
    if (durableAt && item.timestampSource !== "native") {
      item.createdAt = durableAt;
      item.timestampSource = "bridge";
    }
    item.context = message.context ? bounded(message.context, MAX_MESSAGE_CHARS) : undefined;
    item.inputArtifacts = structuredClone(message.inputArtifacts ?? []);
    item.clientMessageId = message.clientMessageId;
    item.speed = message.speed;
    item.model = message.model;
    item.effort = message.effort;
    item.selectionRecorded = message.selectionRecorded;
    item.selectionKind = message.selectionKind;
    item.modelSource = message.modelSource;
    item.effortSource = message.effortSource;
  }

  // Once App Server history has synchronized successfully, it is authoritative.
  // Unmatched Bridge records may carry metadata, but must not recreate source-deleted
  // messages or overwrite source text by ordinal position.
  if (metadataOnly || next.freshness?.synchronized || next.freshness?.bridgeMessagesMetadataOnly) return applyProjectionLimits(next);

  for (const message of messages) {
    if (matchedMessageIds.has(message.id)) continue;
    const projectedType = message.role === "user" ? "userMessage" : "agentMessage";
    const sameTurnItem = message.turnId
      ? projectedItems.some((item) => item.turnId === message.turnId && item.type === projectedType)
      : undefined;
    if (sameTurnItem) continue;
    const turnId = message.turnId ?? `local:${message.id}`;
    const turn = ensureTurn(next, turnId, message.at);
    upsertItem(turn, {
      id: `bridge-message:${message.id}`,
      turnId,
      type: message.role === "user" ? "userMessage" : "agentMessage",
      status: message.resultStatus ?? "completed",
      text: bounded(message.content, MAX_MESSAGE_CHARS),
      context: message.context ? bounded(message.context, MAX_MESSAGE_CHARS) : undefined,
      isStreaming: false,
      createdAt: message.at,
      updatedAt: message.at,
      timestampSource: "bridge",
      clientMessageId: message.clientMessageId,
      speed: message.speed,
      model: message.model,
      effort: message.effort,
      selectionRecorded: message.selectionRecorded,
      selectionKind: message.selectionKind,
      modelSource: message.modelSource,
      effortSource: message.effortSource,
      inputArtifacts: structuredClone(message.inputArtifacts ?? []),
    }, true);
  }
  return applyProjectionLimits(next);
}

// Used by the unified registry too: native content wins, while exact item ids may
// retain proven observation times and notification-only turn telemetry.
export function mergeConversationProjectionMetadata(
  native: ConversationThreadProjection,
  observed?: ConversationThreadProjection,
): ConversationThreadProjection {
  if (!observed || !native.threadId || native.threadId !== observed.threadId) return structuredClone(native);
  return {
    ...structuredClone(native),
    tokenUsage: observed.tokenUsage,
    modelRouting: observed.modelRouting,
    turns: native.turns.map((turn) => mergeHydratedTurn(observed.turns.find((candidate) => candidate.turnId === turn.turnId), turn)),
  };
}

function normalizeTurn(raw: Record<string, unknown>, liveAt?: string, sourceThreadId?: string): ConversationTurnProjection {
  const turnId = stringValue(raw.id) ?? stringValue(raw.turnId) ?? `unknown:${createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 16)}`;
  const startedAt = timestamp(raw.startedAt);
  const completedAt = timestamp(raw.completedAt);
  return {
    turnId,
    status: stringValue(raw.status) ?? "unknown",
    items: Array.isArray(raw.items)
      ? raw.items.flatMap((item) => {
          if (!isObject(item)) return [];
          const fallback = item.type === "agentMessage" ? completedAt ?? startedAt
            : item.type === "userMessage" ? startedAt : startedAt ?? completedAt;
          const normalized = normalizeItem(item, turnId, "hydrated", liveAt, fallback);
          if (normalized?.type === "commandExecution") normalized.commandCompletionThreadId = sourceThreadId;
          return normalized ? [normalized] : [];
        })
      : [],
    startedAt,
    completedAt,
    durationMs: numberValue(raw.durationMs) ?? (startedAt && completedAt ? Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)) : undefined),
  };
}

function normalizeItem(
  raw: Record<string, unknown>,
  turnId: string,
  phase: "started" | "completed" | "hydrated",
  at?: string,
  turnAt?: string,
): ConversationItemProjection | undefined {
  const rawType = stringValue(raw.type);
  const id = stringValue(raw.id);
  if (!rawType || !id) return undefined;
  const completed = phase !== "started";
  const nativeAt = timestamp(raw.createdAt) ?? timestamp(raw.timestamp);
  const createdAt = nativeAt ?? at ?? turnAt;
  const base: ConversationItemProjection = {
    id,
    turnId,
    type: projectionType(rawType),
    status: stringValue(raw.status) ?? (completed ? "completed" : "inProgress"),
    isStreaming: !completed,
    createdAt,
    updatedAt: timestamp(raw.updatedAt) ?? at ?? createdAt,
    timestampSource: nativeAt ? "native" : at ? "live" : turnAt ? "turn" : undefined,
  };
  if (rawType === "userMessage") {
    base.text = bounded(userInputText(raw.content), MAX_MESSAGE_CHARS);
    base.clientMessageId = stringValue(raw.clientId);
  } else if (rawType === "enteredReviewMode" || rawType === "exitedReviewMode") {
    base.activityType = rawType;
    base.text = bounded(stringValue(raw.review) ?? "", MAX_MESSAGE_CHARS);
  } else if (rawType === "agentMessage" || rawType === "plan") {
    base.text = bounded(stringValue(raw.text) ?? "", MAX_MESSAGE_CHARS);
  } else if (rawType === "reasoning") {
    base.type = "reasoningSummary";
    base.text = bounded(stringArray(raw.summary).join("\n\n"), MAX_ACTIVITY_TEXT_CHARS);
    if (!base.text) return undefined;
  } else if (rawType === "commandExecution") {
    // Do not treat the generic hydrated/completed status fallback as evidence.
    // Old checkpoints without this marker remain unverified until rehydrated.
    base.commandCompletionObserved = phase !== "started" && raw.status === "completed" &&
      (raw.turnId === undefined || raw.turnId === turnId);
    base.command = bounded(stringValue(raw.command) ?? "", MAX_ACTIVITY_TEXT_CHARS);
    base.cwd = bounded(stringValue(raw.cwd) ?? "", 2_000);
    base.output = bounded(stringValue(raw.aggregatedOutput) ?? "", MAX_COMMAND_OUTPUT_CHARS);
    base.outputTruncated = (stringValue(raw.aggregatedOutput)?.length ?? 0) > MAX_COMMAND_OUTPUT_CHARS;
    base.exitCode = numberValue(raw.exitCode);
    base.durationMs = numberValue(raw.durationMs);
  } else if (rawType === "collabAgentToolCall") {
    base.activityType = rawType;
    const states = isObject(raw.agentsStates) ? raw.agentsStates : {};
    if (typeof raw.senderThreadId === "string" && Array.isArray(raw.receiverThreadIds)) {
      base.agentCall = {tool:stringValue(raw.tool) ?? "unknown", parent:raw.senderThreadId,
        model:stringValue(raw.model), effort:stringValue(raw.reasoningEffort),
        children:raw.receiverThreadIds.filter((id):id is string => typeof id === "string").map(threadId => {
          const state = Object.hasOwn(states,threadId) ? states[threadId] : undefined;
          return {threadId,status:isObject(state) ? stringValue(state.status) ?? "unknown" : "unknown",
            message:isObject(state) && typeof state.message === "string" ? bounded(redactString(state.message),MAX_ACTIVITY_TEXT_CHARS) : undefined};
        })};
    }
  } else if (rawType === "fileChange") {
    base.changes = normalizeChanges(raw.changes);
  } else if (rawType === "mcpToolCall") {
    base.server = bounded(stringValue(raw.server) ?? "", 500);
    base.tool = bounded(stringValue(raw.tool) ?? "", 500);
    base.durationMs = numberValue(raw.durationMs);
    if (isObject(raw.error)) base.error = bounded(stringValue(raw.error.message) ?? "Tool call failed.", 2_000);
  } else {
    base.activityType = rawType;
    base.durationMs = numberValue(raw.durationMs);
  }
  return base;
}

function mergeTurn(current: ConversationTurnProjection | undefined, hydrated: ConversationTurnProjection): ConversationTurnProjection {
  if (!current) return hydrated;
  const hydratedItems = new Map(hydrated.items.map((item) => [item.id, item]));
  const items = hydrated.items.map((item) => mergeItem(current.items.find((candidate) => candidate.id === item.id), item, true));
  for (const item of current.items) if (!hydratedItems.has(item.id)) items.push(structuredClone(item));
  return {
    turnId: hydrated.turnId,
    status: hydrated.status === "unknown" ? current.status : hydrated.status,
    items,
    startedAt: hydrated.startedAt ?? current.startedAt,
    completedAt: hydrated.completedAt ?? current.completedAt,
    durationMs: hydrated.durationMs ?? current.durationMs,
    plan: current.plan,
    tokenUsage: current.tokenUsage,
    modelRouting: current.modelRouting,
  };
}

function mergeHydratedTurn(
  current: ConversationTurnProjection | undefined,
  hydrated: ConversationTurnProjection,
): ConversationTurnProjection {
  if (!current) return hydrated;
  return {
    turnId: hydrated.turnId,
    status: hydrated.status === "unknown" ? current.status : hydrated.status,
    items: hydrated.items.map((item) => {
      const previous = current.items.find((candidate) => candidate.id === item.id);
      const selection = item.type === "userMessage" && item.clientMessageId && item.clientMessageId === previous?.clientMessageId
        ? previous : undefined;
      const merged: ConversationItemProjection = {
        ...item,
        speed: selection?.speed,
        model: selection?.model,
        effort: selection?.effort,
        selectionRecorded: selection?.selectionRecorded,
        selectionKind: selection?.selectionKind,
        modelSource: selection?.modelSource,
        effortSource: selection?.effortSource,
        context: previous?.context,
        inputArtifacts: previous?.inputArtifacts,
        approvalId: previous?.approvalId,
        approvalState: previous?.approvalState,
      };
      // Old checkpoints lack lineage and may contain the hydration-clock defect.
      // Keep proven live/durable/native times only; never resurrect old source text.
      const keepPrevious = previous?.timestampSource && previous.timestampSource !== "turn" && item.timestampSource !== "native";
      merged.createdAt = keepPrevious ? previous.createdAt : item.createdAt;
      merged.timestampSource = keepPrevious ? previous.timestampSource : item.timestampSource;
      merged.updatedAt = keepPrevious ? previous.updatedAt ?? item.updatedAt : item.updatedAt;
      return merged;
    }),
    startedAt: hydrated.startedAt ?? current.startedAt,
    completedAt: hydrated.completedAt ?? current.completedAt,
    durationMs: hydrated.durationMs ?? current.durationMs,
    plan: current.plan,
    tokenUsage: current.tokenUsage,
    modelRouting: current.modelRouting,
  };
}

function upsertTurn(projection: ConversationThreadProjection, incoming: ConversationTurnProjection): ConversationTurnProjection {
  const index = projection.turns.findIndex((turn) => turn.turnId === incoming.turnId);
  if (index < 0) {
    projection.turns.push(incoming);
    return incoming;
  }
  const merged = mergeTurn(projection.turns[index], incoming);
  projection.turns[index] = merged;
  return merged;
}

function ensureTurn(projection: ConversationThreadProjection, turnId: string, at: string): ConversationTurnProjection {
  let turn = projection.turns.find((candidate) => candidate.turnId === turnId);
  if (!turn) {
    turn = { turnId, status: "inProgress", items: [], startedAt: at };
    projection.turns.push(turn);
  }
  return turn;
}

function upsertItem(turn: ConversationTurnProjection, incoming: ConversationItemProjection, authoritative: boolean): ConversationItemProjection {
  const index = turn.items.findIndex((item) => item.id === incoming.id);
  if (index < 0) {
    turn.items.push(incoming);
    return incoming;
  }
  const merged = mergeItem(turn.items[index], incoming, authoritative);
  turn.items[index] = merged;
  return merged;
}

function mergeItem(current: ConversationItemProjection | undefined, incoming: ConversationItemProjection, authoritative: boolean): ConversationItemProjection {
  if (!current || authoritative) {
    return {
      ...(current ?? {}),
      ...incoming,
      createdAt: current?.createdAt ?? incoming.createdAt,
      timestampSource: current?.createdAt ? current.timestampSource : incoming.timestampSource,
      isStreaming: authoritative ? false : incoming.isStreaming,
      lastDelta: authoritative ? undefined : incoming.lastDelta,
    };
  }
  return { ...current, ...incoming, createdAt: current.createdAt ?? incoming.createdAt,
    timestampSource: current.createdAt ? current.timestampSource : incoming.timestampSource };
}

function ensureItem(
  turn: ConversationTurnProjection,
  itemId: string,
  type: ConversationItemProjection["type"],
  at: string,
): ConversationItemProjection {
  const existing = turn.items.find((item) => item.id === itemId);
  if (existing) return existing;
  const item: ConversationItemProjection = {
    id: itemId,
    turnId: turn.turnId,
    type,
    status: "inProgress",
    isStreaming: true,
    createdAt: at,
    updatedAt: at,
    timestampSource: "live",
  };
  turn.items.push(item);
  return item;
}

function appendDelta(
  turn: ConversationTurnProjection,
  itemId: string,
  type: ConversationItemProjection["type"],
  delta: string,
  at: string,
  maxChars: number,
): void {
  if (!delta) return;
  const item = ensureItem(turn, itemId, type, at);
  // Text equality is not an event identity: repeated tokens are legitimate output.
  item.text = bounded(`${item.text ?? ""}${delta}`, maxChars);
  item.lastDelta = delta;
  item.status = "inProgress";
  item.isStreaming = true;
  item.updatedAt = at;
}

function appendItemOutput(item: ConversationItemProjection, delta: string, at: string): void {
  if (!delta) return;
  const combined = `${item.output ?? ""}${delta}`;
  item.output = bounded(combined, MAX_ACTIVITY_TEXT_CHARS);
  item.outputTruncated = combined.length > MAX_ACTIVITY_TEXT_CHARS || item.outputTruncated === true;
  item.lastDelta = delta;
  item.status = "inProgress";
  item.isStreaming = true;
  item.updatedAt = at;
}

function normalizeChanges(value: unknown): ConversationItemProjection["changes"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((change) => {
    if (!isObject(change)) return [];
    const path = stringValue(change.path) ?? stringValue(change.filePath);
    if (!path) return [];
    const diff = stringValue(change.diff) ?? "";
    return [{
      path: bounded(path, 2_000),
      kind: stringValue(change.kind) ?? "update",
      diffPreview: bounded(diff, MAX_FILE_DIFF_CHARS),
      diffTruncated: diff.length > MAX_FILE_DIFF_CHARS,
    }];
  });
}

function flattenItems(projection: ConversationThreadProjection): ConversationItemProjection[] {
  return projection.turns.flatMap((turn) => turn.items);
}

function userInputText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.flatMap((input) => {
    if (!isObject(input)) return [];
    if (input.type === "text") return [stringValue(input.text) ?? ""];
    if (input.type === "skill" || input.type === "mention") return [`@${stringValue(input.name) ?? input.type}`];
    if (["image", "localImage", "audio", "localAudio"].includes(String(input.type))) return [`[${String(input.type)}]`];
    return [];
  }).filter(Boolean).join("\n");
}

function projectionType(rawType: string): ConversationItemProjection["type"] {
  if (["userMessage", "agentMessage", "plan", "commandExecution", "fileChange", "mcpToolCall"].includes(rawType)) {
    return rawType as ConversationItemProjection["type"];
  }
  if (rawType === "reasoning") return "reasoningSummary";
  return "activity";
}

function approvalState(value: unknown): ConversationItemProjection["approvalState"] {
  return ["pending", "accepted", "declined", "cancelled", "expired"].includes(String(value))
    ? value as ConversationItemProjection["approvalState"]
    : undefined;
}

function errorText(params: Record<string, unknown>): string {
  if (isObject(params.error)) return stringValue(params.error.message) ?? "Codex reported an error.";
  return stringValue(params.message) ?? "Codex reported an error.";
}

function threadStatus(value: unknown): ConversationThreadProjection["status"] | undefined {
  const raw = isObject(value) ? stringValue(value.type) : stringValue(value);
  if (!raw) return undefined;
  if (raw === "active") return "active";
  if (raw === "idle") return "idle";
  if (raw === "systemError") return "systemError";
  if (raw === "notLoaded") return "notLoaded";
  return "unknown";
}

function changed(projection: ConversationThreadProjection, at: string): ConversationThreadProjection {
  projection.revision += 1;
  projection.updatedAt = at;
  return projection;
}

function bounded(value: string, maxChars: number): string {
  const redacted = redactString(value);
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}\n[truncated]` : redacted;
}

function applyProjectionLimits(projection: ConversationThreadProjection): ConversationThreadProjection {
  const items = projection.turns.flatMap((turn) => turn.items);
  const truncatedItems = new Set<string>();
  let remaining = MAX_PROJECTED_TEXT_CHARS;

  const consume = (
    item: ConversationItemProjection,
    key: "text" | "context" | "command" | "output" | "progress" | "error",
  ): void => {
    const value = item[key];
    if (typeof value !== "string" || !value) return;
    if (value.length <= remaining) {
      remaining -= value.length;
      return;
    }
    item[key] = truncateToBudget(value, remaining);
    remaining = 0;
    truncatedItems.add(item.id);
    if (key === "output") item.outputTruncated = true;
  };

  const consumeChanges = (item: ConversationItemProjection): void => {
    for (const change of item.changes ?? []) {
      const value = change.diffPreview;
      if (!value) continue;
      if (value.length <= remaining) {
        remaining -= value.length;
        continue;
      }
      change.diffPreview = truncateToBudget(value, remaining);
      change.diffTruncated = true;
      remaining = 0;
      truncatedItems.add(item.id);
    }
  };

  // Preserve the newest user-visible narrative first. Technical activity remains present by
  // stable id and status, while its verbose text is the first payload eligible for bounding.
  const newestFirst = items.slice().reverse();
  for (const item of newestFirst.filter((candidate) => ["userMessage", "agentMessage", "plan"].includes(candidate.type))) {
    consume(item, "text");
    consume(item, "context");
  }
  for (const item of newestFirst.filter((candidate) => !["userMessage", "agentMessage", "plan"].includes(candidate.type))) {
    consume(item, "text");
    consume(item, "command");
    consume(item, "output");
    consume(item, "progress");
    consume(item, "error");
    consumeChanges(item);
  }

  for (const item of items) if (item.outputTruncated === true) truncatedItems.add(item.id);
  const existingCount = projection.freshness?.projectionTruncatedItemCount ?? 0;
  if (truncatedItems.size > 0 && projection.freshness) {
    projection.freshness.projectionLimited = true;
    projection.freshness.projectionTruncatedItemCount = Math.max(existingCount, truncatedItems.size);
  }
  return projection;
}

function truncateToBudget(value: string, available: number): string {
  if (available <= TRUNCATION_MARKER.length) return "[truncated]";
  return `${value.slice(0, available - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
}

function timestamp(value: unknown): string | undefined {
  const millis = typeof value === "number" ? value * 1_000
    : typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nestedId(value: Record<string, unknown>, key: string): string | undefined {
  return isObject(value[key]) ? stringValue(value[key].id) : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
