import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { z } from "zod";

const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/);
export const databaseInput = z.object({
  connection: identifier, operation: z.enum(["overview","schema","indexes","stats","activity","locks","freshness","query","explain"]).default("overview"),
  table: identifier.optional(), columns: z.array(identifier).min(1).max(12).optional(),
  where: z.object({ column: identifier, equals: z.union([z.string().max(512), z.number().finite(), z.boolean()]) }).strict().optional(),
  orderBy: identifier.optional(), pageSize: z.number().int().min(1).max(100).default(25),
  cursor: z.string().uuid().optional(), close: z.boolean().optional(), timeoutMs: z.number().int().min(100).max(7000).default(3000),
}).strict();
type Input = z.infer<typeof databaseInput>;
const profile = z.object({
  host: z.string().regex(/^[A-Za-z0-9.-]+$/), port: z.number().int().positive().max(65535),
  database: identifier, user: identifier, schema: identifier, readOnly: z.literal(true),
  tables: z.record(identifier,z.array(identifier).min(1)), tls: z.boolean().default(true),
}).strict();
type Profile = z.infer<typeof profile>;
export type Readers = Map<string, { profile: Profile; password: () => string }>;
export function loadReaders(env: NodeJS.ProcessEnv): Readers {
  const readers: Readers = new Map();
  if (!env.WORKSPACE_MCP_PG_READERS) return readers;
  try {
    const profiles = z.record(identifier, profile).parse(JSON.parse(env.WORKSPACE_MCP_PG_READERS));
    for (const [name, p] of Object.entries(profiles)) {
      if (!p.tls && p.host !== "127.0.0.1") throw new Error();
      readers.set(name, { profile:p, password: () => env["WORKSPACE_MCP_READER_PASSWORD_" + name] ?? "" });
    }
  } catch { throw new Error("INVALID_READER_CONFIGURATION"); }
  return readers;
}

const catalog = {
  overview: "SELECT current_setting('transaction_read_only') AS read_only, pg_is_in_recovery() AS replica, transaction_timestamp() AS observed_at",
  schema: "SELECT table_name,column_name,data_type,is_nullable FROM information_schema.columns WHERE table_schema=$1 ORDER BY table_name,ordinal_position",
  indexes: "SELECT t.relname AS table_name,i.relname AS index_name,x.indisvalid,x.indisunique,x.indisprimary,am.amname FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid JOIN pg_am am ON am.oid=i.relam JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=$1 AND has_table_privilege(t.oid,'SELECT') ORDER BY 1,2",
  stats: "SELECT relname,n_live_tup,n_dead_tup,seq_scan,idx_scan,last_analyze,last_autoanalyze,last_autovacuum FROM pg_stat_user_tables WHERE schemaname=$1 AND has_table_privilege(relid,'SELECT') ORDER BY relname",
  activity: "SELECT pid,state,backend_type,xact_start,query_start,wait_event_type,wait_event,backend_xmin,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() ORDER BY xact_start NULLS LAST,pid",
  locks: "SELECT l.pid,l.locktype,l.mode,l.granted,l.relation,l.transactionid,a.xact_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.datname=current_database() AND l.pid<>pg_backend_pid() ORDER BY l.granted,l.pid",
};
const quote = (name: string) => '"' + identifier.parse(name) + '"';
function statement(args: Input, p: Profile) {
  const op = args.operation;
  if (op in catalog) return { text: catalog[op as keyof typeof catalog], values: ["schema","indexes","stats"].includes(op) ? [p.schema] : [] };
  const { table, columns, orderBy, where } = args;
  if (!table || !columns || !Object.hasOwn(p.tables, table) ||
      ![...columns, orderBy, where?.column].every(k => !k || p.tables[table].includes(k)) ||
      (op === "freshness" && columns.length !== 1)) throw new Error("PROJECTION_DENIED");
  // No arbitrary SQL, expressions, function names, EXPLAIN ANALYZE or connection strings.
  const fields = op === "freshness" ? "max(" + quote(columns[0]) + ") AS latest" :
    columns.map(c => "left(" + quote(c) + "::text,512) AS " + quote(c)).join(",");
  const sql = "SELECT " + fields + " FROM ONLY " + quote(p.schema) + "." + quote(table) +
    (where ? " WHERE " + quote(where.column) + "=$1" : "") +
    (orderBy && op !== "freshness" ? " ORDER BY " + quote(orderBy) : "");
  return { text: (op === "explain" ? "EXPLAIN (FORMAT JSON, ANALYZE FALSE) " : "") + sql, values: where ? [where.equals] : [] };
}

