import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.js";
import { scanCode } from "../src/code-intelligence.js";
import { summarizeCode } from "../src/engineering-code.js";
import { applicationHealth, httpHealthCheck } from "../src/diagnostics.js";
import { classifyService, containerSummary, loadDescriptors, servicePlan, windowsInput, windowsSnapshot } from "../src/runtime-observations.js";
import { readLogs, logInput } from "../src/log-observations.js";
import { gitDiff } from "../src/git-tools.js";

async function fixture(t:TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"pw-investigate-"));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const config = await loadConfig({WORKSPACE_MCP_ROOTS:"fixture="+dir});
  const git = (...args:string[]) => execFileSync("git",args,{cwd:dir,windowsHide:true,stdio:"pipe"});
  git("init","-q");
  const write = async (name:string,text:string) => {
    await fs.mkdir(path.dirname(path.join(dir,name)),{recursive:true});
    await fs.writeFile(path.join(dir,name),text);
  };
  await write(".gitignore","noise.py\n.venv-kgi/\n");
  git("add",".gitignore");
  git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-q","-m","fixture");
  return {dir,config,git,write};
}

test("source membership, 500+ files, same-name candidates, two pagination axes and invalidation",async t => {
  const {config,write,dir,git} = await fixture(t);
  const definition = "def lookup(): pass\n";
  for (const name of [".venv-kgi/Lib/site-packages/mod.py","private-env/pyvenv.cfg","private-env/foo.py","vendor/test_x.py",
    "generated/out.py","noise.py","z1.py","z2.py"]) await write(name,definition);
  await write("router.py","from z1 import lookup\nlookup()\n");
  for (let i=0;i<505;i++) await write("a"+i+".py","import os\n");
  const options = {pageFiles:500,symbol:"lookup",includeTests:true,limit:1,depth:2};
  const scan = async (cursor?:string) => summarizeCode(await scanCode(config,{...options,path:".",cursor},true),options);
  const first = await scan();
  assert.equal(first.data.coverage.candidates,508);
  assert.equal(first.data.coverage.groups?.ignored,1);
  assert.equal(first.data.coverage.excluded?.virtualenv,2);
  assert.equal(first.data.counts.definitions,2);
  assert.ok(first.reasons.includes("ambiguous_definition"));
  const second = await scan(first.data.resultCursor!);
  assert.equal(second.data.coverage.pageReused,true);
  assert.deepEqual([first,second].map(r=>r.data.definitions![0].path),["z1.py","z2.py"]);
  const next = await scan(first.data.nextCursor!);
  assert.equal(next.data.coverage.remaining,5);
  assert.equal(next.data.coverage.scannedFiles,500);
  const last=await scan(next.data.nextCursor!);
  assert.equal(last.data.coverage.scannedFiles,5);
  assert.equal(last.data.coverage.remaining,0);
  assert.equal(next.data.coverage.rankingReused,true);
  assert.equal(next.data.coverage.definitionState,"UNKNOWN");
  assert.equal((await scanCode(config,{path:".venv-kgi/Lib/site-packages"},true)).files.length,1);
  config.maxCodeFiles=1;
  const small=await scan();
  assert.equal(small.data.impact?.[0]?.path,"router.py");
  const paths = new Set<string>();
  let cursor:string|undefined;
  for(let i=0;i<3;i++) {
    const page=await scan(cursor);
    paths.add(page.data.map[0].path);
    cursor=page.data.nextCursor!;
  }
  assert.equal(paths.size,3);
  for(const change of [()=>write("z1.py","def modify(): pass\n"),()=>fs.rename(path.join(dir,"z1.py"),path.join(dir,"new.py")),
    ()=>fs.unlink(path.join(dir,"new.py")),()=>write("extra.py",definition),async()=>{git("switch","-c","another");}]) {
    const old = (await scan()).data.nextCursor!;
    await change();
    await assert.rejects(scan(old),/SOURCE_CHANGED/);
  }
});

test("Python scope/package root, standard library, external, TS paths and complete absence",async t=>{
  const {config,write} = await fixture(t);
  await write("app/data.py","import os\nimport fastapi\nfrom app.db import connect\n");
  await write("app/db.py","def connect(): pass\n");
  await write("app/tsconfig.json",JSON.stringify({compilerOptions:{paths:{"@/*":["./src/*"]}}}));
  await write("app/src/run.ts",'import { x } from "@/other";');
  await write("app/src/other.ts","export const x = 1;");
  const opts={symbol:"nomatch",depth:1,limit:10,includeTests:false};
  const report=summarizeCode(await scanCode(config,{...opts,path:"app"},true),opts);
  assert.equal(report.data.counts.standardLibrary,1);
  assert.equal(report.data.counts.external,1);
  assert.equal(report.data.counts.internal,2);
  assert.equal(report.data.coverage.definitionState,"ABSENT_IN_LEXICAL_SCOPE");
});

