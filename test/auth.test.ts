import "./setup.js";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import http from "http";
import type { AddressInfo } from "net";
import { app } from "../src/app.js";
import { config } from "../src/config.js";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const realFetch = globalThis.fetch;
let server: http.Server;
let base: string;

function jwt(claims: object = {}, key = privateKey, header: object = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${enc({ alg: "RS256", kid: "k1", ...header })}.${enc({ iss: "https://team.example", aud: ["test-aud"], exp: now + 600, nbf: now - 10, ...claims })}`;
  return `${body}.${crypto.sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

type Req = { method?: string; headers?: Record<string, string>; body?: string };
/** Raw http client: fetch refuses to set Origin / Sec-Fetch-Site. */
function call(path: string, { method = "GET", headers = {}, body }: Req = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request(base + path, { method, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", (e) => reject(new Error(`${method} ${path}: ${e.message}`)));
    req.end(body);
  });
}

before(async () => {
  globalThis.fetch = (async (url: string | URL | Request) => {
    assert.equal(String(url), "https://team.example/cdn-cgi/access/certs");
    return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }] });
  }) as typeof fetch;
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { globalThis.fetch = realFetch; server.close(); });

const METHODS = ["get", "post", "put", "patch", "delete"];
type Layer = { route?: { path: string; methods: Record<string, boolean> }; handle: { stack?: Layer[] } };
function routes(stack: Layer[]): { path: string; method: string }[] {
  return stack.flatMap((l) => l.route
    ? METHODS.filter((m) => l.route!.methods[m] || l.route!.methods._all).map((m) => ({ path: l.route!.path, method: m.toUpperCase() }))
    : routes(l.handle.stack ?? []));
}

test("every registered route except the landing page rejects anonymous requests", async () => {
  const all = routes((app as unknown as { router: { stack: Layer[] } }).router.stack);
  assert.ok(all.length > 20, `only found ${all.length} routes`);
  for (const r of all.filter((r) => r.path !== "/")) {
    const path = r.path.replace(/:\w+/g, "1");
    assert.equal((await call(path, { method: r.method })).status, 401, `${r.method} ${path}`);
    if (path.startsWith("/admin")) assert.equal((await call(`/sources${path}`, { method: r.method })).status, 401);
  }
  assert.equal((await call("/")).status, 200);
});

test("bearer token works; query token and wrong tokens do not", async () => {
  assert.equal((await call("/digests", { headers: { Authorization: "Bearer test-token" } })).status, 200);
  assert.equal((await call("/digests?token=test-token")).status, 401);
  assert.equal((await call("/digests", { headers: { Authorization: "Bearer nope" } })).status, 401);
});

test("an unset AUTH_TOKEN fails closed", async () => {
  config.authToken = "";
  try {
    assert.equal((await call("/digests")).status, 401);
    assert.equal((await call("/digests", { headers: { Authorization: "Bearer " } })).status, 401);
  } finally { config.authToken = "test-token"; }
});

test("verifies Access tokens from header or cookie", async () => {
  assert.equal((await call("/digests", { headers: { "Cf-Access-Jwt-Assertion": jwt() } })).status, 200);
  assert.equal((await call("/sources", { headers: { Cookie: `a=b; CF_Authorization=${jwt()}` } })).status, 200);
  const bad: Record<string, string> = {
    expired: jwt({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    audience: jwt({ aud: ["someone-else"] }),
    issuer: jwt({ iss: "https://evil.example" }),
    signature: jwt({}, other.privateKey),
    algorithm: jwt({}, privateKey, { alg: "none" }),
    "unknown key": jwt({}, privateKey, { kid: "k2" }),
    garbage: "a.b.c",
  };
  for (const [name, token] of Object.entries(bad)) {
    assert.equal((await call("/digests", { headers: { "Cf-Access-Jwt-Assertion": token } })).status, 401, name);
  }
});

test("browser writes must be same-origin", async () => {
  const send = (headers: Record<string, string>) =>
    call("/sources/admin/reactivate-source", { method: "POST", body: "{}", headers: { "Cf-Access-Jwt-Assertion": jwt(), ...headers } });
  assert.equal((await send({})).status, 403);
  assert.equal((await send({ "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await send({ "Sec-Fetch-Site": "same-site" })).status, 403);
  assert.equal((await send({ Origin: "https://evil.example" })).status, 403);
  assert.equal((await send({ "Sec-Fetch-Site": "same-origin" })).status, 400); // reached the handler
  assert.equal((await send({ Origin: base })).status, 400);
});

test("private responses are not cached and leak no referrer", async () => {
  const res = await call("/dailydirection", { headers: { Authorization: "Bearer test-token" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
});