type Session = { client: Client; connection: string; busy: boolean; timer?: NodeJS.Timeout; pending: unknown[][]; fields: string[]; explain: boolean };
export type PgSessions = Map<string, Session>;
let active = 0;
async function release(sessions: PgSessions, token: string) {
  const session = sessions.get(token);
  if (!session) return;
  sessions.delete(token);
  clearTimeout(session.timer);
  try { await session.client.query("ROLLBACK"); }
  catch { /* Disconnect aborts the read-only transaction even on protocol failure. */ }
  finally { await session.client.end().catch(() => undefined); active--; }
}
export function closeReaders(sessions: PgSessions) {
  for (const key of sessions.keys()) void release(sessions,key);
}
const idleMs = 30000;
function plan(node: any): unknown {
  return { type: node["Node Type"], relation: node["Relation Name"], index: node["Index Name"],
    estimatedRows: node["Plan Rows"], cost: node["Total Cost"], children: node.Plans?.map(plan) };
}
export async function inspectPostgres(readers: Readers, input: unknown, sessions: PgSessions) {
  const args = databaseInput.parse(input);
  const reader = readers.get(args.connection);
  if (!reader) throw new Error("READER_NOT_CONFIGURED");
  const token = args.cursor ?? randomUUID();
  let session = sessions.get(token);
  if (args.cursor && (!session || session.connection !== args.connection)) throw new Error("UNKNOWN_CURSOR");
  if (session?.busy) throw new Error("PAGE_IN_FLIGHT");
  if (args.close) {
    if (!session) throw new Error("UNKNOWN_CURSOR");
    await release(sessions,token);
    return { closed:true, cursor:null, rows:[], columns:[], eof:true };
  }
  const started = performance.now();
  const deadline = setTimeout(() => {
    // Closing the socket aborts an in-flight statement and its transaction.
    const current = sessions.get(token);
    if (current) { sessions.delete(token); active--; void current.client.end().catch(()=>undefined); }
  },8500);
  deadline.unref();
  try {
    if (!session) {
      if (active >= 4) throw new Error("READER_BUSY");
      const p = reader.profile;
      const { text, values } = statement(args,p);
      const password = reader.password();
      if (!password) throw new Error("READER_NOT_CONFIGURED");
      const client = new Client({ host:p.host, database:p.database, port:p.port, user:p.user, password, ssl:p.tls,
        connectionTimeoutMillis:1500, query_timeout:args.timeoutMs+250, statement_timeout:args.timeoutMs,
        application_name:"workspace-reader", options:"-c default_transaction_read_only=on -c search_path=pg_catalog -c lock_timeout=500 -c idle_in_transaction_session_timeout=35000" });
      active++;
      session = { client, connection:args.connection, busy:true, pending:[], fields:[], explain:args.operation === "explain" };
      sessions.set(token,session);
      client.on("error", () => { void release(sessions, token); });
      await client.connect();
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const gate = await client.query(`SELECT current_setting('transaction_read_only')='on' AND NOT
        (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR
         EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname=$1 AND c.relkind IN ('r','p','v','f') AND has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')))
        AS allowed FROM pg_roles WHERE rolname=current_user`,[p.schema]);
      if (!gate.rows[0]?.allowed) throw new Error("READER_PRIVILEGES_DENIED");
      if (["query","explain","freshness"].includes(args.operation)) {
        const check = await client.query(`SELECT c.relkind='r' AND NOT c.relrowsecurity AND has_table_privilege(c.oid,'SELECT')
          AND bool_and(t.typnamespace='pg_catalog'::regnamespace AND t.typname IN
          ('int2','int4','int8','numeric','float4','float8','text','varchar','bool','uuid','timestamp','timestamptz','date')) AS allowed
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
          JOIN pg_type t ON t.oid=a.atttypid WHERE n.nspname=$1 AND c.relname=$2 AND a.attname=ANY($3)
          GROUP BY c.oid`, [p.schema,args.table,reader.profile.tables[args.table!]]);
        if (!check.rows[0]?.allowed) throw new Error("PROJECTION_DENIED");
      }
      if (session.explain) {
        const result = await client.query(text, values);
        session.pending = [[plan(result.rows[0]["QUERY PLAN"][0].Plan)]];
        session.fields = ["plan"];
      } else await client.query("DECLARE workspace_rows NO SCROLL CURSOR FOR " + text, values);
    }
    session.busy = true;
    clearTimeout(session.timer);
    if (!session.explain) {
      const page = await session.client.query({ text:"FETCH FORWARD " + (args.pageSize+1-session.pending.length) + " FROM workspace_rows", rowMode:"array" });
      session.fields = page.fields.map(f => f.name);
      session.pending.push(...page.rows);
    }
    if (!sessions.has(token)) throw new Error("timeout");
    const rows = session.pending.splice(0,args.pageSize);
    const eof = !session.pending.length;
    if (eof) await release(sessions,token);
    else {
      session.busy = false;
      session.timer = setTimeout(() => void release(sessions,token),idleMs).unref();
    }
    return { columns:session.fields, rows, cursor:eof ? null : token, cursorIdleTimeoutMs:eof ? null : idleMs, eof,
      consistency:"postgres_repeatable_read", readOnly:true, latencyMs:Math.round(performance.now()-started),
      projection:"query cells limited to 512 characters" };
  } catch (error) {
    await release(sessions,token);
    const message = (error as Error).message;
    if (["READER_BUSY","READER_NOT_CONFIGURED","READER_PRIVILEGES_DENIED","PROJECTION_DENIED"].includes(message)) throw new Error(message);
    const code = (error as {code?:string}).code;
    throw new Error(code === "57014" || /timeout/i.test(message) ? "READER_TIMEOUT" : code === "42501" ? "READ_DENIED" : "READ_FAILED");
  } finally { clearTimeout(deadline); }
}
