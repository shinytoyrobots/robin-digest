import { getDb } from "../db.js";
import { localDay } from "../lib/time.js";
import { listQuestions, listTopics, type Filter, type Question, type Topic } from "./store.js";

export interface Pick { question: Question; topic: Topic; why: string }
export interface Direction { needsMe: Pick[]; resume: Pick | null; waiting: Pick[]; more: Pick[] }

/** Suggestions shown before "more", on top of every confirmed deadline. */
const OTHER_SUGGESTIONS = 3;

export const isTriggered = (q: Question, today: string) => q.trigger_note !== null || (q.check_in !== null && q.check_in <= today);
const isMine = (q: Question) => q.owner === null || q.owner === "robin";
export const hasConfirmedDeadline = (q: Question) => q.deadline !== null && q.locked.includes("deadline");

/** Questions that may appear at all: right context, not closed, not deferred, and not suppressed by the topic. */
export function visibleQuestions(filter: Filter, today = localDay()): Pick[] {
  const topics = new Map(listTopics().map((t) => [t.id, t]));
  return listQuestions().flatMap((question) => {
    const topic = topics.get(question.topic_id)!;
    if (filter !== "all" && topic.context !== filter) return [];
    if (question.state === "closed") return [];
    if (question.state === "snoozed" && (question.snooze_until ?? "") > today) return [];
    // Muting hides discovery, not obligations the owner confirmed
    if (topic.visibility === "muted" && !hasConfirmedDeadline(question)) return [];
    if (topic.visibility === "watch" && !(question.deadline || question.pinned || question.state === "waiting")) return [];
    return [{ question, topic, why: "" }];
  });
}

export function selectDirection(filter: Filter, today = localDay()): Direction {
  const all = visibleQuestions(filter, today);
  const waiting = all.filter(({ question: q }) => q.state === "waiting" && isTriggered(q, today))
    .map((p) => ({ ...p, why: p.question.trigger_note ? "New evidence arrived" : `Check-in due ${p.question.check_in}` }));

  const open = all.filter(({ question: q }) => q.state !== "waiting" && isMine(q));
  const rank = ({ question: q }: Pick): number =>
    hasConfirmedDeadline(q) ? 0 : q.blocks_someone ? 1 : q.deadline ? 2 : q.pinned ? 3 : 4;
  const why = ({ question: q }: Pick): string => [
    hasConfirmedDeadline(q) ? `Due ${q.deadline}` : q.deadline ? `Possible deadline ${q.deadline}` : null,
    q.blocks_someone ? "Someone is waiting on you" : null,
    q.needs ? `Needs your ${q.needs}` : null,
    q.pinned ? "Pinned" : null,
  ].filter(Boolean).join(" · ");

  const recency = (a: Pick, b: Pick) => (b.question.last_evidence_at ?? "").localeCompare(a.question.last_evidence_at ?? "");
  const needs = open.filter(({ question: q }) => q.needs || q.deadline || q.blocks_someone)
    .sort((a, b) => rank(a) - rank(b) || (a.question.deadline ?? "9").localeCompare(b.question.deadline ?? "9") || recency(a, b))
    .map((p) => ({ ...p, why: why(p) }));

  const obligations = needs.filter((p) => hasConfirmedDeadline(p.question));
  // A pinned piece of work claims Resume, so a quiet manuscript outranks a busy project
  const resumable = open.filter(({ question: q }) => !hasConfirmedDeadline(q) && (q.pinned || q.next_action || q.resume_note))
    .sort((a, b) => b.question.pinned - a.question.pinned || recency(a, b));

  const picked: Pick[] = [];
  const usedTopics = new Set<string>();
  const others = needs.filter((p) => !obligations.includes(p) && !p.question.pinned);
  // One per topic first, then fill, so one busy project can't take every place
  for (const distinct of [true, false]) {
    for (const p of others) {
      if (picked.length >= OTHER_SUGGESTIONS - 1 || picked.includes(p) || (distinct && usedTopics.has(p.topic.id))) continue;
      picked.push(p);
      usedTopics.add(p.topic.id);
    }
  }
  const free = resumable.filter((p) => !picked.some((x) => x.question.id === p.question.id));
  const best = free.find((p) => p.question.pinned) ?? free.find((p) => !usedTopics.has(p.topic.id)) ?? free[0];
  const resume = best ? { ...best, why: best.question.pinned ? "Pinned" : "Most recent work with a next step" } : null;

  const needsMe = [...obligations, ...picked];
  const shown = new Set([...needsMe, ...waiting, ...(resume ? [resume] : [])].map((p) => p.question.id));
  const more = open.filter((p) => !shown.has(p.question.id)).sort((a, b) => rank(a) - rank(b) || recency(a, b)).map((p) => ({ ...p, why: why(p) }));
  return { needsMe, resume, waiting, more };
}

/** Closed questions worth keeping in sight, newest first. */
export function recentlyClosed(filter: Filter, limit = 5): Pick[] {
  const topics = new Map(listTopics().map((t) => [t.id, t]));
  return listQuestions()
    .filter((q) => q.state === "closed")
    .map((question) => ({ question, topic: topics.get(question.topic_id)!, why: "" }))
    .filter(({ topic }) => (filter === "all" || topic.context === filter) && topic.visibility === "active")
    .sort((a, b) => (b.question.last_evidence_at ?? b.question.updated_at).localeCompare(a.question.last_evidence_at ?? a.question.updated_at))
    .slice(0, limit);
}

export interface ChangeGroup { question: Question; topic: Topic; changes: { id: number; text: string; at: string }[] }

/** Unreviewed changes grouped by question, newest first. Conflicts come first and stay until settled. */
export function sinceLastVisit(filter: Filter): ChangeGroup[] {
  const topics = new Map(listTopics().map((t) => [t.id, t]));
  const changes = getDb().prepare("SELECT id, question_id, text, at FROM ctx_changes WHERE acked_at IS NULL ORDER BY at DESC, id DESC").all() as
    { id: number; question_id: string; text: string; at: string }[];
  const merged = new Map((getDb().prepare("SELECT id, merged_into FROM ctx_questions WHERE merged_into IS NOT NULL").all() as { id: string; merged_into: string }[])
    .map((r) => [r.id, r.merged_into]));
  const groups = new Map<string, ChangeGroup>();
  const questions = new Map(listQuestions().map((q) => [q.id, q]));
  const group = (q: Question) => {
    if (!groups.has(q.id)) groups.set(q.id, { question: q, topic: topics.get(q.topic_id)!, changes: [] });
    return groups.get(q.id)!;
  };
  for (const q of questions.values()) if (q.review_note) group(q);
  for (const c of changes) {
    let id = c.question_id;
    while (merged.has(id)) id = merged.get(id)!;
    const q = questions.get(id);
    if (q) group(q).changes.push({ id: c.id, text: c.text, at: c.at });
  }
  return [...groups.values()]
    .filter((g) => (filter === "all" || g.topic.context === filter) && g.topic.visibility !== "muted")
    .sort((a, b) => Number(b.question.review_note !== null) - Number(a.question.review_note !== null)
      || (b.changes[0]?.at ?? "").localeCompare(a.changes[0]?.at ?? ""));
}
