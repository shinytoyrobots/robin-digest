import { getDb } from "../db.js";
import { generateTextWithUsage } from "../lib/claude.js";
import { config } from "../config.js";
import { gatherContext, type GatheredContext } from "./gatherer.js";
import { titleKey } from "./publications.js";
import { pickRandomAngle, buildPrompt } from "./prompts.js";

export type Track = "professional" | "fiction";

export interface Suggestion {
  title: string;
  body: string;
  source_refs: string[];
  source_url?: string;
  category: string;
  track: Track;
  /** Engage-only: paste-ready draft comment (a scaffold to edit in Robin's voice, never auto-posted). */
  draft?: string;
  /** Engage-only: where the comment lands — "comments" | "linkedin" | "x" | "response-post". */
  channel?: string;
}

function parseResponse(raw: string): Suggestion[] {
  // Extract JSON array from response — handle markdown code fences
  const cleaned = raw.replace(/```json?\s*/g, "").replace(/```/g, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed)) throw new Error("Response is not an array");

  return parsed.map((item: Record<string, unknown>) => {
    const rawTrack = String(item.track || "professional").toLowerCase();
    const track: Track = rawTrack === "fiction" ? "fiction" : "professional";
    return {
      title: String(item.title || "Untitled"),
      body: String(item.body || ""),
      source_refs: Array.isArray(item.source_refs) ? item.source_refs.map(String) : [],
      source_url: item.source_url ? String(item.source_url) : undefined,
      category: String(item.category || "creative"),
      track,
      draft: item.draft ? String(item.draft) : undefined,
      channel: item.channel ? String(item.channel) : undefined,
    };
  });
}

/** Backstop for the prompt rule: an engage draft that names unpublished work must never reach the copy button. */
export function dropLeakyDrafts(suggestions: Suggestion[], writings: GatheredContext["recentWritings"]): Suggestion[] {
  const titles = writings.filter((w) => !w.published).map((w) => titleKey(w.title));
  return suggestions.filter((s) => {
    if (s.category !== "engage" || !s.draft) return true;
    const draft = ` ${titleKey(s.draft)} `;
    const leaked = titles.some((t) => t && draft.includes(` ${t} `));
    if (leaked) console.error("[direction] Dropped an engage draft that names unpublished work");
    return !leaked;
  });
}

export async function generateDailyDirection(modelOverride?: string): Promise<number> {
  const context = await gatherContext();
  const angle = pickRandomAngle();
  const { system, user } = buildPrompt(context, angle);

  const model = modelOverride ?? config.directionModel;
  const callOptions = { model, maxTokens: 16000 };
  let inputTokens = 0;
  let outputTokens = 0;

  let raw: string;
  try {
    const result = await generateTextWithUsage(user, system, callOptions);
    raw = result.text;
    inputTokens = result.inputTokens;
    outputTokens = result.outputTokens;
  } catch (err) {
    console.error("[direction] Claude API error:", err);
    throw err;
  }

  let suggestions: Suggestion[];
  try {
    suggestions = parseResponse(raw);
  } catch {
    // Retry once on parse failure
    console.error("[direction] Parse failed, retrying...");
    try {
      const result = await generateTextWithUsage(user, system, callOptions);
      raw = result.text;
      inputTokens = result.inputTokens;
      outputTokens = result.outputTokens;
      suggestions = parseResponse(raw);
    } catch {
      // Store raw text as a single fallback suggestion
      console.error("[direction] Parse failed again, storing raw text");
      suggestions = [{ title: "Daily Direction", body: raw.slice(0, 500), source_refs: [], category: "creative", track: "professional" }];
    }
  }

  suggestions = dropLeakyDrafts(suggestions, context.recentWritings);

  const contextSummary = [
    context.recentWritings.length > 0 ? `${context.recentWritings.length} writings` : null,
    context.recentDigestSnippets.length > 0 ? `${context.recentDigestSnippets.length} snippets` : null,
    context.recentFeedback.length > 0 ? `${context.recentFeedback.length} feedback items` : null,
  ]
    .filter(Boolean)
    .join(", ");

  const db = getDb();
  const result = db
    .prepare(
      "INSERT INTO daily_directions (focus_angle, suggestions, context_summary, input_tokens, output_tokens, model_used) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(angle, JSON.stringify(suggestions), contextSummary || null, inputTokens || null, outputTokens || null, model);

  const id = Number(result.lastInsertRowid);
  console.error(`[direction] Generated direction #${id} (angle: ${angle}, model: ${model}, ${suggestions.length} suggestions, ${inputTokens}in/${outputTokens}out tokens)`);
  return id;
}
