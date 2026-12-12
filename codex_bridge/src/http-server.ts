import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HttpSessions } from "./http-sessions.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { BridgeRuntime } from "./runtime.js";
import { closeResources, waitForClose } from "./close-resources.js";

export interface BridgeHttpServerOptions {
  host: string;
  port: number;
  bearerToken?: string;
  log?: (message: string) => void;
  onError?: (error: unknown) => void;
  /** HTTP composition root defers admission until the local control receiver is ready. */
  deferAdmission?: boolean;
  sessionClock?: () => number;
}

export interface BridgeHttpServerHandle {
  host: string;
  port: number;
  url: string;
  sessionStats: HttpSessions["snapshot"];
  isIdle: () => boolean;
  quiesce?: () => Promise<void>;
  activate: () => void;
  close: () => Promise<void>;
}

export async function startBridgeHttpServer(
  runtime: BridgeRuntime,
  options: BridgeHttpServerOptions,
): Promise<BridgeHttpServerHandle> {
  const sessions = new HttpSessions(runtime, options.sessionClock);
  let closing: Promise<void> | undefined;
  let accepting = !options.deferAdmission;
  let activeRequests = 0;
  const httpServer = createServer(async (req, res) => {
    if (!accepting) { sendJson(res, 503, { ok: false, error: "Runtime not ready." }); return; }
    // Standalone SSE subscriptions close with the transport. Waiting for their
    // peer to disconnect would deadlock a cooperative shutdown.
    const blocking = req.method !== "GET";
    if (blocking) activeRequests++;
    const counted = req.method === "POST";
    if (counted && runtime.activity) runtime.activity.http++;
    let handling = true;
    let responseClosed = false;
    const release = () => {
      if (blocking) activeRequests--;
      if (counted && runtime.activity) runtime.activity.http--;
    };
    res.once("close", () => {
      responseClosed = true;
      if (!handling) release();
    });
    try {
      if (!req.url) {
        sendJsonRpcError(res, 400, -32600, "Missing request URL.");
        return;
      }
      const url = new URL(req.url, `http://${req.headers.host || `${options.host}:${options.port}`}`);
      setCorsHeaders(res);
      if (req.method === "OPTIONS" && url.pathname === "/mcp") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/health") {
        sendJson(res, 200, healthPayload(runtime));
        return;
      }
      if (url.pathname !== "/mcp") {
        sendJson(res, 404, { ok: false, error: "Not found." });
        return;
      }
      if (!isAuthorized(req, options.bearerToken)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        sendJson(res, 401, { ok: false, error: "Unauthorized." });
        return;
      }
      // SDK request metadata, never a tools/call argument or a session assertion.
      // Optional-auth HTTP remains compatible for ordinary tools; NORMAL requires
      // a real verified bearer on every invocation.
      if (options.bearerToken) Object.assign(req, { auth: {
        token: options.bearerToken, clientId: "bridge-bearer", scopes: [],
      } });

      if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
        sendJsonRpcError(res, 405, -32000, "Method not allowed.");
        return;
      }
      const id = getSingleHeader(req, "mcp-session-id");
      if (id) {
        const readBody = req.method === "POST" ? () => readPost(runtime, req, res) : undefined;
        if (!await sessions.resume(id, req, res, readBody)) {
          sendJsonRpcError(res, 404, -32001, "Session not found. Initialize a new session.");
        }
        return;
      }
      if (req.method === "POST") {
        const body = await readPost(runtime, req, res);
        if (isInitializeRequest(body)) {
          await sessions.initialize(req, res, body);
          return;
        }
      }
      sendJsonRpcError(res, 400, -32000, "Missing MCP session ID.");
    } catch (error) {
      options.onError?.(error);
      options.log?.("MCP HTTP error. See the runtime diagnostic record.");
      if (!res.headersSent) sendJsonRpcError(res, 500, -32603, "Internal server error.");
      else if (!res.writableEnded) res.end();
    } finally {
      handling = false;
      if (responseClosed) release();
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  }).catch(async error => {
    await sessions.close();
    throw error;
  });
  runtime.sessionStats = () => sessions.snapshot();
  const address = httpServer.address();
  const actualPort = typeof address === "object" && address ? address.port : options.port;
  const url = `http://${options.host}:${actualPort}/mcp`;
  const handle: BridgeHttpServerHandle = {
    host: options.host,
    port: actualPort,
    url,
    sessionStats: runtime.sessionStats,
    isIdle: () => accepting && activeRequests === 0,
    quiesce: async () => {
      accepting = false;
      let waiting = true;
      try {
        await waitForClose((async () => {
          while (waiting) {
            const work = runtime.maintenanceWork?.();
            if (work && (work.jobs || work.approvals || work.operations)) break;
            if (!activeRequests && !runtime.activity?.tools && !runtime.activity?.http && !work?.background) break;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        })(), 15_000, "HTTP_DRAIN_UNKNOWN");
      } catch (error) {
        // Retain the work fence, but restore read/poll/approval visibility when
        // shutdown has not begun. An uncertain tool must never be force-ended.
        if (!closing) accepting = true;
        throw error;
      } finally { waiting = false; }
    },
    activate: () => {
      if (closing) throw new Error("HTTP_CLOSING");
      accepting = true;
    },
    close: () => closing ??= (async () => {
      accepting = false;
      const stopped = new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
      void stopped.catch(() => undefined);
      await closeResources([
        () => sessions.close(),
        async () => { httpServer.closeAllConnections(); await waitForClose(stopped, 3000, "HTTP_CLOSE_UNKNOWN"); },
        () => waitForClose(runtime.close(), 10000, "RUNTIME_CLOSE_UNKNOWN"),
      ]);
    })(),
  };
  try {
    const review = await runtime.reviewStoreDiagnostics?.();
    await runtime.memoryMaintenance?.reconcilePreviousRuntime(review?.startup.status === "OPEN"
      && review.current.lifecycle === "OPEN" && review.current.presence === "PRESENT" && review.current.owner === "THIS_INSTANCE");
    options.log?.(`Codex Handoff Bridge listening at ${url}`);
    if (!options.bearerToken) {
      options.log?.("WARNING: no HTTP bearer token is configured; keep the listener on localhost behind the secure tunnel.");
    }
    return handle;
  } catch (error) {
    await closeResources([() => { throw error; }, () => handle.close()]);
    throw error;
  }
}

