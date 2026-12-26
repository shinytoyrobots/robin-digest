import { addSnippet, dayFile, deps, FakeExtractor, FakeVault, proposal, reset, sessionFile, topic, type FakeEntry } from "./context-helpers.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { getDb } from "../src/db.js";
import { localDay } from "../src/lib/time.js";
import { checkContext } from "../src/context/importer.js";
import { parseProposals, type Proposal } from "../src/context/extract.js";
import { act, acknowledge, giveFeedback, InputError, undo } from "../src/context/questions.js";
import { selectDirection, sinceLastVisit } from "../src/context/select.js";
import { judgeConnection, topConnection } from "../src/context/connections.js";
import { getEvidence, getQuestion, listQuestions, listTopics, setState } from "../src/context/store.js";
import { parseTopic, previewTopic, saveTopic, setVisibility } from "../src/context/topics.js";
import { contextSection } from "../src/routes/context.js";

let vault: FakeVault, ex: FakeExtractor, commits: number;
beforeEach(() => { reset(); vault = new FakeVault(); ex = new FakeExtractor(); commits = 0; });

const plusDays = (n: number) => localDay(new Date(Date.now() + n * 86_400_000));
async function push(day: number, entries: FakeEntry[], make?: (r: Parameters<FakeExtractor["make"]>[0]) => Proposal[]) {
  if (make) ex.make = make;
  vault.commit(`c${++commits}`, { [dayFile(day)]: sessionFile(entries) });
  await checkContext({ force: true, deps: deps(vault, ex) });
}
const bySubject = (s: string) => listQuestions().find((q) => q.subject === s)!;
const lastDecision = () => getDb().prepare("SELECT MAX(id) FROM ctx_decisions").pluck().get() as number;

test("closing survives an edited source; new evidence only proposes reopening", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  act(bySubject("A").id, "pin", {});
  act(bySubject("A").id, "close", { reason: "settled" });
  const id = bySubject("A").id;
  await push(1, [{ id: "a", summary: "A edited" }], () => [proposal({ question_id: id, entry_ids: ["a"], change: "More work" })]);
  const q = getQuestion(id)!;
  assert.equal(q.state, "closed");
  assert.equal(q.pinned, 0);
  assert.match(q.review_note!, /More work/);
  assert.equal(selectDirection("all").needsMe.length, 0);
  assert.equal(sinceLastVisit("all")[0].question.id, id);
});

test("owner corrections survive replay", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  const id = bySubject("A").id;
  act(id, "edit", { subject: "My name for it", next_action: "Next step", owner: "Sam", deadline: "" });
  await push(0, [{ id: "b", summary: "B" }], () => [proposal({ question_id: id, subject: "Other", owner: "robin", next_action: "Newer step", entry_ids: ["b"] })]);
  const q = getQuestion(id)!;
  assert.deepEqual([q.subject, q.owner, q.next_action], ["My name for it", "Sam", "Newer step"]);
  assert.equal(selectDirection("all").resume, null, "someone else's action leaves my list");
});

test("older backfilled evidence does not rewind a question", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  const id = bySubject("A").id;
  await push(3, [{ id: "old", summary: "Old", time: "2025-01-01T00:00:00Z" }], () => [proposal({ question_id: id, state: "closed", entry_ids: ["old"] })]);
  assert.equal(getQuestion(id)!.state, "active");
  assert.equal(getEvidence(id).length, 2);
});

