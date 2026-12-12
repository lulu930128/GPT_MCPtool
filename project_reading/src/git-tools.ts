import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import type { ServerConfig } from "./config.js";
import {
  WorkspaceAccessError,
  assertWithinRoot,
  resolveWorkspacePath,
  resolveResearchPath,
  resolveWorkspacePathCandidate,
  resolveWorkspaceRoot,
  toWorkspaceRelative,
  type ResolvedWorkspacePath,
} from "./path-guard.js";
import { runBoundedProcess, type BoundedProcessResult } from "./process-runner.js";
import { assertTextSource } from "./text-reader.js";
import { createHash } from "node:crypto";

export type GitDiffMode = "unstaged" | "staged" | "all";

export interface GitScopedArgs {
  root?: string;
  project?: string;
}

export interface GitDiffArgs extends GitScopedArgs {
  mode?: GitDiffMode;
  path?: string;
  maxFiles?: number;
  maxLines?: number;
  includeUntracked?: boolean;
  cursor?: string;
}

export interface GitContext {
  rootId: string;
  project: ResolvedWorkspacePath;
  repoRootAbsolute: string;
  repoRoot: string;
  scope: string;
  relation: "self" | "parent";
  hasOwnGitRoot: boolean;
  hasTrackedFiles: boolean;
}

interface GitChange {
  statusCode: string;
  status: string;
  path: string;
  oldPath?: string;
  untracked?: boolean;
}

