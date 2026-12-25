import "./setup.js";
import { getDb } from "../src/db.js";
import type { ExtractionRequest, Proposal } from "../src/context/extract.js";
import type { ImportDeps } from "../src/context/importer.js";
import { parseTopic, saveTopic } from "../src/context/topics.js";
import type { VaultFile, VaultSource } from "../src/context/vault.js";

export const NOW = new Date();
export const dayFile = (daysAgo: number) => `_librarian/sessions/${new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10)}.md`;

export interface FakeEntry { id: string; summary: string; refs?: string[]; project?: string; repo?: string; time?: string }

export function sessionFile(entries: FakeEntry[]): string {
  const rows = entries.map((e) => `  - id: ${e.id}
    session_id: s-${e.id}
    time: '${e.time ?? new Date(NOW.getTime() - 3_600_000).toISOString()}'
    summary: ${JSON.stringify(e.summary)}
    refs: ${JSON.stringify((e.refs ?? []).map((path) => ({ path, hash: "x" })))}
    workspace:
      project: ${e.project ?? "alpha"}${e.repo ? `\n      repo: '${e.repo}'` : ""}`).join("\n");
  return `---\ncollection: librarian.sessions\nschema: session-record@1\nday: '2026-01-01'\nsessions:\n${rows}\n---\n# Sessions\n`;
}

/** An in-memory vault. Changing `files` and calling `commit` moves the head. */
export class FakeVault implements VaultSource {
  files = new Map<string, string>();
  sha = "c0";
  heads = 0;
  listings = 0;
  failBlob = false;
  constructor(files: Record<string, string> = {}) { this.files = new Map(Object.entries(files)); }
  commit(sha: string, files: Record<string, string | null> = {}): void {
    for (const [p, body] of Object.entries(files)) body === null ? this.files.delete(p) : this.files.set(p, body);
    this.sha = sha;
  }
  async head(etag: string | null) { this.heads++; return etag === this.sha ? null : { sha: this.sha, etag: this.sha }; }
  async listSessions(): Promise<VaultFile[]> { this.listings++; return [...this.files].map(([path, body]) => ({ path, sha: Buffer.from(body).toString("base64") })); }
  async readBlob(sha: string) { if (this.failBlob) throw new Error("network down"); return Buffer.from(sha, "base64").toString(); }
}

export const proposal = (over: Partial<Proposal> & { entry_ids: string[] }): Proposal => ({
  question_id: null, subject: "Question", kind: "deliverable", state: "active", stage: null, owner: "robin", needs: null, blocks_someone: false,
  next_action: "Next step", deadline: null, waiting_on: null, check_in: null, change: "Something changed", ...over,
});

/** Default extractor: one question per entry, named after its summary, reusing a question with the same name. */
export class FakeExtractor {
  calls: ExtractionRequest[] = [];
  sent: string[] = [];
  fail: (r: ExtractionRequest) => boolean = () => false;
  make: (r: ExtractionRequest) => Proposal[] = (r) => r.entries.map((e) => proposal({
    question_id: r.questions.find((q) => q.subject === e.summary)?.id ?? null, subject: e.summary, change: `Changed: ${e.summary}`, entry_ids: [e.id],
  }));
  run = async (r: ExtractionRequest) => {
    this.calls.push(r);
    if (this.fail(r)) throw new Error("model unavailable");
    this.sent.push(...r.entries.map((e) => e.id));
    return this.make(r);
  };
}

export function deps(vault: FakeVault, extractor: FakeExtractor, over: Partial<ImportDeps> = {}): Partial<ImportDeps> {
  return { vault, extract: extractor.run, chunkSize: 5, ...over };
}

export function reset(): void {
  const db = getDb();
  db.pragma("foreign_keys = OFF");
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ctx_%'").pluck().all() as string[]) db.exec(`DELETE FROM ${t}`);
  db.exec("DELETE FROM snippets; DELETE FROM digests; DELETE FROM pipelines;");
  db.pragma("foreign_keys = ON");
}

export const topic = (over: Record<string, unknown> = {}) => saveTopic(parseTopic({ name: "Alpha", context: "work", projects: ["alpha"], ...over }));
export const later = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);

export function addSnippet(insight: string, others: string[] = []): number {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO pipelines (id, name, curation_prompt) VALUES ('p', 'P', 'x')").run();
  const digest = db.prepare("INSERT INTO digests (pipeline_id, title) VALUES ('p', 'D')").run().lastInsertRowid;
  const insert = db.prepare("INSERT INTO snippets (digest_id, key_insight, source_url, source_name) VALUES (?, ?, 'https://s.example/a', 'Source')");
  for (const o of others) insert.run(digest, o);
  return Number(insert.run(digest, insight).lastInsertRowid);
}