test("merge and split persist across replay, keep old IDs working, and undo cleanly", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }, { id: "b", summary: "B" }]);
  const a = bySubject("A").id, b = bySubject("B").id;
  act(b, "merge", { into: a });
  assert.deepEqual(listQuestions().map((q) => q.id), [a]);
  await push(0, [{ id: "c", summary: "C" }], () => [proposal({ question_id: a, entry_ids: ["c"] })]);
  assert.equal(getQuestion(b)!.id, a);
  assert.deepEqual(getEvidence(a).map((e) => e.id).sort(), ["a", "b", "c"]);

  act(a, "split", { subject: "C on its own", entry_ids: "c" });
  assert.deepEqual(getEvidence(bySubject("C on its own").id).map((e) => e.id), ["c"]);
  undo(lastDecision());
  assert.deepEqual(getEvidence(a).map((e) => e.id).sort(), ["a", "b", "c"]);
  assert.equal(bySubject("C on its own"), undefined);

  undo(getDb().prepare("SELECT id FROM ctx_decisions WHERE action = 'merge'").pluck().get() as number);
  assert.deepEqual(getEvidence(b).map((e) => e.id), ["b"]);
  assert.deepEqual(getEvidence(a).map((e) => e.id).sort(), ["a", "c"]);
});

test("undo restores only that decision's fields, newest first", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  const id = bySubject("A").id;
  act(id, "pin", {}); const pin = lastDecision();
  act(id, "close", {}); const close = lastDecision();
  assert.throws(() => undo(pin), InputError);
  undo(close);
  assert.deepEqual([getQuestion(id)!.state, getQuestion(id)!.pinned], ["active", 1]);
  undo(pin);
  assert.deepEqual([getQuestion(id)!.pinned, getQuestion(id)!.confirmed, getQuestion(id)!.locked], [0, 0, []]);
  assert.throws(() => undo(pin), InputError);
});

test("a pinned waiting item surfaces only when triggered", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  const id = bySubject("A").id;
  act(id, "pin", {});
  act(id, "wait", { waiting_on: "a reply", check_in: plusDays(3) });
  const shown = (today?: string) => { const d = selectDirection("all", today); return [d.waiting.length, d.needsMe.length + d.more.length + (d.resume ? 1 : 0)]; };
  assert.deepEqual(shown(), [0, 0]);
  assert.deepEqual(shown(plusDays(3)), [1, 0], "check-in date arrives");
  await push(0, [{ id: "b", summary: "B" }], () => [proposal({ question_id: id, state: "waiting", entry_ids: ["b"], change: "Reply came" })]);
  assert.deepEqual(shown(), [1, 0], "a reply arrives");
  assert.equal(getQuestion(id)!.pinned, 1);
});

test("a deferred item returns on its date", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }]);
  act(bySubject("A").id, "defer", { until: plusDays(2) });
  assert.equal(selectDirection("all").resume, null);
  assert.equal(selectDirection("all", plusDays(2)).resume!.question.subject, "A");
  assert.throws(() => act(bySubject("A").id, "defer", { until: localDay() }), InputError);
});

test("selection: every confirmed deadline, three other suggestions, distinct topics, pinned work to Resume", async () => {
  topic(); topic({ name: "Beta", projects: ["beta"] }); topic({ name: "Novel", context: "personal", projects: ["novel"] });
  await push(1, [
    ...["A1", "A2", "A3", "A4"].map((s, i) => ({ id: `a${i}`, summary: s })),
    { id: "b", summary: "B1", project: "beta" }, { id: "n", summary: "N1", project: "novel", time: "2025-06-01T00:00:00Z" },
  ], (r) => r.entries.map((e) => proposal({ subject: e.summary, needs: e.summary === "N1" ? null : "review", entry_ids: [e.id] })));
  act(bySubject("N1").id, "pin", {});
  for (const s of ["A3", "A4"]) act(bySubject(s).id, "edit", { subject: s, deadline: plusDays(5), next_action: "Next step", owner: "robin" });
  const d = selectDirection("all");
  assert.deepEqual(d.needsMe.slice(0, 2).map((p) => p.question.subject).sort(), ["A3", "A4"]);
  assert.equal(d.needsMe.length, 4);
  assert.deepEqual(new Set(d.needsMe.slice(2).map((p) => p.topic.name)), new Set(["Alpha", "Beta"]));
  assert.equal(d.resume!.question.subject, "N1");
  assert.equal(d.more.length, 1);
  assert.deepEqual(selectDirection("work").resume?.question.subject !== "N1", true);
  setVisibility("alpha", "muted");
  assert.deepEqual(selectDirection("work").needsMe.map((p) => p.question.subject).sort(), ["A3", "A4", "B1"], "muting keeps confirmed obligations");
});

