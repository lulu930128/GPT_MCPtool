#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { startHttpDiagnostics } from "./http-diagnostics.js";
import { parseHttpPort, startWorkspaceHttpServer } from "./http-server.js";
import { segmentedTransfers } from "./segmented-transfer.js";

const config = await loadConfig();
// Transfer handlers await this store's shared initialization. Ordinary reads can serve during recovery.
const store = segmentedTransfers();
const recovery = store.initialize().catch(() => console.error("Segmented transfer staging unavailable; existing workspace tools remain available."));
const port = parseHttpPort(process.env.WORKSPACE_MCP_HTTP_PORT, 18787);
const handle = await startWorkspaceHttpServer(config, {
  host: process.env.WORKSPACE_MCP_HTTP_HOST?.trim() || "127.0.0.1",
  port,
  bearerToken: process.env.WORKSPACE_MCP_HTTP_TOKEN?.trim() || undefined,
  log: (message) => console.error(message),
});

// Ephemeral test listeners must not append to the managed runtime history.
if (port !== 0) startHttpDiagnostics(config.runtimeIdentity.buildId, handle.sessionStats);

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

async function shutdown(): Promise<void> {
  console.error("Shutting down MCP HTTP server...");
  await handle.close();
  await recovery;
  await store.close();
  process.exit(0);
}
