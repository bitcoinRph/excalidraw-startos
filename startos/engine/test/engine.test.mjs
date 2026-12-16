// End-to-end tests against the built engine (dist/main.mjs): run `npm run build && npm test`.
// Fonts come from the app build when it exists (../../excalidraw-app/build).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const TOKEN = "test-token-123";
const PORT = 3900 + Math.floor(Math.random() * 90);
const AI_PORT = PORT + 100;
const base = `http://127.0.0.1:${PORT}`;
const auth = { authorization: `Bearer ${TOKEN}` };

let server;
let aiServer;
let workdir;
let aiRequests = [];

const api = async (path, { method = "GET", body, headers = {}, raw = false } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...auth, ...(body !== undefined && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const type = res.headers.get("content-type") ?? "";
  const data = raw ? buf : type.includes("json") && buf.length ? JSON.parse(buf.toString()) : buf.toString();
  return { status: res.status, headers: res.headers, data };
};

const mcp = async (method, params, id = 1) => {
  const res = await api("/mcp", { method: "POST", body: { jsonrpc: "2.0", id, method, params } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
};

const GRAPH = {
  direction: "LR",
  nodes: [
    { id: "user", label: "User", shape: "circle" },
    { id: "web", label: "Web app", group: "front" },
    { id: "api", label: "API", group: "back" },
    { id: "db", label: "Postgres", shape: "database", group: "back" },
  ],
  edges: [
    { from: "user", to: "web", label: "HTTPS" },
    { from: "web", to: "api" },
    { from: "api", to: "db", label: "SQL", style: "dashed" },
  ],
  groups: [
    { id: "front", label: "Frontend" },
    { id: "back", label: "Backend" },
  ],
};

before(async () => {
  workdir = mkdtempSync(join(tmpdir(), "excalidraw-engine-test-"));
  // a fake OpenAI-compatible server for the AI bridge
  aiServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      aiRequests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const parts = ["```mer", "maid\nflowchart TD\n", '  a["Start"] --> b["End"]\n', "```"];
      for (const p of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => aiServer.listen(AI_PORT, "127.0.0.1", r));

  const webRoot = resolve(repo, "excalidraw-app/build");
  server = spawn(process.execPath, [resolve(here, "../dist/main.mjs")], {
    env: {
      ...process.env,
      EXCALIDRAW_API_TOKEN: TOKEN,
      EXCALIDRAW_API_PORT: String(PORT),
      EXCALIDRAW_API_HOST: "127.0.0.1",
      EXCALIDRAW_API_DATA: join(workdir, "scenes"),
      EXCALIDRAW_SHARED_DATA: join(workdir, "shared"),
      EXCALIDRAW_WEB_ROOT: existsSync(webRoot) ? webRoot : join(workdir, "no-web-root"),
      EXCALIDRAW_PUBLIC_URL: "https://draw.example",
      EXCALIDRAW_AI_BASE_URL: `http://127.0.0.1:${AI_PORT}/v1`,
      EXCALIDRAW_AI_MODEL: "test-model",
      EXCALIDRAW_AI_API_KEY: "ai-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 100; i++) {
    if (log.includes("listening")) return;
    if (server.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`engine did not start:\n${log}`);
});

after(() => {
  server?.kill("SIGTERM");
  aiServer?.close();
  rmSync(workdir, { recursive: true, force: true });
});

describe("basics", () => {
  test("health is public and reports features", async () => {
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.authConfigured, true);
    assert.equal(body.features.ai.enabled, true);
  });

  test("private routes need the token", async () => {
    for (const path of ["/api/scenes", "/mcp", "/api/diagrams"]) {
      const res = await fetch(base + path, { method: path === "/api/scenes" ? "GET" : "POST", headers: { authorization: "Bearer wrong" } });
      assert.equal(res.status, 401, path);
    }
  });

  test("openapi document", async () => {
    const res = await fetch(`${base}/api/openapi.json`);
    const doc = await res.json();
    assert.equal(doc.openapi, "3.1.0");
    assert.ok(doc.paths["/api/diagrams"]);
  });
});

describe("scenes API (v1 compatible)", () => {
  test("put, get with ETag, conditional writes, list, delete", async () => {
    const scene = { type: "excalidraw", version: 2, elements: [], appState: {}, files: {} };
    let res = await api("/api/scenes/plain", { method: "PUT", body: scene });
    assert.equal(res.status, 201);
    const etag = res.headers.get("etag");
    assert.match(etag, /^"[A-Za-z0-9_-]{27}"$/);

    res = await api("/api/scenes/plain.excalidraw");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("etag"), etag);
    res = await api("/api/scenes/plain", { headers: { "if-none-match": etag } });
    assert.equal(res.status, 304);

    res = await api("/api/scenes/plain", { method: "PUT", body: scene, headers: { "if-match": '"stale"' } });
    assert.equal(res.status, 412);
    res = await api("/api/scenes/plain", { method: "PUT", body: { ...scene, appState: { a: 1 } }, headers: { "if-match": etag } });
    assert.equal(res.status, 200);

    res = await api("/api/scenes/plain", { method: "PUT", body: { type: "other" } });
    assert.equal(res.status, 400);
    res = await api("/api/scenes/..%2Fescape", { method: "PUT", body: scene });
    assert.equal(res.status, 400);

    res = await api("/api/scenes");
    assert.ok(res.data.some((s) => s.name === "plain"));

    res = await api("/api/scenes/plain", { method: "DELETE" });
    assert.equal(res.status, 204);
    res = await api("/api/scenes/plain");
    assert.equal(res.status, 404);
    res = await api("/api/scenes/plain/history");
    assert.ok(res.data.revisions.length >= 2, "delete keeps history");
  });
});

describe("diagrams", () => {
  test("graph spec -> saved scene with bound arrows", async () => {
    const res = await api("/api/diagrams", { method: "POST", body: { name: "arch", graph: GRAPH, style: "clean" } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.saved, true);
    assert.equal(res.data.openUrl, "https://draw.example/?serverScene=arch");
    assert.equal(res.data.scene, undefined, "scene omitted unless ?scene=1");
    assert.equal(res.data.validation.issues.filter((i) => i.severity === "error").length, 0, JSON.stringify(res.data.validation));

    const scene = (await api("/api/scenes/arch")).data;
    const arrows = scene.elements.filter((e) => e.type === "arrow");
    assert.equal(arrows.length, 3);
    for (const a of arrows) {
      assert.ok(a.startBinding?.elementId && a.endBinding?.elementId, "arrow bound at both ends");
    }
    const texts = scene.elements.filter((e) => e.type === "text").map((e) => e.text);
    for (const label of ["User", "Web app", "API", "Postgres", "HTTPS", "SQL", "Frontend", "Backend"]) {
      assert.ok(texts.some((t) => t.includes(label)), `label ${label}`);
    }
    assert.ok(scene.elements.every((e) => e.fontFamily === undefined || e.fontFamily === 6), "clean style uses Nunito");
  });

  test("name conflicts are refused unless overwrite", async () => {
    let res = await api("/api/diagrams", { method: "POST", body: { name: "arch", mermaid: "flowchart LR\n a --> b" } });
    assert.equal(res.status, 409);
    res = await api("/api/diagrams", { method: "POST", body: { mermaid: "flowchart LR\n a --> b" } });
    assert.equal(res.status, 200);
    assert.equal(res.data.saved, false);
    assert.ok(res.data.scene.elements.length >= 3);
  });

  test("mermaid sequence and class diagrams compile", async () => {
    for (const mermaid of [
      "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi",
      "classDiagram\n  Animal <|-- Dog\n  class Dog { +bark() }",
    ]) {
      const res = await api("/api/diagrams", { method: "POST", body: { mermaid } });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.ok(res.data.scene.elements.length > 2);
    }
  });

  test("bad input is a 400 with a reason", async () => {
    let res = await api("/api/diagrams", { method: "POST", body: { graph: { nodes: [{ id: "a" }], edges: [{ from: "a", to: "missing" }] } } });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /missing/);
    res = await api("/api/diagrams", { method: "POST", body: { mermaid: "flowchart LR\n a --> b", graph: GRAPH } });
    assert.equal(res.status, 400);
  });

  test("outline, summary, source, validate", async () => {
    let res = await api("/api/scenes/arch/outline");
    assert.equal(res.status, 200);
    assert.match(res.data, /node user .*"User"/);
    assert.match(res.data, /edge .* api -> db "SQL" dashed/);
    res = await api("/api/scenes/arch/summary");
    assert.equal(res.data.summary.nodes.length >= 4, true);
    res = await api("/api/scenes/arch/source");
    assert.deepEqual(res.data.source.graph, GRAPH);
    res = await api("/api/scenes/arch/validate");
    assert.equal(typeof res.data.ok, "boolean");
  });
});

describe("render", () => {
  test("png and svg of a saved scene", async () => {
    let res = await api("/api/scenes/arch/render.png?scale=1", { raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.data.subarray(1, 4).toString(), "PNG");
    assert.ok(Number(res.headers.get("x-image-width")) > 300);

    res = await api("/api/scenes/arch/render.svg");
    assert.equal(res.status, 200);
    assert.match(res.data, /^<svg/);
    assert.match(res.data, /@font-face/, "fonts embedded");
    res = await api("/api/scenes/arch/render.svg?embedFonts=false");
    assert.doesNotMatch(res.data, /base64/);
  });

  test("stateless render from mermaid, dark, transparent", async () => {
    const res = await api("/api/render?format=webp&dark=true&background=false", { method: "POST", body: { mermaid: "flowchart TD\n a[Hi] --> b[There]" }, raw: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/webp");
    assert.equal(res.data.subarray(8, 12).toString(), "WEBP");
  });

  test("render size is capped", async () => {
    const res = await api("/api/scenes/arch/render.png?scale=8&maxSize=200", { raw: true });
    assert.equal(res.status, 200);
    assert.ok(Number(res.headers.get("x-image-width")) <= 200 * 8 + 1);
  });
});

describe("edit, history, regenerate", () => {
  test("edit operations by node id", async () => {
    const res = await api("/api/scenes/arch/edit", {
      method: "POST",
      body: {
        operations: [
          { op: "update", id: "api", label: "API gateway", color: "green" },
          { op: "add", elements: [{ type: "rectangle", id: "cache", x: 900, y: 400, width: 160, height: 70, label: { text: "Redis" } }] },
          { op: "connect", from: "api", to: "cache", label: "cache", style: "dotted" },
          { op: "move", id: "user", dx: -40, dy: 0 },
        ],
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.results.length, 4, JSON.stringify(res.data.results));
    const outline = (await api("/api/scenes/arch/outline")).data;
    assert.match(outline, /"API gateway"/);
    assert.match(outline, /api -> cache "cache" dotted/);
  });

  test("regenerate refuses after hand edits unless forced", async () => {
    let res = await api("/api/scenes/arch/regenerate", { method: "POST", body: { style: "technical" } });
    assert.equal(res.status, 409);
    res = await api("/api/scenes/arch/regenerate", { method: "POST", body: { style: "technical", force: true } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  });

  test("history and restore", async () => {
    const { data } = await api("/api/scenes/arch/history");
    assert.ok(data.revisions.length >= 2);
    const revision = data.revisions.at(-1).revision;
    const old = await api(`/api/scenes/arch/history/${revision}`);
    assert.equal(old.status, 200);
    const res = await api("/api/scenes/arch/restore", { method: "POST", body: { revision } });
    assert.equal(res.status, 200);
    const now = await api("/api/scenes/arch");
    assert.deepEqual(now.data, old.data);
  });

  test("search finds text inside scenes", async () => {
    const res = await api("/api/scenes?q=postgres");
    assert.ok(res.data.some((s) => s.name === "arch" && s.matches.length));
  });
});

describe("MCP", () => {
  test("initialize, tools/list, notifications", async () => {
    const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.ok(init.result.instructions.length > 20);
    const list = await mcp("tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    for (const n of ["create_diagram", "edit_diagram", "render_diagram", "get_diagram", "list_diagrams", "validate_diagram"]) {
      assert.ok(names.includes(n), n);
    }
    const res = await api("/mcp", { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    assert.equal(res.status, 202);
    const get = await fetch(`${base}/mcp`, { headers: auth });
    assert.equal(get.status, 405);
  });

  test("create_diagram returns a preview image the agent can see", async () => {
    const res = await mcp("tools/call", {
      name: "create_diagram",
      arguments: { name: "mcp-flow", mermaid: "flowchart LR\n  a[Ingest] --> b{Valid?}\n  b -->|yes| c[(Store)]\n  b -->|no| d[Reject]" },
    });
    assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
    const image = res.result.content.find((c) => c.type === "image");
    assert.ok(image, "has image content");
    assert.equal(image.mimeType, "image/png");
    assert.ok(Buffer.from(image.data, "base64").length > 1000);
    const text = res.result.content.find((c) => c.type === "text").text;
    assert.match(text, /mcp-flow/);
  });

  test("edit, get outline, render svg, list, validate, history, delete", async () => {
    let res = await mcp("tools/call", { name: "get_diagram", arguments: { name: "mcp-flow" } });
    const outline = res.result.content[1].text;
    assert.match(outline, /node a .*"Ingest"/);
    res = await mcp("tools/call", { name: "edit_diagram", arguments: { name: "mcp-flow", operations: [{ op: "update", id: "d", label: "Dead letter queue" }] } });
    assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
    res = await mcp("tools/call", { name: "render_diagram", arguments: { name: "mcp-flow", format: "svg" } });
    assert.match(res.result.content[0].text, /<svg/);
    res = await mcp("tools/call", { name: "list_diagrams", arguments: { query: "dead letter" } });
    assert.match(res.result.content[0].text, /mcp-flow/);
    res = await mcp("tools/call", { name: "validate_diagram", arguments: { name: "mcp-flow" } });
    assert.ok(res.result.content[0].text.length > 0);
    res = await mcp("tools/call", { name: "diagram_history", arguments: { name: "mcp-flow" } });
    assert.match(res.result.content[0].text, /revision/);
    res = await mcp("tools/call", { name: "delete_diagram", arguments: { name: "mcp-flow" } });
    assert.match(res.result.content[0].text, /deleted/);
  });

  test("tool errors are readable results, unknown tools are protocol errors", async () => {
    let res = await mcp("tools/call", { name: "get_diagram", arguments: { name: "nope" } });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /404/);
    res = await mcp("tools/call", { name: "nope", arguments: {} });
    assert.equal(res.error.code, -32602);
  });
});

describe("collaboration storage (public, ciphertext only)", () => {
  test("share links round-trip without a token", async () => {
    const payload = Buffer.from("encrypted-bytes-".repeat(100));
    let res = await fetch(`${base}/api/v2/post/`, { method: "POST", body: payload });
    assert.equal(res.status, 200);
    const { id } = await res.json();
    assert.match(id, /^[A-Za-z0-9_-]{20,}$/);
    res = await fetch(`${base}/api/v2/${id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), payload);
    res = await fetch(`${base}/api/v2/AAAAAAAAAAAAAAAAAAAAAA`);
    assert.equal(res.status, 404);
  });

  test("room snapshots use optimistic concurrency", async () => {
    const room = "0123456789abcdef0123";
    const doc = { sceneVersion: 1, iv: "aXY=", ciphertext: "Y2lwaGVy" };
    let res = await fetch(`${base}/api/rooms/${room}`, { method: "PUT", headers: { "content-type": "application/json", "if-none-match": "*" }, body: JSON.stringify(doc) });
    assert.equal(res.status, 201);
    const etag = res.headers.get("etag");
    res = await fetch(`${base}/api/rooms/${room}`, { method: "PUT", headers: { "content-type": "application/json", "if-none-match": "*" }, body: JSON.stringify(doc) });
    assert.equal(res.status, 412);
    res = await fetch(`${base}/api/rooms/${room}`, { method: "PUT", headers: { "content-type": "application/json", "if-match": etag }, body: JSON.stringify({ ...doc, sceneVersion: 2 }) });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/api/rooms/${room}`);
    assert.equal((await res.json()).sceneVersion, 2);
    res = await fetch(`${base}/api/rooms/${room}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ nope: 1 }) });
    assert.equal(res.status, 400);
  });

  test("files", async () => {
    const path = `/api/files/rooms/0123456789abcdef0123/file0123456789`;
    let res = await fetch(base + path, { method: "PUT", body: Buffer.from("img") });
    assert.ok([200, 201].includes(res.status));
    res = await fetch(base + path);
    assert.equal(await res.text(), "img");
    assert.match(res.headers.get("cache-control"), /immutable/);
    res = await fetch(`${base}/api/files/other/x/y`, { method: "PUT", body: "x" });
    assert.equal(res.status, 404);
  });
});

describe("live collaboration relay", () => {
  test("two clients in a room exchange broadcasts", async (t) => {
    let io;
    try {
      io = createRequire(resolve(repo, "excalidraw-app/package.json"))("socket.io-client");
    } catch {
      t.skip("socket.io-client not installed");
      return;
    }
    const connect = () =>
      new Promise((resolveSocket, reject) => {
        const s = io(base, { transports: ["websocket"], forceNew: true });
        s.once("init-room", () => resolveSocket(s));
        s.once("connect_error", reject);
      });
    const a = await connect();
    const b = await connect();
    const room = "abcdef0123456789abcd";
    const first = new Promise((r) => a.once("first-in-room", r));
    a.emit("join-room", room);
    await first;
    const joined = new Promise((r) => a.once("new-user", r));
    b.emit("join-room", room);
    await joined;
    const got = new Promise((r) => b.once("client-broadcast", (data, iv) => r({ data: Buffer.from(data).toString(), iv })));
    a.emit("server-broadcast", room, Buffer.from("cipher"), [1, 2, 3]);
    assert.deepEqual(await got, { data: "cipher", iv: [1, 2, 3] });
    // a client outside the room cannot broadcast into it
    const c = await connect();
    let leaked = false;
    b.once("client-broadcast", () => (leaked = true));
    c.emit("server-broadcast", room, Buffer.from("x"), [0]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(leaked, false);
    for (const s of [a, b, c]) s.close();
  });
});

describe("AI bridge", () => {
  test("streams mermaid from an OpenAI-compatible server, without code fences", async () => {
    const res = await fetch(`${base}/api/ai/v1/ai/text-to-diagram/chat-streaming`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "start to end" }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const text = await res.text();
    const events = text.split("\n\n").filter(Boolean).map((l) => l.replace(/^data: /, ""));
    assert.equal(events.at(-1), "[DONE]");
    const parsed = events.slice(0, -1).map((e) => JSON.parse(e));
    const content = parsed.filter((e) => e.type === "content").map((e) => e.delta).join("");
    assert.equal(content.trim(), 'flowchart TD\n  a["Start"] --> b["End"]');
    assert.equal(parsed.at(-1).type, "done");
    const sent = aiRequests.at(-1);
    assert.equal(sent.auth, "Bearer ai-key");
    assert.equal(sent.body.model, "test-model");
    assert.equal(sent.body.messages[0].role, "system");
  });

  test("AI needs the API token", async () => {
    const res = await fetch(`${base}/api/ai/v1/ai/text-to-diagram/chat-streaming`, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
  });
});
