import crypto from "crypto";
import { config } from "../config.js";
import { getDb } from "../db.js";
import { localDay } from "../lib/time.js";
import { isDay, type Proposal } from "./extract.js";
import { getQuestion, insertQuestion, listTopics, updateQuestion, type Question, type QuestionPatch } from "./store.js";

/** Thrown for bad owner input. Routes turn it into a 400. */
export class InputError extends Error {}

function linkEvidence(questionId: string, entryIds: string[]): void {
  const link = getDb().prepare("INSERT OR IGNORE INTO ctx_evidence (question_id, entry_id) VALUES (?, ?)");
  for (const id of entryIds) link.run(questionId, id);
}

/** IDs of inferred questions the owner has never acted on, so a rebuild may replace them. */
export function untouchedQuestions(): string[] {
  return getDb().prepare(`
    SELECT id FROM ctx_questions q WHERE confirmed = 0 AND merged_into IS NULL
      AND NOT EXISTS (SELECT 1 FROM ctx_decisions WHERE question_id = q.id)
      AND NOT EXISTS (SELECT 1 FROM ctx_feedback WHERE question_id = q.id)
      AND NOT EXISTS (SELECT 1 FROM ctx_connections WHERE question_id = q.id)
      AND NOT EXISTS (SELECT 1 FROM ctx_questions m WHERE m.merged_into = q.id)
  `).pluck().all() as string[];
}

export function discardUntouched(): void {
  const db = getDb();
  for (const id of untouchedQuestions()) {
    db.prepare("DELETE FROM ctx_evidence WHERE question_id = ?").run(id);
    db.prepare("DELETE FROM ctx_changes WHERE question_id = ?").run(id);
    db.prepare("DELETE FROM ctx_questions WHERE id = ?").run(id);
  }
}

/** Applies one inferred update. Owner decisions win, and nothing here can reopen a closed question. */
export function applyProposal(p: Proposal, topicId: string, snapshotId: number): void {
  const db = getDb();
  const marks = p.entry_ids.map(() => "?").join(",");
  const at = db.prepare(`SELECT MAX(event_time) FROM ctx_entries WHERE id IN (${marks})`).pluck().get(...p.entry_ids) as string;
  const latest = db.prepare("SELECT id FROM ctx_entries WHERE event_time = ? AND id IN (" + marks + ")").pluck().get(at, ...p.entry_ids) as string;

  let q = getQuestion(p.question_id!);
  if (!q) {
    insertQuestion(p.question_id!, topicId, p.subject);
    q = getQuestion(p.question_id!)!;
  }
  linkEvidence(q.id, p.entry_ids);
  db.prepare("INSERT INTO ctx_changes (snapshot_id, question_id, entry_id, text, at) VALUES (?, ?, ?, ?, ?)").run(snapshotId, q.id, latest, p.change, at);

  // A backfilled or edited older session adds evidence but doesn't rewind the question
  if (q.last_evidence_at && at < q.last_evidence_at) return;

  // A step the new summaries don't mention keeps what was recorded before
  const patch: QuestionPatch = { last_change: p.change, last_evidence_at: at, trail: { ...q.trail, ...p.trail } };
  if (q.state === "closed") {
    if (p.state !== "closed") patch.review_note = `New evidence since this was closed: ${p.change}`;
    updateQuestion(q.id, patch);
    return;
  }

  const locked = new Set(q.locked);
  const set = <K extends keyof QuestionPatch>(key: K, value: QuestionPatch[K]) => { if (!locked.has(key)) patch[key] = value; };
  if (!q.confirmed) set("subject", p.subject);
  set("stage", p.stage ?? q.stage);
  set("owner", p.owner ?? q.owner);
  set("needs", p.needs);
  set("blocks_someone", p.blocks_someone ? 1 : 0);
  set("next_action", p.next_action ?? q.next_action);
  set("deadline", p.deadline ?? q.deadline);
  set("waiting_on", p.waiting_on ?? (p.state === "waiting" ? q.waiting_on : null));
  set("check_in", p.check_in ?? q.check_in);
  set("kind", p.kind);

  if (q.state === "waiting") patch.trigger_note = p.change;
  if (p.state !== q.state && q.state !== "snoozed") {
    if (!locked.has("state")) {
      patch.state = p.state;
      if (p.state === "closed") Object.assign(patch, { pinned: 0, trigger_note: null, needs: null });
    } else if (p.state === "closed") {
      patch.review_note = `Evidence suggests this is finished: ${p.change}`;
    }
  }
  updateQuestion(q.id, patch);
}

