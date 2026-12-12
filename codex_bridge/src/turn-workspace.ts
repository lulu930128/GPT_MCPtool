import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { AppServerTransport } from "./app-server-client.js";
import type { DataClassification, TurnOptions } from "./types.js";
import { redactString } from "./redaction.js";

export const optionFields = {
  skills: z.array(z.string().regex(/^[\w.-]{1,100}$/)).max(8).optional()
    .describe("Exact enabled names from project inventory. Only on explicit request, new turns only."),
  imageIds: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(3).optional()
    .describe("Only handles staged for this project and classification by the app."),
  report: z.literal("engineering").optional().describe("Opt in to an engineering JSON report for this turn only."),
};

export const reviewTarget = z.discriminatedUnion("type", [
  z.object({type:z.literal("uncommittedChanges")}).strict(),
  z.object({type:z.literal("baseBranch"), branch:z.string().trim().min(1).max(200)
    .regex(/^(?![-/])(?!.*(?:\.\.|\/\/|\.lock$))[a-zA-Z0-9_./-]+(?<![./])$/)}).strict(),
  z.object({type:z.literal("commit"), sha:z.string().regex(/^[a-fA-F0-9]{7,64}$/)}).strict(),
  z.object({type:z.literal("custom"), instructions:z.string().trim().min(1).max(4000)}).strict(),
]);

const list = z.array(z.string().max(2000)).max(100);
const reportSchema = z.object({
  status:z.enum(["completed","partial","blocked","failed"]), summary:z.string().max(4000),
  changedFiles:list, findings:list, tests:list, deployment:z.string().max(1000),
  remainingRisks:list, nextSteps:list, requiresUserDecision:z.boolean(),
}).strict();
const strings = {type:"array",items:{type:"string"}};
export const engineeringSchema = {
  type:"object", additionalProperties:false, required:Object.keys(reportSchema.shape),
  properties:{status:{type:"string",enum:reportSchema.shape.status.options},summary:{type:"string"},
    changedFiles:strings,findings:strings,tests:strings,deployment:{type:"string"},
    remainingRisks:strings,nextSteps:strings,requiresUserDecision:{type:"boolean"}},
};

export function parseReport(output?:string) {
  if (!output) return {state:"missing"};
  try {
    return {state:"model_report", data:reportSchema.parse(JSON.parse(output))};
  } catch { return {state:"invalid"}; }
}

// The app decodes and rasterizes uploads before transfer. Never accept file paths or URLs.
function imageKey(project:string, classification:DataClassification, png:Buffer) {
  if (png.length > 1_200_000 || png.length < 57 || png.toString("hex",0,8)!=="89504e470d0a1a0a" ||
      png.readUInt32BE(8)!==13 || png.toString("ascii",12,16)!=="IHDR" ||
      png.toString("hex",png.length-12)!=="0000000049454e44ae426082") throw new Error("INVALID_PNG");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 4096 || height > 4096 || width*height > 8_000_000) throw new Error("INVALID_IMAGE_SIZE");
  return createHash("sha256").update(JSON.stringify([project,classification])).update(png).digest("hex");
}

export async function stageImage(root:string, project:string, classification:DataClassification, base64:string) {
  const png = Buffer.from(base64,"base64");
  if (png.toString("base64") !== base64) throw new Error("INVALID_IMAGE_ENCODING");
  const id = imageKey(project,classification,png);
  const dir = join(root,"images");
  await mkdir(dir,{recursive:true});
  const file = join(dir,id+".png");
  try { await writeFile(file,png,{flag:"wx",flush:true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(file)).equals(png)) throw error;
  }
  return {id,bytes:png.length};
}

export async function nativeInput(client: AppServerTransport, root:string, project:{id:string;path:string},
  options:TurnOptions & {dataClassification:DataClassification}, text:string) {
  const {skills=[],imageIds=[],report} = z.object(optionFields).parse(options);
  if (new Set(skills).size !== skills.length || new Set(imageIds).size !== imageIds.length)
    throw new Error("DUPLICATE_TURN_INPUT");
  const extra:Record<string,unknown>[] = [];
  if (skills.length) {
    const result = await client.request("skills/list",{cwds:[project.path],forceReload:false});
    const entry = z.object({data:z.array(z.object({cwd:z.literal(project.path),errors:z.array(z.unknown()).length(0),
      skills:z.array(z.object({name:z.string(),enabled:z.boolean(),path:z.string()}))})).length(1)}).safeParse(result);
    if (!entry.success) throw new Error("SKILL_INVENTORY_UNVERIFIED");
    for (const name of skills) {
      const match = entry.data.data[0].skills.filter(s=>s.name===name && s.enabled);
      if (match.length!==1 || !isAbsolute(match[0].path)) throw new Error("SKILL_UNAVAILABLE_OR_AMBIGUOUS");
      extra.push({type:"skill",name,path:match[0].path});
    }
    text = skills.map(s=>"$"+s).join(" ")+"\n"+text;
  }
  for (const id of imageIds) {
    const png = await readFile(join(root,"images",id+".png"));
    if (imageKey(project.id,options.dataClassification,png)!==id) throw new Error("IMAGE_SCOPE_OR_HASH_MISMATCH");
    extra.push({type:"image",url:"data:image/png;base64,"+png.toString("base64")});
  }
  return {input:[{type:"text",text},...extra], ...(report ? {outputSchema:engineeringSchema} : {})};
}

export function publicEvidence<T>(input:T): T {
  return JSON.parse(JSON.stringify(input, (_key, value) => typeof value==="string" ? redactString(value) : value));
}
