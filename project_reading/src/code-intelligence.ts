import fs from "node:fs/promises";
import { sourceIndex, type Query, type Alias } from "./source-index.js";
import path from "node:path";
import type { ServerConfig, WorkspaceRootConfig } from "./config.js";
import {
  WorkspaceAccessError,
  getDenialReason,
  isWithinRoot,
  resolveWorkspacePath,
  resolveWorkspaceRoot,
  toWorkspaceRelative,
} from "./path-guard.js";
import { assertTextSource, truncateUtf8 } from "./text-reader.js";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);
const IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const LIMITATIONS = [
  "Results use deterministic lexical parsing, not compiler or LSP type resolution.",
  "Dynamic imports, generated code, aliases, decorators, macros, and runtime dispatch may be incomplete.",
];

export const PROJECT_MAP_DEFAULT_LIMITS = Object.freeze({
  maxFiles: 30,
  maxTotalSymbols: 300,
  maxSymbolsPerFile: 50,
});

export interface CodeScopeArgs extends Query {
  root?: string;
  path?: string;
  maxResults?: number;
}

export interface ProjectMapArgs extends CodeScopeArgs {
  maxFiles?: number;
  maxTotalSymbols?: number;
  maxSymbolsPerFile?: number;
}

export interface SymbolArgs extends CodeScopeArgs {
  symbol: string;
}

interface CodeFile {
  path: string;
  absolute: string;
  language: "typescript" | "javascript" | "python";
  lines: string[];
  definitions: SymbolDefinition[];
  imports: ParsedImport[];
}

interface SymbolDefinition {
  name: string;
  line: number;
  kind: "function" | "method" | "class" | "interface" | "type" | "enum" | "namespace" | "variable";
  container?: string;
}

interface ParsedImport {
  module: string;
  line: number;
  kind: "import" | "export" | "require";
}

type Index = Awaited<ReturnType<typeof sourceIndex>>;
export interface CodeScan {
  index?: Index;
  end?: number;
  reused?: boolean;
  basePath: string;
  documents: string[];
  documentCount: number;
  excludedLocalDirectories: number;
  root: string;
  path: string;
  files: CodeFile[];
  visited: number;
  skipped: number;
  truncated: boolean;
  sourceBytes: number;
  limitReason?: "files" | "source_bytes" | "timeout" | "visited_entries";
}

export async function findSymbol(config: ServerConfig, args: SymbolArgs): Promise<unknown> {
  const symbol = validateSymbol(args.symbol);
  const scan = await scanCode(config, args);
  const maxResults = clampInt(args.maxResults ?? config.maxCodeResults, 1, config.maxCodeResults);
  const definitions = [];
  for (const file of scan.files) {
    for (const definition of file.definitions) {
      if (definition.name !== symbol) continue;
      definitions.push({ path: file.path, language: file.language, ...definition });
      if (definitions.length >= maxResults) break;
    }
    if (definitions.length >= maxResults) break;
  }
  return codeEnvelope(scan, {
    symbol,
    definitions,
    count: definitions.length,
    truncated: scan.truncated || definitions.length >= maxResults,
  });
}

export async function findReferences(config: ServerConfig, args: SymbolArgs): Promise<unknown> {
  const symbol = validateSymbol(args.symbol);
  const scan = await scanCode(config, args);
  const maxResults = clampInt(args.maxResults ?? config.maxCodeResults, 1, config.maxCodeResults);
  const escaped = escapeRegExp(symbol);
  const expression = new RegExp(`(?<![\\p{L}\\p{N}_$])${escaped}(?![\\p{L}\\p{N}_$])`, "u");
  const references = [];
  for (const file of scan.files) {
    const definitionLines = new Set(
      file.definitions.filter((definition) => definition.name === symbol).map((definition) => definition.line),
    );
    for (let index = 0; index < file.lines.length; index += 1) {
      if (!expression.test(file.lines[index])) continue;
      references.push({
        path: file.path,
        line: index + 1,
        language: file.language,
        isDefinition: definitionLines.has(index + 1),
        text: truncateUtf8(file.lines[index].trimEnd(), 500).text,
      });
      if (references.length >= maxResults) break;
    }
    if (references.length >= maxResults) break;
  }
  return codeEnvelope(scan, {
    symbol,
    references,
    count: references.length,
    semantic: false,
    truncated: scan.truncated || references.length >= maxResults,
  });
}

