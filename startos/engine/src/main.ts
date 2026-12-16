// Excalidraw StartOS engine: one Node process behind nginx that serves
//   /api/scenes...   scenes REST API (back-compatible with v1) + render/edit/validate/history
//   /api/diagrams    diagram compiler (Mermaid, graph spec, skeletons)
//   /api/render, /api/validate   stateless helpers
//   /mcp, /api/mcp   MCP endpoint for AI agents
//   /api/rooms, /api/files, /api/v2   encrypted collaboration + share-link storage (public)
//   /socket.io/      live-collaboration relay (public, end-to-end encrypted)
//   /api/ai/...      local AI bridge for the editor's AI dialogs
//
// Environment:
//   EXCALIDRAW_API_TOKEN   bearer token for the private API and MCP (empty fails closed)
//   EXCALIDRAW_API_PORT    listen port (default 3040)
//   EXCALIDRAW_API_DATA    scene directory (default /data/scenes)
//   EXCALIDRAW_SHARED_DATA collaboration / share-link storage (default <data>/../shared)
//   EXCALIDRAW_WEB_ROOT    the app build nginx serves; fonts are read from it
//   EXCALIDRAW_PUBLIC_URL  base URL of the editor, for "open in editor" links
//   EXCALIDRAW_SHARED_QUOTA_MB, EXCALIDRAW_ROOM_TTL_DAYS
//   EXCALIDRAW_AI_BASE_URL, EXCALIDRAW_AI_MODEL, EXCALIDRAW_AI_VISION_MODEL, EXCALIDRAW_AI_API_KEY
import "./env";

import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";

import { AiBridge } from "./ai";
import { BlobStore } from "./blobs";
import { attachCollab } from "./collab";
import { registerFonts } from "./fonts";
import { bool, fail, makeAuthorizer, num, readBody, readJSON, send } from "./http";
import { McpServer } from "./mcp";
import { openApiDocument } from "./openapi";
import { setRenderFontsRoot } from "./render";
import { asSceneDocument, httpError } from "./scene";
import { DiagramService } from "./service";
import { checkName, EXT, SceneStore } from "./store";
import { outlineScene } from "./summary";
import { validateScene } from "./validate";

import type { IncomingMessage, ServerResponse } from "node:http";
import type { RenderFormat, RenderOptions } from "./render";

const VERSION = process.env.EXCALIDRAW_VERSION || "dev";
const PORT = Number(process.env.EXCALIDRAW_API_PORT || 3040);
const HOST = process.env.EXCALIDRAW_API_HOST || "0.0.0.0";
const DATA_DIR = process.env.EXCALIDRAW_API_DATA || "/data/scenes";
const SHARED_DIR = process.env.EXCALIDRAW_SHARED_DATA || join(dirname(resolve(DATA_DIR)), "shared");
const WEB_ROOT = process.env.EXCALIDRAW_WEB_ROOT || "/usr/share/nginx/html";
const PUBLIC_URL = (process.env.EXCALIDRAW_PUBLIC_URL || "").replace(/\/+$/, "");
const TOKEN = process.env.EXCALIDRAW_API_TOKEN || "";

const MAX_SCENE_BYTES = 64 * 1024 * 1024;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const authorized = makeAuthorizer(TOKEN);

const store = new SceneStore(DATA_DIR);
const service = new DiagramService(store);
const blobs = new BlobStore(SHARED_DIR, {
  maxObjectBytes: 32 * 1024 * 1024,
  quotaBytes: Number(process.env.EXCALIDRAW_SHARED_QUOTA_MB || 2048) * 1024 * 1024,
  roomTtlDays: Number(process.env.EXCALIDRAW_ROOM_TTL_DAYS || 90),
  writesPerMinute: 600,
});
const ai = new AiBridge(
  process.env.EXCALIDRAW_AI_BASE_URL && process.env.EXCALIDRAW_AI_MODEL
    ? {
        baseUrl: process.env.EXCALIDRAW_AI_BASE_URL,
        model: process.env.EXCALIDRAW_AI_MODEL,
        visionModel: process.env.EXCALIDRAW_AI_VISION_MODEL || undefined,
        apiKey: process.env.EXCALIDRAW_AI_API_KEY || undefined,
      }
    : null,
);

