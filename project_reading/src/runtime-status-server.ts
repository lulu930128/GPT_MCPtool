import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { performance } from "node:perf_hooks";
import { UPDATE_COMPONENT_IDS } from "./component-update-contract.js";
import { observeControlChannel, queryReadOnlyOwner } from "./cc-readonly.js";
import { createComponentUpdates } from "./component-update.js";
import { componentPorts } from "./component-recovery.js";
import { diagnostic } from "./diagnostic-server.js";
import { databaseInput, inspectPostgres, closeReaders, type PgSessions } from "./postgres-reader.js";
import { observeContainer, observeServices, servicePlan, windowsInput, windowsSnapshot } from "./runtime-observations.js";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import type { ReadOnlyQuery } from "./cc-readonly.js";
import { componentDiagnosticsInput, componentDiagnosticsOutput, runtimeStatusInput } from "./runtime-diagnostics-contract.js";
import { createComponentDiagnostics, createWorkspaceRuntimeStatus, workspaceRuntimeOutput, type WorkspaceRuntimeOptions } from "./runtime-status.js";

export function registerRuntimeStatusTools(server: McpServer, config: ServerConfig, options: WorkspaceRuntimeOptions = {}, query?: ReadOnlyQuery) {
  const definitions = [
    { name: "workspace_runtime_status", input: runtimeStatusInput, output: workspaceRuntimeOutput,
      description: "Read this Workspace boot identity, current permissions, service-owned HTTP listener context, MCP transport and local CC channel separately. No self HTTP probe or lifecycle action. Build is boot-loaded, not current source; listener/IPC observations do not prove ChatGPT E2E or independent ownership.",
      handler: createWorkspaceRuntimeStatus(config, options, query) },
    { name: "mcp_component_diagnostics", input: componentDiagnosticsInput, output: componentDiagnosticsOutput,
      description: "Read detailed diagnostics for exactly one of seven allowlisted MCPs from Control Center's existing in-memory snapshot. Source/time-labeled state, connectivity, ownership observations, provider workload/build, maintenance availability and freshness. Ready does not mean Idle. Missing/stale/old CC is UNVERIFIED, with no TCP fallback, provider calls, writes or restart. Ownership requires controller recheck; IPC trust is not independent attestation. Workspace and CC are excluded.",
      handler: createComponentDiagnostics(query) },
  ];
  for (const d of definitions) server.registerTool(d.name, {
    title: d.name, description: d.description, inputSchema: d.input,
    outputSchema: d.output,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async (input: unknown) => {
    let value: Record<string, unknown>;
    try { value = await d.handler(input); }
    catch (error) { value = { ok: false, code: error instanceof z.ZodError ? "INVALID_INPUT" : "OBSERVATION_FAILED" }; }
    return { isError: value.ok === false, structuredContent: value, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
  });
  const sessions: PgSessions = new Map();
  const previousClose = server.server.onclose;
  server.server.onclose = () => { closeReaders(sessions); previousClose?.(); };
  const sections = ["health","process","performance","dependencies","build","logs"] as const;
  server.registerTool("inspect_runtime", { description: "Sample target or operator mapping. Optional windows PID+startTime tree, service/task/event, distribution, Docker container and registered PostgreSQL database projection or cursor. No shell, command line, DSN or free SQL. Point samples except event windows.",
    inputSchema: z.object({ target: z.enum(UPDATE_COMPONENT_IDS).optional(), mapping:z.string().max(120).optional(),
      windows:windowsInput.optional(), container:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).optional(), database:databaseInput.optional(), profile: z.enum(["health","performance","full"]).default("health"),
      windowMinutes: z.number().positive().max(5256000).optional(), include: z.array(z.enum(sections)).optional() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false }
  }, async ({target:requested,profile,windowMinutes,include,windows,container,database,mapping}) => {
    const error = (code:string) => ({isError:true,content:[{type:"text" as const,text:code}]});
    let plan;
    try { plan = servicePlan(config,requested,mapping); } catch { return error("SERVICE_MAPPING_MISMATCH"); }
    const target = requested ?? plan.mapping?.target;
    const result: Record<string,unknown> = { target, profile, requestedWindowMinutes: windowMinutes ?? null, coverage: "point_sample" };
    const started = performance.now();
    const tasks:Promise<void>[] = [];
    if (database) tasks.push(inspectPostgres(config.readers ?? new Map(), database, sessions)
      .then(page => { result.database = page; }, e => { result.database = {status:"UNAVAILABLE",code:e.message}; }));
    const name = container ?? plan.mapping?.container;
    if (name) tasks.push(observeContainer(name).then(data => {result.container=data;}));
    if (windows || plan.mapping?.distribution) tasks.push(windowsSnapshot({distribution:plan.mapping?.distribution,...windows},windowMinutes)
      .then(data => { result.windows=data; }));
    if (!target && !tasks.length && !mapping) return error("TARGET_REQUIRED");
    const selected = new Set(include ?? (profile === "full" ? sections : profile === "performance" ?
      ["process","performance"] : ["health","process","dependencies","build"]));
    if (selected.has("health") || selected.has("dependencies") || mapping)
      tasks.push(observeServices(plan).then(data => { result.services = data; }));
    if (target) {
    const self = target === "project_reading";
    const component = target !== "project_reading" && target !== "mcp_control_center" ? target : undefined;
    const local = self ? await createWorkspaceRuntimeStatus(config,options,query)({}) : undefined;
    const owner = component ? await createComponentDiagnostics(query)({componentId:component}) : undefined;
    const port = component ? componentPorts[component] : self ? options.runtimeContext?.().port : undefined;
    const at = new Date().toISOString();
    const measure = (value: unknown, source: string, scope: string) => ({ value, source, observedAt: at, identity: target, scope,
      conclusion: value == null ? "NOT_INSTRUMENTED" : "OBSERVED" });
    const missing = (scope: string) => measure(null,"NONE",scope);
    const na = (scope:string) => ({...missing(scope),conclusion:"NOT_APPLICABLE"});
    const cc = target === "mcp_control_center" ? await observeControlChannel(query ?? queryReadOnlyOwner) : undefined;
    if (selected.has("health")) result.health = { owner: owner?.state ?? local?.coreHttp ?? cc ?? missing("status"),
      port: measure(port ?? null, component ? "component registry" : "runtime listener", "listener"),
      tcp: port ? measure(await diagnostic("check_tcp_port",{host:"127.0.0.1",port,timeoutMs:1200}),"check_tcp_port","loopback") : missing("tcp") };
    if (selected.has("dependencies")) result.dependencies = owner?.connectivity ?? local?.controlChannel ?? missing("dependencies");
    if (selected.has("build")) tasks.push((async () => { result.build = {
      source: local?.sourceBuild ?? owner?.sourceBuild ?? missing("source build identity"),
      installed: missing("installed release identity"),
      running: local?.identity ?? owner?.runtimeBuild ?? missing("running build"),
      release: await createComponentUpdates(query ?? queryReadOnlyOwner,false).mcp_component_update_status({componentId: target}) }; })());
    if (selected.has("process")) tasks.push((async () => {
      const listener = port ? await diagnostic("inspect_port_owner",{port,timeoutMs:2000}) : null;
      result.process = { owner: self ? measure(process.pid,"process.pid","handler process") : owner?.ownership ?? missing("pid"),
      listener: listener ? measure(listener,"inspect_port_owner","local port snapshot") : missing("listener") };
      const pids = new Set((listener?.listeners as {pid:number}[] | undefined)?.map(x => x.pid));
      const pid = self ? process.pid : pids.size === 1 ? [...pids][0] : undefined;
      if (pid && !windows && !plan.mapping?.distribution) result.windows = await windowsSnapshot({pid},windowMinutes,9200-(performance.now()-started));
    })());
    if (selected.has("performance")) {
      const usage = self ? process.memoryUsage() : undefined;
      const sample = port ? await diagnostic("http_health_check",{url:"http://127.0.0.1:"+port+"/health",projection:"health",timeoutMs:1800}) : null;
      result.performance = { cpuMicroseconds: self ? measure(process.cpuUsage(),"process.cpuUsage","process lifetime") : missing("cpu"),
        rssBytes: measure(usage?.rss ?? null,self ? "process.memoryUsage" : "NONE","resident memory"),
        heapUsedBytes: measure(usage?.heapUsed ?? null,self ? "process.memoryUsage" : "NONE","V8 heap"),
        eventLoop: self ? measure(performance.eventLoopUtilization(),"perf_hooks","process lifetime") : missing("event loop"),
        gc: missing("GC events"), http: sample ? measure(sample,"http_health_check","single GET /health on mapped port") : missing("http"),
        navigation: na("browser navigation"), react: na("React profiler"), mainThread: na("browser trace") };
    }
    if (selected.has("logs")) result.logs = missing("owner-published logs");
    }
    const done = await new Promise<boolean>(resolve => {
      const timer = setTimeout(()=>resolve(false),Math.max(0,9700-(performance.now()-started)));
      Promise.all(tasks).then(()=>resolve(true),()=>resolve(false)).finally(()=>clearTimeout(timer));
    });
    if (!done) result.incomplete = "DEADLINE_OR_OBSERVATION_FAILURE";
    const tree = (result.windows as any)?.tree;
    if (tree?.process && result.performance && !windows && target !== "project_reading") {
      const row = tree.process, metrics = result.performance as Record<string,unknown>;
      const observation = {source:"Win32_Process", observedAt:(result.windows as any).observedAt,
        identity:{pid:row.pid,startTime:row.startTime},scope:"listener candidate",conclusion:"OBSERVED"};
      if (row.rssBytes !== null) metrics.rssBytes = {...observation,value:row.rssBytes};
      if (row.user100ns !== null && row.kernel100ns !== null) metrics.cpuMicroseconds =
        {...observation,value:{user:row.user100ns/10,system:row.kernel100ns/10}};
    }
    const output = {...result};
    return { structuredContent: output, content:[{type:"text",text:JSON.stringify(output)}] };
  });
}