export async function importGraph(config: ServerConfig, args: CodeScopeArgs): Promise<unknown> {
  const scan = await scanCode(config, args);
  const knownFiles = new Set(scan.files.map((file) => file.path));
  const maxResults = clampInt(args.maxResults ?? config.maxCodeResults, 1, config.maxCodeResults);
  const edges = [];
  for (const file of scan.files) {
    for (const item of file.imports) {
      const resolvedPath = resolveImport(file, item.module, knownFiles);
      const resolution = classifyImport(file.language, item.module, resolvedPath);
      edges.push({
        from: file.path,
        module: item.module,
        line: item.line,
        kind: item.kind,
        resolvedPath,
        external: resolution === "external",
        resolution,
      });
      if (edges.length >= maxResults) break;
    }
    if (edges.length >= maxResults) break;
  }
  return codeEnvelope(scan, {
    nodes: scan.files.map((file) => ({ path: file.path, language: file.language })),
    edges,
    count: edges.length,
    truncated: scan.truncated || edges.length >= maxResults,
  });
}

export async function projectMap(config: ServerConfig, args: ProjectMapArgs): Promise<unknown> {
  const maxFilesCap = Math.min(config.maxCodeFiles, config.maxCodeResults);
  if (
    args.maxFiles !== undefined &&
    args.maxResults !== undefined &&
    args.maxFiles !== args.maxResults
  ) {
    throw new WorkspaceAccessError(
      "project_map maxResults is a deprecated alias for maxFiles; do not provide conflicting values.",
    );
  }
  const maxFiles = clampInt(
    args.maxFiles ?? args.maxResults ?? PROJECT_MAP_DEFAULT_LIMITS.maxFiles,
    1,
    maxFilesCap,
  );
  const maxTotalSymbols = clampInt(
    args.maxTotalSymbols ?? PROJECT_MAP_DEFAULT_LIMITS.maxTotalSymbols,
    1,
    config.maxCodeSymbols,
  );
  const maxSymbolsPerFile = clampInt(
    args.maxSymbolsPerFile ?? PROJECT_MAP_DEFAULT_LIMITS.maxSymbolsPerFile,
    1,
    config.maxCodeSymbols,
  );
  const scan = await scanCode(config, args);
  let symbolCount = 0;
  const truncationReasons = new Set<string>();
  if (scan.limitReason) truncationReasons.add(`scan_${scan.limitReason}`);
  if (scan.files.length > maxFiles) truncationReasons.add("maxFiles");
  const files = [];
  for (const file of scan.files.slice(0, maxFiles)) {
    const fileTruncationReasons = [];
    const perFileSymbols = file.definitions.slice(0, maxSymbolsPerFile);
    if (file.definitions.length > perFileSymbols.length) {
      fileTruncationReasons.push("maxSymbolsPerFile");
      truncationReasons.add("maxSymbolsPerFile");
    }
    const remaining = Math.max(maxTotalSymbols - symbolCount, 0);
    const symbols = perFileSymbols.slice(0, remaining);
    if (perFileSymbols.length > symbols.length) {
      fileTruncationReasons.push("maxTotalSymbols");
      truncationReasons.add("maxTotalSymbols");
    }
    symbolCount += symbols.length;
    files.push({
      path: file.path,
      language: file.language,
      symbols,
      symbolCount: symbols.length,
      imports: file.imports.length,
      truncated: file.definitions.length > symbols.length,
      truncationReasons: fileTruncationReasons,
    });
  }
  return codeEnvelope(scan, {
    files,
    fileCount: files.length,
    symbolCount,
    appliedLimits: {
      maxFiles,
      maxTotalSymbols,
      maxSymbolsPerFile,
    },
    deprecatedInputs: args.maxResults === undefined ? [] : ["maxResults"],
    truncated: truncationReasons.size > 0,
    truncationReasons: Array.from(truncationReasons),
  });
}

