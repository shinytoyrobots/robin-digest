import { esc, FONT_LINK, SHARED_CSS } from "./shared.js";
import { config } from "../config.js";
import { localDay } from "../lib/time.js";
import type { ImportStatus } from "../context/importer.js";
import type { ChangeGroup, Direction, Pick } from "../context/select.js";
import type { Connection } from "../context/connections.js";
import type { TopicPreview } from "../context/topics.js";
import type { Entry, Filter, Question, Topic } from "../context/store.js";

/** Cloudflare Access covers this path. A top-level /context would not be covered. */
export const CONTEXT_BASE = "/dailydirection/context";
export type Page = "digests" | "dailydirection";

export const CONTEXT_CSS = `
.ctx{margin:0 0 2rem}
.ctx-bar{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;margin-bottom:.75rem}
.ctx-filter{display:flex}
.ctx-filter button{background:#fff;border:1px solid #8d8d8d;margin-left:-1px;padding:4px 12px;font:inherit;font-size:.75rem;cursor:pointer}
.ctx-filter button[aria-pressed=true]{background:#161616;color:#fff;border-color:#161616}
.ctx-status{color:#525252;font-size:.75rem;margin-bottom:1rem}
.ctx-warn{background:#fcf4d6;border-left:3px solid #f1c21b;padding:.5rem .75rem;font-size:.8125rem;margin-bottom:1rem}
.ctx-q{border:1px solid #e0e0e0;border-left:3px solid #161616;padding:.75rem 1rem;margin-bottom:.75rem;overflow-wrap:anywhere}
.ctx-q h3{font-size:.9375rem;font-weight:600}
.ctx-meta{color:#525252;font-size:.75rem;margin:.125rem 0 .375rem}
.ctx-q p{margin:.25rem 0}
.ctx-next{font-weight:500}
.ctx-note{background:#fcf4d6;padding:.375rem .5rem;font-size:.8125rem}
.ctx-q ul{padding-left:1.125rem;margin:.25rem 0}
.ctx-q li{margin:.25rem 0;font-size:.8125rem}
.ctx-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:.5rem;align-items:center}
.ctx-actions form,.ctx-form{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0}
.ctx-form{margin:.625rem 0}
.ctx-form label{font-size:.75rem;color:#525252;display:flex;flex-direction:column;gap:2px;flex:1 1 180px}
.ctx-form .ctx-check{flex-direction:row;flex-basis:100%;gap:6px;color:#161616}
.ctx input,.ctx select,.ctx textarea{border:1px solid #8d8d8d;padding:4px 6px;font:inherit;font-size:.8125rem;background:#fff;max-width:100%}
.ctx details{margin-top:.375rem}
.ctx summary{cursor:pointer;color:#0f62fe;font-size:.8125rem}
.ctx a{color:#0f62fe}
.ctx :focus-visible{outline:2px solid #0f62fe;outline-offset:1px}
.ctx-empty{color:#525252;font-size:.8125rem;margin-bottom:1rem}
.desk-wrap{container-type:inline-size;margin-bottom:1rem}
.desk-title{font-size:1.5rem;font-weight:600;line-height:1.25;margin-bottom:1rem}
.desk{display:grid;grid-template-columns:clamp(180px,30%,340px) minmax(0,1fr);gap:clamp(1.25rem,4%,3rem);border-top:1px solid #161616;padding-top:1.25rem}
.desk-label{font:400 .6875rem/1.5 'IBM Plex Mono',monospace;letter-spacing:.08em;text-transform:uppercase;color:#525252}
.desk nav .desk-label{margin:0 0 .5rem}
.desk nav * + .desk-label{margin-top:1.5rem}
.desk-item{display:block;width:100%;text-align:left;font:inherit;font-size:.8125rem;color:inherit;background:transparent;border:0;border-bottom:1px solid #e0e0e0;padding:.75rem .625rem;cursor:pointer;overflow-wrap:anywhere}
.desk-item:hover{background:#f4f4f4}
.desk-item[aria-pressed=true]{background:#edf5ff;box-shadow:inset 3px 0 #0f62fe}
.desk-item strong{display:block;font-weight:600}
.desk-item span{display:block;font-size:.75rem;color:#525252;margin-top:2px}
.desk-pane{overflow-wrap:anywhere}
.desk-pane + .desk-pane{margin-top:2rem}
.desk-lead{background:#edf5ff;padding:1.125rem}
.desk-lead .desk-label{color:#0043ce}
.desk-lead h3{font-size:1.375rem;font-weight:500;line-height:1.25;margin-top:.5rem}
.desk-lead p{font-size:.8125rem;margin-top:.5rem}
.desk-trail{list-style:none;margin:1.25rem 0 0}
.desk-trail li{display:grid;grid-template-columns:4.5rem minmax(0,1fr);gap:.625rem;position:relative;padding:0 0 1.0625rem 1.4375rem}
.desk-trail li::before{content:"";position:absolute;left:1px;top:6px;width:9px;height:9px;border-radius:50%;background:#0f62fe}
.desk-trail li:not(:last-child)::after{content:"";position:absolute;top:15px;bottom:-6px;left:5px;border-left:1px solid #0f62fe}
.desk-trail li:last-child::before{background:#fff;outline:2px solid #0f62fe;outline-offset:-1px}
.desk-trail b{color:#0043ce;font-weight:600}
.desk-trail .desk-none{color:#6f6f6f}
.desk-source{border-top:1px solid #e0e0e0;padding-top:.75rem;font-size:.75rem;color:#525252}
.desk [hidden]{display:none}
@container (max-width:570px){.desk{grid-template-columns:minmax(0,1fr);gap:1.125rem}.desk-trail li{grid-template-columns:minmax(0,1fr);gap:2px}}`;

