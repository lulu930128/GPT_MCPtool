import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import { resolveWorkspacePath, WorkspaceAccessError } from "./path-guard.js";

const level = z.enum(["ERROR","WARN","INFO","DEBUG","TRACE","FATAL","UNKNOWN"]);
export const logInput = z.object({
  root:z.string().min(1).max(32).optional(),
  paths:z.array(z.string().min(1).max(1024)).min(1).max(10).describe("Root-relative text logs, newest rotation first."),
  since:z.string().datetime({offset:true}).optional(), until:z.string().datetime({offset:true}).optional(),
  levels:z.array(level).optional(), pageSize:z.number().int().positive().max(200).default(50),
  cursor:z.string().max(128).optional(),
}).strict();

export async function readLogs(config:ServerConfig,root:string,args:z.infer<typeof logInput>) {
  root = args.root ?? root;
  const sources = await Promise.all(args.paths.map(async name => {
    const file = await resolveWorkspacePath(config,name,"file",root);
    if (file.stat.size > config.maxFileBytes) throw new WorkspaceAccessError("LOG_SIZE_LIMIT");
    return file;
  }));
  const signature = createHash("sha256").update(JSON.stringify([root,args.levels,args.since,args.until,
    sources.map(f => [f.absolute,f.stat.ino,f.stat.mtimeMs,f.stat.size])])).digest("hex");
  const [key,fileIndex="0",offset] = args.cursor?.split(":") ?? [];
  let i = +fileIndex, end = offset ? +offset : sources[0].stat.size;
  if (args.cursor && (!/^[a-f0-9]{64}:\d+:\d+$/.test(args.cursor) || key !== signature || !sources[i] || end > sources[i].stat.size))
    throw new WorkspaceAccessError("LOG_ROTATED_OR_CHANGED");
  const rows = [], counts:Record<string,number> = {};
  const from = args.since ? Date.parse(args.since) : -Infinity;
  const until = args.until ? Date.parse(args.until) : Infinity;
  if (new Set(sources.map(f => f.absolute)).size !== sources.length || from > until)
    throw new WorkspaceAccessError("INVALID_LOG_RANGE");
  let bytes = 0, unknownTime = 0, filtered = 0, oversized = 0;
  let discarding = false;
  while (i < sources.length && rows.length < args.pageSize && (bytes < 1048576 || discarding)) {
    const file = sources[i];
    if (!end) { end = sources[++i]?.stat.size ?? 0; continue; }
    const size = Math.min(end,262144), start = end-size;
    const handle = await fs.open(file.absolute,"r");
    const buffer = Buffer.alloc(size);
    try {
      const st = await handle.stat();
      if (st.ino !== file.stat.ino || st.size !== file.stat.size || st.mtimeMs !== file.stat.mtimeMs ||
          (await handle.read(buffer,0,size,start)).bytesRead !== size) throw new WorkspaceAccessError("LOG_ROTATED_OR_CHANGED");
    } finally { await handle.close(); }
    bytes += size;
    if (buffer.includes(0)) throw new WorkspaceAccessError("BINARY_LOG");
    let pos = size;
    while (pos > 0 && rows.length < args.pageSize) {
      const stop = buffer[pos-1] === 10 ? pos-1 : pos;
      const prev = stop ? buffer.lastIndexOf(10,stop-1) : -1;
      if (prev < 0 && start) {
        if (pos === size) {
          if (!discarding) oversized++;
          discarding = true;
          end = start;
          if (bytes >= 1048576) throw new WorkspaceAccessError("LOG_LINE_EXCEEDS_WINDOW");
        }
        break;
      }
      pos = prev+1;
      end = start+pos;
      if (discarding) { discarding=false; continue; }
      const line = buffer.toString("utf8",pos,stop).trim();
      if (!line) continue;
      const at = line.match(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/)?.[0];
      const time = at ? Date.parse(at) : NaN;
      if (!Number.isFinite(time)) unknownTime++;
      const severity = (line.match(/\b(ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL)\b/i)?.[0].toUpperCase() ?? "UNKNOWN").replace("WARNING","WARN");
      if (args.levels && !args.levels.includes(severity as z.infer<typeof level>) ||
          (args.since || args.until) && !(time >= from && time <= until)) { filtered++; continue; }
      counts[severity] = (counts[severity] ?? 0)+1;
      // Keep raw messages, connection strings, headers and command lines out of diagnostics.
      const fields:Record<string,string|boolean> = {};
      const objectStart = line.indexOf("{");
      if (objectStart >= 0) {
        try {
          const data = JSON.parse(line.slice(objectStart));
          for (const key of ["phase","stage","table","status","event"]) {
            if (typeof data[key] === "string" && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(data[key])) fields[key]=data[key];
          }
          for (const key of ["reused","production","ok"]) if (typeof data[key] === "boolean") fields[key]=data[key];
        } catch { /* Plain text and partial JSON have no structured fields. */ }
      }
      rows.push({path:file.relative,offset:end,at:at ?? null,level:severity,fields,
        code:line.match(/"(?:errorCode|code)"\s*:\s*"([A-Z][A-Z_0-9]{1,63})"/)?.[1] ?? null});
    }
  }
  while (i<sources.length && !end) end=sources[++i]?.stat.size ?? 0;
  return { observedAt:new Date().toISOString(), order:"tail_first", coverage:"page", rows, counts, unknownTime,
    filtered, oversized, bytes, nextCursor:i<sources.length ? [signature,i,end].join(":") : null };
}
