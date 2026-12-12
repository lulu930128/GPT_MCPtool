import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import path from "node:path";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import { isBoundedIdentifier, scanCode } from "./code-intelligence.js";
import { summarizeCode } from "./engineering-code.js";
import { inspectHost } from "./host-inspection.js";
import { servicePlan, observeServices, observeContainer, windowsSnapshot } from "./runtime-observations.js";
import { readLogs, logInput } from "./log-observations.js";
import { inspectPostgres } from "./postgres-reader.js";
import { gitStatusSummary } from "./git-tools.js";
import { resolveResearchPath, resolveWorkspacePath, WorkspaceAccessError } from "./path-guard.js";
import { readProjectContext } from "./workspace.js";
import { COMPONENT_IDS } from "./component-recovery.js";
import { createComponentDiagnostics, createWorkspaceRuntimeStatus, type WorkspaceRuntimeOptions } from "./runtime-status.js";

const common = {
  root: z.string().min(1).max(32).optional(),
  detail: z.enum(["summary", "standard", "detailed"]).optional(),
  includeTests: z.boolean().optional(),
};
const analysis = {
  pageFiles:z.number().int().min(1).optional().describe("Files per parse page, capped by the operator. Focused default 150. Candidate boundary ends a page."),
  cursor: z.string().max(100).optional().describe("Repeat same scope/query with nextCursor for more files or resultCursor for more rows."),
  // JSON Schema pattern cannot carry the JS unicode flag. Validate at execution.
  symbol: z.string().trim().min(1).max(200).refine(isBoundedIdentifier, "Expected one identifier.")
    .optional().describe("One identifier, including Unicode letters. No expressions."),
  depth: z.number().int().min(1).max(5).optional().describe("Reverse import depth from declaration files."),
  focus: z.array(z.string().trim().min(1).max(100)).min(1).max(6).optional().describe("Literal source keywords, matched case-insensitively."),
};
const project = z.string().trim().min(1).max(1024).describe("Directory relative to the selected root.");
const orientation = z.object({ ...common, project, includeGit: z.boolean().optional() }).strict();
const code = z.object({ ...common, ...analysis, path: project.describe("Root-relative directory or source file.") }).strict();
const investigation = orientation.extend({ ...analysis, host:z.boolean().optional(), mapping:z.string().max(120).optional(),
  databaseFile:z.object({root:z.string().max(32).optional(),path:z.string().min(1).max(1024)}).strict().optional()
    .describe("Read database file metadata only, without opening a SQL connection or creating sidecars."),
  logs:logInput.optional(), target: z.enum(["project_reading", ...COMPONENT_IDS]).optional()
  .describe("Explicitly add a separate runtime observation. No inferred project binding.") });
type Input = z.infer<typeof investigation> | z.infer<typeof code>;
type Status = "COMPLETE" | "PARTIAL" | "UNVERIFIED" | "FAILED" | "STALE" | "DENIED" | "UNSUPPORTED";
type Observation = { data: unknown; reasons: string[]; status?: Status };
type Section = Observation & { name: string; observedAt:string; status: Status; durationMs: number };

async function observe(name: string, task: () => Promise<Observation>): Promise<Section> {
  const start = performance.now();
  let result: Observation;
  try {
    result = await task();
    if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
      result = { status: "PARTIAL", data: null, reasons: ["output_budget_narrow_scope"] };
    }
  } catch (error) {
    // Avoid forwarding raw filesystem, Git or IPC errors to a different surface.
    if (error instanceof WorkspaceAccessError && ["SOURCE_CHANGED_OR_INVALID_CURSOR","LOG_ROTATED_OR_CHANGED"].includes(error.message))
      return { name, observedAt:new Date().toISOString(), status: "STALE", data: null, reasons: [error.message], durationMs: Math.round(performance.now()-start) };
    const denied = error instanceof WorkspaceAccessError && /denied|outside|escapes/i.test(error.message);
    result = { status: denied ? "DENIED" : "FAILED", data: null, reasons: [denied ? "scope_denied" : "observation_failed"] };
  }
  return { ...result, name, observedAt:new Date().toISOString(), status: result.status ?? (result.reasons.length ? "PARTIAL" : "COMPLETE"),
    durationMs: Math.round(performance.now() - start) };
}

