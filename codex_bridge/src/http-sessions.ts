import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { waitForClose } from "./close-resources.js";
import type { BridgeRuntime } from "./runtime.js";
import { createCodexBridgeMcpServer } from "./server.js";

// A visible workspace polls at least every 20 s. Allow 30 min of complete
// inactivity for a suspended client. Open streams and executing tools never age out.
const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

interface Session {
  transport: StreamableHTTPServerTransport;
  createdAt: number;
  lastActivity: number;
  requests: number;
  streams: number;
  tools: number;
}

export class HttpSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly closing = new Set<Promise<void>>();
  private readonly timer: NodeJS.Timeout;
  private nextSweep = 0;
  private stopped = false;
  private readonly counts = {
    created: 0, closed: 0, expired: 0, terminated: 0, shutdown: 0, peak: 0,
    initializing: 0, initFailed: 0, cleanupFailed: 0, unknown: 0, reused: 0,
  };

  constructor(private readonly runtime: BridgeRuntime, private readonly now = () => performance.now()) {
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  snapshot() {
    let inFlight = 0, streams = 0, tools = 0, oldestMs = 0, maxIdleMs = 0, idleOverMinute = 0, idleOverTenMinutes = 0;
    const now = this.now();
    for (const session of this.sessions.values()) {
      inFlight += session.requests;
      streams += session.streams;
      tools += session.tools;
      oldestMs = Math.max(oldestMs, now - session.createdAt);
      if (session.requests || session.streams || session.tools) continue;
      const idle = now - session.lastActivity;
      maxIdleMs = Math.max(maxIdleMs, idle);
      if (idle >= 60_000) idleOverMinute++;
      if (idle >= 600_000) idleOverTenMinutes++;
    }
    return { ...this.counts, size: this.sessions.size, closing: this.closing.size, inFlight, streams, tools,
      idleMs: IDLE_MS, oldestMs, maxIdleMs, idleOverMinute, idleOverTenMinutes };
  }

  private remove(session: Session, reason: "expired" | "terminated" | "shutdown") {
    const id = session.transport.sessionId;
    if (!id || this.sessions.get(id) !== session) return;
    this.sessions.delete(id);
    this.counts.closed++;
    this.counts[reason]++;
    this.runtime.diagnostics?.observe("http_session", "closed", {session: digest(id)});
  }

  private dispose(session: Session) {
    const pending = waitForClose(session.transport.close(), 3000, "HTTP_TRANSPORT_CLOSE_UNKNOWN")
      .catch(error => {
        this.counts.cleanupFailed++;
        this.runtime.diagnostics?.observe("http_session", "failed", {}, true, error);
        throw error;
      })
      .finally(() => this.closing.delete(pending));
    this.closing.add(pending);
    return pending;
  }

  private sweep() {
    const now = this.now();
    if (this.stopped || now < this.nextSweep) return;
    this.nextSweep = now + SWEEP_MS;
    for (const session of this.sessions.values()) {
      if (session.requests || session.streams || session.tools || now - session.lastActivity < IDLE_MS) continue;
      // Retire synchronously before awaiting SDK cleanup. A concurrent lookup
      // can only acquire a live transport. dispose records asynchronous failures.
      this.remove(session, "expired");
      void this.dispose(session).catch(() => undefined);
    }
  }

  async initialize(req: IncomingMessage, res: ServerResponse, body: unknown) {
    this.sweep();
    if (this.stopped || res.destroyed) return;
    const now = this.now();
    const session: Session = {
      createdAt: now, lastActivity: now, requests: 0, streams: 0, tools: 0,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: id => {
          if (this.stopped) throw new Error("HTTP_CLOSING");
          this.sessions.set(id, session);
          this.counts.created++;
          this.counts.peak = Math.max(this.counts.peak, this.sessions.size);
          this.runtime.diagnostics?.observe("http_session", "connected", {session: digest(id)});
        },
        onsessionclosed: () => this.remove(session, "terminated"),
      }),
    };
    session.transport.onclose = () => this.remove(session, "terminated");
    this.counts.initializing++;
    let initialized = false;
    try {
      const server = createCodexBridgeMcpServer(this.runtime, delta => {
        session.tools += delta;
        session.lastActivity = this.now();
      });
      await server.connect(session.transport);
      if (this.stopped) throw new Error("HTTP_CLOSING");
      await this.serve(session, req, res, body);
      initialized = Boolean(session.transport.sessionId) && res.statusCode < 400;
    } finally {
      this.counts.initializing--;
      if (!initialized) {
        this.counts.initFailed++;
        if (!this.stopped || !session.transport.sessionId) {
          this.remove(session, "terminated");
          await this.dispose(session);
        }
      }
    }
  }

  async resume(id: string, req: IncomingMessage, res: ServerResponse, readBody?: () => Promise<unknown>) {
    this.sweep();
    const session = this.sessions.get(id);
    if (!session) {
      this.counts.unknown++;
      return false;
    }
    this.counts.reused++;
    await this.serve(session, req, res, undefined, readBody);
    return true;
  }

  private async serve(session: Session, req: IncomingMessage, res: ServerResponse, body?: unknown,
    readBody?: () => Promise<unknown>) {
    const counter = req.method === "GET" ? "streams" : "requests";
    session[counter]++;
    // The SDK may return before the HTTP stream ends, or the peer may
    // disconnect while a tool continues. Keep the response pinned separately.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      session[counter]--;
      session.lastActivity = this.now();
    };
    res.once("close", release);
    try {
      if (readBody) body = await readBody();
      if (res.destroyed) return;
      if (readBody && this.sessions.get(session.transport.sessionId!) !== session) {
        res.writeHead(404).end();
        return;
      }
      await session.transport.handleRequest(req, res, body);
    } finally {
      if (res.destroyed) release();
    }
  }

  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    const pending = [...this.closing];
    for (const session of this.sessions.values()) {
      this.remove(session, "shutdown");
      pending.push(this.dispose(session));
    }
    const results = await Promise.allSettled(pending);
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "HTTP_SESSION_CLOSE_FAILED");
  }
}

function digest(id: string) {
  return createHash("sha256").update(id).digest("hex").slice(0, 16);
}
