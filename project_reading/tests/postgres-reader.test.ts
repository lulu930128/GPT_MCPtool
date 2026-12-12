import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { inspectPostgres, loadReaders, databaseInput, closeReaders, type PgSessions } from "../src/postgres-reader.js";

test("Postgres accepts only fixed operations and never falls back to a default DSN", async () => {
  for (const extra of [{ sql:"DELETE FROM audit" }, { connectionString:"postgres:" }, { columns:["pg_sleep(1)"] },
    { table:"a;commit" }, { operation:"update" }, { where:{ column:"id", equals:1, op:"OR" } }])
    assert.equal(databaseInput.safeParse({ connection:"demo", ...extra }).success,false);
  await assert.rejects(inspectPostgres(loadReaders({}),{connection:"demo"},new Map()),/READER_NOT_CONFIGURED/);
});

// Only a fresh ephemeral initdb cluster with a one-use random bootstrap password.
test("isolated PG transaction, privileges, query, explain, pagination, rollback and timeout",
  {skip: !process.env.PW_FIXTURE_BOOTSTRAP}, async t => {
  const profile = { host:"127.0.0.1", port:Number(process.env.PW_FIXTURE_PORT), database:"postgres", user:"workspace_fixture_admin" };
  const admin = new Client({...profile,password:process.env.PW_FIXTURE_BOOTSTRAP,ssl:false});
  await admin.connect();
  const sessions: PgSessions = new Map();
  t.after(async () => { closeReaders(sessions); await admin.end(); });
  const password = randomBytes(32).toString("hex");
  await admin.query("CREATE ROLE audit_reader LOGIN PASSWORD '" + password + "'");
  await admin.query("CREATE TABLE audit(id int primary key, stamp timestamp); INSERT INTO audit SELECT i,now() FROM generate_series(1,5)i; GRANT SELECT ON audit TO audit_reader");
  const p = {...profile,user:"audit_reader",schema:"public",tables:{audit:["id","stamp"]},tls:false,readOnly:true};
  const readers = loadReaders({WORKSPACE_MCP_PG_READERS:JSON.stringify({demo:p}),WORKSPACE_MCP_READER_PASSWORD_demo:password});
  const call = (operation:string,args={}) => inspectPostgres(readers,{connection:"demo",operation,...args},sessions);
  const projection = {table:"audit",columns:["id"],orderBy:"id"};
  assert.equal((await call("overview")).rows[0][0],"on");
  for (const op of ["schema","indexes","stats","locks","activity"]) assert.ok((await call(op)).columns.length);
  assert.ok((await call("freshness",{table:"audit",columns:["stamp"]})).rows[0][0]);
  assert.ok((await call("explain",projection)).rows[0][0]);
  assert.equal((await call("query",{...projection,where:{column:"id",equals:3}})).rows[0][0],"3");
  await assert.rejects(call("query",{table:"pg_authid",columns:["rolpassword"]}),/PROJECTION_DENIED/);
  let page = await call("query",{...projection,pageSize:2});
  const rows = page.rows.slice();
  await admin.query("INSERT INTO audit VALUES(6,now())");
  while(page.cursor) {
    page = await call("query",{cursor:page.cursor,pageSize:2});
    rows.push(...page.rows);
  }
  assert.deepEqual(rows.flat(),["1","2","3","4","5"]);
  const active = await call("query",{...projection,pageSize:1});
  await call("query",{close:true,cursor:active.cursor});
  await assert.rejects(call("query",{cursor:active.cursor}),/UNKNOWN_CURSOR/);
  await admin.query("GRANT UPDATE ON audit TO audit_reader");
  await assert.rejects(call("overview"),/PRIVILEGES_DENIED/);
  await admin.query("REVOKE UPDATE ON audit FROM audit_reader");
  await admin.query("BEGIN; LOCK TABLE audit IN ACCESS EXCLUSIVE MODE");
  try { await assert.rejects(call("query",{...projection,timeoutMs:100}),/READER_TIMEOUT/); }
  finally { await admin.query("ROLLBACK"); }
  assert.equal(sessions.size,0);
  assert.equal((await admin.query("SELECT count(*) FROM pg_stat_activity WHERE application_name='workspace-reader' AND xact_start IS NOT NULL")).rows[0].count,"0");
});
