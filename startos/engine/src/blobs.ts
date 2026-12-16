// Self-hosted replacement for the cloud storage excalidraw.com uses for
// collaboration and share links (Firebase + json.excalidraw.com).
//
// Everything stored here is encrypted in the browser with a key that never
// leaves the URL fragment, so the server holds only ciphertext, the same
// model as excalidraw.com. These routes are therefore unauthenticated (every
// collaborator's browser needs them), and bounded instead: per-object size
// caps, a total quota, a per-client write rate, and expiry of idle rooms.
//
//   GET/PUT  /api/rooms/<roomId>                 room snapshot (JSON), ETag/If-Match
//   GET/PUT  /api/files/<rooms|shareLinks>/<scope>/<fileId>   image files (bytes)
//   POST     /api/v2/post/                       new share link -> { id }
//   GET      /api/v2/<id>                        share link payload (bytes)
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readBody, send } from "./http";
import { httpError } from "./scene";

import type { IncomingMessage, ServerResponse } from "node:http";

const ROOM_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FILE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const SHARE_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type BlobLimits = {
  maxObjectBytes: number;
  quotaBytes: number;
  roomTtlDays: number;
  writesPerMinute: number;
};

const etag = (data: Buffer) => `"${createHash("sha256").update(data).digest("base64url").slice(0, 27)}"`;

export class BlobStore {
  private used = 0;
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    readonly dir: string,
    readonly limits: BlobLimits,
  ) {}

  async init() {
    for (const sub of ["rooms", "files", "share"]) await mkdir(join(this.dir, sub), { recursive: true });
    this.used = await this.measure(this.dir);
    await this.sweep();
    // hourly: expire idle rooms and their files, recount usage
    setInterval(() => this.sweep().catch((err) => console.error("blob sweep failed:", err)), 3_600_000).unref();
  }

  private async measure(dir: string): Promise<number> {
    let total = 0;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) total += await this.measure(path);
      else total += (await stat(path).catch(() => null))?.size ?? 0;
    }
    return total;
  }

  /** remove rooms (and their files) nobody has written to within the TTL */
  async sweep() {
    const cutoff = Date.now() - this.limits.roomTtlDays * 86_400_000;
    for (const entry of await readdir(join(this.dir, "rooms")).catch(() => [] as string[])) {
      const path = join(this.dir, "rooms", entry);
      const info = await stat(path).catch(() => null);
      if (info && info.mtimeMs < cutoff) {
        await rm(path, { force: true });
        await rm(join(this.dir, "files", "rooms", entry.replace(/\.json$/, "")), { recursive: true, force: true });
      }
    }
    this.used = await this.measure(this.dir);
  }

  stats() {
    return { usedBytes: this.used, quotaBytes: this.limits.quotaBytes };
  }

  private rateLimit(req: IncomingMessage) {
    const client = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "unknown");
    const now = Date.now();
    const rate = this.limits.writesPerMinute;
    const bucket = this.buckets.get(client) ?? { tokens: rate, at: now };
    bucket.tokens = Math.min(rate, bucket.tokens + ((now - bucket.at) / 60_000) * rate);
    bucket.at = now;
    if (bucket.tokens < 1) throw httpError(429, "too many writes, slow down");
    bucket.tokens -= 1;
    this.buckets.set(client, bucket);
    if (this.buckets.size > 10_000) this.buckets.clear();
  }

  private async put(path: string, data: Buffer, previousSize: number) {
    if (this.used - previousSize + data.length > this.limits.quotaBytes) {
      throw httpError(507, "the server's collaboration storage quota is full");
    }
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, data);
    await rename(tmp, path);
    this.used += data.length - previousSize;
  }

  private async readBounded(req: IncomingMessage) {
    this.rateLimit(req);
    return readBody(req, this.limits.maxObjectBytes);
  }

  /** returns true when the request was one of the blob routes */
  async handle(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
    const method = req.method ?? "GET";
    const read = method === "GET" || method === "HEAD";

    // /api/rooms/<roomId>
    if (parts[1] === "rooms" && parts.length === 3) {
      const room = parts[2];
      if (!ROOM_RE.test(room)) throw httpError(400, "invalid room id");
      const path = join(this.dir, "rooms", `${room}.json`);
      const current = await readFile(path).catch(() => null);
      if (read) {
        if (!current) throw httpError(404, "no such room");
        send(req, res, 200, current, { etag: etag(current) });
        return true;
      }
      if (method !== "PUT") throw httpError(405, "method not allowed");
      const body = await this.readBounded(req);
      let parsed: any;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw httpError(400, "room snapshot must be JSON");
      }
      if (typeof parsed?.sceneVersion !== "number" || typeof parsed?.iv !== "string" || typeof parsed?.ciphertext !== "string") {
        throw httpError(400, "room snapshot needs sceneVersion, iv and ciphertext");
      }
      // optimistic concurrency, the role Firestore transactions play upstream
      const ifMatch = req.headers["if-match"];
      const ifNoneMatch = req.headers["if-none-match"];
      if (ifNoneMatch === "*" && current) throw httpError(412, "room already exists");
      if (ifMatch && (!current || etag(current) !== ifMatch)) throw httpError(412, "room changed since it was read");
      await this.put(path, body, current?.length ?? 0);
      send(req, res, current ? 200 : 201, { ok: true }, { etag: etag(body) });
      return true;
    }

    // /api/files/<rooms|shareLinks>/<scope>/<fileId>
    if (parts[1] === "files" && parts.length === 5) {
      const [, , kind, scope, file] = parts;
      if (kind !== "rooms" && kind !== "shareLinks") throw httpError(404, "not found");
      if (!ROOM_RE.test(scope) || !FILE_RE.test(file)) throw httpError(400, "invalid file path");
      const path = join(this.dir, "files", kind, scope, file);
      if (read) {
        const data = await readFile(path).catch(() => null);
        if (!data) throw httpError(404, "no such file");
        // file ids are content hashes: safe to cache for a long time
        send(req, res, 200, data, { "content-type": "application/octet-stream", "cache-control": "private, max-age=31536000, immutable" });
        return true;
      }
      if (method !== "PUT") throw httpError(405, "method not allowed");
      const body = await this.readBounded(req);
      const previous = (await stat(path).catch(() => null))?.size ?? 0;
      await this.put(path, body, previous);
      send(req, res, 200, { ok: true });
      return true;
    }

    // /api/v2/post/  and  /api/v2/<id>
    if (parts[1] === "v2") {
      if (parts[2] === "post" && parts.length === 3) {
        if (method !== "POST") throw httpError(405, "method not allowed");
        let body: Buffer;
        try {
          body = await this.readBounded(req);
        } catch (error: any) {
          if (error?.status === 413) {
            // the app shows its "too big" message for this error class
            send(req, res, 413, { error_class: "RequestTooLargeError" });
            return true;
          }
          throw error;
        }
        if (!body.length) throw httpError(400, "empty share payload");
        const id = randomBytes(16).toString("base64url");
        await this.put(join(this.dir, "share", id), body, 0);
        send(req, res, 200, { id });
        return true;
      }
      if (parts.length === 3 && read) {
        const id = parts[2];
        if (!SHARE_RE.test(id)) throw httpError(400, "invalid share id");
        const data = await readFile(join(this.dir, "share", id)).catch(() => null);
        if (!data) throw httpError(404, "no such share link");
        send(req, res, 200, data, { "content-type": "application/octet-stream", "cache-control": "private, max-age=31536000, immutable" });
        return true;
      }
    }
    return false;
  }
}