const openUrl = (name: string) =>
  PUBLIC_URL ? `${PUBLIC_URL}/?serverScene=${encodeURIComponent(name)}` : `/?serverScene=${encodeURIComponent(name)}`;
const mcp = new McpServer(service, { version: VERSION, openUrl });

const fonts = registerFonts(WEB_ROOT);
setRenderFontsRoot(WEB_ROOT);

const RENDER_FORMATS = new Set(["png", "svg", "jpeg", "jpg", "webp"]);

const renderOptions = (query: URLSearchParams, format: string): RenderOptions => {
  const background = query.get("background");
  return {
    format: (format === "jpg" ? "jpeg" : format) as RenderFormat,
    scale: num(query.get("scale")),
    maxSize: num(query.get("maxSize")),
    dark: bool(query.get("dark")),
    background: background === null ? undefined : bool(background) === false ? false : background,
    padding: num(query.get("padding")),
    frame: query.get("frame") ?? undefined,
    embedFonts: bool(query.get("embedFonts")),
  };
};

const sendImage = (req: IncomingMessage, res: ServerResponse, rendered: { body: Buffer; contentType: string; width: number; height: number }, etag?: string) =>
  send(req, res, 200, rendered.body, {
    "content-type": rendered.contentType,
    "x-image-width": String(rendered.width),
    "x-image-height": String(rendered.height),
    ...(etag ? { etag } : {}),
  });

const methodNotAllowed = (req: IncomingMessage, res: ServerResponse, allow: string) =>
  send(req, res, 405, { error: "method not allowed" }, { allow });