export type ActionInput = Record<string, string | string[] | undefined>;

const LOCKABLE = new Set(["subject", "state", "owner", "next_action", "deadline", "stage", "waiting_on", "check_in"]);

function record(q: Question, action: string, change: QuestionPatch, reason: string | null, meta: object = {}): void {
  const patch: QuestionPatch = {
    ...change,
    confirmed: 1,
    locked: [...new Set([...q.locked, ...Object.keys(change).filter((k) => LOCKABLE.has(k))])],
  };
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, q[k as keyof Question]]));
  updateQuestion(q.id, patch);
  getDb().prepare("INSERT INTO ctx_decisions (question_id, action, before, after, meta, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(q.id, action, JSON.stringify(before), JSON.stringify(patch), JSON.stringify(meta), reason, new Date().toISOString());
}

function moveEvidence(from: string, to: string, entryIds: string[]): string[] {
  const owned = new Set(getDb().prepare("SELECT entry_id FROM ctx_evidence WHERE question_id = ?").pluck().all(from) as string[]);
  const existing = new Set(getDb().prepare("SELECT entry_id FROM ctx_evidence WHERE question_id = ?").pluck().all(to) as string[]);
  const moved = entryIds.filter((id) => owned.has(id));
  for (const id of moved) getDb().prepare("DELETE FROM ctx_evidence WHERE question_id = ? AND entry_id = ?").run(from, id);
  linkEvidence(to, moved);
  // Only what the target gained can be handed back by an undo
  return moved.filter((id) => !existing.has(id));
}

const str = (v: ActionInput[string]) => (Array.isArray(v) ? v[0] : v)?.trim() || null;

function day(v: ActionInput[string], label: string, { future = false } = {}): string {
  const d = str(v);
  if (!isDay(d)) throw new InputError(`${label} must be a date`);
  if (future && d <= localDay()) throw new InputError(`${label} must be after today`);
  return d;
}

/** Owner actions. Each records what it changed so it can be undone. */
export function act(id: string, action: string, input: ActionInput): void {
  getDb().transaction(() => {
    const q = getQuestion(id);
    if (!q) throw new InputError("Question not found");
    const reason = str(input.reason);
    switch (action) {
      case "pin":
        if (q.state === "closed") throw new InputError("Reopen the question before pinning it");
        return record(q, action, { pinned: 1 }, reason);
      case "unpin": return record(q, action, { pinned: 0 }, reason);
      case "confirm": return record(q, action, {
        state: q.state, review_note: null,
        // Confirming an unknown must not stop later evidence from filling it in
        ...(q.owner ? { owner: q.owner } : {}), ...(q.deadline ? { deadline: q.deadline } : {}),
      }, reason);
      case "defer": return record(q, action, { state: "snoozed", snooze_until: day(input.until, "Defer date", { future: true }) }, reason);
      case "wait": return record(q, action, {
        state: "waiting", waiting_on: str(input.waiting_on), trigger_note: null,
        check_in: str(input.check_in) ? day(input.check_in, "Check-in", { future: true }) : null,
      }, reason);
      case "activate": return record(q, action, { state: "active", snooze_until: null, check_in: null, trigger_note: null, review_note: null }, reason);
      case "close": return record(q, action, { state: "closed", pinned: 0, review_note: null, trigger_note: null }, reason);
      case "handoff": return record(q, action, { resume_note: str(input.resume_note) }, reason);
      case "edit": {
        const subject = str(input.subject);
        if (!subject) throw new InputError("Subject is required");
        const topicId = str(input.topic_id) ?? q.topic_id;
        if (!listTopics().some((t) => t.id === topicId)) throw new InputError("Unknown topic");
        const next: QuestionPatch = {
          subject, topic_id: topicId, next_action: str(input.next_action), owner: str(input.owner)?.replace(/^robin$/i, "robin") ?? null,
          deadline: str(input.deadline) ? day(input.deadline, "Deadline") : null,
        };
        // Lock only what actually changed
        return record(q, action, Object.fromEntries(Object.entries(next).filter(([k, v]) => q[k as keyof Question] !== v)), reason);
      }
      case "merge": {
        const target = getQuestion(str(input.into) ?? "");
        if (!target || target.id === q.id) throw new InputError("Choose a different question to merge into");
        const ids = getDb().prepare("SELECT entry_id FROM ctx_evidence WHERE question_id = ?").pluck().all(q.id) as string[];
        const moved = moveEvidence(q.id, target.id, ids);
        return record(q, action, { merged_into: target.id, pinned: 0 }, reason, { target: target.id, moved, removed: ids });
      }
      case "split": {
        const subject = str(input.subject);
        const ids = [input.entry_ids ?? []].flat();
        if (!subject || ids.length === 0) throw new InputError("Name the new question and choose its evidence");
        const created = `q_${crypto.randomBytes(6).toString("hex")}`;
        insertQuestion(created, q.topic_id, subject);
        const moved = moveEvidence(q.id, created, ids);
        const at = getDb().prepare("SELECT MAX(e.event_time) FROM ctx_evidence v JOIN ctx_entries e ON e.id = v.entry_id WHERE v.question_id = ?").pluck().get(created) as string | null;
        updateQuestion(created, { confirmed: 1, locked: ["subject"], last_evidence_at: at });
        return record(q, action, {}, reason, { target: created, moved, removed: moved });
      }
      default: throw new InputError("Unknown action");
    }
  })();
}

