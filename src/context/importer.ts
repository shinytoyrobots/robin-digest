import crypto from "crypto";
import { config } from "../config.js";
import { getDb } from "../db.js";
import { concurrent } from "../lib/concurrency.js";
import { localDay } from "../lib/time.js";
import { claudeExtractor, EXTRACTION_VERSION, type Extractor, type KnownQuestion, type Proposal } from "./extract.js";
import { applyProposal, discardUntouched, untouchedQuestions } from "./questions.js";
import { filterRefs, parseSessionFile, routeEntry, type SessionEntry } from "./sessions.js";
import { getState, listQuestions, listTopics, setState, toEntry, type Entry, type Topic } from "./store.js";
import { githubVault, type VaultSource } from "./vault.js";

const COOLDOWN_MS = 90 * 1000;
const LEASE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const BOOTSTRAP_DAYS = 7;
const CLOSED_MEMORY_DAYS = 90;
const MAX_KNOWN_QUESTIONS = 60;

export interface ImportDeps { vault: VaultSource; extract: Extractor; now: () => Date; chunkSize: number }
const defaults: ImportDeps = { vault: githubVault, extract: claudeExtractor, now: () => new Date(), chunkSize: 12 };

type Batch = { id: number; head_sha: string; rebuild: number };
type Job = { id: number; entry_id: string; topic_id: string; attempts: number };

const daysAgo = (now: Date, days: number) => new Date(now.getTime() - days * 86_400_000);

function openBatch(): Batch | undefined {
  return getDb().prepare("SELECT id, head_sha, rebuild FROM ctx_batches WHERE published_at IS NULL ORDER BY id LIMIT 1").get() as Batch | undefined;
}

export function queueJob(batchId: number, entry: Pick<Entry, "id" | "revision">, topicId: string): boolean {
  return getDb().prepare(
    "INSERT OR IGNORE INTO ctx_jobs (batch_id, entry_id, revision, topic_id, extraction_version) VALUES (?, ?, ?, ?, ?)"
  ).run(batchId, entry.id, entry.revision, topicId, EXTRACTION_VERSION).changes > 0;
}

/** Joins the batch in progress, or opens one that re-publishes the current head. */
export function batchForReplay(now: Date): number {
  const open = openBatch();
  if (open) return open.id;
  return Number(getDb().prepare("INSERT INTO ctx_batches (head_sha, created_at) VALUES (?, ?)")
    .run(getState("processed_sha") ?? "", now.toISOString()).lastInsertRowid);
}

export function extractable(topic: Topic | undefined): boolean {
  return topic !== undefined && topic.visibility !== "muted";
}

/** True when questions were built by an older extraction version and should be built again. */
function needsRebuild(): boolean {
  return getState("processed_sha") !== null && getState("extraction_version") !== String(EXTRACTION_VERSION);
}

async function observe(deps: ImportDeps): Promise<void> {
  const head = await deps.vault.head(getState("etag"));
  if (head) {
    getDb().transaction(() => {
      setState("observed_sha", head.sha);
      setState("etag", head.etag);
    })();
  }
  setState("source_checked_at", deps.now().toISOString());
}

/**
 * Compares day-file blob SHAs at one commit with the saved manifest. This finds edits, backfills and
 * deletions in a single request whatever the commit history looks like, so there is no comparison
 * to truncate and no base commit to lose.
 */
