import type Database from "better-sqlite3";

/**
 * Private work-context tables. `ctx_questions` only changes in two ways: a whole imported batch is
 * published in one transaction, or the owner acts. A half-finished import is never visible.
 */
export function initContextSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ctx_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS ctx_topics (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      context TEXT NOT NULL CHECK (context IN ('work', 'personal')),
      visibility TEXT NOT NULL DEFAULT 'active' CHECK (visibility IN ('active', 'watch', 'muted')),
      aliases TEXT NOT NULL DEFAULT '[]',
      projects TEXT NOT NULL DEFAULT '[]',
      paths TEXT NOT NULL DEFAULT '[]',
      look_for TEXT,
      leave_out TEXT,
      active_question TEXT,
      outcome TEXT,
      review_date TEXT
    );
    CREATE TABLE IF NOT EXISTS ctx_topic_history (
      topic_id TEXT NOT NULL, version INTEGER NOT NULL, definition TEXT NOT NULL, saved_at TEXT NOT NULL,
      PRIMARY KEY (topic_id, version)
    );

    CREATE TABLE IF NOT EXISTS ctx_files (path TEXT PRIMARY KEY, sha TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS ctx_entries (
      id TEXT PRIMARY KEY,
      file TEXT NOT NULL,
      revision TEXT NOT NULL,
      event_time TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      session_id TEXT,
      project TEXT,
      summary TEXT NOT NULL,
      refs TEXT NOT NULL,
      topic_id TEXT,
      excluded INTEGER NOT NULL DEFAULT 0,
      available INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS ctx_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      head_sha TEXT NOT NULL,
      created_at TEXT NOT NULL,
      published_at TEXT
    );
    CREATE TABLE IF NOT EXISTS ctx_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES ctx_batches(id),
      entry_id TEXT NOT NULL REFERENCES ctx_entries(id),
      revision TEXT NOT NULL,
      topic_id TEXT NOT NULL,
      extraction_version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      lease_until TEXT,
      result TEXT,
      error TEXT,
      UNIQUE (entry_id, revision, topic_id, extraction_version)
    );

    CREATE TABLE IF NOT EXISTS ctx_questions (
      id TEXT PRIMARY KEY,
      topic_id TEXT NOT NULL REFERENCES ctx_topics(id),
      subject TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'deliverable',
      state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'waiting', 'snoozed', 'closed')),
      pinned INTEGER NOT NULL DEFAULT 0,
      stage TEXT,
      owner TEXT,
      needs TEXT,
      blocks_someone INTEGER NOT NULL DEFAULT 0,
      next_action TEXT,
      deadline TEXT,
      snooze_until TEXT,
      check_in TEXT,
      waiting_on TEXT,
      resume_note TEXT,
      last_change TEXT,
      last_evidence_at TEXT,
      review_note TEXT,
      trigger_note TEXT,
      confirmed INTEGER NOT NULL DEFAULT 0,
      locked TEXT NOT NULL DEFAULT '[]',
      merged_into TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ctx_evidence (
      question_id TEXT NOT NULL REFERENCES ctx_questions(id),
      entry_id TEXT NOT NULL REFERENCES ctx_entries(id),
      PRIMARY KEY (question_id, entry_id)
    );
    CREATE TABLE IF NOT EXISTS ctx_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_id TEXT NOT NULL REFERENCES ctx_questions(id),
      action TEXT NOT NULL,
      before TEXT NOT NULL,
      after TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      reason TEXT,
      actor TEXT NOT NULL DEFAULT 'owner',
      at TEXT NOT NULL,
      undone_at TEXT
    );

    CREATE TABLE IF NOT EXISTS ctx_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      head_sha TEXT NOT NULL,
      published_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ctx_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER NOT NULL REFERENCES ctx_snapshots(id),
      question_id TEXT NOT NULL REFERENCES ctx_questions(id),
      entry_id TEXT NOT NULL,
      text TEXT NOT NULL,
      at TEXT NOT NULL,
      acked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS ctx_briefings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id INTEGER,
      local_day TEXT NOT NULL,
      timezone TEXT NOT NULL,
      context_filter TEXT NOT NULL,
      shown TEXT NOT NULL,
      acked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ctx_connections (
      snippet_id INTEGER NOT NULL,
      question_id TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('saved', 'dismissed')),
      reason TEXT,
      at TEXT NOT NULL,
      PRIMARY KEY (snippet_id, question_id)
    );
    CREATE TABLE IF NOT EXISTS ctx_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_id TEXT,
      verdict TEXT NOT NULL,
      reason TEXT,
      local_day TEXT NOT NULL,
      at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ctx_jobs_batch ON ctx_jobs(batch_id, status);
    CREATE INDEX IF NOT EXISTS idx_ctx_entries_file ON ctx_entries(file);
    CREATE INDEX IF NOT EXISTS idx_ctx_changes_acked ON ctx_changes(acked_at);
    CREATE INDEX IF NOT EXISTS idx_ctx_decisions_question ON ctx_decisions(question_id);
  `);

  const batchColumns = db.pragma("table_info(ctx_batches)") as { name: string }[];
  if (!batchColumns.some((c) => c.name === "rebuild")) {
    db.exec("ALTER TABLE ctx_batches ADD COLUMN rebuild INTEGER NOT NULL DEFAULT 0");
  }
  const questionColumns = db.pragma("table_info(ctx_questions)") as { name: string }[];
  if (!questionColumns.some((c) => c.name === "trail")) {
    db.exec("ALTER TABLE ctx_questions ADD COLUMN trail TEXT");
  }
}
