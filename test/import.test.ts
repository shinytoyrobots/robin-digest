import { addSnippet, dayFile, deps, FakeExtractor, FakeVault, later, proposal, reset, sessionFile, topic } from "./context-helpers.js";
import { tmpDir } from "./setup.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import Database from "better-sqlite3";
import { closeDb, getDb } from "../src/db.js";
import { checkContext, hasDueWork, importStatus } from "../src/context/importer.js";
import { act } from "../src/context/questions.js";
import { sinceLastVisit } from "../src/context/select.js";
import { getState, listQuestions } from "../src/context/store.js";
import { unfamiliarEntries } from "../src/context/topics.js";

beforeEach(reset);
const many = (n: number, prefix = "e") => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i).padStart(2, "0")}`, summary: `Work item ${prefix} ${i}` }));
const subjects = () => listQuestions().map((q) => q.subject).sort();
const count = (sql: string) => getDb().prepare(sql).pluck().get() as number;

test("first import takes seven days, remembers older files, and notices a later edit to one", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "new", summary: "Recent" }]), [dayFile(30)]: sessionFile([{ id: "old", summary: "Ancient" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(subjects(), ["Recent"]);
  vault.commit("c1", { [dayFile(30)]: sessionFile([{ id: "old", summary: "Ancient" }, { id: "back", summary: "Backfilled" }]) });
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(subjects(), ["Ancient", "Backfilled", "Recent"]);
  assert.deepEqual([...ex.sent].sort(), ["back", "new", "old"]);
});

test("an unchanged vault costs no listing and no extraction", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile(many(3)) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  const calls = ex.calls.length;
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.equal(ex.calls.length, calls);
  assert.equal(vault.listings, 1);
});

test("more than 300 changed files import without gaps or duplicates", async () => {
  const files = Object.fromEntries(Array.from({ length: 320 }, (_, i) => [dayFile(i + 10), sessionFile([{ id: `f${i}`, summary: `Item ${i}` }])]));
  const vault = new FakeVault({ ...files, [dayFile(1)]: sessionFile([{ id: "seed", summary: "Seed" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  vault.commit("c1", Object.fromEntries(Object.keys(files).map((p, i) => [p, sessionFile([{ id: `f${i}`, summary: `Item ${i} edited` }])])));
  await checkContext({ force: true, deps: deps(vault, ex, { chunkSize: 50 }) });
  assert.equal(listQuestions().length, 321);
  assert.equal(new Set(ex.sent).size, 321);
});

test("rewritten history is just another head", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  vault.commit("unrelated-root", { [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }, { id: "b", summary: "B" }]) });
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(ex.sent, ["a", "b"]);
  assert.equal(getState("processed_sha"), "unrelated-root");
});

test("deleted and renamed files mark evidence, never close questions or duplicate entries", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]), [dayFile(2)]: sessionFile([{ id: "b", summary: "B" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  vault.commit("c1", { [dayFile(1)]: null, [dayFile(2)]: null, [dayFile(3)]: sessionFile([{ id: "b", summary: "B" }]) });
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(listQuestions().map((q) => q.state), ["active", "active"]);
  assert.deepEqual(getDb().prepare("SELECT id, available FROM ctx_entries ORDER BY id").raw().all(), [["a", 0], ["b", 1]]);
  assert.equal(ex.sent.filter((id) => id === "b").length, 1);
});

test("an empty listing or a failed download stops the import and keeps the snapshot", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  const files = vault.files;
  vault.files = new Map(); vault.commit("c1");
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.match(importStatus().error!, /no session files/);
  assert.equal(count("SELECT available FROM ctx_entries"), 1);
  vault.files = files; vault.commit("c2", { [dayFile(2)]: sessionFile([{ id: "b", summary: "B" }]) }); vault.failBlob = true;
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.match(importStatus().error!, /network down/);
  assert.equal(getState("processed_sha"), "c0");
  vault.failBlob = false;
  await checkContext({ deps: deps(vault, ex) }); // 304 and cooldown don't hide the gap
  assert.deepEqual(subjects(), ["A", "B"]);
  assert.equal(importStatus().error, null);
});

test("15 of 20 succeed, then a restart, a 304, an owner decision and a newer head", async () => {
  const vault = new FakeVault({ [dayFile(2)]: sessionFile([{ id: "first", summary: "Existing" }]) });
  const ex = new FakeExtractor(); topic();
  await checkContext({ force: true, deps: deps(vault, ex) });
  const snapshot = importStatus().snapshotId;

  vault.commit("c1", { [dayFile(1)]: sessionFile(many(20)) });
  ex.fail = (r) => r.entries.some((e) => e.id === "e15");
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(subjects(), ["Existing"], "nothing from a partial batch is visible");
  assert.equal(importStatus().snapshotId, snapshot);
  assert.equal(count("SELECT COUNT(*) FROM ctx_jobs WHERE status = 'succeeded'"), 16);

  closeDb(); // restart
  act(listQuestions()[0].id, "close", { reason: "done" });
  vault.commit("c2", { [dayFile(0)]: sessionFile([{ id: "newer", summary: "Newer" }]) });
  ex.fail = () => false;
  const sentBefore = ex.sent.length;
  await checkContext({ force: true, deps: deps(vault, ex) }); // still backing off
  assert.equal(ex.sent.length, sentBefore);
  assert.equal(getState("processed_sha"), "c0", "a newer head can't skip the unfinished batch");

  assert.ok(hasDueWork(later(3)()));
  await checkContext({ force: true, deps: deps(vault, ex, { now: later(3) }) });
  assert.deepEqual(ex.sent.slice(sentBefore), ["e15", "e16", "e17", "e18", "e19", "newer"]);
  assert.equal(getState("processed_sha"), "c2");
  assert.equal(listQuestions().length, 22);
  assert.equal(count("SELECT COUNT(*) FROM ctx_snapshots"), 3);
  assert.equal(count("SELECT COUNT(*) FROM ctx_changes"), 22);
  assert.equal(listQuestions().find((q) => q.subject === "Existing")!.state, "closed");
});

test("a job interrupted mid-run is reclaimed after its lease", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]) });
  const ex = new FakeExtractor(); topic(); ex.fail = () => true;
  await checkContext({ force: true, deps: deps(vault, ex) });
  getDb().prepare("UPDATE ctx_jobs SET status = 'running', lease_until = ?").run(later(10)().toISOString());
  ex.fail = () => false;
  await checkContext({ deps: deps(vault, ex, { now: later(5) }) });
  assert.equal(ex.sent.length, 0);
  await checkContext({ deps: deps(vault, ex, { now: later(11) }) });
  assert.deepEqual(subjects(), ["A"]);
});

test("two tabs share one check, and the cooldown stops a third", async () => {
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]) });
  const ex = new FakeExtractor(); topic();
  await Promise.all([checkContext({ deps: deps(vault, ex) }), checkContext({ deps: deps(vault, ex) })]);
  await checkContext({ deps: deps(vault, ex) });
  assert.equal(vault.heads, 1);
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.equal(vault.heads, 2);
});

test("noise is excluded, empty references are kept, unclaimed and muted work is never sent", async () => {
  topic(); topic({ name: "Quiet", projects: ["quiet"], visibility: "muted" });
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([
    { id: "noise", summary: "Tooling", refs: ["AI/x.md", "_index/y.md"] },
    { id: "dash", summary: "Dashboard plan", refs: ["Notes/Reference/daily-dashboard-plan.md"] },
    { id: "mixed", summary: "Mixed", refs: ["AI/x.md", "Notes/z.md"] },
    { id: "empty", summary: "Spec approved, not built", refs: [] },
    { id: "stranger", summary: "Unknown", project: "zeta" },
    { id: "muted", summary: "Private", project: "quiet" },
  ]) });
  const ex = new FakeExtractor();
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(ex.sent.sort(), ["empty", "mixed"]);
  assert.deepEqual(ex.calls[0].entries.find((e) => e.id === "mixed")!.refs, ["Notes/z.md"]);
  assert.deepEqual(unfamiliarEntries().map((e) => e.id), ["stranger"]);
});

test("later chunks see questions proposed earlier in the same batch", async () => {
  topic();
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "Same" }, { id: "b", summary: "Same" }]) });
  await checkContext({ force: true, deps: deps(vault, new FakeExtractor(), { chunkSize: 1 }) });
  assert.deepEqual(subjects(), ["Same"]);
  assert.equal(sinceLastVisit("work")[0].changes.length, 2);
});

test("a deliverable and its method stay separate when one closes", async () => {
  topic();
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "Teaser approved" }, { id: "b", summary: "Tool archived" }]) });
  const ex = new FakeExtractor();
  ex.make = () => [proposal({ subject: "Distribute teaser", entry_ids: ["a"] }), proposal({ subject: "Keep the tool?", kind: "method", state: "closed", entry_ids: ["b"] })];
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(listQuestions().map((q) => [q.subject, q.state]).sort(), [["Distribute teaser", "active"], ["Keep the tool?", "closed"]]);
});

test("an unreadable day file is reported and does not block the others", async () => {
  topic();
  const vault = new FakeVault({ [dayFile(1)]: sessionFile([{ id: "a", summary: "A" }]), [dayFile(2)]: "not a record" });
  const ex = new FakeExtractor();
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(subjects(), ["A"]);
  assert.equal(importStatus().unreadable.length, 1);
  vault.commit("c1", { [dayFile(2)]: sessionFile([{ id: "b", summary: "B" }]) });
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(subjects(), ["A", "B"]);
  assert.equal(importStatus().unreadable.length, 0);
});

test("an online backup taken while WAL is active restores complete", async () => {
  topic(); addSnippet("x");
  const vault = new FakeVault({ [dayFile(1)]: sessionFile(many(5)) });
  await checkContext({ force: true, deps: deps(vault, new FakeExtractor()) });
  const file = path.join(tmpDir, "backup.db");
  await getDb().backup(file);
  const restored = new Database(file, { readonly: true });
  assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
  assert.equal(restored.prepare("SELECT COUNT(*) FROM ctx_questions").pluck().get(), 5);
  assert.equal(restored.prepare("SELECT value FROM ctx_state WHERE key = 'processed_sha'").pluck().get(), "c0");
  restored.close();
});
