import http from "node:http";
import { z } from "zod";
import type { ServerConfig } from "./config.js";
import { diagnostic } from "./diagnostic-server.js";
import { nativeSnapshot } from "./host-native.js";
import { componentPorts, COMPONENT_IDS } from "./component-recovery.js";

const label = z.string().regex(/^[a-zA-Z0-9_. ()$-]{1,120}$/);
const port = z.number().int().min(1).max(65535);
const containerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const time = z.string().datetime({offset:true});
export const windowsInput = z.object({
  pid:z.number().int().positive().max(4294967295).optional(),
  startTime:z.string().regex(/^\d{14}\.\d{6}[+-]\d{3}$/).optional(),
  service:label.optional(), task:label.optional(), distribution:label.optional(),
  event:z.object({log:z.enum(["System","Application"]), provider:label.optional(), id:z.number().int().min(0).max(65535).optional(),
    since:time.optional(), until:time.optional()}).strict().optional(),
}).strict();
export type NativeQuery = Omit<z.infer<typeof windowsInput>,"event"> & {
  event?: {log:string; provider?:string; id?:number; since:number; until:number} };
const descriptor = z.object({
  id:label, root:label, project:z.string().min(1).max(1024), target:z.enum(COMPONENT_IDS).optional(),
  services:z.array(z.object({role:z.enum(["adapter","backend","database","tunnel","scheduler","dependency"]),
    port, probe:z.enum(["tcp","health","upstream-health","readyz"]).default("tcp")}).strict()).max(6),
  maintenance:z.object({from:time, until:time, reference:label, roles:z.array(label).min(1)}).strict().optional(),
  container:containerName.optional(), distribution:label.optional(), reader:label.optional(),
}).strict();
export type Descriptor = z.infer<typeof descriptor>;
export function loadDescriptors(env:NodeJS.ProcessEnv) {
  try {
    const list = z.array(descriptor).parse(JSON.parse(env.WORKSPACE_MCP_SERVICES ?? "[]"));
    if (new Set(list.map(x => x.id)).size !== list.length) throw new Error();
    return list;
  } catch { throw new Error("INVALID_SERVICE_DESCRIPTORS"); }
}

// The dependency path is from the reviewed CC component probe registry.
// Never infer endpoints, maintenance or service identity from project text.
const upstream = new Set<string>(["omi_search"]);
export function servicePlan(config:ServerConfig,target?:string, id?:string, scope?:{root:string;project:string}) {
  const mapping = id ? config.services?.find(d => d.id === id) : undefined;
  if (id && (!mapping || (scope && (scope.root !== mapping.root || scope.project !== mapping.project)) ||
      (target && target !== mapping.target))) throw new Error("SERVICE_MAPPING_MISMATCH");
  const component = mapping?.target ?? target;
  const services:Descriptor["services"] = [...mapping?.services ?? []];
  if (component && upstream.has(component) && !services.some(s => s.probe === "upstream-health"))
    services.push({role:"dependency",port:componentPorts[component as keyof typeof componentPorts],probe:"upstream-health"});
  return {mapping,services,component};
}

export function classifyService(sample:Record<string,unknown>, role:string, maintenance?:Descriptor["maintenance"], now=Date.now()) {
  const application = (sample.application as {state?:string})?.state;
  const inWindow = maintenance && Date.parse(maintenance.from) <= now && now < Date.parse(maintenance.until) && maintenance.roles.includes(role);
  if (sample.code === "TIMEOUT" || sample.code === "DIAGNOSTICS_BUSY") return "INCONCLUSIVE";
  if (sample.connected === false || sample.httpHealthy === false || application === "UNHEALTHY")
    return inWindow ? "EXPECTED_MAINTENANCE" : "UNAVAILABLE_CAUSE_UNKNOWN";
  if (sample.connected === true) return "TCP_ONLY";
  return application === "HEALTHY" ? "HEALTHY" : "UNVERIFIED";
}
export async function observeServices(plan:ReturnType<typeof servicePlan>) {
  return Promise.all(plan.services.map(async service => {
    const sample = service.probe === "tcp" ?
      await diagnostic("check_tcp_port",{host:"127.0.0.1",port:service.port,timeoutMs:2000}) :
      await diagnostic("http_health_check",{url:"http://127.0.0.1:"+service.port+"/"+service.probe,contract:service.probe === "readyz" ? "auto" : "ok",projection:"health",timeoutMs:5000});
    return { ...service, observedAt:new Date().toISOString(), sample,
      assessment:classifyService(sample,service.role,plan.mapping?.maintenance) };
  }));
}