async function discover(head: string, deps: ImportDeps): Promise<void> {
  const db = getDb();
  const topics = listTopics();
  const manifest = new Map((db.prepare("SELECT path, sha FROM ctx_files").all() as { path: string; sha: string }[]).map((f) => [f.path, f.sha]));
  const listing = await deps.vault.listSessions(head);
  // An empty listing means the folder moved or the token lost access. Don't read it as mass deletion.
  if (listing.length === 0) throw new Error("Vault has no session files");

  const rebuild = needsRebuild();
  const imported = new Set(db.prepare("SELECT DISTINCT file FROM ctx_entries").pluck().all() as string[]);
  const oldest = localDay(daysAgo(deps.now(), BOOTSTRAP_DAYS));
  const changed = listing.filter((f) => (manifest.get(f.path) !== f.sha || (rebuild && imported.has(f.path)))
    && (manifest.size > 0 || f.path.split("/").pop()!.slice(0, 10) >= oldest));

  const unreadable: string[] = [];
  // concurrent() swallows rejections, so keep the first failure and rethrow: a missed file must stop the import
  let fetchError: unknown = null;
  const parsed = (await concurrent(changed, 4, async (f) => {
    let body: string;
    try {
      body = await deps.vault.readBlob(f.sha);
    } catch (err) {
      fetchError ??= err;
      return null;
    }
    try {
      return { ...f, entries: parseSessionFile(body) };
    } catch (err) {
      unreadable.push(`${f.path.split("/").pop()}: ${(err as Error).message}`);
      return null;
    }
  })).filter((f): f is { path: string; sha: string; entries: SessionEntry[] } => f !== null);
  if (fetchError) throw fetchError;

  db.transaction(() => {
    const now = deps.now().toISOString();
    const batchId = Number(db.prepare("INSERT INTO ctx_batches (head_sha, created_at, rebuild) VALUES (?, ?, ?)").run(head, now, rebuild ? 1 : 0).lastInsertRowid);
    setState("extraction_version", String(EXTRACTION_VERSION));
    // A topic edit may already have sent some entries at this version. The rebuild needs their results too.
    if (rebuild) db.prepare("DELETE FROM ctx_jobs WHERE extraction_version = ?").run(EXTRACTION_VERSION);
    const saveFile = db.prepare("INSERT INTO ctx_files (path, sha) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET sha = excluded.sha");
    const known = db.prepare("SELECT revision FROM ctx_entries WHERE id = ?");
    const saveEntry = db.prepare(`
      INSERT INTO ctx_entries (id, file, revision, event_time, observed_at, session_id, project, summary, refs, topic_id, excluded)
      VALUES (@id, @file, @revision, @event_time, @observed_at, @session_id, @project, @summary, @refs, @topic_id, @excluded)
      ON CONFLICT(id) DO UPDATE SET file = excluded.file, revision = excluded.revision, event_time = excluded.event_time,
        observed_at = excluded.observed_at, project = excluded.project, summary = excluded.summary, refs = excluded.refs,
        topic_id = excluded.topic_id, excluded = excluded.excluded, available = 1
    `);

    // Evidence that disappears is marked unavailable. That never closes a question.
    const markFileGone = db.prepare("UPDATE ctx_entries SET available = 0 WHERE file = ?");
    const present = new Set(listing.map((f) => f.path));
    for (const path of manifest.keys()) {
      if (present.has(path)) continue;
      markFileGone.run(path);
      db.prepare("DELETE FROM ctx_files WHERE path = ?").run(path);
    }

    const failed = new Set(unreadable.map((u) => u.split(":")[0]));
    // First import: remember older files too, so a later edit to one is noticed
    for (const f of manifest.size === 0 ? listing : parsed) {
      if (!failed.has(f.path.split("/").pop()!)) saveFile.run(f.path, f.sha);
    }

    for (const f of parsed) {
      markFileGone.run(f.path);
      for (const e of f.entries) {
        const before = known.get(e.id) as { revision: string } | undefined;
        const { refs, excluded } = filterRefs(e.refs, topics);
        const topicId = excluded ? null : routeEntry({ ...e, refs }, topics);
        saveEntry.run({ ...e, file: f.path, observed_at: now, refs: JSON.stringify(refs), topic_id: topicId, excluded: excluded ? 1 : 0 });
        if (topicId && (rebuild || before?.revision !== e.revision) && extractable(topics.find((t) => t.id === topicId))) queueJob(batchId, e, topicId);
      }
    }
    setState("unreadable_files", unreadable.length ? JSON.stringify(unreadable) : null);
  })();
}

/** Questions the extractor may update: the live ones, overlaid with results already stored in this batch. */
function knownQuestions(batch: Batch, topicId: string, now: Date): KnownQuestion[] {
  const cutoff = daysAgo(now, CLOSED_MEMORY_DAYS).toISOString();
  const evidence = getDb().prepare("SELECT entry_id FROM ctx_evidence WHERE question_id = ? ORDER BY entry_id DESC LIMIT 5").pluck();
  const known = new Map<string, KnownQuestion>();
  // A rebuild starts over, apart from what the owner has acted on
  const replaced = new Set(batch.rebuild ? untouchedQuestions() : []);
  const live = listQuestions()
    .filter((q) => !replaced.has(q.id) && q.topic_id === topicId && (q.state !== "closed" || q.updated_at > cutoff))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, MAX_KNOWN_QUESTIONS);
  for (const q of live) {
    known.set(q.id, {
      id: q.id, subject: q.subject, kind: q.kind, state: q.state, stage: q.stage, owner: q.owner,
      next_action: q.next_action, deadline: q.deadline, waiting_on: q.waiting_on,
      decided_by_owner: q.confirmed === 1, evidence: evidence.all(q.id) as string[],
    });
  }
  const results = getDb().prepare("SELECT result FROM ctx_jobs WHERE batch_id = ? AND topic_id = ? AND status = 'succeeded' ORDER BY id")
    .pluck().all(batch.id, topicId) as string[];
  for (const p of results.flatMap((r) => JSON.parse(r) as Proposal[])) {
    const prior = known.get(p.question_id!);
    known.set(p.question_id!, {
      id: p.question_id!, subject: prior?.decided_by_owner ? prior.subject : p.subject, kind: p.kind, state: p.state, stage: p.stage, owner: p.owner,
      next_action: p.next_action, deadline: p.deadline, waiting_on: p.waiting_on,
      decided_by_owner: prior?.decided_by_owner ?? false, evidence: [...p.entry_ids, ...(prior?.evidence ?? [])],
    });
  }
  return [...known.values()];
}

