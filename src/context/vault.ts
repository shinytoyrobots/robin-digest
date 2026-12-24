import { config } from "../config.js";
import { VAULT_BASE, vaultHeaders } from "../direction/gatherer.js";

const SESSIONS_DIR = "_librarian/sessions";
/** The contents API silently stops here, so treat a full page as an error rather than as deletions. */
const MAX_LISTING = 1000;

export type VaultFile = { path: string; sha: string };

export interface VaultSource {
  /** Latest commit on main, or null when unchanged since `etag`. */
  head(etag: string | null): Promise<{ sha: string; etag: string | null } | null>;
  /** Every session day file at a commit, with its blob SHA. */
  listSessions(commit: string): Promise<VaultFile[]>;
  readBlob(sha: string): Promise<string>;
}

async function get(path: string, headers: Record<string, string>): Promise<Response> {
  const res = await fetch(`${VAULT_BASE}${path}`, { headers, signal: AbortSignal.timeout(config.fetchTimeoutMs) });
  if (!res.ok && res.status !== 304) throw new Error(`GitHub ${path.split("?")[0].split("/").slice(0, 3).join("/")}: HTTP ${res.status}`);
  return res;
}

export const githubVault: VaultSource = {
  async head(etag) {
    const res = await get("/commits/main", { ...vaultHeaders(), ...(etag ? { "If-None-Match": etag } : {}) });
    if (res.status === 304) return null;
    const { sha } = (await res.json()) as { sha: string };
    return { sha, etag: res.headers.get("etag") };
  },
  async listSessions(commit) {
    const items = (await (await get(`/contents/${SESSIONS_DIR}?ref=${commit}`, vaultHeaders())).json()) as { name: string; path: string; sha: string; type: string }[];
    if (items.length >= MAX_LISTING) throw new Error(`Session listing hit GitHub's ${MAX_LISTING}-file limit`);
    return items.filter((i) => i.type === "file" && /^\d{4}-\d{2}-\d{2}.*\.md$/.test(i.name)).map(({ path, sha }) => ({ path, sha }));
  },
  async readBlob(sha) {
    return (await get(`/git/blobs/${sha}`, vaultHeaders("application/vnd.github.raw"))).text();
  },
};