export function healthPayload(runtime: BridgeRuntime) {
  const counts = runtime.store.jobCounts();
  return {
    ok: true,
    service: "codex-handoff-bridge",
    version: "1.1.0",
    buildId: runtime.config.buildId,
    pid: process.pid,
    memoryMaintenance: runtime.memoryMaintenance?.snapshot(),
    httpSessions: runtime.sessionStats?.(),
    stores: { jobs: "OPEN", review: runtime.approvalStore ? "OPEN" : "UNAVAILABLE" },
    selfReload: { contract: "remote-self-reload-r1", drain: runtime.store.selfReloadDrain },
    controller: runtime.controller.status,
    projectIds: Array.from(runtime.config.projects.keys()),
    jobs: {
      totalVisible: Math.min(counts.total, runtime.config.maxRecentJobs),
      total: counts.total,
      scope: "all",
      active: counts.active,
      awaitingApproval: counts.awaitingApproval,
    },
  };
}

async function readPost(runtime: BridgeRuntime, req: IncomingMessage, res: ServerResponse) {
  const body = await readJsonBody(req);
  if (runtime.diagnostics && body && typeof body === "object" && "params" in body) {
    const params = body.params as {name?:unknown; arguments?:{poll?:{id?:unknown; connection?:unknown}; jobId?:unknown}} | null;
    if (params?.name === "codex_job_get" || params?.name === "codex_unified_conversation_get") {
      const args = params.arguments;
      const uuid = (v:unknown) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : undefined;
      const sample = {poll:uuid(args?.poll?.id), connection:uuid(args?.poll?.connection),jobId:uuid(args?.jobId),
        rpc:"id" in body && typeof body.id === "number" ? body.id : undefined};
      const started = performance.now(), socket = req.socket, before = socket.bytesWritten;
      runtime.diagnostics.observe("http_poll","received",sample);
      res.once("close", () => runtime.diagnostics?.observe("http_poll", res.writableFinished ? "response_finished" : "disconnected",
        {...sample, bytes:socket.bytesWritten-before,elapsedMs:performance.now()-started}, !res.writableFinished));
    }
  }
  return body;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > 2_097_152) throw new Error("Request body is too large.");
    chunks.push(buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

function isAuthorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const authorization = getSingleHeader(req, "authorization");
  const candidate = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!candidate) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(candidate);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function getSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, mcp-session-id, mcp-protocol-version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
