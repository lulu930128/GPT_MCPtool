import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const label = z.string().trim().min(1).max(120);
export const practiceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,119}$/);
export const studySkill = z.enum(["vocabulary", "grammar", "reading", "writing", "listening", "speaking", "mixed"]);
export const level = z.enum(["A1", "A2", "B1", "B2", "C1", "C2"]);
const option = z.string().trim().min(1).max(500);
export const draftSchema = z.object({
  practice_id: practiceId, title: label, skill: studySkill,
  mode: z.enum(["practice", "test", "diagnostic"]).optional(),
  generator: label, level: level.optional(), goal: label.optional(), topic: label.optional(),
  passage: z.string().max(16000).optional(), transcript: z.string().max(16000).optional(),
  audio_ref: z.string().max(200).optional(), source_ref: z.string().max(500).optional(),
  questions: z.array(z.object({
    key, prompt: z.string().min(1).max(2000), focus: label,
    kind: z.enum(["choice", "exact", "open"]), options: z.record(key, option).optional(),
    accepted: z.array(option).max(10).optional(), explanation: z.string().min(1).max(1500),
    item_id: z.string().min(8).max(120).optional(), word_limit: z.number().int().min(1).max(1000).optional(),
  }).strict()).min(1).max(40),
}).strict();

export const answers = z.record(key, z.object({
  text: z.string().max(16000), hint_used: z.boolean().optional(), transcript_viewed: z.boolean().optional(),
  replay_count: z.number().int().min(0).max(1000).optional(),
}).strict());

export const completionSchema = z.object({
  practice_id: practiceId,
  assessor: label.optional(),
  grades: z.record(key, z.object({
    result: z.enum(["correct", "partial", "wrong", "void", "unscored"]),
    rationale: z.string().min(1).max(2000),
  }).strict()).optional(),
}).strict();
export type Completion = z.infer<typeof completionSchema>;
