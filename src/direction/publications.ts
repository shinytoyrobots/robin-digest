import { config } from "../config.js";
import { getDb, getSetting, setSetting } from "../db.js";

/**
 * Index of everything published on robin-cannon.com, used to tell published vault pieces from drafts
 * and stories out for judging. Built from the full Substack archive (the RSS feeds stop at 20 items) plus the
 * section feeds (the archive omits hidden sections). Both list only live posts, so scheduled and submitted work never appears here.
 */

const ARCHIVE_URL = "https://www.robin-cannon.com/api/v1/archive?sort=new&limit=12";
const SYNC_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PAGES = 100;

type ArchivePost = { title: string; canonical_url: string; post_date: string };

/** "2026-11-10 - The skill I trust & cannot prove.md" and the post title reduce to the same key. */
export function titleKey(title: string): string {
  return title
    .replace(/\.md$/, "")
    .replace(/^\d{4}-\d{2}-\d{2}\s*-\s*/, "")
    .normalize("NFKD").replace(/[\u0300-\u036f'’‘]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

async function fetchArchive(): Promise<ArchivePost[]> {
  const posts: ArchivePost[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetch(ARCHIVE_URL + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""), {
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
    });
    if (!res.ok) throw new Error(`Substack archive: HTTP ${res.status}`);
    const body = (await res.json()) as { posts?: ArchivePost[]; nextCursor?: string | null };
    if (!body.posts) throw new Error("Substack archive: unexpected response shape");
    posts.push(...body.posts);
    if (!body.nextCursor || body.nextCursor === cursor || body.posts.length === 0) return posts;
    cursor = body.nextCursor;
  }
  throw new Error(`Substack archive: more than ${MAX_PAGES} pages`);
}

type Publication = { url: string; title: string; published_at?: string };

function upsertPublications(posts: Publication[], source: "archive" | "rss", now: string): void {
  const upsert = getDb().prepare(`
    INSERT INTO publications (url, source, title, title_key, published_at, last_verified_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(url) DO UPDATE SET title = excluded.title, title_key = excluded.title_key,
      source = CASE WHEN excluded.source = 'archive' THEN 'archive' ELSE source END,
      last_verified_at = excluded.last_verified_at, withdrawn_at = NULL
  `);
  for (const p of posts) upsert.run(p.url, source, p.title, titleKey(p.title), p.published_at ?? null, now);
}

/** Stores a complete archive listing. Archive posts missing from it are marked withdrawn, never deleted. */
export function storeArchive(posts: Publication[]): void {
  const now = new Date().toISOString();
  getDb().transaction(() => {
    upsertPublications(posts, "archive", now);
    getDb().prepare(
      "UPDATE publications SET withdrawn_at = ? WHERE source = 'archive' AND last_verified_at < ? AND withdrawn_at IS NULL"
    ).run(now, now);
  })();
  setSetting("publications_synced_at", now);
}

/**
 * Adds items from the section feeds. Some sections are hidden from the archive, so the feeds are their only
 * record. Items age out of a feed after 20 posts, so absence means nothing here.
 */
export function storeFeedItems(posts: Publication[]): void {
  getDb().transaction(() => upsertPublications(posts, "rss", new Date().toISOString()))();
}

/** Refreshes the index at most daily. On failure the previous index stays in use. */
export async function syncPublications(): Promise<void> {
  const last = getSetting("publications_synced_at");
  if (last && Date.now() - Date.parse(last) < SYNC_TTL_MS) return;
  try {
    const posts = await fetchArchive();
    if (posts.length === 0) throw new Error("Substack archive: empty listing");
    storeArchive(posts.map((p) => ({ url: p.canonical_url, title: p.title, published_at: p.post_date })));
    console.error(`[publications] Indexed ${posts.length} posts`);
  } catch (err) {
    console.error("[publications] Sync failed, keeping previous index:", err);
  }
}

export function isPublished(title: string): boolean {
  return getDb().prepare("SELECT 1 FROM publications WHERE title_key = ? AND withdrawn_at IS NULL").get(titleKey(title)) !== undefined;
}

const RESTRICTED_KEY = "direction.restricted_titles";

/** Titles the owner wants treated as unpublished even though they are live, e.g. while under anonymous judging. */
export function getRestrictedTitles(): string[] {
  return JSON.parse(getSetting(RESTRICTED_KEY) ?? "[]") as string[];
}

export function setRestrictedTitles(titles: string[]): void {
  setSetting(RESTRICTED_KEY, JSON.stringify(titles));
  // Cached samples carry the old label
  getDb().prepare("DELETE FROM writing_cache").run();
}

/** Whether a vault file may be treated as public. Series episodes are titled "<folder> - <file>" on Substack. */
export function isPublicVaultFile(vaultPath: string): boolean {
  const [file, folder] = vaultPath.split("/").reverse();
  const names = [file, `${folder} - ${file}`];
  const restricted = new Set(getRestrictedTitles().map(titleKey));
  return names.some(isPublished) && !names.some((n) => restricted.has(titleKey(n)));
}
