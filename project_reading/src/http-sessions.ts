import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

interface Session {
  endpoint: string;
  transport: StreamableHTTPServerTransport;
  lastActivity: number;
  requests: number;
  streams: number;
  handlers: number;
}

export class HttpSessions {
  private readonly active = new Map<string, Session>();
  private readonly closing = new Set<Promise<void>>();
  private readonly timer: NodeJS.Timeout;
  private stopped = false;
  private readonly counts = {
    created: 0, peak: 0, expired: 0, terminated: 0, shutdown: 0, unknown: 0,
    initializing: 0, initFailed: 0, cleanupFailed: 0,
    discoveryProbes: 0, toolListRequests: 0, toolListHttp200: 0,
  };

  constructor(private readonly now = () => performance.now()) {
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  recordDiscoveryProbe() {
    this.counts.discoveryProbes++;
  }

  snapshot() {
    let requests = 0, streams = 0, handlers = 0, maxIdleMs = 0;
    const now = this.now();
    for (const session of this.active.values()) {
      requests += session.requests;
      streams += session.streams;
      handlers += session.handlers;
      maxIdleMs = Math.max(maxIdleMs, this.idle(session, now));
    }
    return { ...this.counts, size: this.active.size, closing: this.closing.size,
      requests, streams, handlers, idleMs: IDLE_MS, maxIdleMs: Math.floor(maxIdleMs) };
  }

  private idle(session: Session, now: number) {
    return session.requests || session.streams || session.handlers ? 0 : now - session.lastActivity;
  }

  private remove(session: Session, reason: "expired" | "terminated" | "shutdown") {
    const id = session.transport.sessionId;
    if (!id || this.active.get(id) !== session) return;
    this.active.delete(id);
    this.counts[reason]++;
  }

  private dispose(session: Session) {
    const pending = session.transport.close()
      .catch(() => { this.counts.cleanupFailed++; })
      .finally(() => this.closing.delete(pending));
    this.closing.add(pending);
    return pending;
  }

  private expire(session: Session, now: number) {
    if (this.idle(session, now) < IDLE_MS) return false;
    // Retire before awaiting SDK cleanup so late clients cannot revive an expired ID.
    this.remove(session, "expired");
    void this.dispose(session);
    return true;
  }

  sweep() {
    const now = this.now();
    for (const session of this.active.values()) this.expire(session, now);
  }

  async initialize(req: IncomingMessage, res: ServerResponse, body: unknown,
    createServer: (activity: (delta: 1 | -1) => void) => McpServer) {
    if (this.stopped || res.destroyed) return;
    const session: Session = {
      endpoint: new URL(req.url!, "http://localhost").pathname,
      lastActivity: this.now(), requests: 0, streams: 0, handlers: 0,
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: id => {
          if (this.stopped) throw new Error("HTTP_CLOSING");
          this.active.set(id, session);
          this.counts.created++;
          this.counts.peak = Math.max(this.counts.peak, this.active.size);
        },
        onsessionclosed: () => this.remove(session, "terminated"),
      }),
    };
    session.transport.onclose = () => this.remove(session, "terminated");
    this.counts.initializing++;
    let initialized = false;
    try {
      const server = createServer(delta => {
        session.handlers += delta;
        session.lastActivity = this.now();
      });
      await server.connect(session.transport);
      if (this.stopped || res.destroyed) return;
      await this.serve(session, req, res, () => Promise.resolve(body));
      initialized = !!session.transport.sessionId && res.statusCode < 400;
    } finally {
      this.counts.initializing--;
      if (!initialized) {
        this.counts.initFailed++;
        this.remove(session, "terminated");
        if (!this.stopped || !session.transport.sessionId) await this.dispose(session);
      }
    }
  }

  async resume(id: string, req: IncomingMessage, res: ServerResponse, readBody?: () => Promise<unknown>) {
    const session = this.active.get(id);
    if (!session || session.endpoint !== new URL(req.url!, "http://localhost").pathname || this.expire(session, this.now())) {
      this.counts.unknown++;
      return false;
    }
    return this.serve(session, req, res, readBody, id);
  }

  private async serve(session: Session, req: IncomingMessage, res: ServerResponse,
    readBody?: () => Promise<unknown>, id?: string) {
    // Pin during upload and until response close, including long-lived GET streams.
    const key = req.method === "GET" ? "streams" : "requests";
    session[key]++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      session[key]--;
      session.lastActivity = this.now();
    };
    res.once("close", release);
    try {
      const body = await readBody?.();
      if (res.destroyed) return true;
      if (id && this.active.get(id) !== session) return false;
      if (id && (body as { method?: unknown } | null)?.method === "tools/list") {
        this.counts.toolListRequests++;
        res.once("finish", () => {
          if (res.statusCode === 200) this.counts.toolListHttp200++;
        });
      }
      await session.transport.handleRequest(req, res, body);
      return true;
    } finally {
      if (res.destroyed) release();
    }
  }

  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const session of this.active.values()) {
      this.remove(session, "shutdown");
      void this.dispose(session);
    }
    await Promise.all(this.closing);
  }
}