// Only the latest bounded parse is retained. Revalidate metadata and Git identity
// before serving another projection, never retain a stale authorization decision.
let expiry: NodeJS.Timeout | undefined;
let lastPage: { key: string; start: number; files: CodeFile[]; end: number; reason: CodeScan["limitReason"]; expires: number } | undefined;
async function indexedScan(config: ServerConfig, args: CodeScopeArgs, scope: Awaited<ReturnType<typeof resolveWorkspacePath>>, deadline: number): Promise<CodeScan> {
  const index = await sourceIndex(config, scope, args, deadline);
  const { key, start, sources, documents, coverage } = index;
  let reason: CodeScan["limitReason"], end = start, sourceBytes = 0, failed = 0;
  let files: CodeFile[] = [];
  const cached = lastPage?.key === key && lastPage.start === start && lastPage.expires > Date.now() ? lastPage : undefined;
  if (cached) {
    ({ files, end, reason } = cached);
  } else {
    // Stop at the candidate boundary before expanding into unrelated files.
    // Keep broad focused pages small enough for reuse under the measured RSS cost.
    const requested = args.pageFiles ?? (args.symbol || args.focus?.length ? 150 : config.maxCodeFiles);
    const pageFiles = Math.min(config.maxCodeFiles, requested);
    const boundary = start < coverage.matches ? coverage.matches : sources.length;
    for (const entry of sources.slice(start)) {
      if (files.length >= pageFiles || end >= boundary) { reason = "files"; break; }
      if (Date.now() >= deadline) { reason = "timeout"; break; }
      if (sourceBytes + entry.size > config.maxCodeTotalBytes) { reason = "source_bytes"; break; }
      end++;
      try {
        const checked = await resolveWorkspacePath(config, path.posix.join(scope.relative, entry.name), "file", scope.rootId);
        if (checked.stat.size !== entry.size) throw new Error("changed");
        const handle = await fs.open(checked.absolute,"r");
        const bytes = Buffer.alloc(entry.size);
        try {
          const st = await handle.stat({bigint:true});
          if ([st.ino,st.ctimeNs,st.mtimeNs].join("/") !== entry.stamp || st.size !== BigInt(entry.size) ||
              (await handle.read(bytes,0,entry.size,0)).bytesRead !== entry.size) throw new Error("changed");
        } finally { await handle.close(); }
        sourceBytes += bytes.length;
        if (bytes.length !== entry.size || bytes.subarray(0, 16384).includes(0)) throw new Error("changed or binary");
        const lines = bytes.toString("utf8").split(/\r?\n/);
        const language = languageFor(entry.name);
        files.push({ path: entry.name, absolute: checked.absolute, language, lines,
          definitions: parseDefinitions(lines, language), imports: parseImports(lines, language) });
      } catch { failed++; }
    }
    if (!failed && !coverage.inventoryIncomplete && coverage.rankingComplete && reason !== "timeout") {
      lastPage = { key, start, end, files, reason, expires: Date.now() + 60000 };
      clearTimeout(expiry);
      expiry = setTimeout(() => { lastPage = undefined; }, 60000).unref();
    }
  }
  if (failed) coverage.inventoryIncomplete = true;
  return { root: scope.rootId, path: scope.relative, basePath: scope.relative, files, visited: index.visited,
    documents: start ? [] : documents, documentCount: start ? 0 : documents.length, excludedLocalDirectories: coverage.excluded.local ?? 0,
    skipped: Object.values(coverage.excluded).reduce((n,x) => n+x, failed), index, end, reused: !!cached,
    truncated: !!reason || coverage.inventoryIncomplete, sourceBytes, limitReason: reason };
}