const STATE_LABEL: Record<string, string> = { active: "Active", waiting: "Waiting", snoozed: "Deferred", closed: "Closed" };

function when(iso: string | null): string {
  if (!iso) return "never";
  const at = new Date(iso);
  const day = localDay(at);
  const time = at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: config.cronTimezone });
  return day === localDay() ? `today ${time}` : day;
}

const hidden = (page: Page) => `<input type="hidden" name="page" value="${page}">`;

function action(q: Question, page: Page, name: string, label: string, fields = ""): string {
  return `<form method="POST" action="${CONTEXT_BASE}/questions/${esc(q.id)}/${name}">${hidden(page)}${fields}<button class="btn-outline">${label}</button></form>`;
}

function evidenceItem(e: Entry): string {
  const refs = e.refs.slice(0, 4).map((r) =>
    `<a href="obsidian://open?vault=knowledge-vault&amp;file=${esc(encodeURIComponent(r))}">${esc(r.split("/").pop()!)}</a>`).join(" · ");
  const gone = e.available ? "" : " (no longer in the vault)";
  return `<li>${esc(when(e.event_time))}${gone}: ${esc(e.summary)}${refs ? `<br>${refs}` : ""}</li>`;
}

export interface CardData { evidence: Entry[]; saved: { insight: string; source: string; url: string }[] }
export interface PanelContext { page: Page; topics: Topic[]; questions: Question[]; card: (id: string) => CardData }