async function context(config: ServerConfig, root: string, project: string) {
  const value = await readProjectContext(config, { root, project }, true);
  const reasons = new Set<string>();
  const files = value.files.map(file => {
    if ("error" in file) {
      reasons.add("entry_read_failed");
      return { path: file.path, available: false };
    }
    if (file.truncated) reasons.add("entry_window");
    const headings = ("text" in file ? file.text : undefined)?.split(/\r?\n/).flatMap((line, index) =>
      /^#{1,3}\s/.test(line) ? [{ line: index + 1, title: line.slice(0, 160) }] : []) ?? [];
    if (headings.length > 12) reasons.add("heading_limit");
    if (file.path.endsWith("/package.json") || file.path === "package.json") {
      if (!file.truncated && "text" in file && file.text !== undefined) {
        try { JSON.parse(file.text); } catch { reasons.add("invalid_package_json"); }
      }
    }
    return { path: file.path, available: true, bytes: file.bytes, headings: headings.slice(0, 12),
      truncated: file.truncated, nextStartLine: file.nextStartLine };
  });
  if (!files.length) reasons.add("no_known_entry_files");
  const names = value.packageScripts && typeof value.packageScripts === "object" && !Array.isArray(value.packageScripts)
    ? Object.keys(value.packageScripts) : [];
  if (names.length > 60) reasons.add("script_limit");
  return { reasons: [...reasons], data: { files, scriptNames: names.slice(0, 60) } };
}

async function changes(config: ServerConfig, root: string, project: string, limit: number) {
  const git = await gitStatusSummary(config, { root, project });
  if (!git.isGitRepo) return { status: "UNSUPPORTED" as const, data: null, reasons: ["not_a_repository"] };
  const reasons = [];
  if (git.partial) reasons.push("omitted_changes");
  if (git.changes.length > limit) reasons.push("result_limit");
  return { reasons, data: { branch: git.branch, head: git.head, dirty: git.dirty, visibleChanges: git.changes.length,
    changes: git.changes.slice(0, limit).map(change => ({ ...change, path: path.posix.join(project, change.path),
      oldPath: change.oldPath ? path.posix.join(project, change.oldPath) : undefined })) } };
}

async function runtime(config: ServerConfig, options: WorkspaceRuntimeOptions, target: string): Promise<Observation> {
  if (target === "project_reading") {
    const self = await createWorkspaceRuntimeStatus(config, options)({});
    return { reasons: [], data: { target, scope: "boot_identity", identity: self.identity, coreHttp: self.coreHttp } };
  }
  const snapshot = await createComponentDiagnostics()({ componentId: target });
  const state = snapshot.freshness.state;
  return { status: state === "FRESH" ? "COMPLETE" : state, reasons: state === "FRESH" ? [] : [state],
    data: { target, scope: "cc_snapshot", state: snapshot.state, freshness: snapshot.freshness, build: snapshot.runtimeBuild, connectivity:snapshot.connectivity, ownership:snapshot.ownership, maintenance:snapshot.maintenance } };
}

async function run(config: ServerConfig, options: WorkspaceRuntimeOptions, input: Input) {
  const start = performance.now();
  const scoped = await resolveWorkspacePath(config, "project" in input ? input.project : input.path,
    "project" in input ? "directory" : undefined, input.root);
  const { rootId: root, relative: scope } = scoped;
  const limit = Math.min(config.maxCodeResults, { summary: 8, standard: 25, detailed: 80 }[input.detail ?? "standard"]);
  const related = new Map<string, Set<string>>();
  const remember = (file: string, role: string) => {
    const roles = related.get(file) ?? new Set<string>();
    roles.add(role);
    related.set(file, roles);
  };
  const tasks:Promise<Section>[] = [];
  const codeTask = () => observe("code", async () => {
    const scan = await scanCode(config, { root, path: scope, pageFiles: input.pageFiles, symbol: input.symbol, focus: input.focus, cursor: input.cursor, includeTests: input.includeTests }, true);
    const report = summarizeCode(scan, { cursor:input.cursor, symbol: input.symbol, focus: input.focus, depth: input.depth ?? 2,
      includeTests: input.includeTests ?? true, limit });
    for (const hit of report.data.definitions ?? []) remember(hit.path, "definition");
    for (const hit of report.data.impact ?? []) remember(hit.path, hit.test ? "affected_test" : "dependent");
    for (const hit of report.data.references ?? []) remember(hit.path, "reference");
    for (const hit of report.data.hits ?? []) remember(hit.path, "keyword");
    return report;
  });
  if ("project" in input) {
    tasks.push(observe("context", () => context(config, root, scope)));
    if (input.includeGit !== false) tasks.push(observe("git", async () => {
      const report = await changes(config, root, scope, limit);
      for (const file of report.data?.changes ?? []) remember(file.path, "changed");
      return report;
    }));
    const plan = servicePlan(config,input.target,input.mapping,{root,project:scope});
    const target = plan.component;
    if (target) tasks.push(observe("runtime", () => runtime(config, options, target)));
    if (plan.services.length) tasks.push(observe("dependencies",async () => {
      const samples = await observeServices(plan);
      return { data:{mapping:plan.mapping?.id ?? null, maintenance:plan.mapping?.maintenance ?? null, samples},
        reasons:samples.filter(s=>s.assessment !== "HEALTHY").map(s => s.role+"_"+s.assessment) };
    }));
    if (input.host ?? (!!input.mapping || !!plan.services.length)) tasks.push(observe("host",async () => {
      const data = await inspectHost({sections:["health"],sampleMs:300});
      return { data, reasons:data.status === "OK" ? [] : [data.status] };
    }));
    if (input.logs) tasks.push(observe("logs",async () => {
      const data = await readLogs(config,root,input.logs!);
      return { data, reasons:[...(data.nextCursor ? ["more_logs"] : []), ...(data.oversized ? ["oversize_line"] : []),
        ...(data.unknownTime ? ["unknown_time"] : [])] };
    }));
    if (input.databaseFile) tasks.push(observe("storage",async () => {
      const args=input.databaseFile!;
      const source=await resolveResearchPath(config,args.path,"file",args.root ?? root);
      const metadata = (file:typeof source) => ({root:file.rootId,path:file.relative,bytes:file.stat.size,modified:file.stat.mtime.toISOString()});
      const wal = await resolveResearchPath(config,source.relative+"-wal","file",source.rootId).catch(()=>null);
      return {data:{file:metadata(source),wal:wal ? metadata(wal) : null,scope:"metadata_only",sql:"UNVERIFIED"},reasons:wal ? [] : ["WAL_NOT_OBSERVED"]};
    }));
    const binding = plan.mapping;
    if (binding?.container) tasks.push(observe("container",async () => {
      const data=await observeContainer(binding.container!);
      return {data,reasons:data.status === "OBSERVED" ? [] : ["container_unavailable"]};
    }));
    if (binding?.distribution) tasks.push(observe("wsl",async () => {
      const data=await windowsSnapshot({distribution:binding.distribution});
      return {data,reasons:data.reasons ?? ["unavailable"]};
    }));
    if (binding?.reader || plan.services.length) tasks.push(observe("database",async () => {
      if (!binding?.reader) return {status:"UNVERIFIED",data:null,reasons:["NO_MAPPED_READER"]};
      const data=await inspectPostgres(config.readers ?? new Map(),{connection:binding.reader,operation:"overview"},new Map());
      return {data,reasons:[]};
    }));
  }
  tasks.unshift(codeTask());
  const sections = await Promise.all(tasks);
  const gaps = sections.filter(s => s.status !== "COMPLETE").map(s => s.name);
  const status = sections.length === 1 ? sections[0].status : !gaps.length ? "COMPLETE" :
    sections.every(s => s.status === "FAILED") ? "FAILED" : "PARTIAL";
  // Rank overlaps first. Only correlate returned evidence, never infer a clean
  // file from absence in a partial Git result.
  const ranked = [...related].map(([path, roles]) => ({ path, roles: [...roles].sort() }))
    .sort((a, b) => b.roles.length - a.roles.length || a.path.localeCompare(b.path));
  const signals: {priority:string; classification:string; evidence:string; observedAt:string}[] = [];
  for (const section of sections) {
    const add = (priority:string,classification:string,ref:string) => signals.push({priority,classification,
      evidence:section.name+".data."+ref,observedAt:section.observedAt});
    if (section.name === "dependencies") (section.data as {samples:{assessment:string}[]})?.samples.forEach((s,i) =>
      add(s.assessment === "UNAVAILABLE_CAUSE_UNKNOWN" ? "P1" : "INFO",s.assessment,"samples["+i+"]"));
    if (section.name === "host") (section.data as {health?:{state:string;metric:string}[]})?.health?.forEach((s,i) => {
      if (s.state === "HIGH") add("P2","HIGH_"+s.metric,"health["+i+"]");
    });
    if (section.name === "logs" && (section.data as {counts:Record<string,number>})?.counts.ERROR) add("P2","ERROR_LOG_OBSERVED","counts.ERROR");
  }
  signals.sort((a,b) => ["P1","P2","INFO"].indexOf(a.priority)-["P1","P2","INFO"].indexOf(b.priority));
  const summary = { signals, unknown:sections.filter(s=>s.reasons.length).map(s=>({section:s.name,reasons:s.reasons})), basis: "returned evidence", relatedFiles: ranked.slice(0, limit), omitted: Math.max(0, ranked.length - limit) };
  return { contract: "workspace-engineering-v1", status, root, scope, pathBase: "root", summary,
    observedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - start), gaps, sections,
    limitations: ["Independent observations, not an atomic snapshot.", "Lexical TS/JS/Python evidence only. Imports are not a call graph."] };
}

