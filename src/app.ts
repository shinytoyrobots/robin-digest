import express from "express";
import crypto from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireOwner, privateHeaders } from "./auth.js";
import { createServer } from "./server.js";
import { contextRouter } from "./routes/context.js";
import { digestsRouter } from "./routes/digests.js";
import { directionRouter } from "./routes/direction.js";
import { adminRouter, sourcesPageRouter } from "./routes/admin.js";

export const app = express();

app.use(privateHeaders);

// --- Landing page ---

app.get("/", (_req, res) => {
  res.type("html").send(
    "<!DOCTYPE html><html><head><title>Robin Digest</title></head>" +
    "<body><h1>Robin Digest</h1>" +
    "<p>Content curation pipeline. <a href=\"/digests\">View digests</a> &middot; <a href=\"/dailydirection\">Daily Direction</a> &middot; <a href=\"/sources\">Sources</a></p>" +
    "</body></html>"
  );
});

// --- Everything below requires the owner ---

app.use(requireOwner);

app.use(contextRouter);
app.use(digestsRouter);
app.use(directionRouter);
app.use(sourcesPageRouter);
app.use(adminRouter);
// Cloudflare Access covers /sources/* but not /admin/*, so the Sources page calls admin routes through here
app.use("/sources", adminRouter);

// --- MCP endpoint ---

const sessions = new Map<string, { transport: StreamableHTTPServerTransport; createdAt: number }>();

const SESSION_TTL_MS = 30 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(id);
      console.error(`[mcp] Session expired: ${id}`);
    }
  }
}, 5 * 60 * 1000).unref();

app.all("/mcp", express.json(), async (req, res) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (req.method === "POST") {
    if (!sessionId) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, createdAt: Date.now() });
          console.error(`[mcp] Session created: ${id}`);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
        }
      };

      const server = createServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    const session = sessions.get(sessionId);
    if (!session) { res.status(404).json({ error: "Session not found" }); return; }
    await session.transport.handleRequest(req, res, req.body);
    return;
  }

  if (req.method === "GET") {
    if (!sessionId) { res.status(400).json({ error: "Missing mcp-session-id header" }); return; }
    const session = sessions.get(sessionId);
    if (!session) { res.status(404).json({ error: "Session not found" }); return; }
    await session.transport.handleRequest(req, res);
    return;
  }

  if (req.method === "DELETE") {
    if (!sessionId) { res.status(400).json({ error: "Missing mcp-session-id header" }); return; }
    const session = sessions.get(sessionId);
    if (!session) { res.status(404).json({ error: "Session not found" }); return; }
    await session.transport.handleRequest(req, res);
    sessions.delete(sessionId);
    return;
  }

  res.status(405).json({ error: "Method not allowed" });
});