export function windowsSnapshot(args:z.infer<typeof windowsInput>, windowMinutes=15, budget=8500) {
  const {event,...rest} = args;
  const until = event?.until ? Date.parse(event.until) : Date.now();
  const since = event?.since ? Date.parse(event.since) : until-windowMinutes*60000;
  if (since > until || !Number.isFinite(since)) throw new Error("INVALID_EVENT_WINDOW");
  return nativeSnapshot(["runtime"],"standard",{...rest,event:event && {...event,until,since}},budget)
    .then(value => ({ ...value.runtime, observedAt:new Date().toISOString(), eventWindow:event ? {since,until}:undefined }));
}

let pending = 0;
function engineGet(route:string):Promise<any> {
  return new Promise((resolve,reject) => {
    const request = http.get({socketPath:"\\\\.\\pipe\\docker_engine",path:route,agent:false},response => {
      if (response.statusCode !== 200) { response.destroy(); reject(new Error("UNAVAILABLE")); return; }
      const chunks:Buffer[] = [];
      let bytes = 0;
      response.on("data",(chunk:Buffer) => {
        if ((bytes+=chunk.length)>1048576) request.destroy(new Error("OUTPUT_LIMIT"));
        else chunks.push(chunk);
      });
      response.once("error",reject);
      response.once("end",() => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("INVALID")); }
      });
    });
    const timer = setTimeout(() => request.destroy(new Error("TIMEOUT")),3000);
    request.once("error",reject);
    request.once("close",()=>clearTimeout(timer));
  });
}
export function containerSummary(info:any, stats:any) {
  const state = info.State;
  const ports = Object.entries<any>(info.NetworkSettings?.Ports ?? {}).slice(0,100).map(([key,list]) =>
    ({container:key,host:list?.map((v:any)=>Number(v.HostPort)).slice(0,16) ?? []}));
  return { status:"OBSERVED", observedAt:new Date().toISOString(), source:"Docker Engine", running:state.Running,
    state:state.Status, health:state.Health?.Status ?? "NOT_INSTRUMENTED", oom:state.OOMKilled,
    exitCode:state.Running ? null : state.ExitCode, restartCount:info.RestartCount, startedAt:state.StartedAt, finishedAt:state.FinishedAt,
    ports, memoryBytes:stats?.memory_stats?.usage ?? null, cpuTotalNs:stats?.cpu_stats?.cpu_usage?.total_usage ?? null,
    resources:stats ? "POINT_SAMPLE" : state.Running ? "UNAVAILABLE" : "NOT_APPLICABLE" };
}
export async function observeContainer(name:string) {
  if (!containerName.safeParse(name).success || process.platform !== "win32" || pending >= 2) return {status:"UNAVAILABLE"};
  pending++;
  try {
    const base = "/containers/"+name;
    const info = await engineGet(base+"/json");
    const stats = info.State.Running && /^[0-9a-f]{64}$/.test(info.Id) ?
      await engineGet("/containers/"+info.Id+"/stats?stream=false&one-shot=true").catch(()=>null) : null;
    return containerSummary(info,stats);
  } catch { return {status:"UNAVAILABLE",reason:"DOCKER_ENGINE_OR_CONTAINER_UNAVAILABLE"}; }
  finally { pending--; }
}