export async function getGitProjectMetadata(
  config: ServerConfig,
  project: ResolvedWorkspacePath,
): Promise<unknown> {
  try {
    const context = await discoverGitContext(config, project);
    if (!context) {
      return {
        inWorkTree: false,
        hasOwnGitRoot: false,
        hasTrackedFiles: false,
        repoRoot: null,
        scope: null,
        relation: null,
      };
    }
    return publicGitContext(context);
  } catch (error) {
    return {
      inWorkTree: false,
      hasOwnGitRoot: false,
      hasTrackedFiles: false,
      repoRoot: null,
      scope: null,
      relation: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function gitStatusSummary(config: ServerConfig, args: GitScopedArgs) {
  const project = await resolveWorkspacePath(config, args.project, "directory", args.root);
  const context = await discoverGitContext(config, project);
  if (!context) {
    return {
      root: project.rootId,
      project: project.relative,
      isGitRepo: false,
      git: {
        inWorkTree: false,
        hasOwnGitRoot: false,
        hasTrackedFiles: false,
      },
      changedFiles: [],
      changes: [],
      partial: false,
    };
  }

  const result = await runGit(config, project.absolute, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--",
    ".",
  ]);
  assertGitSuccess(result, "git status");
  const parsed = parsePorcelainStatus(result.stdout);
  const allowed: GitChange[] = [];
  let omittedDenied = 0;
  for (const rawChange of parsed) {
    const change = toProjectRelativeChange(context, rawChange);
    if (!change) {
      omittedDenied += 1;
      continue;
    }
    if (!isAllowedGitChange(config, context, change)) {
      omittedDenied += 1;
      continue;
    }
    allowed.push(change);
  }
  const branch = await readBranch(config, project.absolute);
  const head = await runGit(config, project.absolute, ["rev-parse","--verify","HEAD"]);

  return {
    root: project.rootId,
    project: project.relative,
    isGitRepo: true,
    git: publicGitContext(context),
    branch,
    head: head.code === 0 ? head.stdout.trim() : null, dirty: parsed.length > 0,
    changedFiles: allowed.map((change) => change.path),
    changes: allowed.map(publicGitChange),
    omitted: { denied: omittedDenied },
    partial: omittedDenied > 0,
  };
}

export async function gitDiff(config: ServerConfig, args: GitDiffArgs): Promise<unknown> {
  const deadline = Date.now()+config.gitTimeoutMs;
  const project = await resolveWorkspacePath(config, args.project, "directory", args.root);
  const context = await discoverGitContext(config, project);
  if (!context) {
    throw new WorkspaceAccessError("Project is not inside an allowed Git worktree.");
  }
  const mode = args.mode ?? "unstaged";
  const maxFiles = clampInt(args.maxFiles ?? config.maxGitDiffFiles, 1, config.maxGitDiffFiles);
  const maxLines = clampInt(args.maxLines ?? config.maxGitDiffLines, 1, config.maxGitDiffLines);
  const requestedPath = args.path?.trim();
  if (requestedPath) {
    validateProjectRelativePath(config, context, requestedPath);
  }
  if (mode === "all" && !(await hasHead(config, project.absolute))) {
    throw new WorkspaceAccessError(
      "Git diff mode 'all' requires HEAD. Use staged or unstaged on an unborn branch.",
    );
  }

  const modeArgs = diffModeArgs(mode);
  const pathspec = requestedPath || ".";
  const summary = await runGit(config, project.absolute, [
    "diff",
    ...modeArgs,
    "--name-status",
    "-z",
    "--find-renames",
    "--relative",
    "--",
    pathspec,
  ]);
  assertGitSuccess(summary, "git diff name summary");
  let changes = parseNameStatus(summary.stdout);

  if (args.includeUntracked === true && mode !== "staged") {
    const status = await runGit(config, project.absolute, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      pathspec,
    ]);
    assertGitSuccess(status, "git untracked status");
    const untracked = parsePorcelainStatus(status.stdout)
      .map((change) => toProjectRelativeChange(context, change))
      .filter((change): change is GitChange => Boolean(change?.untracked));
    const existing = new Set(changes.map((change) => change.path.toLowerCase()));
    changes.push(...untracked.filter((change) => !existing.has(change.path.toLowerCase())));
  }

  let omittedDenied = 0;
  const safeChanges: GitChange[] = [];
  for (const change of changes) {
    if (!isAllowedGitChange(config, context, change)) {
      omittedDenied += 1;
      continue;
    }
    safeChanges.push(change);
  }
  const state = createHash("sha256").update(JSON.stringify([project.absolute,mode,pathspec,safeChanges]));
  const raw = await runGit(config,project.absolute,["diff",...modeArgs,"--raw","--no-abbrev","-z","--",pathspec]);
  assertGitSuccess(raw,"diff identity");
  state.update(raw.stdout);
  for (const change of safeChanges) {
    if (mode === "staged" || change.status === "deleted") continue;
    const checked = await resolveWorkspacePath(config,projectPathToRootRelative(context,change.path),undefined,context.rootId).catch(()=>undefined);
    if (checked) state.update(JSON.stringify([checked.stat.ino,checked.stat.size,checked.stat.mtimeMs,checked.stat.ctimeMs]));
  }
  const fingerprint = state.digest("hex");
  const [key,start="0",position="0"] = args.cursor?.split(":") ?? [];
  if (args.cursor && (!/^[a-f0-9]{64}:\d{1,9}:\d{1,12}$/.test(args.cursor) || key !== fingerprint || +start >= safeChanges.length))
    throw new WorkspaceAccessError("DIFF_CHANGED_OR_INVALID_CURSOR");
  let i = +start, offset = +position;
  let remainingLines = maxLines, remainingBytes = config.maxGitDiffBytes;
  const files: unknown[] = [];
  while (i < safeChanges.length && files.length < maxFiles && remainingBytes > 0 && remainingLines > 0) {
    const remainingMs = deadline-Date.now();
    if (remainingMs <= 0) break;
    const file = await patchPage({...config,gitTimeoutMs:remainingMs},context,safeChanges[i],modeArgs,remainingLines,remainingBytes,offset);
    files.push(file.output);
    remainingLines -= file.usedLines;
    remainingBytes -= file.usedBytes;
    if (file.output.truncated) { offset += file.usedBytes; break; }
    offset = 0;
    i++;
  }
  const truncated = i < safeChanges.length;
  return {
    nextCursor: truncated ? [fingerprint,i,offset].join(":") : null,
    fileOffset:+start,
    root: project.rootId,
    project: project.relative,
    mode,
    includeUntracked: args.includeUntracked === true,
    git: publicGitContext(context),
    files,
    count: files.length,
    omitted: {
      denied: omittedDenied,
      overFileLimit: Math.max(safeChanges.length - maxFiles, 0),
    },
    partial: omittedDenied > 0,
    truncated,
  };
}

export async function gitDiffFile(config: ServerConfig, args: GitDiffArgs & { path: string }): Promise<unknown> {
  const result = (await gitDiff(config, { ...args, maxFiles: 1 })) as {
    root: string;
    project: string;
    mode: GitDiffMode;
    files: unknown[];
    nextCursor: string | null;
    partial: boolean;
    truncated: boolean;
  };
  return {
    root: result.root,
    project: result.project,
    mode: result.mode,
    file: result.files[0] ?? null,
    nextCursor: result.nextCursor,
    partial: result.partial,
    truncated: result.truncated,
  };
}

export async function discoverGitContext(
  config: ServerConfig,
  project: ResolvedWorkspacePath,
): Promise<GitContext | undefined> {
  const result = await runGit(config, project.absolute, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) {
    return undefined;
  }
  assertGitBounded(result, "git rev-parse");
  const repoRootAbsolute = await fs.realpath(result.stdout.trim());
  const workspaceRoot = resolveWorkspaceRoot(config, project.rootId);
  assertWithinRoot(
    workspaceRoot.path,
    repoRootAbsolute,
    "Git repository root is outside the selected workspace root.",
  );
  const dirs = await runGit(config, project.absolute, ["rev-parse","--path-format=absolute","--git-dir","--git-common-dir"]);
  assertGitSuccess(dirs, "git rev-parse");
  for (const value of dirs.stdout.trim().split(/\r?\n/)) {
    const real = await fs.realpath(value);
    assertWithinRoot(workspaceRoot.path, real, "Linked gitdir is outside the selected workspace root.");
    await resolveResearchPath(config, toWorkspaceRelative(workspaceRoot.path, real), "directory", project.rootId);
  }
  const scope = normalizeGitPath(path.relative(repoRootAbsolute, project.absolute)) || ".";
  const tracked = await runGit(config, project.absolute, ["ls-files", "-z", "--", "."], {
    maxStdoutBytes: 65_536,
  });
  const hasTrackedFiles = tracked.stdout.length > 0 || tracked.terminationReason === "output_limit";
  return {
    rootId: project.rootId,
    project,
    repoRootAbsolute,
    repoRoot: toWorkspaceRelative(workspaceRoot.path, repoRootAbsolute),
    scope,
    relation: samePath(repoRootAbsolute, project.absolute) ? "self" : "parent",
    hasOwnGitRoot: samePath(repoRootAbsolute, project.absolute),
    hasTrackedFiles,
  };
}

// Return only membership hints to the guarded source walker. Git never grants file access.
export async function sourceMembership(config: ServerConfig, project: ResolvedWorkspacePath) {
  const cwd = project.absolute;
  if (!await discoverGitContext(config, project)) return;
  const list = async (flag: string) => {
    const result = await runGit(config, cwd, ["ls-files", flag, ...(flag === "--others" ? ["--exclude-standard"] : []), "-z", "--", "."],
      { maxStdoutBytes: 8 * 1024 * 1024 });
    assertGitSuccess(result, "source membership");
    return new Set(result.stdout.split("\0"));
  };
  const [tracked, other, branch, head] = await Promise.all([list("--cached"), list("--others"), readBranch(config, cwd),
    runGit(config, cwd, ["rev-parse","--verify","HEAD"])]);
  return { tracked, other, branch, head: head.stdout.trim() };
}

function publicGitContext(context: GitContext): unknown {
  return {
    inWorkTree: true,
    hasOwnGitRoot: context.hasOwnGitRoot,
    hasTrackedFiles: context.hasTrackedFiles,
    repoRoot: context.repoRoot,
    scope: context.scope,
    relation: context.relation,
  };
}

function publicGitChange(change: GitChange) {
  return {
    path: change.path,
    oldPath: change.oldPath,
    status: change.status,
    statusCode: change.statusCode,
    untracked: change.untracked === true,
  };
}

async function patchPage(config:ServerConfig,context:GitContext,change:GitChange,modeArgs:string[],
  maxLines:number,maxBytes:number,offset:number) {
  const paths = [change.oldPath,change.path].filter((p):p is string => !!p);
  if (change.untracked) {
    const file = await resolveWorkspacePath(config,projectPathToRootRelative(context,change.path),"file",context.rootId);
    if (file.stat.size > config.maxFileBytes) throw new WorkspaceAccessError("Untracked source exceeds limit.");
    try { await assertTextSource(file.absolute,file.stat.size,config.maxFileBytes); }
    catch { return {output:{...publicGitChange(change),binary:true,diff:null,truncated:false,omittedReason:"binary_or_unavailable"},usedBytes:0,usedLines:0}; }
  }
  const result = await runGit(config,context.project.absolute,["diff",...(change.untracked ? ["--no-index"] : modeArgs),
    "--no-ext-diff","--no-textconv","--no-color","--unified=3",...(change.untracked ? ["--","/dev/null",change.path] : ["--relative","--",...paths])],
    {byteRange:{offset,length:maxBytes+4}});
  assertGitBounded(result,"git diff");
  if (!result.terminationReason && result.code !== 0 && !(change.untracked && result.code === 1))
    throw new WorkspaceAccessError("Unable to read Git diff.");
  const header = result.prefix!.toString("utf8");
  const unsafe = detectUnsafeGitObject(header);
  if (unsafe) return {output:{...publicGitChange(change),diff:null,binary:unsafe==="binary",omittedReason:unsafe,
    additions:null,deletions:null,truncated:false},usedLines:0,usedBytes:0};
  const bytes = result.raw!;
  let end = Math.min(maxBytes,bytes.length), lines=0;
  for (let j=0;j<end;j++) if (bytes[j] === 10 && ++lines === maxLines) {end=j+1;break;}
  while (end && end<bytes.length && (bytes[end]&192)===128) end--;
  if (!end && bytes.length) throw new WorkspaceAccessError("Diff page cannot fit one character.");
  const diff=bytes.toString("utf8",0,end);
  const truncated = end < bytes.length || result.terminationReason === "caller_stop";
  return {output:{...publicGitChange(change),...countPatchLines(diff),diff,offset,binary:false,truncated,countScope:"page"},
    usedLines:lines+Number(end>0 && bytes[end-1]!==10),usedBytes:end};
}

function parsePorcelainStatus(stdout: string): GitChange[] {
  const tokens = stdout.split("\0");
  const changes: GitChange[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 3) {
      continue;
    }
    const statusCode = token.slice(0, 2);
    const pathValue = normalizeGitPath(token.slice(3));
    if (!pathValue) {
      continue;
    }
    let oldPath: string | undefined;
    if (statusCode.includes("R") || statusCode.includes("C")) {
      oldPath = normalizeGitPath(tokens[++index] ?? "") || undefined;
    }
    changes.push({
      statusCode,
      status: statusName(statusCode),
      path: pathValue,
      oldPath,
      untracked: statusCode === "??",
    });
  }
  return changes;
}