async function runChunk(batch: Batch, topic: Topic, jobs: Job[], deps: ImportDeps): Promise<boolean> {
  const db = getDb();
  const lease = new Date(deps.now().getTime() + LEASE_MS).toISOString();
  db.transaction(() => {
    for (const j of jobs) db.prepare("UPDATE ctx_jobs SET status = 'running', attempts = attempts + 1, lease_until = ? WHERE id = ?").run(lease, j.id);
  })();
  try {
    const entries = jobs.map((j) => toEntry(db.prepare("SELECT * FROM ctx_entries WHERE id = ?").get(j.entry_id) as Record<string, unknown>));
    const proposals = await deps.extract({ topic, questions: knownQuestions(batch, topic.id, deps.now()), entries });
    db.transaction(() => {
      const results = new Map<string, Proposal[]>(entries.map((e) => [e.id, []]));
      for (const p of proposals) {
        const latest = entries.filter((e) => p.entry_ids.includes(e.id)).at(-1)!;
        results.get(latest.id)!.push({ ...p, question_id: p.question_id ?? `q_${crypto.randomBytes(6).toString("hex")}` });
      }
      for (const j of jobs) {
        db.prepare("UPDATE ctx_jobs SET status = 'succeeded', result = ?, error = NULL, lease_until = NULL WHERE id = ?")
          .run(JSON.stringify(results.get(j.entry_id)), j.id);
      }
    })();
    return true;
  } catch (err) {
    const message = (err as Error).message.slice(0, 300);
    console.error(`[context] Extraction failed for ${jobs.length} entries: ${message}`);
    db.transaction(() => {
      for (const j of jobs) {
        const attempts = j.attempts + 1;
        const retryAt = new Date(deps.now().getTime() + 60_000 * 2 ** (attempts - 1)).toISOString();
        db.prepare("UPDATE ctx_jobs SET status = ?, next_attempt_at = ?, error = ?, lease_until = NULL WHERE id = ?")
          .run(attempts >= MAX_ATTEMPTS ? "failed" : "pending", retryAt, message, j.id);
      }
    })();
    return false;
  }
}

async function processJobs(batch: Batch, deps: ImportDeps): Promise<void> {
  const db = getDb();
  const now = deps.now().toISOString();
  db.prepare("UPDATE ctx_jobs SET status = 'pending' WHERE status = 'running' AND lease_until < ?").run(now);
  const topics = new Map(listTopics().map((t) => [t.id, t]));
  const jobs = db.prepare(`
    SELECT j.id, j.entry_id, j.topic_id, j.attempts FROM ctx_jobs j JOIN ctx_entries e ON e.id = j.entry_id
    WHERE j.batch_id = ? AND j.status = 'pending' AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
    ORDER BY e.event_time, e.id
  `).all(batch.id, now) as Job[];

  const byTopic = new Map<string, Job[]>();
  for (const j of jobs) {
    const topic = topics.get(j.topic_id);
    if (!extractable(topic)) {
      // Muted since it was queued: drop the job so the entry still counts as unsent if the topic returns
      db.prepare("DELETE FROM ctx_jobs WHERE id = ?").run(j.id);
      continue;
    }
    byTopic.set(j.topic_id, [...(byTopic.get(j.topic_id) ?? []), j]);
  }
  await concurrent([...byTopic], 3, async ([topicId, topicJobs]) => {
    // In order within a topic: each chunk sees the questions the previous one proposed
    for (let i = 0; i < topicJobs.length; i += deps.chunkSize) {
      if (!await runChunk(batch, topics.get(topicId)!, topicJobs.slice(i, i + deps.chunkSize), deps)) return;
    }
  });
}