export function registerEngineeringTools(server: McpServer, config: ServerConfig, options: WorkspaceRuntimeOptions) {
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  async function handle(input: Input) {
    try {
      const result = await run(config, options, input);
      const encoded = JSON.stringify(result);
      return { structuredContent: result, content: [{ type: "text" as const,
        text: encoded.length < 65536 ? encoded : "See structuredContent for evidence and coverage." }] };
    } catch (error) {
      const message = error instanceof WorkspaceAccessError ? error.message : "Invalid or unavailable scope.";
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  }
  server.registerTool("inspect_project", { annotations, inputSchema: orientation,
    description: "Start here for a project overview: documentation, script names, code map, tests, dependency counts and optional Git status. Paths are root-relative. Check gaps." },
  args => handle(args));
  server.registerTool("analyze_code", { annotations, inputSchema: code,
    description: "Locate definitions and focus candidates first, then inspect lexical reverse imports and coverage. Resume files via nextCursor or rows via resultCursor." },
  args => handle(args));
  server.registerTool("investigate", { annotations:{...annotations,openWorldHint:true}, inputSchema: investigation,
    description: "Combine first-party code, project, Git and explicit runtime observations. Optional operator mapping, host and rotated logs. Check signals, evidence and cursors. No maintenance." },
  args => handle(args));
}
