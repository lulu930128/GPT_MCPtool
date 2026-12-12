// Native pipe waits up to 60s and Backend up to 65s. Keep this bounded and
// explicit: market reads and initialization retain the original 20s deadline.
const NATIVE_DESK_TOOLS = new Set([
  "omi_read_desk_order", "omi_cancel_desk_order", "omi_revise_order_protection",
  "omi_create_desk_draft",
  "omi_read_desk_orders",
  "omi_read_desk_stage",
  "omi_read_desk_staged",
  "omi_read_desk_status",
  "omi_read_desk_fills",
  "omi_read_desk_inventory",
  "omi_confirm_desk_review",
  "omi_confirm_desk_staged",
  "omi_prepare_candidate_pending",
  "omi_approve_candidate_pending",
  "omi_list_trade_plans", "omi_read_trade_plan", "omi_create_trade_plan", "omi_revise_trade_plan",
  "omi_arm_trade_plan", "omi_pause_trade_plan", "omi_resume_trade_plan", "omi_cancel_trade_plan", "omi_delete_trade_plan",
  "omi_enable_protection_trade_plan", "omi_disable_protection_trade_plan",
]);

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  timeout: number;
};

export type DisplayMode = "inline" | "pip" | "fullscreen";
export type DiagnosticStatus = "idle" | "pending" | "success" | "error" | "unavailable";

export type PresentationDiagnostic = {
  initializeStatus: DiagnosticStatus;
  initializeError: string | null;
  requestStatus: DiagnosticStatus;
  requestSource: "auto" | "manual" | null;
  requestResult: string;
  requestError: string | null;
  apiAvailable: boolean;
  actualDisplayMode: DisplayMode | "unknown";
  viewportWidth: number;
  viewportHeight: number;
  maxHeight: number | null;
  updatedAt: string;
};

declare global {
  interface Window {
    openai?: {
      toolInput?: unknown;
      toolOutput?: unknown;
      callTool?: (name: string, arguments_: Record<string, unknown>) => Promise<unknown>;
      widgetState?: unknown;
      setWidgetState?: (state: unknown) => void;
      displayMode?: DisplayMode;
      maxHeight?: number;
      requestDisplayMode?: (options: { mode: DisplayMode }) => Promise<unknown>;
    };
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown host error";
  }
}

function summarizeResult(value: unknown): string {
  if (value === undefined) return "fulfilled (no payload)";
  if (value === null) return "null";
  if (typeof value === "string") return value.slice(0, 240);
  try {
    return JSON.stringify(value).slice(0, 240);
  } catch {
    return String(value).slice(0, 240);
  }
}

function readDisplayMode(): DisplayMode | "unknown" {
  const mode = window.openai?.displayMode;
  return mode === "inline" || mode === "pip" || mode === "fullscreen" ? mode : "unknown";
}

