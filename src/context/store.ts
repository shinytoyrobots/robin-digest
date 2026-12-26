import { getDb } from "../db.js";

export type Context = "work" | "personal";
export type Filter = Context | "all";
export type QuestionState = "active" | "waiting" | "snoozed" | "closed";

export interface Topic {
  id: string;
  version: number;
  name: string;
  context: Context;
  visibility: "active" | "watch" | "muted";
  aliases: string[];
  projects: string[];
  paths: string[];
  look_for: string | null;
  leave_out: string | null;
  active_question: string | null;
  outcome: string | null;
  review_date: string | null;
}

export interface Entry {
  id: string;
  file: string;
  revision: string;
  event_time: string;
  observed_at: string;
  session_id: string | null;
  project: string | null;
  summary: string;
  refs: string[];
  topic_id: string | null;
  excluded: number;
  available: number;
}

/** How a question got to where it is, as the session notes tell it. A missing step was never recorded. */
export const TRAIL_STEPS = ["ask", "frame", "make", "test", "decide", "reuse"] as const;
export type Trail = Partial<Record<(typeof TRAIL_STEPS)[number], string>>;

export interface Question {
  id: string;
  topic_id: string;
  subject: string;
  kind: string;
  state: QuestionState;
  pinned: number;
  stage: string | null;
  owner: string | null;
  needs: string | null;
  blocks_someone: number;
  next_action: string | null;
  deadline: string | null;
  snooze_until: string | null;
  check_in: string | null;
  waiting_on: string | null;
  resume_note: string | null;
  last_change: string | null;
  last_evidence_at: string | null;
  trail: Trail;
  /** Something the owner should settle: evidence that conflicts with their decision, or a proposed reopening. */
  review_note: string | null;
  /** Set when new evidence arrives on a waiting question. */
  trigger_note: string | null;
  confirmed: number;
  /** Fields the owner set. Imported evidence never overwrites them. */
  locked: string[];
  merged_into: string | null;
  created_at: string;
  updated_at: string;
}

export function getState(key: string): string | null {
  const row = getDb().prepare("SELECT value FROM ctx_state WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setState(key: string, value: string | null): void {
  if (value === null) getDb().prepare("DELETE FROM ctx_state WHERE key = ?").run(key);
  else getDb().prepare("INSERT INTO ctx_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

type Row = Record<string, unknown>;
const list = (v: unknown) => JSON.parse(v as string) as string[];
const toTopic = (r: Row) => ({ ...r, aliases: list(r.aliases), projects: list(r.projects), paths: list(r.paths) }) as unknown as Topic;
export const toEntry = (r: Row) => ({ ...r, refs: list(r.refs) }) as unknown as Entry;
const toQuestion = (r: Row) => ({ ...r, locked: list(r.locked), trail: JSON.parse((r.trail as string | null) ?? "{}") as Trail }) as unknown as Question;

export function listTopics(): Topic[] {
  return (getDb().prepare("SELECT * FROM ctx_topics ORDER BY context DESC, name").all() as Row[]).map(toTopic);
}

export function listQuestions(): Question[] {
  return (getDb().prepare("SELECT * FROM ctx_questions WHERE merged_into IS NULL").all() as Row[]).map(toQuestion);
}

/** Follows merges, so an old ID always reaches the live question. */
export function getQuestion(id: string): Question | null {
  const get = getDb().prepare("SELECT * FROM ctx_questions WHERE id = ?");
  let row = get.get(id) as Row | undefined;
  for (let hops = 0; row?.merged_into && hops < 20; hops++) row = get.get(row.merged_into) as Row | undefined;
  return row ? toQuestion(row) : null;
}

export function getEvidence(questionId: string): Entry[] {
  return (getDb().prepare(
    "SELECT e.* FROM ctx_evidence v JOIN ctx_entries e ON e.id = v.entry_id WHERE v.question_id = ? ORDER BY e.event_time DESC"
  ).all(questionId) as Row[]).map(toEntry);
}

const QUESTION_COLUMNS = new Set([
  "topic_id", "subject", "kind", "state", "pinned", "stage", "owner", "needs", "blocks_someone", "next_action", "deadline",
  "snooze_until", "check_in", "waiting_on", "resume_note", "last_change", "last_evidence_at", "review_note", "trigger_note",
  "confirmed", "locked", "merged_into", "trail",
]);

export type QuestionPatch = Partial<Omit<Question, "id" | "created_at" | "updated_at">>;

export function updateQuestion(id: string, patch: QuestionPatch): void {
  const keys = Object.keys(patch);
  for (const k of keys) if (!QUESTION_COLUMNS.has(k)) throw new Error(`Unknown question column: ${k}`);
  const values = keys.map((k) => {
    const v = patch[k as keyof QuestionPatch];
    return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
  });
  getDb().prepare(`UPDATE ctx_questions SET ${keys.map((k) => `${k} = ?, `).join("")}updated_at = ? WHERE id = ?`)
    .run(...values, new Date().toISOString(), id);
}

export function insertQuestion(id: string, topicId: string, subject: string): void {
  const now = new Date().toISOString();
  getDb().prepare("INSERT INTO ctx_questions (id, topic_id, subject, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, topicId, subject, now, now);
}
