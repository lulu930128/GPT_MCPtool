import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ServerConfig } from "./config.js";
import { sourceMembership } from "./git-tools.js";
import { getDenialReason, resolveWorkspacePath, resolveWorkspaceRoot, toWorkspaceRelative,
  WorkspaceAccessError, type ResolvedWorkspacePath } from "./path-guard.js";
import { runBoundedProcess } from "./process-runner.js";

export const testPath = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:\.test|\.spec|_test)\.|(?:^|\/)test_/i;
export type Query = { pageFiles?: number; symbol?: string; focus?: string[]; includeTests?: boolean; cursor?: string };
export type Alias = { dir: string; key: string; targets: string[] };
type Entry = { name: string; size: number; stamp: string; group: string };
type Ranking = { imports: Map<string,Set<string>>; ranks: Map<string, number>; complete: boolean; bytes: number };
const rankings = new Map<string, Ranking>();

// rg receives only explicit files admitted by the walker. Never give it an unfiltered
// directory, or interpret a caller string as a regex, option or pathspec.
async function rank(config: ServerConfig, cwd: string, entries: Entry[], q: Query, deadline: number): Promise<Ranking> {
  const imports = new Map<string,Set<string>>();
  let edges = 0;
  const ranks = new Map<string, number>();
  const terms = [q.symbol, ...q.focus ?? []].filter((x): x is string => !!x);
  if (!terms.length) return { ranks, imports, complete: true, bytes: 0 };
  const command = config.searchRuntime.command;
  if (!command || config.searchRuntime.active !== "ripgrep") return { ranks, imports, complete: false, bytes: 0 };
  const escape = (s: string) => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const patterns = terms.map(escape);
  if (q.symbol) patterns.unshift("^\\s*(?:export\\s+|default\\s+|async\\s+|declare\\s+)*(?:def|class|function|const|let|var|interface|type|enum|namespace)\\s+" + escape(q.symbol) + "(?:\\b|$)");
  if (q.symbol) patterns.push("^\\s*(?:from\\s+[.\\w]+\\s+import\\b|import\\s+[.\\w]+\\b|(?:import|export)\\s+[^;\\n]{0,300}?from\\s*['\"][^'\"]+['\"]|import\\s*['\"][^'\"]+['\"])");
  const batches: Entry[][] = [];
  let length = 0;
  for (const entry of entries) {
    if (!batches.length || length + entry.name.length > 24000) { batches.push([]); length = 0; }
    length += entry.name.length + 4;
    batches.at(-1)!.push(entry);
  }
  let complete = true, bytes = 0, index = 0;
  async function worker() {
    while (index < batches.length) {
      const batch = batches[index++];
      const remaining = deadline - Date.now();
      if (remaining < 1) { complete = false; return; }
      const result = await runBoundedProcess(command!, ["--no-config", "--threads", "2", "--with-filename",
        "--no-heading", "--color=never", "--no-line-number", "--only-matching", "--ignore-case",
        "--max-filesize", String(config.maxCodeFileBytes), "-e", patterns.join("|"), "--", ...batch.map(e => e.name)], {
        cwd, timeoutMs: remaining, maxStdoutBytes: 262144, maxStderrBytes: 4096, streamLines: true,
        onStdoutLine(line) {
          const split = line.indexOf(":");
          if (split < 1) return;
          const name = line.slice(0, split).replaceAll("\\","/");
          const value = line.slice(split + 1);
          const dependency = value.match(/^\s*(?:from|import)\s+([.\w]+)(?:\s+import)?$/)?.[1] ??
            value.match(/^\s*(?:import|export).*?["']([^"']+)["']/)?.[1];
          if (dependency) {
            if (++edges > 100000) { complete=false; return "stop"; }
            const targets = imports.get(name) ?? new Set<string>();
            targets.add(dependency);
            imports.set(name,targets);
            if (!value.includes(q.symbol!) && !q.focus?.some(term => value.toLowerCase().includes(term.toLowerCase()))) return;
          }
          const score = q.symbol && value === q.symbol ? 1 :
            q.symbol && value.endsWith(q.symbol) && /\s/.test(value) ? 0 : 2;
          ranks.set(name, Math.min(score, ranks.get(name) ?? 3));
        },
      }).catch(() => undefined);
      bytes += batch.reduce((n, e) => n + e.size, 0);
      if (!result || result.terminationReason || ![0,1].includes(result.code ?? -1)) complete = false;
    }
  }
  await Promise.all([worker(), worker()]);
  return { ranks, imports, complete, bytes };
}