/** /api/scenes/<name>[/<action>...] */
const sceneRoute = async (req: IncomingMessage, res: ServerResponse, url: URL, rawName: string, rest: string[]) => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    throw httpError(400, "invalid scene name");
  }
  const name = checkName(decoded);
  const method = req.method ?? "GET";
  const action = rest[0];

  if (!action) {
    if (method === "GET" || method === "HEAD") {
      const raw = await store.readRaw(name);
      if (!raw) throw httpError(404, `no scene named "${name}"`);
      if (req.headers["if-none-match"] === raw.etag) return send(req, res, 304, "", { etag: raw.etag });
      return send(req, res, 200, raw.data, {
        etag: raw.etag,
        "last-modified": new Date(raw.modified).toUTCString(),
        "content-disposition": `attachment; filename="${name}${EXT}"`,
      });
    }
    if (method === "PUT") {
      const body = await readBody(req, MAX_SCENE_BYTES);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw httpError(400, "body is not valid JSON");
      }
      asSceneDocument(parsed);
      const ifMatch = (req.headers["if-match"] as string | undefined) ?? null;
      const written = await store.write(name, body, ifMatch);
      return send(req, res, written.created ? 201 : 200, { name, size: written.size, created: written.created, etag: written.etag }, { etag: written.etag });
    }
    if (method === "DELETE") {
      if (!(await store.remove(name))) throw httpError(404, `no scene named "${name}"`);
      return send(req, res, 204, "");
    }
    return methodNotAllowed(req, res, "GET, HEAD, PUT, DELETE");
  }

  const renderMatch = /^render\.(png|svg|jpeg|jpg|webp)$/.exec(action);
  if (renderMatch && rest.length === 1) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(req, res, "GET");
    const rendered = await service.render(name, renderOptions(url.searchParams, renderMatch[1]));
    return sendImage(req, res, rendered, rendered.etag);
  }

  if (rest.length === 1 && ["outline", "summary", "source", "validate", "history"].includes(action)) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(req, res, "GET");
    switch (action) {
      case "outline": {
        const read = await store.read(name);
        if (!read) throw httpError(404, `no scene named "${name}"`);
        return send(req, res, 200, outlineScene(read.doc), { "content-type": "text/plain; charset=utf-8", etag: read.etag });
      }
      case "summary":
        return send(req, res, 200, await service.get(name, "summary"));
      case "source":
        return send(req, res, 200, await service.source(name));
      case "validate":
        return send(req, res, 200, await service.validate(name));
      case "history": {
        if (!(await store.readRaw(name)) && !(await store.history(name)).length) throw httpError(404, `no scene named "${name}"`);
        return send(req, res, 200, { name, revisions: await store.history(name) });
      }
    }
  }

  if (action === "history" && rest.length === 2) {
    if (method !== "GET" && method !== "HEAD") return methodNotAllowed(req, res, "GET");
    const data = await store.readRevision(name, rest[1]);
    return send(req, res, 200, data);
  }

  if (rest.length === 1 && ["edit", "regenerate", "restore"].includes(action)) {
    if (method !== "POST") return methodNotAllowed(req, res, "POST");
    const body = await readJSON(req, MAX_REQUEST_BYTES);
    const ifMatch = (req.headers["if-match"] as string | undefined) ?? body.ifMatch ?? null;
    if (action === "edit") {
      if (!Array.isArray(body.operations)) throw httpError(400, '"operations" must be an array');
      const result = await service.edit(name, body.operations, { style: body.style, ifMatch });
      const { scene, ...report } = result;
      return send(req, res, 200, bool(url.searchParams.get("scene")) ? result : report, { etag: result.etag });
    }
    if (action === "regenerate") {
      const result: any = await service.regenerate(name, body);
      const { scene, ...report } = result;
      return send(req, res, 200, bool(url.searchParams.get("scene")) ? result : report, { etag: result.etag });
    }
    if (typeof body.revision !== "string") throw httpError(400, '"revision" is required');
    return send(req, res, 200, await service.restore(name, body.revision));
  }

  throw httpError(404, "not found");
};

