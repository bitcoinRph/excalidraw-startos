// Diagram operations shared by the REST API and the MCP endpoint.
import { compileDiagram } from "./compile";
import { editScene } from "./edit";
import { renderScene } from "./render";
import { asSceneDocument, httpError } from "./scene";
import { checkName, etagOf } from "./store";
import { outlineScene, summarizeScene } from "./summary";
import { validateScene } from "./validate";

import type { CompileInput, DiagramStyle } from "./compile";
import type { EditOperation } from "./edit";
import type { RenderOptions } from "./render";
import type { SceneDocument } from "./scene";
import type { SceneStore } from "./store";

export type CreateInput = CompileInput & {
  name?: string;
  /** replace an existing scene of that name (default false) */
  overwrite?: boolean;
  ifMatch?: string | null;
};

const issueCounts = (doc: SceneDocument) => {
  const { counts, issues } = validateScene(doc);
  return { counts, issues: issues.filter((i) => i.severity !== "info").slice(0, 20) };
};

export class DiagramService {
  constructor(readonly store: SceneStore) {}

  private async load(rawName: string) {
    const name = checkName(rawName);
    const read = await this.store.read(name);
    if (!read) throw httpError(404, `no scene named "${name}"`);
    return { name, ...read };
  }

  /** compile, and save when a name is given */
  async create(input: CreateInput) {
    const { scene, mermaid } = await compileDiagram(input);
    const source: Record<string, unknown> = {};
    for (const key of ["mermaid", "graph", "elements", "style", "elbow", "palette", "fontSize"] as const) {
      if (input[key] !== undefined) source[key] = input[key];
    }
    if (input.name === undefined) {
      return { saved: false, scene, mermaid, validation: issueCounts(scene) };
    }
    const name = checkName(input.name);
    const existing = await this.store.readRaw(name);
    if (existing && !input.overwrite && !input.ifMatch) {
      throw httpError(409, `a scene named "${name}" already exists: pass overwrite: true to replace it, or edit it`);
    }
    const written = await this.store.writeDoc(name, scene, input.ifMatch);
    const now = new Date().toISOString();
    const previous = existing ? await this.store.readMeta(name) : null;
    await this.store.writeMeta(name, {
      source,
      generatedEtag: written.etag,
      created: previous?.created ?? now,
      updated: now,
    });
    return {
      saved: true,
      name,
      created: written.created,
      etag: written.etag,
      scene,
      mermaid,
      validation: issueCounts(scene),
    };
  }

  /**
   * Re-generate a scene from new source (Mermaid / graph). Refuses when the
   * scene was changed by hand since it was generated, unless forced, since
   * re-layout would discard those changes (they stay in history either way).
   */
  async regenerate(rawName: string, input: CompileInput & { force?: boolean }) {
    const { name, etag } = await this.load(rawName);
    const meta = await this.store.readMeta(name);
    if (!input.force && meta?.generatedEtag && meta.generatedEtag !== etag) {
      throw httpError(409, `"${name}" was edited since it was generated; regenerating would discard those edits. Use edit operations instead, or pass force: true (the current version stays in history)`);
    }
    const merged: CompileInput = { ...((meta?.source ?? {}) as CompileInput) };
    for (const key of ["mermaid", "graph", "elements"] as const) {
      if (input[key] !== undefined) {
        delete merged.mermaid;
        delete merged.graph;
        delete merged.elements;
        break;
      }
    }
    Object.assign(merged, Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && k !== "force")));
    return this.create({ ...merged, name, ifMatch: etag });
  }

  async get(rawName: string, format: "outline" | "summary" | "scene" = "outline") {
    const { name, doc, etag, modified } = await this.load(rawName);
    const meta = await this.store.readMeta(name);
    const base = { name, etag, modified, generatedFrom: meta?.source ? Object.keys(meta.source).find((k) => ["mermaid", "graph", "elements"].includes(k)) : undefined };
    if (format === "scene") return { ...base, scene: doc };
    if (format === "summary") return { ...base, summary: summarizeScene(doc) };
    return { ...base, outline: outlineScene(doc) };
  }

  async source(rawName: string) {
    const { name } = await this.load(rawName);
    return { name, source: (await this.store.readMeta(name))?.source ?? null };
  }

  async edit(rawName: string, operations: EditOperation[], options: { style?: DiagramStyle; ifMatch?: string | null } = {}) {
    const { name, doc, etag } = await this.load(rawName);
    if (options.ifMatch && options.ifMatch !== etag) {
      throw httpError(412, `scene "${name}" changed since it was read (ETag mismatch); read it again and retry`);
    }
    const style = options.style ?? (((await this.store.readMeta(name))?.source?.style as DiagramStyle) || "sketch");
    const { scene, results } = await editScene(doc, operations, style);
    const written = await this.store.writeDoc(name, scene, etag);
    return { name, etag: written.etag, results, scene, validation: issueCounts(scene) };
  }

  async render(rawName: string, options: RenderOptions) {
    const { doc, etag } = await this.load(rawName);
    return { ...(await renderScene(doc, options)), etag };
  }

  renderDocument(doc: unknown, options: RenderOptions) {
    return renderScene(asSceneDocument(doc), options);
  }

  async validate(rawName: string) {
    const { name, doc } = await this.load(rawName);
    return { name, ...validateScene(doc) };
  }

  async restore(rawName: string, revision: string) {
    const name = checkName(rawName);
    const data = await this.store.readRevision(name, revision);
    asSceneDocument(JSON.parse(data.toString("utf8")));
    const written = await this.store.write(name, data);
    return { name, restored: revision, etag: written.etag };
  }

  etag(doc: SceneDocument) {
    return etagOf(JSON.stringify(doc));
  }
}
