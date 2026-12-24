import { getDb } from "../db.js";
import { InputError } from "./questions.js";
import { mentions } from "./sessions.js";
import { getEvidence, type Filter } from "./store.js";
import { visibleQuestions, type Pick } from "./select.js";

export interface Connection extends Pick {
  snippet: { id: number; insight: string; source: string; url: string };
  shared: string[];
  evidence: string | null;
}

const STOP = new Set(("about above after again against also always among another because been before being between both cannot could does doing done down " +
  "each even every from have having here into itself just know like made make making many more most much must need needs never next only other over rather " +
  "really same should since some something still such than that their them then there these they thing things this those through under until used using very " +
  "want well were what when where which while will with without work working would your robin people says said means").split(" "));

function terms(text: string): Set<string> {
  const words = text.toLowerCase().normalize("NFKD").match(/[a-z][a-z0-9]{3,}/g) ?? [];
  return new Set(words.map((w) => w.replace(/(?<=[a-z]{3})(ies|s)$/, (m) => (m === "ies" ? "y" : ""))).filter((w) => !STOP.has(w)));
}

/**
 * The best single link between this week's snippets and an open question, or null. No model call: a link needs
 * at least two uncommon shared terms, or a named alias plus one. Computed on read, so closing or
 * muting a question removes its link immediately.
 */
export function topConnection(filter: Filter): Connection | null {
  const db = getDb();
  const snippets = db.prepare(`
    SELECT s.id, s.key_insight AS insight, s.source_name AS source, s.source_url AS url,
      d.created_at > datetime('now', '-2 days') AS recent
    FROM snippets s JOIN digests d ON d.id = s.digest_id WHERE d.created_at > datetime('now', '-14 days')
  `).all() as (Connection["snippet"] & { recent: number })[];
  const docs = snippets.map((s) => ({ s, terms: terms(s.insight) }));
  const frequency = new Map<string, number>();
  for (const d of docs) for (const t of d.terms) frequency.set(t, (frequency.get(t) ?? 0) + 1);
  const common = Math.max(3, docs.length * 0.05);
  const judged = new Set((db.prepare("SELECT snippet_id || ':' || question_id FROM ctx_connections").pluck().all()) as string[]);

  let best: { score: number; connection: Connection } | null = null;
  for (const p of visibleQuestions(filter)) {
    if (p.topic.visibility !== "active") continue;
    const wanted = terms([p.question.subject, p.question.next_action, p.topic.active_question].filter(Boolean).join(" "));
    for (const { s, terms: have } of docs) {
      if (!s.recent || judged.has(`${s.id}:${p.question.id}`)) continue;
      const shared = [...wanted].filter((t) => have.has(t) && frequency.get(t)! <= common);
      const alias = p.topic.aliases.find((a) => mentions(s.insight, a));
      if (shared.length + (alias ? 1 : 0) < 2) continue;
      const score = shared.reduce((sum, t) => sum + Math.log(docs.length / frequency.get(t)! + 1), 0) + (alias ? 3 : 0);
      if (!best || score > best.score) {
        const { id, insight, source, url } = s;
        best = { score, connection: { ...p, snippet: { id, insight, source, url }, shared: alias ? [alias, ...shared] : shared, evidence: null } };
      }
    }
  }
  if (!best) return null;
  return { ...best.connection, evidence: getEvidence(best.connection.question.id)[0]?.summary ?? null };
}

export function judgeConnection(snippetId: number, questionId: string, verdict: string, reason: string | null): void {
  if (!["saved", "dismissed"].includes(verdict)) throw new InputError("Unknown verdict");
  const exists = getDb().prepare("SELECT (SELECT COUNT(*) FROM snippets WHERE id = ?) + (SELECT COUNT(*) FROM ctx_questions WHERE id = ?)").pluck().get(snippetId, questionId);
  if (exists !== 2) throw new InputError("Unknown snippet or question");
  getDb().prepare("INSERT OR REPLACE INTO ctx_connections (snippet_id, question_id, verdict, reason, at) VALUES (?, ?, ?, ?, ?)")
    .run(snippetId, questionId, verdict, reason, new Date().toISOString());
}

export function savedReading(questionId: string): { insight: string; source: string; url: string }[] {
  return getDb().prepare(`SELECT s.key_insight AS insight, s.source_name AS source, s.source_url AS url
    FROM ctx_connections c JOIN snippets s ON s.id = c.snippet_id WHERE c.question_id = ? AND c.verdict = 'saved' ORDER BY c.at DESC`)
    .all(questionId) as { insight: string; source: string; url: string }[];
}