const route = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean);
  const method = req.method ?? "GET";

  // MCP lives at /mcp (and /api/mcp for clients that only reach /api)
  const isMcp = (parts.length === 1 && parts[0] === "mcp") || (parts.length === 2 && parts[0] === "api" && parts[1] === "mcp");

  if (!isMcp && parts[0] !== "api") return fail(req, res, 404, "not found");

  if (!isMcp) {
    if (parts[1] === "health" && parts.length === 2) {
      return send(req, res, 200, {
        status: "ok",
        version: VERSION,
        authConfigured: TOKEN.length > 0,
        features: { scenes: true, diagrams: true, render: true, mcp: true, collaboration: true, shareLinks: true, ai: ai.describe() },
        fonts: Object.keys(fonts).length,
        shared: blobs.stats(),
        collaboration: collab.stats(),
      });
    }
    if (parts[1] === "openapi.json" && parts.length === 2) return send(req, res, 200, openApiDocument(VERSION));

    // encrypted collaboration and share-link storage: public by design
    if (await blobs.handle(req, res, parts)) return;
  }

  if (!TOKEN) return fail(req, res, 503, "API token not configured");
  if (!authorized(req)) {
    if (parts[1] === "ai") {
      // shown verbatim in the editor's AI dialogs
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Bearer realm="excalidraw"' });
      res.end("AI needs this server's API token: open the menu, choose 'Open from server', and enter the token (StartOS action: Show API Token).");
      return;
    }
    return send(req, res, 401, { error: "missing or invalid bearer token" }, { "www-authenticate": 'Bearer realm="excalidraw"' });
  }

  if (isMcp) {
    if (method !== "POST") return methodNotAllowed(req, res, "POST");
    const body = await readJSON(req, MAX_REQUEST_BYTES);
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((message) => mcp.handle(message)))).filter((r) => r !== null);
      return replies.length ? send(req, res, 200, replies) : send(req, res, 202, "");
    }
    const reply = await mcp.handle(body);
    return reply === null ? send(req, res, 202, "") : send(req, res, 200, reply);
  }

  if (await ai.handle(req, res, parts)) return;

  if (parts[1] === "scenes") {
    if (parts.length === 2) {
      if (method !== "GET" && method !== "HEAD") return methodNotAllowed(req, res, "GET");
      const q = url.searchParams.get("q");
      return send(req, res, 200, q !== null ? await store.search(q, num(url.searchParams.get("limit")) ?? 50) : await store.list());
    }
    return sceneRoute(req, res, url, parts[2], parts.slice(3));
  }

  if (parts[1] === "diagrams" && parts.length === 2) {
    if (method !== "POST") return methodNotAllowed(req, res, "POST");
    const body = await readJSON(req, MAX_REQUEST_BYTES);
    const result: any = await service.create({ ...body, ifMatch: (req.headers["if-match"] as string | undefined) ?? body.ifMatch });
    const status = result.saved ? (result.created ? 201 : 200) : 200;
    if (result.saved) result.openUrl = openUrl(result.name);
    const includeScene = result.saved ? bool(url.searchParams.get("scene")) === true : true;
    if (!includeScene) delete result.scene;
    return send(req, res, status, result, result.etag ? { etag: result.etag } : {});
  }

  if (parts[1] === "render" && parts.length === 2) {
    if (method !== "POST") return methodNotAllowed(req, res, "POST");
    const body = await readJSON(req, MAX_SCENE_BYTES);
    const format = url.searchParams.get("format") ?? body.format ?? "png";
    if (!RENDER_FORMATS.has(format)) throw httpError(400, `unsupported format "${format}"`);
    const options = renderOptions(url.searchParams, format);
    const scene = body.scene ?? (body.mermaid || body.graph || body.elements ? (await service.create({ ...body, name: undefined })).scene : null);
    if (!scene) throw httpError(400, 'pass "scene", or diagram source ("mermaid", "graph" or "elements")');
    return sendImage(req, res, await service.renderDocument(scene, options));
  }

  if (parts[1] === "validate" && parts.length === 2) {
    if (method !== "POST") return methodNotAllowed(req, res, "POST");
    const body = await readJSON(req, MAX_SCENE_BYTES);
    return send(req, res, 200, validateScene(asSceneDocument(body.scene ?? body)));
  }

  return fail(req, res, 404, "not found");
};

await store.init();
await blobs.init();

const server = createServer((req, res) => {
  const started = Date.now();
  route(req, res)
    .catch((err: any) => {
      const status = typeof err?.status === "number" ? err.status : 500;
      if (status >= 500) console.error(`${req.method} ${req.url} failed:`, err);
      if (!res.headersSent) fail(req, res, status, status >= 500 && !err?.status ? "internal error" : String(err?.message ?? err));
      else res.end();
    })
    .finally(() => {
      // path only: query strings are noise in the service log
      console.info(`${req.method} ${req.url?.split("?")[0]} -> ${res.statusCode} ${Date.now() - started}ms`);
    });
});
server.requestTimeout = 120_000;
server.headersTimeout = 30_000;
server.keepAliveTimeout = 65_000;

const collab = attachCollab(server);

server.listen(PORT, HOST, () => {
  console.info(
    `excalidraw engine ${VERSION} listening on ${HOST}:${PORT} (scenes: ${DATA_DIR}, shared: ${SHARED_DIR}, fonts: ${Object.values(fonts).reduce((a, b) => a + b, 0)} files, ai: ${ai.enabled ? "on" : "off"})${TOKEN ? "" : " — WARNING: no API token set; private API disabled"}`,
  );
});

const shutdown = (signal: string) => {
  console.info(`${signal}: shutting down`);
  collab.io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
