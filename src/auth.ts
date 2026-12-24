import crypto from "crypto";
import type express from "express";
import { config } from "./config.js";

/**
 * Owner authentication. Every route except the landing page requires one of:
 *  - `Authorization: Bearer <AUTH_TOKEN>`: API, MCP and workflow clients
 *  - a Cloudflare Access token, verified here so that reaching the origin directly
 *    (bypassing Cloudflare) grants nothing
 *
 * Fails closed: an unset AUTH_TOKEN or Access audience never matches.
 */

type Jwk = crypto.JsonWebKey & { kid?: string };

const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFETCH_MS = 30 * 1000;
const CLOCK_SKEW_S = 30;

let jwks = new Map<string, crypto.KeyObject>();
let jwksFetchedAt = 0;
let jwksAttemptedAt = 0;
let jwksInFlight: Promise<void> | null = null;

async function loadJwks(): Promise<void> {
  jwksAttemptedAt = Date.now();
  const res = await fetch(`https://${config.accessTeamDomain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(config.fetchTimeoutMs),
  });
  if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
  const { keys } = (await res.json()) as { keys: Jwk[] };
  jwks = new Map(
    keys.filter((k) => k.kid && k.kty === "RSA")
      .map((k) => [k.kid!, crypto.createPublicKey({ key: k, format: "jwk" })])
  );
  jwksFetchedAt = Date.now();
}

async function getKey(kid: string): Promise<crypto.KeyObject | undefined> {
  const stale = Date.now() - jwksFetchedAt > JWKS_TTL_MS;
  // Unknown kids trigger a refetch (key rotation), rate-limited so junk tokens can't hammer the endpoint
  if ((stale || !jwks.has(kid)) && (jwksInFlight || Date.now() - jwksAttemptedAt > JWKS_MIN_REFETCH_MS)) {
    jwksInFlight ??= loadJwks().finally(() => { jwksInFlight = null; });
    try { await jwksInFlight; } catch (err) { console.error("[auth] Could not refresh Access certs:", err); }
  }
  return jwks.get(kid);
}

export async function verifyAccessToken(token: string): Promise<boolean> {
  if (!config.accessTeamDomain || !config.accessAud) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString()) as { alg?: string; kid?: string };
    if (header.alg !== "RS256" || !header.kid) return false;
    const key = await getKey(header.kid);
    if (!key) return false;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!crypto.verify("RSA-SHA256", signed, key, Buffer.from(parts[2], "base64url"))) return false;

    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString()) as {
      iss?: string; aud?: string | string[]; exp?: number; nbf?: number;
    };
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    return claims.iss === `https://${config.accessTeamDomain}`
      && aud.includes(config.accessAud)
      && typeof claims.exp === "number" && claims.exp > now - CLOCK_SKEW_S
      && (claims.nbf === undefined || claims.nbf < now + CLOCK_SKEW_S);
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

function accessTokenFrom(req: express.Request): string | null {
  const header = req.headers["cf-access-jwt-assertion"];
  if (typeof header === "string" && header) return header;
  const cookie = (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith("CF_Authorization="));
  return cookie ? cookie.slice("CF_Authorization=".length) : null;
}

/** Cross-site check for browser identities. Sec-Fetch-Site can't be set by page scripts. */
export function isSameOrigin(req: express.Request): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined) return site === "same-origin";
  try {
    return new URL(req.headers.origin ?? "").host === req.headers.host;
  } catch {
    return false;
  }
}

/** Local development only: opt-in, never in production, and only for direct loopback connections. */
function isLocalOwner(req: express.Request): boolean {
  if (!config.localOwner || process.env.NODE_ENV === "production") return false;
  if (req.headers["x-forwarded-for"] || req.headers["cf-ray"]) return false;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export async function requireOwner(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const bearer = req.headers.authorization;
  if (config.authToken && bearer && safeEqual(bearer, `Bearer ${config.authToken}`)) { next(); return; }

  const token = accessTokenFrom(req);
  if (!isLocalOwner(req) && !(token && await verifyAccessToken(token))) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  // The browser attaches these identities automatically, so writes must come from our own pages
  if (!SAFE_METHODS.has(req.method) && !isSameOrigin(req)) {
    res.status(403).json({ error: "Cross-site request rejected" });
    return;
  }
  next();
}

export function privateHeaders(_req: express.Request, res: express.Response, next: express.NextFunction): void {
  res.set({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  next();
}