test("acknowledging Digest leaves Daily Direction alone and only clears what was shown", async () => {
  topic(); topic({ name: "Home", context: "personal", projects: ["home"] });
  await push(1, [{ id: "a", summary: "A" }, { id: "h", summary: "H", project: "home" }]);
  const before = JSON.stringify(selectDirection("all"));
  acknowledge(sinceLastVisit("work").flatMap((g) => g.changes.map((c) => c.id)), "work");
  assert.equal(sinceLastVisit("work").length, 0);
  assert.equal(sinceLastVisit("personal").length, 1);
  assert.equal(JSON.stringify(selectDirection("all")), before);
});

test("a new snippet connects without extraction; closing, muting or dismissing removes it", async () => {
  topic({ aliases: ["Blind comparison"] });
  await push(1, [{ id: "a", summary: "Judge prompts with blind comparison" }]);
  const id = listQuestions()[0].id, calls = ex.calls.length;
  assert.equal(topConnection("work"), null);
  const snippet = addSnippet("A blind comparison of prompts changed how one lab picks tools", ["Gardens need water", "Football results", "Rates rose", "New phones"]);
  assert.equal(topConnection("work")!.question.id, id);
  assert.equal(topConnection("personal"), null);
  assert.equal(ex.calls.length, calls);
  setVisibility("alpha", "muted"); assert.equal(topConnection("work"), null); setVisibility("alpha", "active");
  act(id, "close", {}); assert.equal(topConnection("work"), null); undo(lastDecision());
  judgeConnection(snippet, id, "dismissed", "off topic"); assert.equal(topConnection("work"), null);
});

test("topic edits preview before sending, reuse extraction, and keep IDs through a rename", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }, { id: "z", summary: "Zeta launch", project: "zeta" }]);
  const next = parseTopic({ ...listTopics()[0], name: "Renamed", projects: ["alpha", "zeta"] });
  const preview = previewTopic(next);
  assert.deepEqual([preview.gained.map((e) => e.id), preview.toExtract, preview.questions], [["z"], 1, 1]);
  assert.deepEqual(ex.sent, ["a"], "a preview sends nothing");
  saveTopic(next);
  await checkContext({ deps: deps(vault, ex) });
  assert.deepEqual(ex.sent, ["a", "z"]);
  assert.deepEqual(listTopics().map((t) => [t.id, t.name, t.version]), [["alpha", "Renamed", 2]]);
  saveTopic(next);
  await checkContext({ deps: deps(vault, ex) });
  assert.deepEqual(ex.sent, ["a", "z"], "nothing is sent twice");
});

test("extraction output is checked against what was sent", () => {
  const request = { topic: {}, questions: [{ id: "q1" }], entries: [{ id: "a" }] } as never;
  const item = { question_id: "q1", subject: "S", change: "C", state: "active", entry_ids: ["a"], deadline: "2026-02-31", needs: "money", owner: "Robin" };
  const [p] = parseProposals("```json\n" + JSON.stringify([item]) + "\n```", request);
  assert.deepEqual([p.deadline, p.needs, p.owner], [null, null, "robin"]);
  for (const bad of [{ entry_ids: ["zz"] }, { entry_ids: [] }, { question_id: "q9" }, { state: "done" }, { change: "" }]) {
    assert.throws(() => parseProposals(JSON.stringify([{ ...item, ...bad }]), request));
  }
  const seen = { topic: {}, questions: [{ id: "q1", evidence: ["old"] }], entries: [{ id: "a" }] } as never;
  assert.deepEqual(parseProposals(JSON.stringify([{ ...item, entry_ids: ["old", "a"] }]), seen)[0].entry_ids, ["a"]);
  assert.throws(() => parseProposals(JSON.stringify([{ ...item, entry_ids: ["old"] }]), seen), "earlier evidence alone is not support");
  assert.throws(() => parseProposals("no array here", request));
  assert.deepEqual(parseProposals("[]", request), []);
});