function parseNameStatus(stdout: string): GitChange[] {
  const tokens = stdout.split("\0").filter((token) => token.length > 0);
  const changes: GitChange[] = [];
  let index = 0;
  while (index < tokens.length) {
    let statusCode = tokens[index++];
    let firstPath: string | undefined;
    const tabIndex = statusCode.indexOf("\t");
    if (tabIndex >= 0) {
      firstPath = statusCode.slice(tabIndex + 1);
      statusCode = statusCode.slice(0, tabIndex);
    } else {
      firstPath = tokens[index++];
    }
    if (!firstPath) {
      continue;
    }
    let pathValue = normalizeGitPath(firstPath);
    let oldPath: string | undefined;
    if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
      oldPath = pathValue;
      pathValue = normalizeGitPath(tokens[index++] ?? "");
    }
    if (!pathValue) {
      continue;
    }
    changes.push({
      statusCode,
      status: statusName(statusCode),
      path: pathValue,
      oldPath,
    });
  }
  return changes;
}

function toProjectRelativeChange(
  context: GitContext,
  change: GitChange,
): GitChange | undefined {
  const projectPath = stripGitScope(context.scope, change.path);
  if (!projectPath) {
    return undefined;
  }
  const oldPath = change.oldPath ? stripGitScope(context.scope, change.oldPath) : undefined;
  if (change.oldPath && !oldPath) {
    return undefined;
  }
  return { ...change, path: projectPath, oldPath };
}

