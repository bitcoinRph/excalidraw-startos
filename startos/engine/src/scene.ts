// The .excalidraw document shape the app reads and writes, plus helpers.

export type SceneDocument = {
  type: "excalidraw";
  version: number;
  source?: string;
  elements: any[];
  appState?: Record<string, any>;
  files?: Record<string, any>;
};

export const SOURCE = "excalidraw-startos";

export const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

export const newSceneDocument = (
  elements: any[],
  files: Record<string, any> = {},
  appState: Record<string, any> = {},
): SceneDocument => ({
  type: "excalidraw",
  version: 2,
  source: SOURCE,
  elements,
  appState: { viewBackgroundColor: "#ffffff", gridSize: 20, ...appState },
  files,
});

/** accept a parsed .excalidraw document, rejecting anything else */
export const asSceneDocument = (value: unknown): SceneDocument => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw httpError(400, "a scene must be a JSON object");
  }
  const doc = value as Record<string, any>;
  if ("type" in doc && doc.type !== "excalidraw") {
    throw httpError(400, `"type" must be "excalidraw", got "${doc.type}"`);
  }
  if ("elements" in doc && !Array.isArray(doc.elements)) {
    throw httpError(400, '"elements" must be an array');
  }
  return {
    type: "excalidraw",
    version: typeof doc.version === "number" ? doc.version : 2,
    source: typeof doc.source === "string" ? doc.source : undefined,
    elements: Array.isArray(doc.elements) ? doc.elements : [],
    appState: typeof doc.appState === "object" && doc.appState ? doc.appState : {},
    files: typeof doc.files === "object" && doc.files ? doc.files : {},
  };
};

export const liveElements = (doc: SceneDocument) =>
  doc.elements.filter((el) => el && !el.isDeleted);

/** text shown for an element: its own text, or its bound label's */
export const labelOf = (el: any, byId: Map<string, any>): string => {
  if (el.type === "text") return el.originalText ?? el.text ?? "";
  const bound = (el.boundElements ?? []).find((b: any) => b?.type === "text");
  if (bound) {
    const text = byId.get(bound.id);
    if (text && !text.isDeleted) return text.originalText ?? text.text ?? "";
  }
  if (el.type === "frame" || el.type === "magicframe") return el.name ?? "";
  return "";
};

export const indexById = (elements: readonly any[]) => {
  const map = new Map<string, any>();
  for (const el of elements) if (el?.id) map.set(el.id, el);
  return map;
};

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** labels can come back from Mermaid with HTML entities left in */
export const decodeEntities = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