function readMaxHeight(): number | null {
  const value = window.openai?.maxHeight;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function createInitialDiagnostic(): PresentationDiagnostic {
  return {
    initializeStatus: "idle",
    initializeError: null,
    requestStatus: "idle",
    requestSource: null,
    requestResult: "尚未送出",
    requestError: null,
    apiAvailable: typeof window.openai?.requestDisplayMode === "function",
    actualDisplayMode: readDisplayMode(),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    maxHeight: readMaxHeight(),
    updatedAt: new Date().toISOString(),
  };
}

export class McpAppsBridge {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(value: unknown) => void>();
  private readonly presentationListeners = new Set<(value: PresentationDiagnostic) => void>();
  private readonly presentationCaptureTimers = new Set<number>();
  private presentation = createInitialDiagnostic();
  private bridgeReady: Promise<void> | null = null;
  private started = false;

  private readonly onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent) return;
    const message = event.data as Record<string, unknown> | null;
    if (!message || message.jsonrpc !== "2.0") return;
    if (typeof message.id === "number" && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      window.clearTimeout(pending.timeout);
      if (message.error) pending.reject(message.error);
      else pending.resolve(message.result);
      return;
    }
    if (message.method === "ui/notifications/tool-result") {
      const params = message.params as Record<string, unknown> | undefined;
      this.emit(params?.structuredContent);
    }
  };

  private readonly onHostGlobals = () => this.refreshPresentationEnvironment();
  private readonly onViewportChange = () => this.refreshPresentationEnvironment();

  start(): void {
    if (this.started) return;
    this.started = true;
    window.addEventListener("message", this.onMessage, { passive: true });
    window.addEventListener("openai:set_globals", this.onHostGlobals, { passive: true });
    window.addEventListener("resize", this.onViewportChange, { passive: true });
    this.refreshPresentationEnvironment();
    const compatibilityOutput = window.openai?.toolOutput;
    if (compatibilityOutput !== undefined) this.emit(compatibilityOutput);
    this.bridgeReady = this.initializeHost();
    void this.bridgeReady.then(() => {
      if (this.started) return this.requestFullscreen("auto");
      return undefined;
    });
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener("message", this.onMessage);
    window.removeEventListener("openai:set_globals", this.onHostGlobals);
    window.removeEventListener("resize", this.onViewportChange);
    for (const timer of this.presentationCaptureTimers) window.clearTimeout(timer);
    this.presentationCaptureTimers.clear();
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timeout);
      pending.reject(new Error("Widget bridge stopped"));
    }
    this.pending.clear();
    this.bridgeReady = null;
  }

  subscribe(listener: (value: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getPresentationDiagnostic(): PresentationDiagnostic {
    return this.presentation;
  }

  subscribePresentation(listener: (value: PresentationDiagnostic) => void): () => void {
    this.presentationListeners.add(listener);
    listener(this.presentation);
    return () => this.presentationListeners.delete(listener);
  }

  async requestFullscreen(source: "auto" | "manual" = "manual"): Promise<PresentationDiagnostic> {
    this.updatePresentation({
      requestStatus: "pending",
      requestSource: source,
      requestResult: "waiting for host",
      requestError: null,
    });
    if (typeof window.openai?.requestDisplayMode !== "function") {
      this.updatePresentation({
        requestStatus: "unavailable",
        requestResult: "window.openai.requestDisplayMode unavailable",
      });
      return this.presentation;
    }
    try {
      const result = await window.openai.requestDisplayMode({ mode: "fullscreen" });
      if (!this.started) return this.presentation;
      this.updatePresentation({
        requestStatus: "success",
        requestResult: summarizeResult(result),
        requestError: null,
      });
      this.schedulePresentationCaptures();
    } catch (error) {
      if (!this.started) return this.presentation;
      this.updatePresentation({
        requestStatus: "error",
        requestResult: "host rejected request",
        requestError: errorMessage(error),
      });
    }
    return this.presentation;
  }

  async callTool(
    name: string,
    arguments_: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const bridgeReady = this.bridgeReady;
    if (bridgeReady) await bridgeReady;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      return await this.request(
        "tools/call",
        { name, arguments: arguments_ },
        signal,
        NATIVE_DESK_TOOLS.has(name) ? 75_000 : 20_000,
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      // A timeout/internal error may arrive after the backend completed the read.
      // Only an explicit unsupported method proves it is safe to use legacy transport.
      if (typeof error === "object" && error !== null && "code" in error
        && error.code === -32601 && window.openai?.callTool) {
        // An unsupported method permits one compatibility dispatch. It must
        // have the same bounded lifetime as the primary transport; late results
        // never resolve a new intent or trigger another dispatch.
        return this.legacyCall(name, arguments_, signal);
      }
      throw error;
    }
  }

  private legacyCall(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const finish = (error: unknown, value?: unknown) => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        window.clearTimeout(pending.timeout);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(new DOMException("Aborted", "AbortError"));
      const timeout = window.setTimeout(() => finish(new Error("tools/call legacy timed out")), NATIVE_DESK_TOOLS.has(name) ? 75_000 : 20_000);
      this.pending.set(id, { resolve, reject: error => { signal?.removeEventListener("abort", abort); reject(error); }, timeout });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      Promise.resolve().then(() => window.openai!.callTool!(name, args)).then(value => finish(null, value), error => finish(error));
    });
  }

  private async initializeHost(): Promise<void> {
    this.updatePresentation({ initializeStatus: "pending", initializeError: null });
    try {
      await this.request("ui/initialize", {
        appInfo: { name: "omi-tw-market-dashboard", version: "1.2.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      });
      if (!this.started) return;
      this.notify("ui/notifications/initialized", {});
      this.updatePresentation({ initializeStatus: "success", initializeError: null });
    } catch (error) {
      if (!this.started) return;
      this.updatePresentation({
        initializeStatus: "error",
        initializeError: errorMessage(error),
      });
    }
  }

  private refreshPresentationEnvironment(): void {
    this.updatePresentation({});
  }

  private schedulePresentationCaptures(): void {
    for (const delay of [100, 500, 1_500]) {
      const timer = window.setTimeout(() => {
        this.presentationCaptureTimers.delete(timer);
        if (this.started) this.refreshPresentationEnvironment();
      }, delay);
      this.presentationCaptureTimers.add(timer);
    }
  }

  private updatePresentation(
    patch: Partial<Omit<PresentationDiagnostic, "apiAvailable" | "actualDisplayMode" | "viewportWidth" | "viewportHeight" | "maxHeight" | "updatedAt">>,
  ): void {
    const next = {
      ...this.presentation,
      ...patch,
      apiAvailable: typeof window.openai?.requestDisplayMode === "function",
      actualDisplayMode: readDisplayMode(),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      maxHeight: readMaxHeight(),
    };
    // Resize/globals notifications can repeat without an environment change.
    // Preserve object identity and updatedAt so subscribers do not rerender.
    if ((Object.keys(next) as (keyof PresentationDiagnostic)[])
      .every((key) => Object.is(next[key], this.presentation[key]))) return;
    this.presentation = { ...next, updatedAt: new Date().toISOString() };
    for (const listener of this.presentationListeners) listener(this.presentation);
  }

  private emit(value: unknown): void {
    for (const listener of this.listeners) listener(value);
  }

  private notify(method: string, params: Record<string, unknown>): void {
    window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 20_000,
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timeout });
      signal?.addEventListener(
        "abort",
        () => {
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          window.clearTimeout(pending.timeout);
          reject(new DOMException("Aborted", "AbortError"));
        },
        { once: true },
      );
      window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
    });
  }
}