function stripGitScope(scope: string, value: string): string | undefined {
  const normalized = normalizeGitPath(value);
  if (scope === ".") {
    return normalized || undefined;
  }
  const prefix = `${normalizeGitPath(scope)}/`;
  if (!normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
    return undefined;
  }
  return normalized.slice(prefix.length) || undefined;
}

function isAllowedGitChange(config: ServerConfig, context: GitContext, change: GitChange): boolean {
  try {
    validateProjectRelativePath(config, context, change.path);
    if (change.oldPath) {
      validateProjectRelativePath(config, context, change.oldPath);
    }
    return true;
  } catch {
    return false;
  }
}

function validateProjectRelativePath(config: ServerConfig, context: GitContext, value: string): void {
  if (!value || path.isAbsolute(value) || path.win32.isAbsolute(value) || /^[a-z]:/i.test(value)) {
    throw new WorkspaceAccessError("Git path must be relative to the selected project.");
  }
  const absolute = path.resolve(context.project.absolute, value.split("/").join(path.sep));
  assertWithinRoot(context.project.absolute, absolute, "Git path escapes the selected project scope.");
  const workspaceRoot = resolveWorkspaceRoot(config, context.rootId);
  const rootRelative = toWorkspaceRelative(workspaceRoot.path, absolute);
  resolveWorkspacePathCandidate(config, rootRelative, context.rootId);
}

