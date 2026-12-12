import { createHash } from "node:crypto";
import path from "node:path";
import { classifyImport, resolveImport, type CodeScan } from "./code-intelligence.js";
import { WorkspaceAccessError } from "./path-guard.js";
import { testPath as testFile } from "./source-index.js";
import { truncateUtf8 } from "./text-reader.js";

export interface AnalysisOptions {
  symbol?: string;
  cursor?: string;
  focus?: string[];
  depth: number;
  limit: number;
  includeTests: boolean;
}

// Keep report limits separate from scan limits. Traverse the entire bounded
// graph even when only a handful of edges are shown to the caller.
export function summarizeCode(scan: CodeScan, options: AnalysisOptions) {
  const { limit, symbol, depth, includeTests } = options;
  const focus = options.focus?.map(term => term.toLowerCase()) ?? [];
  const matches = symbol ? new RegExp("(?<![\\p{L}\\p{N}_$])" + symbol.replaceAll("$", "\\$") + "(?![\\p{L}\\p{N}_$])", "u") : null;
  const rootPath = (name: string) => path.posix.join(scan.basePath, name);
  const files = scan.files.filter(file => includeTests || !testFile.test(file.path));
  const idx = scan.index;
  const singleKey = !idx && scan.files.length === 1 ? createHash("sha256").update(JSON.stringify([scan.root,scan.path,
    symbol,focus,scan.files[0].lines])).digest("hex") : null;
  if (!idx && options.cursor && (!singleKey || !options.cursor.startsWith(singleKey+":0:") ||
    !/^[a-f0-9]{64}:0:\d{1,9}$/.test(options.cursor))) throw new WorkspaceAccessError("SOURCE_CHANGED_OR_INVALID_CURSOR");
  const offset = idx?.resultOffset ?? Number(options.cursor?.split(":")[2] ?? 0);
  const show = (ordinal: number) => ordinal > offset && ordinal <= offset + limit;
  const known = new Set(idx?.sources.map(e => e.name) ?? files.map(file => file.path));
  const packages = new Set<string>();
  for (const f of known) if (f.endsWith(".py")) for (const part of f.split("/").slice(0,-1)) packages.add(part);
  const stdlib = new Set("abc argparse asyncio base64 bisect collections concurrent contextlib copy csv dataclasses datetime decimal enum functools hashlib http importlib inspect io itertools json logging math multiprocessing os pathlib queue random re shutil socket sqlite3 statistics string subprocess sys tempfile threading time traceback types typing unittest urllib uuid warnings xml zoneinfo __future__".split(" "));
  const reverse = new Map<string, Set<string>>();
  const seeds = new Set<string>();
  const languages = new Map<string, number>();
  const counts = { internal: 0, external: 0, standardLibrary: 0, unresolved: 0, definitions: 0, references: 0, hits: 0, tests: 0 };
  const map = [];
  const imports = [];
  const definitions = [];
  const references = [];
  const hits = [];
  const tests = [];
  let fileNo = 0, edgeNo = 0;
  for (const file of files) {
    const name = rootPath(file.path);
    languages.set(file.language, (languages.get(file.language) ?? 0) + 1);
    if (testFile.test(file.path)) {
      counts.tests++;
      if (show(counts.tests)) tests.push(name);
    }
    if (show(++fileNo)) map.push({ path: name, language: file.language, imports: file.imports.length,
      symbols: file.definitions.length, examples: file.definitions.slice(0, 3).map(d => ({ name: d.name.slice(0, 200), line: d.line })) });
    const declarations = new Set<number>();
    for (const def of file.definitions) {
      if (!symbol || def.name !== symbol) continue;
      counts.definitions++;
      seeds.add(file.path);
      declarations.add(def.line);
      if (show(counts.definitions)) definitions.push({ path: name, line: def.line, kind: def.kind });
    }
    if (matches || focus.length) {
      for (let index = 0; index < file.lines.length; index++) {
        const line = file.lines[index];
        const location = { path: name, line: index + 1 };
        if (matches?.test(line) && !declarations.has(index + 1)) {
          counts.references++;
          if (show(counts.references)) references.push({ ...location, text: truncateUtf8(line.trim(), 320).text });
        }
        if (focus.length) {
          const lower = line.toLowerCase();
          const terms = focus.filter(term => lower.includes(term));
          if (terms.length) {
            counts.hits++;
            if (show(counts.hits)) hits.push({ ...location, terms, text: truncateUtf8(line.trim(), 320).text });
          }
        }
      }
    }
    for (const item of file.imports) {
      const dest = resolveImport(file, item.module, known, scan.basePath, idx?.aliases);
      const top = item.module.split(".")[0];
      const pythonPackage = file.language === "python" && top && !dest;
      const resolution = pythonPackage && stdlib.has(top) ? "standardLibrary" :
        pythonPackage && top !== path.posix.basename(scan.basePath) && !packages.has(top) ? "external" :
        classifyImport(file.language, item.module, dest);
      counts[resolution]++;
      if (dest) {
        const parents = reverse.get(dest) ?? new Set<string>();
        parents.add(file.path);
        reverse.set(dest, parents);
      }
      if (show(++edgeNo)) imports.push({ from: name, line: item.line, module: item.module.slice(0, 300),
        resolution, basis:dest ? "source_inventory" : resolution === "external" ? "package_candidate" : resolution === "standardLibrary" ? "known_module" : "unverified", resolvedPath: dest ? rootPath(dest) : null });
    }
  }

  // The cheap rg pass also finds ordinary one-line imports beyond this parse page.
  // Prefer full parses on this page, and retain explicit coverage for lexical gaps.
  if (idx && symbol && seeds.size) {
    const parsed = new Set(files.map(f => f.path));
    for (const [name, modules] of idx.indexedImports) {
      if (!known.has(name) || parsed.has(name)) continue;
      for (const module of modules) {
        const dest = resolveImport({path:name,language:name.endsWith(".py") ? "python" : "typescript"},
          module,known,scan.basePath,idx.aliases);
        if (!dest) continue;
        const parents = reverse.get(dest) ?? new Set<string>();
        parents.add(name);
        reverse.set(dest,parents);
      }
    }
  }
  const visited = new Set(seeds);
  let frontier = seeds;
  const impact = [];
  for (let hop = 1; hop <= depth && frontier.size; hop++) {
    const next = new Set<string>();
    for (const target of frontier) {
      for (const caller of reverse.get(target) ?? []) {
        if (visited.has(caller)) continue;
        visited.add(caller);
        next.add(caller);
        impact.push({ path: rootPath(caller), via: rootPath(target), hop, test: testFile.test(caller) });
      }
    }
    frontier = next;
  }
  const reasons: string[] = [];
  if (idx?.coverage.inventoryIncomplete) reasons.push("inventory_incomplete");
  if (idx && !idx.coverage.rankingComplete) reasons.push("ranking_incomplete");
  if (idx?.start) reasons.push("continuation_page");
  if (scan.limitReason) reasons.push("scan_" + scan.limitReason);
  if (scan.excludedLocalDirectories) reasons.push("local_state_excluded");
  if (scan.skipped) reasons.push("skipped_entries");
  if (counts.unresolved) reasons.push("unresolved_imports");
  const incomplete = scan.truncated || !!idx?.start || (!idx && scan.skipped > 0);
  if (symbol && !counts.definitions) reasons.push(incomplete ? "definition_unverified" : "definition_not_found");
  const testCandidates = includeTests && idx && !idx.start ? idx.sources.slice(0,idx.coverage.matches)
    .filter(entry => testFile.test(entry.name)).map(entry => rootPath(entry.name)) : [];
  const moreRows = Math.max(testCandidates.length,fileNo, edgeNo, counts.tests, counts.hits, counts.references, counts.definitions,
    scan.documentCount, impact.length) > offset + limit;
  const remaining = idx ? idx.sources.length - scan.end! : null;
  const resumable = idx && scan.end! > idx.start;
  if (counts.definitions > 1) reasons.push("ambiguous_definition");
  if (moreRows || offset) reasons.push("result_limit");
  return { reasons, data: {
    mode: "deterministic-lexical", semantic: false, includeTests, limit,
    nextCursor: resumable && remaining ? idx.key + ":" + scan.end + ":0" : null,
    resultCursor: moreRows && (resumable || singleKey) ? [idx?.key ?? singleKey,idx?.start ?? 0,offset+limit].join(":") : null,
    coverage: { ...idx?.coverage, remaining, fileOffset: idx?.start ?? 0, resultOffset: offset, pageReused: !!scan.reused,
      definitionState: !symbol ? undefined : counts.definitions ? "FOUND" : incomplete ? "UNKNOWN" : "ABSENT_IN_LEXICAL_SCOPE",
      excludedLocalDirectories: scan.excludedLocalDirectories, scannedFiles: scan.files.length, includedFiles: files.length, visited: scan.visited,
      skipped: scan.skipped, sourceBytes: scan.sourceBytes, scanTruncated: scan.truncated, returnedFiles: map.length },
    languages: Object.fromEntries(languages), counts, map, imports, tests,
    testCandidates:testCandidates.slice(offset,offset+limit), matchingTestFiles:testCandidates.length,
    documents: scan.documents.slice(offset, offset + limit), documentCount: scan.documentCount,
    ...(symbol ? { symbol, definitions, references, impactDepth: depth, affectedFiles: impact.length,
      impact: impact.slice(offset, offset + limit), impactBasis: "candidate reverse imports from matching declaration files" } : {}),
    ...(focus.length ? { focus, hits } : {}),
  } };
}