function moreActions(q: Question, ctx: PanelContext, evidence: Entry[]): string {
  const { page } = ctx;
  const val = (v: string | null) => esc(v ?? "");
  const context = ctx.topics.find((t) => t.id === q.topic_id)?.context;
  // Merging across Work and Personal would move private material between contexts
  const sameContext = ctx.topics.filter((t) => t.context === context).map((t) => t.id);
  const others = ctx.questions.filter((o) => o.id !== q.id && sameContext.includes(o.topic_id));
  const form = (name: string, body: string, label: string) =>
    `<form class="ctx-form" method="POST" action="${CONTEXT_BASE}/questions/${esc(q.id)}/${name}">${hidden(page)}${body}<button class="btn-outline">${label}</button></form>`;
  return `<details><summary>Correct or reorganize</summary>
${form("edit", `<label>Question<input name="subject" value="${val(q.subject)}" required></label>
<label>Next action<input name="next_action" value="${val(q.next_action)}"></label>
<label>Owner<input name="owner" value="${val(q.owner)}"></label>
<label>Deadline<input type="date" name="deadline" value="${val(q.deadline)}"></label>
<label>Topic<select name="topic_id">${ctx.topics.map((t) => `<option value="${esc(t.id)}"${t.id === q.topic_id ? " selected" : ""}>${esc(t.name)}</option>`).join("")}</select></label>`, "Save")}
${form("wait", `<label>Waiting on<input name="waiting_on" value="${val(q.waiting_on)}"></label><label>Check in<input type="date" name="check_in" value="${val(q.check_in)}"></label>`, "Set waiting")}
${others.length ? form("merge", `<label>Merge into<select name="into">${others.map((o) => `<option value="${esc(o.id)}">${esc(o.subject)}</option>`).join("")}</select></label>`, "Merge") : ""}
${evidence.length > 1 ? form("split", `<label>Split off as<input name="subject" required></label>${evidence.map((e) => `<label class="ctx-check"><input type="checkbox" name="entry_ids" value="${esc(e.id)}"> ${esc(e.summary.slice(0, 140))}</label>`).join("")}`, "Split") : ""}
${form("feedback", `<label>This suggestion was<select name="verdict"><option value="useful">Useful</option><option value="wrong">Wrong</option><option value="already_done">Already done</option></select></label><label>Why<input name="reason"></label>`, "Record")}
</details>`;
}

const sourceOf = (q: Question) => q.confirmed ? "You confirmed this" : "Inferred from session notes";
// Session notes in the vault cover every topic, so that repository says nothing about the work
const projectOf = (evidence: Entry[]) => evidence.map((e) => e.project).find((name) => name && name !== "knowledge-vault");

function actionRow(q: Question, ctx: PanelContext, reviewOnly: boolean): string {
  let html = `<div class="ctx-actions">`;
  if (reviewOnly) html += `<a href="/dailydirection#${esc(q.id)}">Open in Daily Direction</a>`;
  else if (q.state === "closed") html += action(q, ctx.page, "activate", "Reopen") + (q.review_note || !q.confirmed ? action(q, ctx.page, "confirm", "Keep closed") : "");
  else {
    html += q.pinned ? action(q, ctx.page, "unpin", "Unpin") : action(q, ctx.page, "pin", "Pin");
    if (!q.confirmed || q.review_note) html += action(q, ctx.page, "confirm", "Confirm");
    if (q.state !== "active") html += action(q, ctx.page, "activate", "Make active");
    html += action(q, ctx.page, "defer", "Defer", `<input type="date" name="until" aria-label="Defer until" required>`);
    html += action(q, ctx.page, "close", "Close", `<input name="reason" placeholder="Reason (optional)" aria-label="Reason for closing">`);
  }
  return html + `</div>`;
}

const handoffForm = (q: Question, page: Page) =>
  `<form class="ctx-form" method="POST" action="${CONTEXT_BASE}/questions/${esc(q.id)}/handoff">${hidden(page)}<label>Where should I pick this up?<input name="resume_note" value="${esc(q.resume_note ?? "")}"></label><button class="btn-outline">Save note</button></form>`;

function evidenceList({ evidence, saved }: CardData): string {
  if (!evidence.length && !saved.length) return "";
  return `<details><summary>Evidence (${evidence.length + saved.length})</summary><ul>${evidence.slice(0, 8).map(evidenceItem).join("")}`
    + saved.map((s) => `<li>Saved reading: ${esc(s.insight)} <a href="${esc(s.url)}">${esc(s.source)}</a></li>`).join("") + `</ul></details>`;
}

