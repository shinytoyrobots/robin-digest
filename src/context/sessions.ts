import crypto from "crypto";
import yaml from "js-yaml";
import type { Topic } from "./store.js";

export interface SessionEntry {
  id: string;
  session_id: string | null;
  event_time: string;
  project: string | null;
  summary: string;
  refs: string[];
  revision: string;
}

const SCHEMA = "session-record@1";

/** The repository name, since a git worktree reports its own folder name as the project. */
function projectName(workspace: { project?: unknown; repo?: unknown } | undefined): string | null {
  const repo = typeof workspace?.repo === "string" ? workspace.repo.match(/([^/:]+?)(?:\.git)?\/?$/)?.[1] : undefined;
  return repo ?? (workspace?.project ? String(workspace.project) : null);
}

/** Parses one Rutter day file. Throws when the file isn't a session record this version understands. */
export function parseSessionFile(text: string): SessionEntry[] {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error("no frontmatter");
  // CORE_SCHEMA keeps timestamps as strings
  const doc = yaml.load(match[1], { schema: yaml.CORE_SCHEMA }) as { schema?: string; sessions?: unknown[] } | null;
  if (doc?.schema !== SCHEMA) throw new Error(`unsupported schema ${String(doc?.schema)}`);
  return (doc.sessions ?? []).map((raw) => {
    const s = raw as { id?: unknown; session_id?: unknown; time?: unknown; summary?: unknown; refs?: { path?: unknown }[]; workspace?: { project?: unknown; repo?: unknown } };
    if (!s.id || typeof s.summary !== "string" || Number.isNaN(Date.parse(String(s.time)))) throw new Error("entry without id, time or summary");
    const refs = (s.refs ?? []).map((r) => String(r.path ?? "")).filter(Boolean);
    const project = projectName(s.workspace);
    return {
      id: String(s.id),
      session_id: s.session_id ? String(s.session_id) : null,
      event_time: new Date(String(s.time)).toISOString(),
      project,
      summary: s.summary,
      refs,
      revision: crypto.createHash("sha256").update(JSON.stringify([s.summary, refs, project])).digest("hex").slice(0, 16),
    };
  });
}

const NOISE_PREFIXES = ["AI/", "_index/", "Meta/"];
const DASHBOARD_FILES = new Set([
  "Notes/Reference/daily-dashboard-plan.md",
  "Notes/Reference/daily-work-process.md",
  "assets/daily-desk.html",
]);

/** Drops noise paths. `excluded` is true only when an entry had paths and all of them were noise. */
export function filterRefs(refs: string[], topics: Topic[]): { refs: string[]; excluded: boolean } {
  const dashboardWanted = topics.some((t) => t.visibility === "active" && t.projects.includes("robin-digest"));
  const kept = refs.filter((r) =>
    !NOISE_PREFIXES.some((p) => r.startsWith(p)) && (dashboardWanted || !DASHBOARD_FILES.has(r)));
  return { refs: kept, excluded: refs.length > 0 && kept.length === 0 };
}

export function mentions(text: string, phrase: string): boolean {
  const escaped = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Picks a topic by the most specific evidence: referenced path, then project, then a name in the summary. */
export function routeEntry(entry: Pick<SessionEntry, "refs" | "project" | "summary">, topics: Topic[]): string | null {
  let best: { id: string; score: number } | null = null;
  for (const t of topics) {
    const path = Math.max(0, ...t.paths.filter((p) => p && entry.refs.some((r) => r.startsWith(p))).map((p) => p.length));
    const alias = Math.max(0, ...[t.name, ...t.aliases].filter((a) => mentions(entry.summary, a)).map((a) => a.length));
    const score = path ? 20_000 + path : entry.project && t.projects.includes(entry.project) ? 10_000 : alias;
    if (score > 0 && (!best || score > best.score)) best = { id: t.id, score };
  }
  return best?.id ?? null;
}
