import express from "express";
import { getDb } from "../db.js";
import { checkContext, importStatus, retryFailedJobs } from "../context/importer.js";
import { act, acknowledge, giveFeedback, InputError, undo, type ActionInput } from "../context/questions.js";
import { recentlyClosed, selectDirection, sinceLastVisit } from "../context/select.js";
import { judgeConnection, savedReading, topConnection } from "../context/connections.js";
import { parseTopic, previewTopic, saveTopic, setVisibility, unfamiliarEntries } from "../context/topics.js";
import { getEvidence, getState, listQuestions, listTopics, setState, type Filter } from "../context/store.js";
import {
  CONTEXT_BASE, renderDigestPanel, renderDirectionPanel, renderHistoryPage, renderTopicPreview, renderTopicsPage, wrapPanel,
  type DecisionRow, type Page, type PanelContext,
} from "../ui/context.html.js";

function currentFilter(): Filter {
  const f = getState("filter");
  return f === "personal" || f === "all" ? f : "work";
}

function panel(page: Page): string {
  const status = importStatus();
  const filter = currentFilter();
  const ctx: PanelContext = {
    page, topics: listTopics(), questions: listQuestions().filter((q) => q.state !== "closed"),
    card: (id) => ({ evidence: getEvidence(id), saved: savedReading(id) }),
  };
  return page === "digests"
    ? renderDigestPanel({ status, filter, groups: sinceLastVisit(filter), connection: topConnection(filter) }, ctx)
    : renderDirectionPanel({ status, filter, direction: selectDirection(filter), closed: recentlyClosed(filter) }, ctx);
}

/** The private section for a page. A failure here must not take down the digest or the direction. */
export function contextSection(page: Page): string {
  try {
    return wrapPanel(panel(page), importStatus().snapshotId, page);
  } catch (err) {
    console.error("[context] Panel failed:", err);
    return `<p class="notice">Your work context could not be shown. The rest of the page is unaffected.</p>`;
  }
}

const router = express.Router();
const form = express.urlencoded({ extended: false });

/** Runs an owner action, then returns to the page it came from. */
function write(handler: (req: express.Request) => void, to?: string): express.RequestHandler {
  return (req, res) => {
    try {
      handler(req);
      // Keeps the question that was just acted on selected
      const anchor = req.params.id ? `#${encodeURIComponent(String(req.params.id))}` : "";
      res.redirect(303, to ?? (req.body?.page === "digests" ? "/digests" : `/dailydirection${anchor}`));
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      res.status(400).type("text").send(err.message);
    }
  };
}
const optional = (v: unknown) => (typeof v === "string" && v.trim()) || null;

router.get("/panel", (req, res) => { res.type("html").send(panel(req.query.page === "digests" ? "digests" : "dailydirection")); });
router.get("/status", (_req, res) => { res.json(importStatus()); });
router.post("/check", (req, res) => {
  void checkContext({ force: req.query.force === "1" });
  res.json(importStatus());
});
router.post("/retry", form, write(() => { retryFailedJobs(); void checkContext(); }));
router.post("/filter", form, write((req) => {
  if (!["work", "personal", "all"].includes(req.body.filter)) throw new InputError("Unknown filter");
  setState("filter", req.body.filter);
}));
router.post("/acknowledge", form, write((req) =>
  acknowledge(String(req.body.ids ?? "").split(",").map(Number).filter(Number.isInteger), currentFilter())));
router.post("/missed", form, write((req) => giveFeedback("missed", null, optional(req.body.reason))));
router.post("/connections", form, write((req) =>
  judgeConnection(Number(req.body.snippet_id), String(req.body.question_id), String(req.body.verdict), optional(req.body.reason))));
router.post("/questions/:id/feedback", form, write((req) =>
  giveFeedback(String(req.body.verdict), String(req.params.id), optional(req.body.reason))));
router.post("/questions/:id/:action", form, write((req) =>
  act(String(req.params.id), String(req.params.action), req.body as ActionInput)));
router.post("/decisions/:id/undo", form, write((req) => undo(Number(req.params.id)), `${CONTEXT_BASE}/history`));

router.get("/history", (_req, res) => {
  const decisions = getDb().prepare(`
    SELECT d.id, q.subject, d.action, d.reason, d.at, d.undone_at,
      d.id = (SELECT MAX(id) FROM ctx_decisions WHERE question_id = d.question_id AND undone_at IS NULL) AS latest
    FROM ctx_decisions d JOIN ctx_questions q ON q.id = d.question_id ORDER BY d.id DESC LIMIT 100
  `).all() as DecisionRow[];
  const closed = listQuestions().filter((q) => q.state === "closed").sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 100);
  res.type("html").send(renderHistoryPage(decisions, closed));
});

router.get("/topics", (_req, res) => { res.type("html").send(renderTopicsPage(listTopics(), unfamiliarEntries())); });
router.post("/topics/preview", form, (req, res) => {
  try {
    const topic = parseTopic(req.body as Record<string, unknown>);
    res.type("html").send(renderTopicPreview(topic, previewTopic(topic)));
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    res.status(400).type("text").send(err.message);
  }
});
router.post("/topics", form, write((req) => {
  saveTopic(parseTopic(req.body as Record<string, unknown>));
  void checkContext();
}, `${CONTEXT_BASE}/topics`));
router.post("/topics/:id/visibility", form, write((req) => setVisibility(String(req.params.id), String(req.body.visibility)), `${CONTEXT_BASE}/topics`));

export const contextRouter = express.Router();
contextRouter.use(CONTEXT_BASE, router);

/** Bulk topic setup, so personal topic definitions never have to be committed to this public repo. */
contextRouter.put("/admin/context/topics", express.json(), (req, res) => {
  try {
    if (!Array.isArray(req.body?.topics)) throw new InputError("topics must be an array");
    const topics = (req.body.topics as Record<string, unknown>[]).map(parseTopic);
    getDb().transaction(() => topics.forEach(saveTopic))();
    res.json({ topics: listTopics().map(({ id, name, version }) => ({ id, name, version })) });
  } catch (err) {
    if (!(err instanceof InputError)) throw err;
    res.status(400).json({ error: err.message });
  }
});