export async function scanCode(config: ServerConfig, args: CodeScopeArgs, sourceFirst = false): Promise<CodeScan> {
  const scope = await resolveWorkspacePath(config, args.path, undefined, args.root);
  const single = scope.stat.isFile();
  if (single ? !CODE_EXTENSIONS.has(path.extname(scope.absolute).toLowerCase()) : !scope.stat.isDirectory()) {
    throw new WorkspaceAccessError("Expected a directory or supported source file.");
  }
  const base = single ? path.dirname(scope.absolute) : scope.absolute;
  const workspaceRoot = resolveWorkspaceRoot(config, scope.rootId);
  const deadline = Date.now() + config.codeTimeoutMs;
  if (sourceFirst && !single) return indexedScan(config, args, scope, deadline);
  const files: CodeFile[] = [];
  let visited = 0;
  let skipped = 0;
  let sourceBytes = 0;
  const documents: string[] = [];
  let documentCount = 0;
  let excludedLocalDirectories = 0;
  let limitReason: CodeScan["limitReason"];

  async function visit(current: string): Promise<void> {
    if (limitReason) return;
    if (Date.now() > deadline) {
      limitReason = "timeout";
      return;
    }
    const entries = single
      ? [{ name: path.basename(scope.absolute), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }]
      : await fs.readdir(current, { withFileTypes: true }).catch(() => undefined);
    if (!entries) {
      skipped += 1;
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    for (const entry of entries) {
      if (limitReason) return;
      if (Date.now() > deadline) {
        limitReason = "timeout";
        return;
      }
      visited += 1;
      if (visited > config.maxSearchVisitedEntries) {
        limitReason = "visited_entries";
        return;
      }
      const absolute = path.join(current, entry.name);
      if (getDenialReason(config, workspaceRoot, absolute) || entry.isSymbolicLink()) {
        skipped += 1;
        continue;
      }
      if (entry.isDirectory()) {
        const real = await fs.realpath(absolute).catch(() => undefined);
        if (!real || !isWithinRoot(workspaceRoot.path, real)) {
          skipped += 1;
          continue;
        }
        await visit(real);
        continue;
      }
      if (entry.isFile() && /^(?:AGENTS|README|Plan|Progress|Prompt|ProductVision|Roadmap)\.md$/i.test(entry.name)) {
        documentCount++;
        if (documents.length < config.maxCodeResults) documents.push(toWorkspaceRelative(scope.rootPath, absolute));
      }
      if (!entry.isFile() || !CODE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      if (files.length >= config.maxCodeFiles) {
        limitReason = "files";
        return;
      }
      const stat = await fs.stat(absolute);
      if (stat.size > config.maxCodeFileBytes) {
        skipped += 1;
        continue;
      }
      if (sourceBytes + stat.size > config.maxCodeTotalBytes) {
        limitReason = "source_bytes";
        return;
      }
      try {
        await assertTextSource(absolute, stat.size, config.maxCodeFileBytes);
      } catch {
        skipped += 1;
        continue;
      }
      const text = await fs.readFile(absolute, "utf8");
      sourceBytes += stat.size;
      const lines = text.split(/\r?\n/);
      const language = languageFor(entry.name);
      files.push({
        path: toWorkspaceRelative(base, absolute),
        absolute,
        language,
        lines,
        definitions: parseDefinitions(lines, language),
        imports: parseImports(lines, language),
      });
    }
  }
  await visit(base);
  return {
    root: scope.rootId,
    path: scope.relative,
    basePath: toWorkspaceRelative(scope.rootPath, base),
    documents, documentCount, excludedLocalDirectories,
    files,
    visited,
    skipped,
    sourceBytes,
    truncated: Boolean(limitReason),
    limitReason,
  };
}

function parseDefinitions(
  lines: string[],
  language: CodeFile["language"],
): SymbolDefinition[] {
  return language === "python" ? parsePythonDefinitions(lines) : parseJavaScriptDefinitions(lines);
}

function parseJavaScriptDefinitions(lines: string[]): SymbolDefinition[] {
  const definitions: SymbolDefinition[] = [];
  let className: string | undefined;
  let classBraceDepth = 0;
  let braceDepth = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const declaration = line.match(
      /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(async)\s+)?(function|class|interface|type|enum|namespace)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u,
    );
    if (declaration) {
      const kind = declaration[2] as SymbolDefinition["kind"];
      definitions.push({ name: declaration[3], line: index + 1, kind });
      if (kind === "class") {
        className = declaration[3];
        classBraceDepth = braceDepth + Math.max(countChar(line, "{") - countChar(line, "}"), 1);
      }
    }
    const variable = line.match(
      /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u,
    );
    if (variable) definitions.push({ name: variable[1], line: index + 1, kind: "variable" });
    if (className && !declaration) {
      const method = line.match(
        /^\s*(?:(?:public|private|protected|static|abstract|override|readonly|async|get|set)\s+)*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^>]+>)?\s*\(/u,
      );
      if (method && !["if", "for", "while", "switch", "catch", "function"].includes(method[1])) {
        definitions.push({ name: method[1], line: index + 1, kind: "method", container: className });
      }
    }
    braceDepth += countChar(line, "{") - countChar(line, "}");
    if (className && braceDepth < classBraceDepth) className = undefined;
  }
  return definitions;
}