function category(name: string) {
  if (/^\.?venv(?:[-_.].*)?$|^virtualenv$/i.test(name)) return "virtualenv";
  if (/^(site-packages|dist-packages|node_modules|third[-_]party)$/i.test(name)) return "thirdParty";
  if (/^vendors?$/i.test(name)) return "vendor";
  if (/^(generated|__generated__|dist|build|out|coverage|\.next)$/i.test(name) || /\.(generated|min)\.[jt]sx?$/i.test(name)) return "generated";
  if (/^(?:\..*cache|__pycache__|cache|\.tmp)$/i.test(name)) return "cache";
  if (name.toLowerCase() === ".local") return "local";
}

export async function sourceIndex(config: ServerConfig, scope: ResolvedWorkspacePath, q: Query, deadline: number) {
  const base = scope.absolute, root = resolveWorkspaceRoot(config, scope.rootId);
  const entries: Entry[] = [], documents: string[] = [], aliases: Alias[] = [];
  const excluded: Record<string, number> = {};
  const omit = (key: string) => { excluded[key] = (excluded[key] ?? 0) + 1; };
  const groups = { tracked: 0, untracked: 0, ignored: 0, unknown: 0 };
  let visited = 0, incomplete = false;
  const gitTask = sourceMembership({ ...config, gitTimeoutMs: Math.min(config.gitTimeoutMs, config.codeTimeoutMs) }, scope).catch(() => undefined);
  const git = await gitTask;
  let explicitDependency = scope.relative.split("/").some(category);
  const prefixes = new Set<string>();
  if (git) for (const name of [...git.tracked, ...git.other]) {
    for (let i = name.indexOf("/"); i > 0; i = name.indexOf("/", i+1)) prefixes.add(name.slice(0,i));
  }
  async function visit(dir: string) {
    const children = await fs.readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (!children) { omit("unreadable"); incomplete = true; return; }
    if (children.some(e => e.name.toLowerCase() === "pyvenv.cfg")) {
      if (dir !== base) { omit("virtualenv"); return; }
      explicitDependency = true;
    }
    for (const e of children) {
      if (Date.now() >= deadline || ++visited > config.maxSearchVisitedEntries) { incomplete = true; return; }
      const file = path.join(dir, e.name), name = toWorkspaceRelative(base, file);
      const group = category(e.name);
      if (e.isSymbolicLink() || getDenialReason(config, root, file)) { omit(group ?? "policyOrLink"); continue; }
      if (group && (e.isDirectory() || /\.[jt]sx?$/i.test(e.name))) { omit(group); continue; }
      if (e.isDirectory()) {
        if (git && !explicitDependency && !prefixes.has(name)) { omit("outsideGitInventory"); continue; }
        const child = await resolveWorkspacePath(config, toWorkspaceRelative(root.path, file), "directory", scope.rootId).catch(() => undefined);
        if (!child || child.absolute !== file) { omit("unavailable"); incomplete = true; continue; }
        await visit(file);
        continue;
      }
      if (!e.isFile()) continue;
      if (/^(?:AGENTS|README|Plan|Progress|Prompt|ProductVision|Roadmap)\.md$/i.test(e.name)) documents.push(toWorkspaceRelative(root.path, file));
      const tsconfig = e.name === "tsconfig.json";
      if (!tsconfig && !/\.(tsx?|jsx?|mjs|cjs|py)$/i.test(e.name)) continue;
      if (q.includeTests === false && testPath.test(name)) { omit("tests"); continue; }
      const st = await fs.lstat(file, { bigint: true }).catch(() => undefined);
      if (!st?.isFile()) { omit("changed"); incomplete = true; continue; }
      if (st.size > config.maxCodeFileBytes) { omit("oversize"); incomplete = true; continue; }
      if (tsconfig) {
        try {
          const checked = await resolveWorkspacePath(config, toWorkspaceRelative(root.path, file), "file", scope.rootId);
          const opts = JSON.parse(await fs.readFile(checked.absolute, "utf8")).compilerOptions;
          const prefix = path.posix.dirname(name);
          for (const [key, targets] of Object.entries(opts?.paths ?? {})) {
            if (Array.isArray(targets) && targets.every(t => typeof t === "string"))
              aliases.push({ dir: prefix, key, targets: targets.map(t => path.posix.join(prefix, opts.baseUrl ?? ".", t)) });
          }
        } catch { omit("unknownTsConfig"); }
        continue;
      }
      entries.push({ name, size: Number(st.size), stamp: [st.ino, st.ctimeNs, st.mtimeNs].join("/"), group: "" });
    }
  }
  await visit(base);

  const sources = entries.filter(e => {
    const group = !git ? "unknown" : git.tracked.has(e.name) ? "tracked" : git.other.has(e.name) ? "untracked" : "ignored";
    groups[group]++;
    e.group = group;
    return group !== "ignored" || explicitDependency;
  });
  const key = createHash("sha256").update(JSON.stringify([scope.rootId, base, git?.branch, git?.head, q.symbol, q.focus,
    q.includeTests ?? true, q.pageFiles, config.searchRuntime.active, config.maxCodeFileBytes, config.maxCodeFiles, config.maxCodeTotalBytes, sources, aliases, documents, excluded])).digest("hex");
  const [token, start = "0", resultOffset = "0"] = q.cursor?.split(":") ?? [];
  if (q.cursor && (token !== key || !/^[a-f0-9]{64}:\d{1,9}:\d{1,9}$/.test(q.cursor) || +start >= sources.length))
    throw new WorkspaceAccessError("SOURCE_CHANGED_OR_INVALID_CURSOR");
  const cached = rankings.get(key);
  const ranking = cached ?? await rank(config, base, sources, q, deadline - 350);
  if (!ranking.complete) { ranking.ranks.clear(); ranking.imports.clear(); } // deterministic walk even without rg
  if (q.cursor && !ranking.complete && config.searchRuntime.active === "ripgrep")
    throw new WorkspaceAccessError("SOURCE_CHANGED_OR_INVALID_CURSOR");
  if (!cached && ranking.complete && !incomplete) {
    if (rankings.size >= 4) rankings.delete(rankings.keys().next().value!);
    rankings.set(key, ranking);
  }
  const priority = (e: Entry) => (ranking.ranks.get(e.name) ?? 3) * 10 +
    (testPath.test(e.name) ? 2 : /(^|\/)(app|src|lib|backend|frontend|packages|apps)\//i.test(e.name) ? 0 : 1);
  sources.sort((a,b) => priority(a) - priority(b) || (a.name < b.name ? -1 : 1));
  return { sources, documents, aliases, indexedImports:ranking.imports, visited, key, start: +start, resultOffset: +resultOffset,
    coverage: { excluded, groups, candidates: sources.length, matches: ranking.ranks.size, indexedImporters:ranking.imports.size, rankingReused: !!cached,
      candidateInputBytes: cached ? 0 : ranking.bytes, rankingComplete: ranking.complete, inventoryIncomplete: incomplete,
      git: git ? "observed" : "unknown" } };
}