function questionCard(p: Pick, ctx: PanelContext, body = ""): string {
  const { question: q, topic } = p;
  const { evidence, saved } = ctx.card(q.id);
  const source = sourceOf(q);
  const project = projectOf(evidence);
  const meta = [project ? `Project: ${project}` : null, topic.name, STATE_LABEL[q.state], q.stage, q.owner && q.owner !== "robin" ? `Owner: ${q.owner}` : null, source].filter(Boolean).map((s) => esc(s!)).join(" · ");
  let html = `<article class="ctx-q" id="${esc(q.id)}"><h3>${esc(q.subject)}</h3><p class="ctx-meta">${meta}</p>`;
  if (p.why) html += `<p><strong>${esc(p.why)}</strong></p>`;
  if (q.review_note) html += `<p class="ctx-note">${esc(q.review_note)}</p>`;
  html += body;
  if (q.waiting_on) html += `<p>Waiting on: ${esc(q.waiting_on)}</p>`;
  if (!body && q.last_change) html += `<p>Last change (${esc(when(q.last_evidence_at))}): ${esc(q.last_change)}</p>`;
  if (q.resume_note) html += `<p>Pick up here: ${esc(q.resume_note)}</p>`;
  if (q.next_action && q.state !== "closed" && !(ctx.page === "digests" && body)) html += `<p class="ctx-next">Next: ${esc(q.next_action)}</p>`;
  // Digest is for reviewing what changed. Work is acted on in Daily Direction, unless something needs settling.
  const reviewOnly = ctx.page === "digests" && !q.review_note && q.state !== "closed";
  html += actionRow(q, ctx, reviewOnly) + evidenceList({ evidence, saved });
  return html + (reviewOnly ? "" : moreActions(q, ctx, evidence)) + `</article>`;
}

type Move = Pick & { resume?: boolean };

function kicker({ question: q, topic, resume }: Move): string {
  const label = q.state === "closed" ? "Closed" : q.state === "waiting" ? "Waiting" : resume ? "Resume"
    : q.needs ? `Suggested ${q.needs}` : "Open";
  return `${label} · ${topic.name}`;
}

function deskItem(m: Move): string {
  const { question: q, why, resume } = m;
  const note = q.state === "closed" ? `Closed · ${when(q.last_evidence_at ?? q.updated_at)}`
    : why || (resume ? "Resume" : STATE_LABEL[q.state]);
  return `<button type="button" class="desk-item" data-desk="${esc(q.id)}" aria-pressed="false"><strong>${esc(q.subject)}</strong><span>${esc(note)}</span></button>`;
}

function deskPane(m: Move, ctx: PanelContext): string {
  const { question: q, why } = m;
  const card = ctx.card(q.id);
  const closed = q.state === "closed";
  // Once the owner has worded the question, their wording is the headline
  const headline = q.locked.includes("subject") ? q.subject : q.trail.ask ?? q.subject;
  const steps: [string, string | null | undefined][] = [
    ["Frame", q.trail.frame], ["Make", q.trail.make], ["Test", q.trail.test], ["Decide", q.trail.decide ?? q.last_change],
    closed ? ["↺ Reuse", q.trail.reuse] : ["Next", q.next_action],
  ];
  const notes = [
    headline !== q.subject ? `<p>${esc(q.subject)}</p>` : "",
    why ? `<p><strong>${esc(why)}</strong></p>` : "",
    q.review_note ? `<p class="ctx-note">${esc(q.review_note)}</p>` : "",
    q.waiting_on ? `<p>Waiting on: ${esc(q.waiting_on)}</p>` : "",
    q.resume_note ? `<p>Pick up here: ${esc(q.resume_note)}</p>` : "",
  ].join("");
  const project = projectOf(card.evidence);
  const source = [
    q.last_evidence_at ? `Last recorded ${when(q.last_evidence_at)}` : null, project ? `Project: ${project}` : null,
    q.owner && q.owner !== "robin" ? `Owner: ${q.owner}` : null, q.stage, sourceOf(q),
  ].filter(Boolean).map((s) => esc(s!)).join(" · ");
  return `<article class="desk-pane" data-pane="${esc(q.id)}" id="${esc(q.id)}">
<div class="desk-lead"><p class="desk-label">${esc(kicker(m))}</p><h3>${esc(headline)}</h3>${notes}</div>
<ol class="desk-trail">${steps.map(([label, value]) => `<li><b>${label}</b>${value ? `<span>${esc(value)}</span>` : `<span class="desk-none">Not recorded</span>`}</li>`).join("")}</ol>
<p class="desk-source">${source}</p>
${actionRow(q, ctx, false)}${m.resume ? handoffForm(q, ctx.page) : ""}${evidenceList(card)}${moreActions(q, ctx, card.evidence)}</article>`;
}