/** Applies a finished batch in one transaction, or does nothing if any job is outstanding. */
function publish(batch: Batch, deps: ImportDeps): boolean {
  const db = getDb();
  return db.transaction(() => {
    const outstanding = db.prepare("SELECT COUNT(*) FROM ctx_jobs WHERE batch_id = ? AND status != 'succeeded'").pluck().get(batch.id) as number;
    if (outstanding > 0) return false;
    const now = deps.now().toISOString();
    const jobs = db.prepare(`
      SELECT j.result, j.topic_id FROM ctx_jobs j JOIN ctx_entries e ON e.id = j.entry_id
      WHERE j.batch_id = ? AND j.revision = e.revision ORDER BY e.event_time, e.id
    `).all(batch.id) as { result: string; topic_id: string }[];
    const snapshotId = Number(db.prepare("INSERT INTO ctx_snapshots (head_sha, published_at) VALUES (?, ?)").run(batch.head_sha, now).lastInsertRowid);
    if (batch.rebuild) discardUntouched();
    for (const j of jobs) for (const p of JSON.parse(j.result) as Proposal[]) applyProposal(p, j.topic_id, snapshotId);
    db.prepare("UPDATE ctx_batches SET published_at = ? WHERE id = ?").run(now, batch.id);
    setState("processed_sha", batch.head_sha);
    return true;
  })();
}

async function run(force: boolean, deps: ImportDeps): Promise<void> {
  if (listTopics().length === 0) return;
  const checked = getState("source_checked_at");
  try {
    if (force || !checked || deps.now().getTime() - Date.parse(checked) >= COOLDOWN_MS) await observe(deps);
    for (;;) {
      const batch = openBatch();
      if (batch) {
        await processJobs(batch, deps);
        // A newer head waits here until this batch is complete
        if (!publish(batch, deps)) break;
      } else {
        const observed = getState("observed_sha");
        if (!observed || (observed === getState("processed_sha") && !needsRebuild())) break;
        await discover(observed, deps);
      }
    }
    setState("last_error", null);
  } catch (err) {
    console.error("[context] Check failed:", err);
    setState("last_error", (err as Error).message.slice(0, 300));
  }
}

let inFlight: Promise<void> | null = null;

/** Checks the vault and finishes any pending import. Concurrent callers share one run. */
export function checkContext({ force = false, deps = {} }: { force?: boolean; deps?: Partial<ImportDeps> } = {}): Promise<void> {
  inFlight ??= run(force, { ...defaults, ...deps }).finally(() => { inFlight = null; });
  return inFlight;
}

/** True when a retry or an interrupted job is ready to run. */
export function hasDueWork(now: Date = new Date()): boolean {
  if (!openBatch()) return false;
  const iso = now.toISOString();
  return getDb().prepare(`
    SELECT 1 FROM ctx_jobs WHERE (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)) OR (status = 'running' AND lease_until < ?)
  `).get(iso, iso) !== undefined;
}

export function retryFailedJobs(): void {
  getDb().prepare("UPDATE ctx_jobs SET status = 'pending', attempts = 0, next_attempt_at = NULL WHERE status = 'failed'").run();
}

export interface ImportStatus {
  running: boolean;
  checkedAt: string | null;
  latestActivity: string | null;
  snapshotId: number | null;
  publishedAt: string | null;
  pending: number;
  failed: number;
  error: string | null;
  unreadable: string[];
  tokenMissing: boolean;
}

export function importStatus(): ImportStatus {
  const db = getDb();
  const snapshot = db.prepare("SELECT id, published_at FROM ctx_snapshots ORDER BY id DESC LIMIT 1").get() as { id: number; published_at: string } | undefined;
  const count = (where: string) => db.prepare(`SELECT COUNT(*) FROM ctx_jobs WHERE ${where}`).pluck().get() as number;
  return {
    running: inFlight !== null,
    checkedAt: getState("source_checked_at"),
    latestActivity: db.prepare("SELECT MAX(event_time) FROM ctx_entries").pluck().get() as string | null,
    snapshotId: snapshot?.id ?? null,
    publishedAt: snapshot?.published_at ?? null,
    pending: count("status IN ('pending', 'running')"),
    failed: count("status = 'failed'"),
    error: getState("last_error"),
    unreadable: JSON.parse(getState("unreadable_files") ?? "[]") as string[],
    tokenMissing: !config.githubToken,
  };
}