test("application observations keep status, timeout, unknown contracts and maintenance distinct",async t=>{
  const srv=http.createServer((_req,res)=>res.end(JSON.stringify({service:"demo",ok:false,status:"unavailable",errorCode:"UPSTREAM_UNAVAILABLE",filler:"a".repeat(20000)})));
  await new Promise<void>(resolve=>srv.listen(0,"127.0.0.1",resolve));
  t.after(()=>{srv.close();});
  const url="http://127.0.0.1:"+(srv.address() as {port:number}).port;
  const sample=await httpHealthCheck({url,projection:"health"});
  assert.equal(sample.healthy,false);
  assert.equal(sample.httpHealthy,true);
  assert.equal(sample.bodyPreview,"");
  assert.equal((sample.application as any).state,"UNHEALTHY");
  assert.equal(((await httpHealthCheck({url})).application as any).state,"UNKNOWN");
  for (const body of ["healthy","{}",'{"ok":false}','{"healthy":true}']) assert.equal(applicationHealth(body).state,"UNKNOWN");
  assert.equal(applicationHealth('{"ok":true}',"ok").state,"HEALTHY");
  assert.equal(classifyService(sample,"backend"),"UNAVAILABLE_CAUSE_UNKNOWN");
  assert.equal(classifyService(sample,"backend",{from:new Date(0).toISOString(),until:new Date(200).toISOString(),roles:["backend"],reference:"demo"},100),"EXPECTED_MAINTENANCE");
  assert.equal(classifyService({code:"TIMEOUT"},"backend"),"INCONCLUSIVE");
  assert.equal(classifyService({connected:true},"backend"),"TCP_ONLY");
});

test("tail walks rotations once with strict time/level filters, stale guard and no raw secrets",async t=>{
  const {config,write}=await fixture(t);
  await write("run.log","2026-12-01T00:00:00Z INFO test\n2026-12-02T00:00:00Z ERROR {\"phase\":\"verify\",\"password\":\"test\"}\n");
  await write("run.log.1","2026-11-01T00:00:00Z WARN old\n");
  const args=logInput.parse({paths:["run.log","run.log.1"],pageSize:1});
  const one=await readLogs(config,"fixture",args);
  assert.equal(one.counts.ERROR,1);
  assert.deepEqual(one.rows[0].fields,{phase:"verify"});
  assert.doesNotMatch(JSON.stringify(one),/password/);
  const two=await readLogs(config,"fixture",{...args,cursor:one.nextCursor!});
  assert.equal(two.counts.INFO,1);
  const three=await readLogs(config,"fixture",{...args,cursor:two.nextCursor!});
  assert.equal(three.counts.WARN,1);
  assert.equal(three.nextCursor,null);
  const filtered=await readLogs(config,"fixture",{...args,levels:["WARN"],since:"2026-12-01T00:00:00Z"});
  assert.equal(filtered.rows.length,0);
  await write("run.log","new");
  await assert.rejects(readLogs(config,"fixture",{...args,cursor:one.nextCursor!}),/ROTATED/);
  await assert.rejects(readLogs(config,"fixture",{...args,paths:[".env"]}));
});

test("Git split patch concatenation, file boundaries, untracked and stale cursor",async t=>{
  const {config,write} = await fixture(t);
  await write(".gitignore","one\ntwo\nthree\n");
  await write("new.ts","a\nb\nc\n");
  const args={project:".",mode:"all" as const,includeUntracked:true};
  const all:any=await gitDiff(config,args);
  const pieces:string[]=[];
  let cursor:string|undefined;
  for(let i=0;i<20;i++){
    const result:any=await gitDiff(config,{...args,maxFiles:1,maxLines:4,cursor});
    pieces.push(...result.files.map((f:any)=>f.diff));
    cursor=result.nextCursor;
    if(!cursor) break;
  }
  assert.equal(pieces.join(""),all.files.map((f:any)=>f.diff).join(""));
  const old:any=await gitDiff(config,{...args,maxFiles:1});
  await write("new.ts","changed");
  await assert.rejects(gitDiff(config,{...args,cursor:old.nextCursor}),/DIFF_CHANGED/);
});

test("structured owner binding, container lifecycle projection, WMI identity and no command input",async t=>{
  const {config}=await fixture(t);
  config.services=loadDescriptors({WORKSPACE_MCP_SERVICES:JSON.stringify([{id:"demo",root:"fixture",project:".",services:[{role:"backend",port:1234}]}])});
  assert.equal(servicePlan(config,undefined,"demo").services[0].probe,"tcp");
  assert.throws(()=>servicePlan(config,undefined,"demo",{root:"fixture",project:"other"}));
  assert.equal(windowsInput.safeParse({service:"a' OR 1=1"}).success,false);
  const stopped=containerSummary({State:{Running:false,ExitCode:3},Config:{Env:["SECRET"]},RestartCount:1},null);
  assert.equal(stopped.resources,"NOT_APPLICABLE");
  assert.equal(stopped.exitCode,3);
  assert.doesNotMatch(JSON.stringify(stopped),/SECRET/);
  if(process.platform==="win32" && process.arch==="x64") {
    const sample:any=await windowsSnapshot({pid:process.pid,service:"EventLog"});
    assert.equal(sample.tree?.process.pid,process.pid);
    assert.doesNotMatch(JSON.stringify(sample),/commandline|executablepath/i);
    const changed:any=await windowsSnapshot({pid:process.pid,startTime:"20000101000000.000000+000"});
    assert.equal(changed.tree.state,"IDENTITY_CHANGED_OR_UNKNOWN");
  }
});