/** A list of work on the left and, for the selected item, how it got here and what comes next. */
function desk(moves: Move[], more: Move[], closed: Move[], ctx: PanelContext): string {
  const all = [...moves, ...more, ...closed];
  let nav = moves.length ? `<p class="desk-label">Possible next moves</p>${moves.map(deskItem).join("")}`
    : `<p class="ctx-empty">Nothing needs you in this view.</p>`;
  if (more.length) nav += `<details><summary>${more.length} more open</summary>${more.map(deskItem).join("")}</details>`;
  if (closed.length) nav += `<p class="desk-label">Decisions to keep</p>${closed.map(deskItem).join("")}`;
  if (!all.length) return nav;
  return `<div class="desk-wrap"><h2 class="desk-title">What needs my judgment?</h2>
<div class="desk"><nav aria-label="Work to inspect">${nav}</nav><div>${all.map((m) => deskPane(m, ctx)).join("")}</div></div></div>`;
}

function statusBar(status: ImportStatus, filter: Filter, page: Page): string {
  const filters = (["work", "personal", "all"] as Filter[]).map((f) =>
    `<button name="filter" value="${f}" aria-pressed="${f === filter}">${f[0].toUpperCase() + f.slice(1)}</button>`).join("");
  let html = `<div class="ctx-bar"><form class="ctx-filter" method="POST" action="${CONTEXT_BASE}/filter">${hidden(page)}${filters}</form>
<div class="ctx-actions"><button type="button" class="btn-outline" data-ctx-update>Update context</button><a href="${CONTEXT_BASE}/topics">Topics</a><a href="${CONTEXT_BASE}/history">History</a></div></div>
<p class="ctx-status" role="status">Vault checked ${esc(when(status.checkedAt))} · Latest recorded work ${esc(when(status.latestActivity))} · View updated ${esc(when(status.publishedAt))}</p>`;
  const warnings: string[] = [];
  if (status.tokenMissing) warnings.push("GITHUB_TOKEN is not set, so the private vault can't be read.");
  if (status.error) warnings.push(`The last check failed, so this is the previous view. ${esc(status.error)}`);
  if (status.failed) warnings.push(`${status.failed} session notes could not be processed after several tries, so this is the previous view. <form method="POST" action="${CONTEXT_BASE}/retry" style="display:inline">${hidden(page)}<button class="btn-link">Try again</button></form>`);
  else if (status.pending && !status.running) warnings.push(`${status.pending} session notes are still being processed. This is the previous view.`);
  if (status.unreadable.length) warnings.push(`Could not read: ${esc(status.unreadable.join("; "))}`);
  return html + warnings.map((w) => `<div class="ctx-warn">${w}</div>`).join("");
}

const setupNotice = `<p class="ctx-empty">No topics yet. <a href="${CONTEXT_BASE}/topics">Add a topic</a> to start tracking work from the vault.</p>`;