function projectPathToRootRelative(context: GitContext, value: string): string {
  const absolute = path.resolve(context.project.absolute, value.split("/").join(path.sep));
  return toWorkspaceRelative(context.project.rootPath, absolute);
}

function detectUnsafeGitObject(diff: string): "binary" | "symlink" | "submodule" | undefined {
  if (/^(?:old|new|deleted file|new file) mode 120000$/m.test(diff)) {
    return "symlink";
  }
  if (/^(?:old|new|deleted file|new file) mode 160000$/m.test(diff) || /^Subproject commit /m.test(diff)) {
    return "submodule";
  }
  if (/^Binary files .* differ$/m.test(diff) || /^GIT binary patch$/m.test(diff)) {
    return "binary";
  }
  return undefined;
}

function countPatchLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }
  return { additions, deletions };
}

function diffModeArgs(mode: GitDiffMode): string[] {
  if (mode === "staged") {
    return ["--cached"];
  }
  if (mode === "all") {
    return ["HEAD"];
  }
  return [];
}

async function hasHead(config: ServerConfig, cwd: string): Promise<boolean> {
  const result = await runGit(config, cwd, ["rev-parse", "--verify", "HEAD"]);
  return result.code === 0;
}

async function readBranch(config: ServerConfig, cwd: string): Promise<string> {
  const symbolic = await runGit(config, cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (symbolic.code === 0) {
    return symbolic.stdout.trim();
  }
  const detached = await runGit(config, cwd, ["rev-parse", "--short", "HEAD"]);
  return detached.code === 0 ? `detached@${detached.stdout.trim()}` : "unborn";
}

function statusName(statusCode: string): string {
  if (statusCode === "??") return "untracked";
  if (statusCode.includes("R") || statusCode.startsWith("R")) return "renamed";
  if (statusCode.includes("C") || statusCode.startsWith("C")) return "copied";
  if (statusCode.includes("D") || statusCode.startsWith("D")) return "deleted";
  if (statusCode.includes("A") || statusCode.startsWith("A")) return "added";
  if (statusCode.includes("U") || statusCode.startsWith("U")) return "unmerged";
  if (statusCode.includes("T") || statusCode.startsWith("T")) return "type-changed";
  return "modified";
}

function normalizeGitPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

async function runGit(
  config: ServerConfig,
  cwd: string,
  args: readonly string[],
  overrides: { maxStdoutBytes?: number; byteRange?: { offset: number; length: number } } = {},
): Promise<BoundedProcessResult> {
  return runBoundedProcess(
    "git",
    ["--no-pager", "--literal-pathspecs", "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args],
    {
      byteRange: overrides.byteRange,
      timeoutMs: config.gitTimeoutMs,
      maxStdoutBytes: overrides.maxStdoutBytes ?? Math.max(config.maxGitDiffBytes, 262_144),
      maxStderrBytes: 131_072,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_EXTERNAL_DIFF: "" },
    },
  );
}

export const gitInspectInput = {
  root: z.string().optional(), project: z.string().optional(), path: z.string().optional(),
  operation: z.enum(["status","log","history","show","blame","diff","refs"]),
  revision: z.string().optional(), branch: z.string().optional(), tag: z.string().optional(), commit: z.string().optional(),
  offset: z.number().int().nonnegative().optional(), length: z.number().int().positive().optional(),
  cursor:z.string().max(100).optional(), includeUntracked:z.boolean().optional(),
  maxFiles:z.number().int().positive().optional(), maxLines:z.number().int().positive().optional(),
  followRenames: z.boolean().optional(), mode: z.enum(["unstaged","staged","all"]).optional(),
};
export async function inspectGit(config: ServerConfig, args: z.infer<z.ZodObject<typeof gitInspectInput>>) {
  if (args.operation === "status") return gitStatusSummary(config,args);
  const ref = args.revision ?? args.commit ?? args.branch ?? args.tag;
  if (args.operation === "diff" && !ref) return gitDiff(config,args);
  const project = await resolveWorkspacePath(config,args.project,"directory",args.root);
  const ctx = await discoverGitContext(config,project);
  if (!ctx) throw new WorkspaceAccessError("Git repository unavailable.");
  if (args.path) assertWithinRoot(project.absolute,path.resolve(project.absolute,args.path),"Path escapes project.");
  const cwd = project.absolute;
  const run = async (argv: string[]) => {
    const result = await runGit(config,cwd,argv);
    assertGitSuccess(result,argv[0]); return result.stdout;
  };
  const page = async (argv: string[], binary = false) => {
    const offset = args.offset ?? 0;
    // JSON text can expand sixfold, base64 uses four bytes per three input bytes.
    const wireBudget = 10 * 1024 * 1024 - 65536;
    const length = Math.min(args.length ?? Infinity, Math.floor(wireBudget / (binary ? 4/3 : 6)));
    const result = await runGit(config, cwd, argv, { byteRange: {offset,length} });
    const more = result.terminationReason === "caller_stop";
    if (!more) assertGitSuccess(result,argv[0]);
    const bytes = result.raw!;
    let value: { text: string } | { base64: string };
    try {
      if (binary) value = {base64:bytes.toString("base64")};
      else value = {text:new TextDecoder("utf-8",{fatal:true}).decode(bytes)};
    } catch { value = {base64:bytes.toString("base64")}; }
    return { ...value, offset, length: bytes.length, eof: !more, nextOffset: more ? offset+bytes.length : null };
  };
  if (args.operation === "refs") return { source: "git for-each-ref", ...await page(["for-each-ref","--format=%(objectname) %(refname)"]) };
  // A caller can also inspect a packed blob or tree directly by object ID.
  // Resolve the expression before passing the fixed hexadecimal ID to cat-file.
  if (args.operation === "show" && !args.path && ref) {
    const objectId = (await run(["rev-parse","--verify","--end-of-options",ref])).trim();
    const objectType = (await run(["cat-file","-t",objectId])).trim();
    if (objectType !== "commit") {
      const binary = objectType === "blob";
      return { objectId, objectType, source: "git cat-file", representation: binary ? "decoded_blob" : "git_object_listing",
        ...await page(["cat-file",binary ? "blob" : "-p",objectId],binary) };
    }
  }
  const commit = (await run(["rev-parse","--verify","--end-of-options",(ref ?? "HEAD") + "^{commit}"])).trim();
  const paths = ["--",args.path ?? "."];
  let argv: string[];
  switch (args.operation) {
    case "blame":
      if (!args.path) throw new Error("blame requires a path.");
      argv = ["blame","--no-textconv",commit,...paths]; break;
    case "show":
      argv = args.path ? ["cat-file","blob",commit + ":" + path.posix.join(ctx.scope,args.path.replaceAll("\\","/"))] :
        ["show","--no-ext-diff","--no-textconv","--format=fuller",commit,...paths]; break;
    case "diff": argv = ["show","--format=","--no-ext-diff","--no-textconv",commit,...paths]; break;
    default: argv = ["log","--format=%H %aI %an %s",...(args.path && args.followRenames ? ["--follow"] : []),commit,...paths];
  }
  if (args.operation === "show" && args.path) {
    return { commit, representation: "decoded_blob", encoding: "base64", ...await page(argv,true) };
  }
  return { commit, source: "git " + argv[0], representation: "git_text", ...await page(argv) };
}

function assertGitSuccess(result: BoundedProcessResult, operation: string): void {
  assertGitBounded(result, operation);
  if (result.code !== 0) {
    throw new WorkspaceAccessError(
      `${operation} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`}`,
    );
  }
}

function assertGitBounded(result: BoundedProcessResult, operation: string): void {
  if (result.terminationReason === "timeout") {
    throw new WorkspaceAccessError(`${operation} timed out.`);
  }
  if (result.terminationReason === "output_limit") {
    throw new WorkspaceAccessError(`${operation} exceeded its output limit.`);
  }
}

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(Math.trunc(value), minimum), maximum);
}