/** Undoes the question's most recent decision, restoring only the fields that decision changed. */
export function undo(decisionId: number): void {
  const db = getDb();
  db.transaction(() => {
    const d = db.prepare("SELECT * FROM ctx_decisions WHERE id = ?").get(decisionId) as
      { id: number; question_id: string; action: string; before: string; meta: string; undone_at: string | null } | undefined;
    if (!d || d.undone_at) throw new InputError("Decision not found or already undone");
    const latest = db.prepare("SELECT MAX(id) FROM ctx_decisions WHERE question_id = ? AND undone_at IS NULL").pluck().get(d.question_id);
    if (latest !== d.id) throw new InputError("Undo the newer decision on this question first");
    const meta = JSON.parse(d.meta) as { target?: string; moved?: string[]; removed?: string[] };
    if (meta.target) {
      for (const id of meta.moved ?? []) db.prepare("DELETE FROM ctx_evidence WHERE question_id = ? AND entry_id = ?").run(meta.target, id);
      linkEvidence(d.question_id, meta.removed ?? []);
      if (d.action === "split") updateQuestion(meta.target, { merged_into: d.question_id });
    }
    updateQuestion(d.question_id, JSON.parse(d.before) as QuestionPatch);
    db.prepare("UPDATE ctx_decisions SET undone_at = ? WHERE id = ?").run(new Date().toISOString(), d.id);
  })();
}

/** Marks displayed changes as reviewed and saves the briefing as it was seen. Never touches questions. */
export function acknowledge(changeIds: number[], filter: string): void {
  const db = getDb();
  const now = new Date();
  db.transaction(() => {
    for (const id of changeIds) db.prepare("UPDATE ctx_changes SET acked_at = ? WHERE id = ? AND acked_at IS NULL").run(now.toISOString(), id);
    db.prepare(`INSERT INTO ctx_briefings (snapshot_id, local_day, timezone, context_filter, shown, acked_at)
      VALUES ((SELECT MAX(id) FROM ctx_snapshots), ?, ?, ?, ?, ?)`).run(localDay(now), config.cronTimezone, filter, JSON.stringify(changeIds), now.toISOString());
  })();
}

export const FEEDBACK_VERDICTS = ["useful", "wrong", "already_done", "missed"];

export function giveFeedback(verdict: string, questionId: string | null, reason: string | null): void {
  if (!FEEDBACK_VERDICTS.includes(verdict)) throw new InputError("Unknown feedback");
  if (verdict === "missed" && !reason) throw new InputError("Say what was missed");
  const now = new Date();
  getDb().prepare("INSERT INTO ctx_feedback (question_id, verdict, reason, local_day, at) VALUES (?, ?, ?, ?, ?)")
    .run(questionId, verdict, reason, localDay(now), now.toISOString());
}
