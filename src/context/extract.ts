import fs from "fs";
import path from "path";
import yaml from "js-yaml";
import { config } from "../config.js";
import { generateText } from "../lib/claude.js";
import { TRAIL_STEPS, type Entry, type Question, type QuestionState, type Topic, type Trail } from "./store.js";

export interface Proposal {
  /** Stable ID. New questions get theirs when the result is stored, so later chunks can refer to it. */
  question_id: string | null;
  subject: string;
  kind: "deliverable" | "method";
  state: Exclude<QuestionState, "snoozed">;
  stage: string | null;
  owner: string | null;
  needs: string | null;
  blocks_someone: boolean;
  next_action: string | null;
  deadline: string | null;
  waiting_on: string | null;
  check_in: string | null;
  change: string;
  trail?: Trail;
  entry_ids: string[];
}

export type KnownQuestion = Pick<Question, "id" | "subject" | "kind" | "state" | "stage" | "owner" | "next_action" | "deadline" | "waiting_on"> & {
  decided_by_owner: boolean;
  evidence: string[];
};

export interface ExtractionRequest { topic: Topic; questions: KnownQuestion[]; entries: Entry[] }
export type Extractor = (request: ExtractionRequest) => Promise<Proposal[]>;

const prompt = yaml.load(
  fs.readFileSync(path.join(path.resolve(config.pipelinesDir), "context", "extraction.yaml"), "utf-8")
) as { version: number; system: string };

export const EXTRACTION_VERSION = prompt.version;

const STAGES = ["frame", "explore", "make", "challenge", "decide", "retain"];
const NEEDS = ["decision", "promise", "review"];

function text(v: unknown, max = 400): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
}

export function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

function parseTrail(v: unknown): Trail {
  const steps = (v ?? {}) as Record<string, unknown>;
  return Object.fromEntries(TRAIL_STEPS.flatMap((k) => {
    const step = text(steps[k], 240);
    return step ? [[k, step]] : [];
  }));
}

/** Checks model output against what was sent. A bad ID fails the whole response, so the job is retried. */
export function parseProposals(raw: string, { questions, entries }: ExtractionRequest): Proposal[] {
  const start = raw.indexOf("[");
  const items = JSON.parse(raw.slice(start, raw.lastIndexOf("]") + 1)) as Record<string, unknown>[];
  if (start < 0 || !Array.isArray(items)) throw new Error("extraction did not return an array");
  const entryIds = new Set(entries.map((e) => e.id));
  const questionIds = new Set(questions.map((q) => q.id));
  const earlier = new Set(questions.flatMap((q) => q.evidence));
  const seen = new Set<string>();

  return items.map((i) => {
    // Citing earlier evidence is fair, but only new summaries count as support for an update
    const cited = Array.isArray(i.entry_ids) ? [...new Set(i.entry_ids.map(String))].filter((e) => entryIds.has(e) || !earlier.has(e)) : [];
    if (cited.length === 0 || cited.some((id) => !entryIds.has(id))) throw new Error("extraction cited an unknown entry");
    const id = i.question_id == null ? null : String(i.question_id);
    if (id && (!questionIds.has(id) || seen.has(id))) throw new Error("extraction used an unknown or repeated question ID");
    if (id) seen.add(id);
    const subject = text(i.subject, 160);
    const change = text(i.change);
    if (!subject || !change) throw new Error("extraction omitted subject or change");
    if (!["active", "waiting", "closed"].includes(String(i.state))) throw new Error("extraction returned an unknown state");
    const owner = text(i.owner, 80);
    return {
      question_id: id,
      subject,
      change,
      kind: i.kind === "method" ? "method" : "deliverable",
      state: i.state as Proposal["state"],
      stage: STAGES.includes(String(i.stage)) ? String(i.stage) : null,
      owner: owner?.toLowerCase() === "robin" ? "robin" : owner,
      needs: NEEDS.includes(String(i.needs)) ? String(i.needs) : null,
      blocks_someone: i.blocks_someone === true,
      next_action: text(i.next_action),
      deadline: isDay(i.deadline) ? i.deadline : null,
      waiting_on: text(i.waiting_on, 160),
      check_in: isDay(i.check_in) ? i.check_in : null,
      trail: parseTrail(i.trail),
      entry_ids: cited,
    };
  });
}

export const claudeExtractor: Extractor = async (request) => {
  const { topic, questions, entries } = request;
  const input = {
    topic: { name: topic.name, active_question: topic.active_question, outcome: topic.outcome, look_for: topic.look_for, leave_out: topic.leave_out },
    questions,
    new_summaries: entries.map((e) => ({ id: e.id, time: e.event_time, project: e.project, summary: e.summary, paths: e.refs.slice(0, 10) })),
  };
  const raw = await generateText(JSON.stringify(input, null, 1), prompt.system, { maxTokens: 16000 });
  return parseProposals(raw, request);
};