export function renderDigestPanel(data: { status: ImportStatus; filter: Filter; groups: ChangeGroup[]; connection: Connection | null }, ctx: PanelContext): string {
  let html = statusBar(data.status, data.filter, "digests");
  if (ctx.topics.length === 0) return html + setupNotice;

  html += `<h2 class="section-heading">Since last visit</h2>`;
  if (data.groups.length === 0) html += `<p class="ctx-empty">Nothing new since you last reviewed.</p>`;
  const card = (g: ChangeGroup) => questionCard({ question: g.question, topic: g.topic, why: "" }, ctx,
    g.changes.length ? `<ul>${g.changes.map((c) => `<li>${esc(when(c.at))}: ${esc(c.text)}</li>`).join("")}</ul>` : "");
  html += data.groups.slice(0, 5).map(card).join("");
  if (data.groups.length > 5) html += `<details><summary>${data.groups.length - 5} more</summary>${data.groups.slice(5).map(card).join("")}</details>`;
  const ids = data.groups.flatMap((g) => g.changes.map((c) => c.id));
  if (ids.length) html += `<form class="ctx-form" method="POST" action="${CONTEXT_BASE}/acknowledge">${hidden("digests")}<input type="hidden" name="ids" value="${ids.join(",")}"><button class="btn-action">Mark reviewed</button></form>`;

  if (data.connection) {
    const c = data.connection;
    const judge = (verdict: string, label: string, extra = "") => `<form method="POST" action="${CONTEXT_BASE}/connections">${hidden("digests")}<input type="hidden" name="snippet_id" value="${c.snippet.id}"><input type="hidden" name="question_id" value="${esc(c.question.id)}"><input type="hidden" name="verdict" value="${verdict}">${extra}<button class="btn-outline">${label}</button></form>`;
    html += `<h2 class="section-heading">Worth exploring</h2><article class="ctx-q">
<p>${esc(c.snippet.insight)} <a href="${esc(c.snippet.url)}">${esc(c.snippet.source)}</a></p>
<p>May bear on <strong>${esc(c.question.subject)}</strong> (${esc(c.topic.name)}). Both mention ${esc(c.shared.slice(0, 5).join(", "))}.</p>
${c.evidence ? `<details><summary>Your latest work on this</summary><p>${esc(c.evidence)}</p></details>` : ""}
<div class="ctx-actions">${judge("saved", "Save to question")}${judge("dismissed", "Dismiss", `<input name="reason" placeholder="Why it missed (optional)" aria-label="Why it missed">`)}</div></article>`;
  }
  return html;
}

export function renderDirectionPanel(data: { status: ImportStatus; filter: Filter; direction: Direction; closed: Pick[] }, ctx: PanelContext): string {
  const { needsMe, resume, waiting, more } = data.direction;
  let html = statusBar(data.status, data.filter, "dailydirection");
  if (ctx.topics.length === 0) return html + setupNotice;
  html += desk([...needsMe, ...(resume ? [{ ...resume, resume: true }] : []), ...waiting], more, data.closed, ctx);
  html += `<details><summary>Something missing?</summary><form class="ctx-form" method="POST" action="${CONTEXT_BASE}/missed">${hidden("dailydirection")}<label>What should have been here?<input name="reason" required></label><button class="btn-outline">Record</button></form></details>`;
  return html;
}

/** Renders at once from stored data, then checks the vault and swaps the panel in if a new snapshot was published. */
export function contextScript(page: Page): string {
  return `<script>
(() => {
  const base = ${JSON.stringify(CONTEXT_BASE)}, panel = document.getElementById('ctx');
  const wait = ms => new Promise(r => setTimeout(r, ms));
  function select(id) {
    const items = [...panel.querySelectorAll('[data-desk]')], panes = [...panel.querySelectorAll('[data-pane]')];
    const chosen = panes.find(p => p.dataset.pane === id) || panes[0];
    if (!chosen) return;
    for (const p of panes) p.hidden = p !== chosen;
    for (const b of items) {
      const on = b.dataset.desk === chosen.dataset.pane;
      b.setAttribute('aria-pressed', String(on));
      if (on && b.closest('details')) b.closest('details').open = true;
    }
  }
  const selected = () => decodeURIComponent(location.hash.slice(1));
  async function check(force) {
    const line = () => panel.querySelector('.ctx-status');
    const before = panel.dataset.snapshot;
    if (force && line()) line().textContent = 'Checking the vault\\u2026';
    try {
      let s = await (await fetch(base + '/check' + (force ? '?force=1' : ''), { method: 'POST' })).json();
      for (let i = 0; s.running && i < 100; i++) { await wait(3000); s = await (await fetch(base + '/status')).json(); }
      if (!force && String(s.snapshotId ?? '') === before) return;
      if (panel.contains(document.activeElement) && document.activeElement.matches('input,select,textarea')) {
        line().textContent = 'Newer context is ready. Reload to see it.';
        return;
      }
      const res = await fetch(base + '/panel?page=${page}');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      panel.innerHTML = await res.text();
      select(selected());
      panel.dataset.snapshot = s.snapshotId ?? '';
    } catch (e) { if (line()) line().textContent = 'Could not check for updates. Showing the last saved view.'; }
  }
  panel.addEventListener('click', e => {
    if (e.target.closest('[data-ctx-update]')) check(true);
    const item = e.target.closest('[data-desk]');
    if (!item) return;
    history.replaceState(null, '', '#' + item.dataset.desk);
    select(item.dataset.desk);
    // On a narrow screen the detail sits below the list
    panel.querySelector('[data-pane="' + item.dataset.desk + '"]').scrollIntoView({ block: 'nearest' });
  });
  addEventListener('hashchange', () => select(selected()));
  select(selected());
  check(false);
})();
</script>`;
}

