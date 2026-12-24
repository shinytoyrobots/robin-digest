import "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import { isPublicVaultFile, isPublished, setRestrictedTitles, storeArchive, storeFeedItems, titleKey } from "../src/direction/publications.js";
import { dropLeakyDrafts, type Suggestion } from "../src/direction/generator.js";
import { buildPrompt } from "../src/direction/prompts.js";
import { localDay } from "../src/lib/time.js";

const post = (id: number, title: string) => ({ title, url: `https://x.example/p/${id}` });

test("title keys survive filename and punctuation differences", () => {
  assert.equal(titleKey("2026-11-10 - The skill I can't prove.md"), titleKey("The skill I can’t prove"));
  assert.equal(titleKey("Salt & Rain - Part 1"), titleKey("Salt and Rain: Part 1"));
});

test("a post missing from the archive becomes unpublished, then returns", async () => {
  storeArchive([post(1, "Old essay"), post(2, "New essay")]);
  assert.ok(isPublished("2022-01-01 - Old essay.md"));
  assert.ok(!isPublished("Secret story"));
  await new Promise((r) => setTimeout(r, 5));
  storeArchive([post(2, "New essay")]);
  assert.ok(!isPublished("Old essay"));
  await new Promise((r) => setTimeout(r, 5));
  storeArchive([post(1, "Old essay"), post(2, "New essay")]);
  assert.ok(isPublished("Old essay"));
});

test("series folders match, and restricted titles are never public", () => {
  storeArchive([post(3, "Salt & Rain - Episode 2: Low Tide"), post(4, "Judged story")]);
  assert.ok(isPublicVaultFile("Fiction/Salt and Rain/Episode 2 - Low Tide.md"));
  assert.ok(isPublicVaultFile("Fiction/Finals/Judged story.md"));
  setRestrictedTitles(["Judged Story"]);
  assert.ok(!isPublicVaultFile("Fiction/Finals/Judged story.md"));
  setRestrictedTitles([]);
});

test("feed-only posts are kept when the archive omits them", async () => {
  storeFeedItems([post(9, "Hidden section post")]);
  await new Promise((r) => setTimeout(r, 5));
  storeArchive([post(2, "New essay")]);
  assert.ok(isPublished("Hidden section post"));
});

const writing = (title: string, published: boolean) => ({ title, url: `vault:${title}.md`, category: "fiction" as const, excerpt: `text of ${title}`, published });
const suggestion = (draft: string, category = "engage"): Suggestion => ({ title: "t", body: "b", source_refs: [], category, track: "fiction", draft });

test("engage drafts naming unpublished work are dropped", () => {
  const writings = [writing("Secret Story", false), writing("Known Story", true)];
  const kept = dropLeakyDrafts([suggestion("Reminds me of “Secret Story.”"), suggestion("Like Known Story"), suggestion("Secret Story", "writing")], writings);
  assert.deepEqual(kept.map((s) => s.draft), ["Like Known Story", "Secret Story"]);
});

test("the prompt separates unpublished vault work from published work", () => {
  const { user } = buildPrompt({ recentWritings: [writing("Secret Story", false), writing("Known Story", true)], recentDigestSnippets: [], recentFeedback: [], missionStatement: null, recentlyRecommendedHosts: new Set() }, "learning");
  const [published, unpublished] = user.split("[UNPUBLISHED]");
  assert.ok(published.includes("Known Story") && !published.includes("Secret Story"));
  assert.ok(unpublished.includes("Secret Story") && !unpublished.includes("Known Story"));
});

test("local day follows the configured zone across UTC midnight and daylight saving", () => {
  assert.equal(localDay(new Date("2026-12-25T03:00:00Z")), "2026-12-24"); // 9 PM CST
  assert.equal(localDay(new Date("2026-07-01T04:59:00Z")), "2026-06-30"); // 11:59 PM CDT
  assert.equal(localDay(new Date("2026-07-01T05:00:00Z")), "2026-07-01");
  assert.equal(localDay(new Date("2026-12-25T03:00:00Z"), "Asia/Tokyo"), "2026-12-25");
});