test("work in a git worktree belongs to its repository, and the card names it", async () => {
  topic();
  await push(1, [{ id: "a", summary: "Review", project: "some-worktree", repo: "https://github.com/x/alpha.git" }]);
  assert.equal(getEvidence(bySubject("Review").id)[0].project, "alpha");
  assert.match(contextSection("dailydirection"), /Project: alpha/);
});

test("an unclear inferred subject can be renamed; one the owner confirmed cannot", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }, { id: "b", summary: "B" }]);
  const [a, b] = [bySubject("A").id, bySubject("B").id];
  act(b, "confirm", {});
  await push(1, [{ id: "a", summary: "A2" }, { id: "b", summary: "B2" }], () => [
    proposal({ question_id: a, subject: "Clear A", entry_ids: ["a"] }), proposal({ question_id: b, subject: "Clear B", entry_ids: ["b"] })]);
  assert.equal(getQuestion(a)!.subject, "Clear A");
  assert.equal(getQuestion(b)!.subject, "B");
});

test("a new extraction version rebuilds inferred questions at the same head and keeps what the owner touched", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }, { id: "b", summary: "B" }, { id: "c", summary: "C" }]);
  const kept = bySubject("B").id, rated = bySubject("C").id;
  act(kept, "pin", {});
  giveFeedback("wrong", rated, "unclear");
  setState("extraction_version", "1");
  getDb().exec("UPDATE ctx_jobs SET extraction_version = 1");
  ex.sent = [];
  let offered: string[] = [];
  ex.make = (r) => { offered = r.questions.map((q) => q.id).sort(); return [proposal({ subject: "Rebuilt", entry_ids: ["a"] })]; };
  ex.fail = () => true;
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.ok(bySubject("A"), "the old view stays until the rebuild is complete");
  ex.fail = () => false;
  await checkContext({ force: true, deps: deps(vault, ex, { now: () => new Date(Date.now() + 5 * 60_000) }) });
  assert.deepEqual(ex.sent, ["a", "b", "c"]);
  assert.deepEqual(offered, [kept, rated].sort());
  assert.deepEqual(listQuestions().map((q) => q.subject).sort(), ["B", "C", "Rebuilt"]);
  assert.equal(getQuestion(kept)!.pinned, 1);
  ex.sent = [];
  await checkContext({ force: true, deps: deps(vault, ex) });
  assert.deepEqual(ex.sent, [], "it rebuilds once");
});

test("panels escape vault text", async () => {
  topic();
  await push(1, [{ id: "a", summary: `<img src=x onerror="alert(1)">`, refs: [`Notes/"><script>.md`] }]);
  for (const page of ["digests", "dailydirection"] as const) {
    const html = contextSection(page);
    assert.ok(html.includes("&lt;img src=x"), page);
    assert.ok(!html.includes("<img src=x") && !html.includes(`"><script>.md`), page);
  }
});

test("the desk shows each step recorded so far, and keeps closed decisions in sight", async () => {
  topic();
  await push(1, [{ id: "a", summary: "A" }], () => [proposal({ subject: "A", entry_ids: ["a"], trail: { ask: "Ship it?", make: "A <draft>" } })]);
  const id = bySubject("A").id;
  await push(0, [{ id: "b", summary: "B" }], () => [proposal({ question_id: id, subject: "A", entry_ids: ["b"], trail: { test: "Readers liked it" } })]);
  assert.deepEqual(getQuestion(id)!.trail, { ask: "Ship it?", make: "A <draft>", test: "Readers liked it" });
  let html = contextSection("dailydirection");
  assert.match(html, /<h3>Ship it\?<\/h3>/);
  assert.match(html, /A &lt;draft&gt;/);
  assert.match(html, /Not recorded/);
  act(id, "close", {});
  html = contextSection("dailydirection");
  assert.match(html, /Decisions to keep<\/p><button[^>]*data-desk/);
});