export function wrapPanel(html: string, snapshotId: number | null, page: Page): string {
  return `<section class="ctx" id="ctx" aria-label="Your work" data-snapshot="${snapshotId ?? ""}">${html}</section>${contextScript(page)}`;
}

function shell(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><title>${esc(title)}</title><meta name="viewport" content="width=device-width, initial-scale=1">${FONT_LINK}
<style>${SHARED_CSS}${CONTEXT_CSS}</style></head><body><main class="ctx"><h1>${esc(title)}</h1>
<p class="ctx-status"><a href="/digests">Digests</a> · <a href="/dailydirection">Daily Direction</a> · <a href="${CONTEXT_BASE}/topics">Topics</a> · <a href="${CONTEXT_BASE}/history">History</a></p>${body}</main></body></html>`;
}

const TEXT_FIELDS: [keyof Topic, string][] = [
  ["active_question", "Active question"], ["outcome", "Desired outcome"], ["look_for", "Look for"], ["leave_out", "Leave out"],
];
const LIST_FIELDS: [keyof Topic, string][] = [
  ["aliases", "Other names (comma separated)"], ["projects", "Project folders (comma separated)"], ["paths", "Vault paths (comma separated)"],
];

function topicForm(t: Topic | null): string {
  const option = (v: string, label: string, current?: string) => `<option value="${v}"${v === current ? " selected" : ""}>${label}</option>`;
  return `<form class="ctx-form" method="POST" action="${CONTEXT_BASE}/topics/preview">
${t ? `<input type="hidden" name="id" value="${esc(t.id)}">` : ""}
<label>Name<input name="name" value="${esc(t?.name ?? "")}" required></label>
<label>Context<select name="context">${option("work", "Work", t?.context)}${option("personal", "Personal", t?.context)}</select></label>
<label>Visibility<select name="visibility">${option("active", "Active", t?.visibility)}${option("watch", "Watch", t?.visibility)}${option("muted", "Muted", t?.visibility)}</select></label>
<label>Review date<input type="date" name="review_date" value="${esc(t?.review_date ?? "")}"></label>
${[...TEXT_FIELDS, ...LIST_FIELDS].map(([k, label]) => `<label>${label}<textarea name="${k}" rows="2">${esc(Array.isArray(t?.[k]) ? (t[k] as string[]).join(", ") : String(t?.[k] ?? ""))}</textarea></label>`).join("")}
<button class="btn-action">Preview changes</button></form>`;
}

export function renderTopicsPage(topics: Topic[], unfamiliar: Entry[]): string {
  const today = localDay();
  const visibility = (t: Topic) => (["active", "watch", "muted"] as const).filter((v) => v !== t.visibility).map((v) =>
    `<form method="POST" action="${CONTEXT_BASE}/topics/${esc(t.id)}/visibility"><button class="btn-outline" name="visibility" value="${v}">${{ active: "Make active", watch: "Watch", muted: "Mute" }[v]}</button></form>`).join("");
  const body = topics.map((t) => `<article class="ctx-q"><h3>${esc(t.name)}</h3>
<p class="ctx-meta">${t.context === "work" ? "Work" : "Personal"} · ${esc(t.visibility)} · version ${t.version}${t.review_date ? ` · ${t.review_date <= today ? "Review due" : "Review"} ${esc(t.review_date)}` : ""}</p>
${t.active_question ? `<p>${esc(t.active_question)}</p>` : ""}<div class="ctx-actions">${visibility(t)}</div><details><summary>Edit</summary>${topicForm(t)}</details></article>`).join("");
  const review = unfamiliar.length ? `<h2 class="section-heading">Unfamiliar work</h2><p class="ctx-empty">No topic claims these ${unfamiliar.length} recent sessions, so they were not sent for analysis.</p>
<ul>${unfamiliar.slice(0, 30).map((e) => `<li>${e.project ? `<strong>${esc(e.project)}</strong>: ` : ""}${esc(e.summary)}</li>`).join("")}</ul>` : "";
  return shell("Topics", `${body}<details${topics.length ? "" : " open"}><summary>Add a topic</summary>${topicForm(null)}</details>${review}`);
}

export function renderTopicPreview(t: Topic, p: TopicPreview): string {
  const examples = (label: string, entries: Entry[]) => entries.length
    ? `<p>${entries.length} recent sessions would ${label} this topic:</p><ul>${entries.slice(0, 8).map((e) => `<li>${esc(e.summary.slice(0, 200))}</li>`).join("")}</ul>` : "";
  const fields = Object.entries(t).filter(([k]) => k !== "version")
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(Array.isArray(v) ? v.join(", ") : v ?? "")}">`).join("");
  return shell(`Preview: ${t.name}`, `<article class="ctx-q">
<p>${p.toExtract ? `Saving sends ${p.toExtract} session summaries to Claude for analysis under this topic.` : "Saving sends nothing new for analysis."}</p>
${p.questions ? `<p>${p.questions} open questions in this topic keep their current state and your decisions.</p>` : ""}
${p.contextChanged ? `<p class="ctx-note">Those questions will move to ${t.context === "work" ? "Work" : "Personal"}.</p>` : ""}
${examples("join", p.gained)}${examples("leave", p.lost)}
<div class="ctx-actions"><form method="POST" action="${CONTEXT_BASE}/topics">${fields}<button class="btn-action">Save topic</button></form><a href="${CONTEXT_BASE}/topics">Cancel</a></div></article>`);
}

