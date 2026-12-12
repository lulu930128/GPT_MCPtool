import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { HttpSessions } from "./http-sessions.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { ServerConfig } from "./config.js";
import { createWorkspaceMcpServer } from "./server.js";
import { writeCapabilities } from "./write-policy.js";

// Leave room for the JSON-RPC envelope and client serialization around a 2 MiB write payload.
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
class RequestBodyTooLarge extends Error {}

export interface WorkspaceHttpServerOptions {
  host: string;
  port: number;
  bearerToken?: string;
  log?: (message: string) => void;
  now?: () => number;
}

export interface WorkspaceHttpServerHandle {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
  sessionStats: () => ReturnType<HttpSessions["snapshot"]>;
  sweepIdleSessions: () => void;
}

export async function startWorkspaceHttpServer(
  config: ServerConfig,
  options: WorkspaceHttpServerOptions,
): Promise<WorkspaceHttpServerHandle> {
  // Reuse the existing transport credential. No separate human identity proof,
  // new password, OS identity or installation is introduced for maintenance.
  const authenticatedMaintenance = !!options.bearerToken && options.bearerToken.length >= 32 && ["127.0.0.1", "::1", "localhost"].includes(options.host);
  if (config.writePolicy.enabled && (!options.bearerToken || options.bearerToken.length < 32)) {
    throw new Error("Operate mode requires an explicit WORKSPACE_MCP_HTTP_TOKEN of at least 32 characters.");
  }
  if (config.writePolicy.enabled && !["127.0.0.1", "::1", "localhost"].includes(options.host)) {
    throw new Error("Operate mode HTTP must bind to loopback behind the authenticated transport boundary.");
  }
  const sessions = new HttpSessions(options.now);
  const httpServer = createServer(async (req, res) => {
    if (!req.url) {
      sendJsonRpcError(res, 400, -32600, "Missing request URL.");
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || `${options.host}:${options.port}`}`);
    if (url.pathname === "/health") {
      const capabilities = await writeCapabilities(config.writePolicy);
      sendJson(res, 200, {
        ok: true,
        service: "gpt-project-workspace-mcp",
        version: config.runtimeIdentity.applicationVersion,
        toolContractVersion: config.runtimeIdentity.toolContractVersion,
        buildId: config.runtimeIdentity.buildId,
        runtimeStartedAt: config.runtimeIdentity.runtimeStartedAt,
        httpSessions: sessions.snapshot(),
        memory: process.memoryUsage(),
        mode: capabilities.enabled ? "operate" : "read-only",
        writeEnabled: capabilities.enabled,
        manualMaintenanceEnabled: authenticatedMaintenance,
        writePolicyReason: capabilities.reason,
        defaultRoot: config.defaultRootId,
        rootIds: Array.from(config.roots.keys()),
        assetScopeIds: Array.from(config.assetScopes.keys()),
      });
      return;
    }

    const compact = url.pathname === "/mcp/compact";
    if (!compact && url.pathname !== "/mcp") {
      sendJson(res, 404, { ok: false, error: "Not found." });
      return;
    }

    if (!isAuthorized(req, options.bearerToken)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      sendJson(res, 401, { ok: false, error: "Unauthorized." });
      return;
    }
    if ((config.writePolicy.enabled || authenticatedMaintenance) && req.headers.origin) {
      sendJson(res, 403, { ok: false, error: "Browser-origin requests are not accepted in operate mode." });
      return;
    }

    try {
      const id = getSingleHeader(req, "mcp-session-id");
      if (req.method === "POST" || req.method === "GET" || req.method === "DELETE") {
        if (id) {
          const readBody = req.method === "POST" ? () => readJsonBody(req) : undefined;
          if (!await sessions.resume(id, req, res, readBody)) {
            req.resume();
            sendJsonRpcError(res, 404, -32000, "Unknown or expired MCP session. Initialize a new session.");
          }
          return;
        }
        const body = req.method === "POST" ? await readJsonBody(req) : undefined;
        // Keep the SDK v1 handshake. Dual-era clients retry with initialize after HTTP 400.
        if ((body as { method?: unknown } | null)?.method === "server/discover") {
          sessions.recordDiscoveryProbe();
        }
        if (!isInitializeRequest(body)) {
          sendJsonRpcError(res, 400, -32000, "Missing MCP session ID.");
          return;
        }
        const port = req.socket.localPort;
        await sessions.initialize(req, res, body, activity => createWorkspaceMcpServer(config, {
          authenticatedMaintenance,
          runtimeContext: () => ({ transport: "streamable-http", httpListening: httpServer.listening, port }),
        }, activity, compact));
        return;
      }
      sendJsonRpcError(res, 405, -32000, "Method not allowed.");
    } catch (error) {
      if (error instanceof RequestBodyTooLarge) {
        // Discard unread bytes without tearing down the socket while 413 is in flight.
        req.resume();
        sendJsonRpcError(res, 413, -32000, "Request body is too large.");
        return;
      }
      console.error("Error handling MCP HTTP request:", error);
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error.");
      }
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

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address ? address.port : options.port;
  const url = `http://${options.host}:${actualPort}/mcp`;
  options.log?.(`GPT Project Workspace MCP HTTP listening at ${url}`);
  if (!options.bearerToken) {
    options.log?.("WARNING: WORKSPACE_MCP_HTTP_TOKEN is not set. Use only behind Secure MCP Tunnel or trusted localhost.");
  }

  return {
    host: options.host,
    port: actualPort,
    url,
    sessionStats: () => sessions.snapshot(),
    sweepIdleSessions: () => sessions.sweep(),
    close: async () => {
      await sessions.close();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}

export function parseHttpPort(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed < 65536 ? parsed : fallback;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  if (Number(req.headers["content-length"]) > MAX_HTTP_BODY_BYTES) throw new RequestBodyTooLarge();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_HTTP_BODY_BYTES) throw new RequestBodyTooLarge();
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isAuthorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) {
    return true;
  }
  const authorization = getSingleHeader(req, "authorization");
  const candidate = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
  if (!candidate) {
    return false;
  }

  const expectedBytes = Buffer.from(token);
  const candidateBytes = Buffer.from(candidate);
  return expectedBytes.length === candidateBytes.length && timingSafeEqual(expectedBytes, candidateBytes);
}

function getSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
