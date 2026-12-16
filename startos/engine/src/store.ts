// Scene storage on the service's data volume.
//
//   <dir>/<name>.excalidraw            the scene, as the app saves it
//   <dir>/.history/<name>/<stamp>.excalidraw   previous revisions (capped)
//   <dir>/.meta/<name>.json            how a generated scene was made (its
//                                      Mermaid / graph source), for re-layout
//
// Writes are atomic (temp file + rename). Every read returns an ETag (content
// hash) and writes can pass If-Match, so an agent and a person editing the
// same scene cannot silently overwrite each other.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { asSceneDocument, httpError } from "./scene";
import { sceneText } from "./summary";

import type { SceneDocument } from "./scene";

export const EXT = ".excalidraw";
// no path separators, no leading dot: a scene name is a plain filename stem
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,127}$/;
const HISTORY_LIMIT = 25;

export const checkName = (raw: string) => {
  let name = String(raw ?? "").trim();
  if (name.toLowerCase().endsWith(EXT)) name = name.slice(0, -EXT.length);
  if (!NAME_RE.test(name) || name.includes("..")) {
    throw httpError(400, "invalid scene name: use letters, digits, spaces and . _ ( ) - (max 128, not starting with a dot)");
  }
  return name;
};

export const etagOf = (data: Buffer | string) =>
  `"${createHash("sha256").update(data).digest("base64url").slice(0, 27)}"`;

export type SceneInfo = { name: string; size: number; modified: string };

export type SceneMeta = {
  source?: Record<string, unknown>;
  generatedEtag?: string;
  created?: string;
  updated?: string;
};

export class SceneStore {
  private textCache = new Map<string, { key: string; text: string; elements: number }>();

  constructor(readonly dir: string) {}

  async init() {
    await mkdir(this.dir, { recursive: true });
    await mkdir(join(this.dir, ".history"), { recursive: true });
    await mkdir(join(this.dir, ".meta"), { recursive: true });
  }

  private path(name: string) {
    return join(this.dir, name + EXT);
  }

  async list(): Promise<SceneInfo[]> {
    const entries = await readdir(this.dir).catch(() => [] as string[]);
    const scenes: SceneInfo[] = [];
    await Promise.all(
      entries
        .filter((entry) => entry.endsWith(EXT) && !entry.startsWith("."))
        .map(async (entry) => {
          const info = await stat(join(this.dir, entry)).catch(() => null);
          if (!info?.isFile()) return;
          scenes.push({ name: entry.slice(0, -EXT.length), size: info.size, modified: info.mtime.toISOString() });
        }),
    );
    scenes.sort((a, b) => a.name.localeCompare(b.name));
    return scenes;
  }

  async readRaw(name: string): Promise<{ data: Buffer; etag: string; modified: string } | null> {
    const path = this.path(name);
    const [data, info] = await Promise.all([readFile(path).catch(() => null), stat(path).catch(() => null)]);
    if (data === null || !info) return null;
    return { data, etag: etagOf(data), modified: info.mtime.toISOString() };
  }

  async read(name: string): Promise<{ doc: SceneDocument; etag: string; modified: string } | null> {
    const raw = await this.readRaw(name);
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.data.toString("utf8"));
    } catch {
      throw httpError(500, `stored scene "${name}" is not valid JSON`);
    }
    return { doc: asSceneDocument(parsed), etag: raw.etag, modified: raw.modified };
  }

  /** write a scene; returns whether it was created and its new ETag */
  async write(name: string, body: Buffer | string, ifMatch?: string | null) {
    const path = this.path(name);
    const current = await readFile(path).catch(() => null);
    if (ifMatch) {
      const currentTag = current ? etagOf(current) : null;
      const wanted = ifMatch.split(",").map((t) => t.trim().replace(/^W\//, ""));
      if (!(ifMatch.trim() === "*" ? current !== null : currentTag !== null && wanted.includes(currentTag))) {
        throw httpError(412, `scene "${name}" changed since it was read (ETag mismatch); read it again and retry`);
      }
    }
    if (current) await this.snapshot(name, current);
    const tmp = join(this.dir, `.${name}${EXT}.tmp-${process.pid}-${Date.now()}`);
    await writeFile(tmp, body);
    await rename(tmp, path);
    this.textCache.delete(name);
    return { created: current === null, etag: etagOf(body), size: Buffer.byteLength(body) };
  }

  async writeDoc(name: string, doc: SceneDocument, ifMatch?: string | null) {
    return this.write(name, JSON.stringify(doc), ifMatch);
  }

  async remove(name: string) {
    const current = await readFile(this.path(name)).catch(() => null);
    if (current === null) return false;
    // keep the last state in history so a delete can be undone
    await this.snapshot(name, current);
    await unlink(this.path(name));
    await rm(join(this.dir, ".meta", `${name}.json`), { force: true });
    this.textCache.delete(name);
    return true;
  }

  private async snapshot(name: string, data: Buffer) {
    const dir = join(this.dir, ".history", name);
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeFile(join(dir, `${stamp}${EXT}`), data);
    const revisions = (await readdir(dir)).filter((f) => f.endsWith(EXT)).sort();
    for (const old of revisions.slice(0, Math.max(0, revisions.length - HISTORY_LIMIT))) {
      await unlink(join(dir, old)).catch(() => {});
    }
  }

  async history(name: string) {
    const dir = join(this.dir, ".history", name);
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(EXT)).sort().reverse();
    return Promise.all(
      files.map(async (file) => {
        const info = await stat(join(dir, file)).catch(() => null);
        return { revision: file.slice(0, -EXT.length), size: info?.size ?? 0, saved: info?.mtime.toISOString() ?? null };
      }),
    );
  }

  async readRevision(name: string, revision: string) {
    if (!/^[0-9TZ-]{10,40}$/.test(revision)) throw httpError(400, "invalid revision id");
    const data = await readFile(join(this.dir, ".history", name, revision + EXT)).catch(() => null);
    if (data === null) throw httpError(404, `no revision "${revision}" of "${name}"`);
    return data;
  }

  async readMeta(name: string): Promise<SceneMeta | null> {
    const data = await readFile(join(this.dir, ".meta", `${name}.json`), "utf8").catch(() => null);
    if (data === null) return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }

  async writeMeta(name: string, meta: SceneMeta) {
    const path = join(this.dir, ".meta", `${name}.json`);
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(meta));
    await rename(tmp, path);
  }

  /** case-insensitive search over scene names and the text drawn in them */
  async search(query: string, limit = 50) {
    const needle = query.trim().toLowerCase();
    const scenes = await this.list();
    const hits: Array<SceneInfo & { elements: number; matches: string[] }> = [];
    for (const info of scenes) {
      const key = `${info.size}:${info.modified}`;
      let cached = this.textCache.get(info.name);
      if (!cached || cached.key !== key) {
        try {
          const read = await this.read(info.name);
          cached = { key, text: read ? sceneText(read.doc) : "", elements: read?.doc.elements.filter((e) => !e.isDeleted).length ?? 0 };
        } catch {
          cached = { key, text: "", elements: 0 };
        }
        this.textCache.set(info.name, cached);
      }
      const matches = needle
        ? cached.text.split("\n").filter((line) => line.toLowerCase().includes(needle)).slice(0, 5)
        : [];
      if (!needle || info.name.toLowerCase().includes(needle) || matches.length) {
        hits.push({ ...info, elements: cached.elements, matches });
      }
      if (hits.length >= limit) break;
    }
    return hits;
  }
}