function parsePythonDefinitions(lines: string[]): SymbolDefinition[] {
  const definitions: SymbolDefinition[] = [];
  let className: string | undefined;
  let classIndent = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (className && indent <= classIndent) className = undefined;
    const classMatch = line.match(/^\s*class\s+([\p{L}_][\p{L}\p{N}_]*)/u);
    if (classMatch) {
      className = classMatch[1];
      classIndent = indent;
      definitions.push({ name: className, line: index + 1, kind: "class" });
      continue;
    }
    const functionMatch = line.match(/^\s*(?:async\s+)?def\s+([\p{L}_][\p{L}\p{N}_]*)/u);
    if (functionMatch) {
      const insideClass = Boolean(className && indent > classIndent);
      definitions.push({
        name: functionMatch[1],
        line: index + 1,
        kind: insideClass ? "method" : "function",
        ...(insideClass ? { container: className } : {}),
      });
      continue;
    }
    const variable = line.match(/^([\p{L}_][\p{L}\p{N}_]*)\s*(?::[^=]+)?=/u);
    if (variable && indent === 0) {
      definitions.push({ name: variable[1], line: index + 1, kind: "variable" });
    }
  }
  return definitions;
}

function parseImports(lines: string[], language: CodeFile["language"]): ParsedImport[] {
  const imports: ParsedImport[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (language === "python") {
      const from = line.match(/^\s*from\s+([\w.]+)\s+import\s+/);
      if (from) imports.push({ module: from[1], line: index + 1, kind: "import" });
      const direct = line.match(/^\s*import\s+(.+)$/);
      if (direct) {
        for (const item of direct[1].split(",")) {
          const module = item.trim().split(/\s+as\s+/)[0];
          if (module) imports.push({ module, line: index + 1, kind: "import" });
        }
      }
      continue;
    }
    // Bound lookahead to the current named import/export statement.
    let statement = line;
    if (/^\s*(?:import|export)\s+(?:type\s+)?(?:\w+\s*,\s*)?\{/.test(line)) {
      for (let j = index + 1; j < lines.length && j <= index + 64 && statement.length < 8192; j++) {
        if (/[};]/.test(statement) || /^\s*(?:import|export)\b/.test(lines[j])) break;
        statement += " " + lines[j].trim();
      }
    }
    const staticImport = statement.match(/^\s*import(?:\s*|[^;]*?\bfrom\s+)["']([^"']+)["']/);
    if (staticImport) imports.push({ module: staticImport[1], line: index + 1, kind: "import" });
    const exported = statement.match(/^\s*export[\s\S]*?\s+from\s+["']([^"']+)["']/);
    if (exported) imports.push({ module: exported[1], line: index + 1, kind: "export" });
    const required = line.match(/\brequire\(\s*["']([^"']+)["']\s*\)/);
    if (required) imports.push({ module: required[1], line: index + 1, kind: "require" });
  }
  return imports;
}

