import { getDb } from "../db.js";
import { isDay } from "./extract.js";
import { batchForReplay, extractable, queueJob } from "./importer.js";
import { InputError } from "./questions.js";
import { filterRefs, routeEntry } from "./sessions.js";
import { listTopics, toEntry, type Entry, type Topic } from "./store.js";

const REPLAY_DAYS = 14;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "") || null;
const names = (v: unknown): string[] =>
  [...new Set((Array.isArray(v) ? v.map(String) : String(v ?? "").split(/[\n,]/)).map((s) => s.trim()).filter(Boolean))];

/** Validates form or JSON input. The ID is allocated once and survives renames. */
export function parseTopic(input: Record<string, unknown>): Topic {
  const name = text(input.name);
  if (!name) throw new InputError("Topic name is required");
  const id = text(input.id) ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new InputError("Topic ID must be lowercase letters, digits and hyphens");
  const context = input.context, visibility = input.visibility ?? "active";
  if (context !== "work" && context !== "personal") throw new InputError("Choose Work or Personal");
  if (visibility !== "active" && visibility !== "watch" && visibility !== "muted") throw new InputError("Unknown visibility");
  const reviewDate = text(input.review_date);
  if (reviewDate && !isDay(reviewDate)) throw new InputError("Review date must be a date");
  return {
    id, version: 1, name, context, visibility, review_date: reviewDate,
    aliases: names(input.aliases), projects: names(input.projects), paths: names(input.paths),
    look_for: text(input.look_for), leave_out: text(input.leave_out),
    active_question: text(input.active_question), outcome: text(input.outcome),
  };
}

export interface TopicPreview { gained: Entry[]; lost: Entry[]; toExtract: number; questions: number; contextChanged: boolean }

function replayEntries(): Entry[] {
  const since = new Date(Date.now() - REPLAY_DAYS * 86_400_000).toISOString();
  return (getDb().prepare(`SELECT * FROM ctx_entries WHERE available = 1
    AND (event_time >= ? OR id IN (SELECT entry_id FROM ctx_evidence)) ORDER BY event_time`).all(since) as Record<string, unknown>[]).map(toEntry);
}

function reroute(next: Topic): { entry: Entry; to: string | null }[] {
  const topics = [...listTopics().filter((t) => t.id !== next.id), next];
  return replayEntries().flatMap((entry) => {
    const to = filterRefs(entry.refs, topics).excluded || entry.excluded ? null : routeEntry(entry, topics);
    return to === entry.topic_id ? [] : [{ entry, to }];
  });
}

const wasExtracted = (entry: Entry, topicId: string) => getDb()
  .prepare("SELECT 1 FROM ctx_jobs WHERE entry_id = ? AND revision = ? AND topic_id = ?").get(entry.id, entry.revision, topicId) !== undefined;

/** Entries this topic would send for extraction that it hasn't sent before. */
function unsent(next: Topic, moves: { entry: Entry; to: string | null }[]): Entry[] {
  if (!extractable(next)) return [];
  const moved = new Set(moves.map((m) => m.entry.id));
  const staying = replayEntries().filter((e) => e.topic_id === next.id && !moved.has(e.id));
  return [...moves.filter((m) => m.to === next.id).map((m) => m.entry), ...staying].filter((e) => !wasExtracted(e, next.id));
}

/** What saving would do, so the owner can decide before any newly matched summary is sent to the model. */
export function previewTopic(next: Topic): TopicPreview {
  const current = listTopics().find((t) => t.id === next.id);
  const moves = reroute(next);
  return {
    gained: moves.filter((m) => m.to === next.id).map((m) => m.entry),
    lost: moves.filter((m) => m.entry.topic_id === next.id).map((m) => m.entry),
    toExtract: unsent(next, moves).length,
    questions: getDb().prepare("SELECT COUNT(*) FROM ctx_questions WHERE topic_id = ? AND merged_into IS NULL AND state != 'closed'").pluck().get(next.id) as number,
    contextChanged: current !== undefined && current.context !== next.context,
  };
}

/** Saves a new version and re-routes retained evidence. Existing questions and decisions stay as they are. */
export function saveTopic(next: Topic): void {
  const db = getDb();
  db.transaction(() => {
    const now = new Date();
    const moves = reroute(next);
    const send = unsent(next, moves);
    const version = ((db.prepare("SELECT version FROM ctx_topics WHERE id = ?").pluck().get(next.id) as number | undefined) ?? 0) + 1;
    const row = { ...next, version, aliases: JSON.stringify(next.aliases), projects: JSON.stringify(next.projects), paths: JSON.stringify(next.paths) };
    db.prepare(`
      INSERT INTO ctx_topics (id, version, name, context, visibility, aliases, projects, paths, look_for, leave_out, active_question, outcome, review_date)
      VALUES (@id, @version, @name, @context, @visibility, @aliases, @projects, @paths, @look_for, @leave_out, @active_question, @outcome, @review_date)
      ON CONFLICT(id) DO UPDATE SET version = excluded.version, name = excluded.name, context = excluded.context, visibility = excluded.visibility,
        aliases = excluded.aliases, projects = excluded.projects, paths = excluded.paths, look_for = excluded.look_for, leave_out = excluded.leave_out,
        active_question = excluded.active_question, outcome = excluded.outcome, review_date = excluded.review_date
    `).run(row);
    db.prepare("INSERT INTO ctx_topic_history (topic_id, version, definition, saved_at) VALUES (?, ?, ?, ?)").run(next.id, version, JSON.stringify({ ...next, version }), now.toISOString());
    for (const m of moves) db.prepare("UPDATE ctx_entries SET topic_id = ? WHERE id = ?").run(m.to, m.entry.id);
    if (send.length > 0) {
      const batchId = batchForReplay(now);
      for (const e of send) queueJob(batchId, e, next.id);
    }
  })();
}

/** Changes visibility at once. Unmuting doesn't send anything until the topic is saved with a preview. */
export function setVisibility(id: string, visibility: string): void {
  if (!["active", "watch", "muted"].includes(visibility)) throw new InputError("Unknown visibility");
  if (getDb().prepare("UPDATE ctx_topics SET visibility = ? WHERE id = ?").run(visibility, id).changes === 0) throw new InputError("Unknown topic");
}

/** Recent sessions no topic claims. They are kept but never sent to the model. */
export function unfamiliarEntries(): Entry[] {
  const since = new Date(Date.now() - REPLAY_DAYS * 86_400_000).toISOString();
  return (getDb().prepare("SELECT * FROM ctx_entries WHERE topic_id IS NULL AND excluded = 0 AND available = 1 AND event_time >= ? ORDER BY event_time DESC")
    .all(since) as Record<string, unknown>[]).map(toEntry);
}