export type DecisionRow = { id: number; subject: string; action: string; reason: string | null; at: string; undone_at: string | null; latest: number };

export function renderHistoryPage(decisions: DecisionRow[], closed: Question[]): string {
  const rows = decisions.map((d) => `<li>${esc(when(d.at))}: ${esc(d.action)} <strong>${esc(d.subject)}</strong>${d.reason ? `. ${esc(d.reason)}` : ""}${d.undone_at ? " (undone)" : d.latest ? ` <form method="POST" action="${CONTEXT_BASE}/decisions/${d.id}/undo" style="display:inline"><button class="btn-link">Undo</button></form>` : ""}</li>`).join("");
  const closedRows = closed.map((q) => `<li><strong>${esc(q.subject)}</strong>${q.confirmed ? "" : " (inferred)"}: ${esc(q.last_change ?? "")} <form method="POST" action="${CONTEXT_BASE}/questions/${esc(q.id)}/activate" style="display:inline"><button class="btn-link">Reopen</button></form></li>`).join("");
  return shell("History", `<h2 class="section-heading">Your decisions</h2>${rows ? `<ul>${rows}</ul>` : `<p class="ctx-empty">No decisions yet.</p>`}
<h2 class="section-heading" style="margin-top:2rem">Closed questions</h2>${closedRows ? `<ul>${closedRows}</ul>` : `<p class="ctx-empty">Nothing closed yet.</p>`}`);
}