export function classifyImport(language: CodeFile["language"], specifier: string, resolved: string | null) {
  if (resolved) return "internal";
  if (language === "python" || /^[.#/]/.test(specifier)) return "unresolved";
  return "external";
}

export function resolveImport(file: Pick<CodeFile,"path"|"language">, module: string, knownFiles: Set<string>, basePath = "", aliases: Alias[] = []): string | null {
  if (file.language === "python") {
    const normalized = module.replace(/^\.+/, "").replace(/\./g, "/");
    const dots = module.match(/^\.+/)?.[0].length ?? 0;
    const base = dots ? path.posix.join(path.posix.dirname(file.path), "../".repeat(dots - 1), normalized) : normalized;
    const roots = [base];
    if (!dots) {
      const parts = file.path.split("/").slice(0,-1);
      for (let n = parts.length; n > 0; n--) roots.push(path.posix.join(...parts.slice(0,n),base));
      const prefix = path.posix.basename(basePath) + "/";
      if (base.startsWith(prefix)) roots.push(base.slice(prefix.length));
    }
    const candidates = roots.flatMap(r => [r + ".py", path.posix.join(r,"__init__.py")]);
    return candidates.find((candidate) => knownFiles.has(candidate)) ?? null;
  }
  if (!module.startsWith(".")) {
    for (const a of aliases) {
      if (a.dir !== "." && !file.path.startsWith(a.dir + "/")) continue;
      const [prefix, suffix] = a.key.split("*");
      if (suffix === undefined ? module !== prefix : !module.startsWith(prefix) || !module.endsWith(suffix)) continue;
      for (const target of a.targets) {
        const name = target.replace("*", module.slice(prefix.length, module.length - (suffix?.length ?? 0)));
        const dest = resolveImport(file, "./" + path.posix.relative(path.posix.dirname(file.path), name), knownFiles);
        if (dest) return dest;
      }
    }
    return null;
  }
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), module));
  const candidates = [
    base,
    ...(base.endsWith(".js") ? [base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx"] : []),
    ...(base.endsWith(".jsx") ? [base.slice(0, -4) + ".tsx"] : []),
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].map((extension) => `${base}${extension}`),
    ...[".ts", ".tsx", ".js", ".jsx"].map((extension) => `${base}/index${extension}`),
  ];
  return candidates.find((candidate) => knownFiles.has(candidate)) ?? null;
}

function languageFor(fileName: string): CodeFile["language"] {
  const extension = path.extname(fileName).toLowerCase();
  if (extension === ".py") return "python";
  if (extension === ".ts" || extension === ".tsx") return "typescript";
  return "javascript";
}

function codeEnvelope(scan: CodeScan, payload: Record<string, unknown>): unknown {
  return {
    root: scan.root,
    path: scan.path,
    basePath: scan.basePath,
    analysisMode: "deterministic-lexical",
    semantic: false,
    supportedLanguages: ["TypeScript", "JavaScript", "Python"],
    limitations: LIMITATIONS,
    scannedFiles: scan.files.length,
    visited: scan.visited,
    skipped: scan.skipped,
    sourceBytes: scan.sourceBytes,
    partial: scan.truncated,
    limitReason: scan.limitReason,
    ...payload,
  };
}

export function isBoundedIdentifier(value: string): boolean {
  return value.length <= 200 && IDENTIFIER.test(value);
}

export function validateSymbol(value: string): string {
  const symbol = value.trim();
  if (!isBoundedIdentifier(symbol)) {
    throw new WorkspaceAccessError("Symbol must be one bounded identifier.");
  }
  return symbol;
}

function countChar(value: string, character: string): number {
  return value.split(character).length - 1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(Math.trunc(value), minimum), maximum);
}
