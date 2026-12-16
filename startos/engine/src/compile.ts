// Diagram compiler: turns what an agent (or a person) describes into a valid
// .excalidraw scene, with the layout, text measurement and arrow binding done
// by upstream's own code:
//
//   mermaid   Mermaid source -> @excalidraw/mermaid-to-excalidraw (Pele
//             layout, the converter the editor's Mermaid dialog uses)
//   graph     a small JSON node/edge spec -> generated Mermaid -> as above
//   elements  upstream's ExcalidrawElementSkeleton list, for hand-placed
//             layouts (convertToExcalidrawElements)
//
// All three end in convertToExcalidrawElements with ids kept, so the ids an
// agent chose are the element ids it can later edit by.
import { parseMermaidToExcalidraw } from "@excalidraw/mermaid-to-excalidraw";
import { convertToExcalidrawElements } from "@excalidraw/element";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";

import { renderEnvironment } from "./env";
import { decodeEntities, httpError, newSceneDocument } from "./scene";

import type { SceneDocument } from "./scene";

// ---------------------------------------------------------------------------
// styles and colors

export const STYLES = ["sketch", "clean", "technical"] as const;
export type DiagramStyle = (typeof STYLES)[number];

const FONT = { Excalifont: 5, Nunito: 6, LiberationSans: 9, Cascadia: 3 } as const;

const STYLE_PRESETS: Record<
  DiagramStyle,
  { roughness: number; fontFamily: number; roundness: { type: number } | null }
> = {
  // the editor's default look: hand-drawn strokes, Excalifont
  sketch: { roughness: 1, fontFamily: FONT.Excalifont, roundness: { type: 3 } },
  // crisp strokes and a clean sans font, for documents and slides
  clean: { roughness: 0, fontFamily: FONT.Nunito, roundness: { type: 3 } },
  // sharp corners, Helvetica-like font, for specs and architecture docs
  technical: { roughness: 0, fontFamily: FONT.LiberationSans, roundness: null },
};

/** open-color shades upstream's color picker offers: [fill, stroke] */
export const NAMED_COLORS: Record<string, [string, string]> = {
  blue: ["#a5d8ff", "#1971c2"],
  green: ["#b2f2bb", "#2f9e44"],
  yellow: ["#ffec99", "#f08c00"],
  orange: ["#ffd8a8", "#e8590c"],
  red: ["#ffc9c9", "#e03131"],
  pink: ["#fcc2d7", "#c2255c"],
  grape: ["#eebefa", "#9c36b5"],
  violet: ["#d0bfff", "#6741d9"],
  cyan: ["#99e9f2", "#0c8599"],
  teal: ["#96f2d7", "#099268"],
  gray: ["#e9ecef", "#495057"],
  bronze: ["#eaddd7", "#846358"],
  white: ["#ffffff", "#1e1e1e"],
};
const COLOR_ALIASES: Record<string, string> = {
  purple: "violet",
  grey: "gray",
  magenta: "grape",
  brown: "bronze",
};
/** the order groups get colors in with palette "auto" */
const AUTO_PALETTE = ["blue", "green", "violet", "orange", "cyan", "pink", "yellow", "teal", "red", "grape"];

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** a named color or hex -> [fill, stroke] */
export const resolveColor = (color: string | undefined): [string, string] | null => {
  if (!color) return null;
  const key = color.trim().toLowerCase();
  const named = NAMED_COLORS[COLOR_ALIASES[key] ?? key];
  if (named) return named;
  if (HEX_RE.test(key)) return [key, darken(key)];
  throw httpError(400, `unknown color "${color}": use a name (${Object.keys(NAMED_COLORS).join(", ")}) or a hex value`);
};

const darken = (hex: string) => {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const n = parseInt(h.slice(0, 6), 16);
  const f = (v: number) => Math.round(v * 0.45).toString(16).padStart(2, "0");
  return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
};

// ---------------------------------------------------------------------------
// graph spec

export const NODE_SHAPES = [
  "rectangle",
  "rounded",
  "stadium",
  "diamond",
  "circle",
  "ellipse",
  "hexagon",
  "database",
  "parallelogram",
  "subroutine",
] as const;
export type NodeShape = (typeof NODE_SHAPES)[number];

export type GraphSpec = {
  direction?: "LR" | "RL" | "TB" | "BT" | "TD";
  nodes: Array<{
    id: string;
    label?: string;
    shape?: NodeShape;
    color?: string;
    group?: string;
  }>;
  edges?: Array<{
    from: string;
    to: string;
    label?: string;
    style?: "solid" | "dashed" | "dotted" | "thick";
    arrow?: "forward" | "back" | "both" | "none";
  }>;
  groups?: Array<{ id: string; label?: string; parent?: string; color?: string }>;
};

const MERMAID_RESERVED = new Set([
  "end", "graph", "flowchart", "subgraph", "style", "class", "classdef",
  "click", "default", "linkstyle", "direction", "call", "href",
]);

const SHAPE_WRAP: Record<NodeShape, [string, string]> = {
  rectangle: ["[", "]"],
  rounded: ["(", ")"],
  stadium: ["([", "])"],
  diamond: ["{", "}"],
  circle: ["((", "))"],
  ellipse: ["((", "))"],
  hexagon: ["{{", "}}"],
  database: ["[(", ")]"],
  parallelogram: ["[/", "/]"],
  subroutine: ["[[", "]]"],
};

const EDGE_LINKS: Record<string, Record<"forward" | "both" | "none", string>> = {
  solid: { forward: "-->", both: "<-->", none: "---" },
  dashed: { forward: "-.->", both: "<-.->", none: "-.-" },
  dotted: { forward: "-.->", both: "<-.->", none: "-.-" },
  thick: { forward: "==>", both: "<==>", none: "===" },
};

const quoteLabel = (text: string) =>
  `"${String(text)
    .replace(/"/g, "#quot;")
    .replace(/\r?\n/g, "<br>")}"`;

const MAX_GRAPH_NODES = 2000;

/** a graph spec -> Mermaid flowchart source, plus the id mapping used */
export const graphToMermaid = (graph: GraphSpec, palette: "auto" | "none" = "auto") => {
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    throw httpError(400, "graph.nodes must be a non-empty array");
  }
  if (graph.nodes.length > MAX_GRAPH_NODES) {
    throw httpError(400, `graph.nodes is limited to ${MAX_GRAPH_NODES} nodes`);
  }
  const direction = (graph.direction ?? "LR").toUpperCase();
  if (!["LR", "RL", "TB", "BT", "TD"].includes(direction)) {
    throw httpError(400, `graph.direction must be one of LR, RL, TB, BT`);
  }

  // agent ids -> Mermaid-safe ids (kept as-is whenever they already are)
  const safeIds = new Map<string, string>();
  const used = new Set<string>();
  const toSafe = (id: string, kind: string) => {
    if (typeof id !== "string" || !id.trim()) throw httpError(400, `every ${kind} needs a non-empty string id`);
    const existing = safeIds.get(id);
    if (existing) return existing;
    let safe = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(id) && !MERMAID_RESERVED.has(id.toLowerCase())
      ? id
      : `n_${id.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40)}`;
    while (used.has(safe)) safe = `${safe}_`;
    used.add(safe);
    safeIds.set(id, safe);
    return safe;
  };

  const groups = new Map<string, NonNullable<GraphSpec["groups"]>[number]>();
  for (const group of graph.groups ?? []) {
    if (groups.has(group.id)) throw httpError(400, `duplicate group id "${group.id}"`);
    groups.set(group.id, group);
    toSafe(group.id, "group");
  }
  const nodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) throw httpError(400, `duplicate node id "${node.id}"`);
    if (groups.has(node.id)) throw httpError(400, `"${node.id}" is used as both a node and a group id`);
    nodeIds.add(node.id);
    toSafe(node.id, "node");
    if (node.shape && !SHAPE_WRAP[node.shape]) {
      throw httpError(400, `node "${node.id}": unknown shape "${node.shape}" (use ${NODE_SHAPES.join(", ")})`);
    }
    // a group named on a node but not declared is created implicitly
    if (node.group && !groups.has(node.group)) {
      groups.set(node.group, { id: node.group });
      toSafe(node.group, "group");
    }
  }
  for (const group of groups.values()) {
    if (group.parent && !groups.has(group.parent)) {
      throw httpError(400, `group "${group.id}": unknown parent group "${group.parent}"`);
    }
  }

  // palette "auto": each top-level group gets a hue its members inherit
  const groupColor = new Map<string, string>();
  const topLevel = (id: string) => {
    let current = groups.get(id);
    const seen = new Set<string>();
    while (current?.parent && !seen.has(current.id)) {
      seen.add(current.id);
      current = groups.get(current.parent);
    }
    return current?.id ?? id;
  };
  if (palette === "auto") {
    let next = 0;
    for (const group of groups.values()) {
      const root = topLevel(group.id);
      if (!groupColor.has(root)) {
        const declared = groups.get(root)?.color;
        groupColor.set(root, declared ?? AUTO_PALETTE[next++ % AUTO_PALETTE.length]);
      }
    }
  }

  const lines: string[] = [`flowchart ${direction === "TD" ? "TB" : direction}`];
  const styles: string[] = [];

  const nodeLine = (node: GraphSpec["nodes"][number]) => {
    const [open, close] = SHAPE_WRAP[node.shape ?? "rounded"];
    const label = node.label ?? node.id;
    const color =
      node.color ??
      (palette === "auto" && node.group ? groupColor.get(topLevel(node.group)) : undefined);
    const resolved = resolveColor(color);
    if (resolved) styles.push(`style ${safeIds.get(node.id)} fill:${resolved[0]},stroke:${resolved[1]}`);
    return `${safeIds.get(node.id)}${open}${quoteLabel(label)}${close}`;
  };

  // nodes, nested into their (possibly nested) groups
  const childGroups = new Map<string | undefined, string[]>();
  for (const group of groups.values()) {
    const key = group.parent;
    childGroups.set(key, [...(childGroups.get(key) ?? []), group.id]);
  }
  const nodesIn = new Map<string | undefined, GraphSpec["nodes"]>();
  for (const node of graph.nodes) {
    nodesIn.set(node.group, [...(nodesIn.get(node.group) ?? []), node]);
  }
  const emitGroup = (groupId: string | undefined, depth: number, trail: Set<string>) => {
    const indent = "  ".repeat(depth);
    for (const node of nodesIn.get(groupId) ?? []) lines.push(`${indent}${nodeLine(node)}`);
    for (const child of childGroups.get(groupId) ?? []) {
      if (trail.has(child)) throw httpError(400, `groups form a cycle through "${child}"`);
      const group = groups.get(child)!;
      lines.push(`${indent}subgraph ${safeIds.get(child)} [${quoteLabel(group.label ?? group.id)}]`);
      emitGroup(child, depth + 1, new Set([...trail, child]));
      lines.push(`${indent}end`);
      const color = groupColor.get(child) ?? (group.color ? group.color : undefined);
      const resolved = color ? resolveColor(color) : null;
      if (resolved) {
        // groups get the lightest shade so their members stand out
        const light = lighten(resolved[0]);
        styles.push(`style ${safeIds.get(child)} fill:${light},stroke:${resolved[1]}`);
      }
    }
  };
  emitGroup(undefined, 1, new Set());

  for (const edge of graph.edges ?? []) {
    for (const end of [edge.from, edge.to]) {
      if (!nodeIds.has(end) && !groups.has(end)) {
        throw httpError(400, `edge ${edge.from} -> ${edge.to}: unknown node "${end}"`);
      }
    }
    const style = edge.style ?? "solid";
    const arrow = edge.arrow ?? "forward";
    const links = EDGE_LINKS[style];
    if (!links) throw httpError(400, `edge ${edge.from} -> ${edge.to}: style must be solid, dashed, dotted or thick`);
    if (!["forward", "back", "both", "none"].includes(arrow)) {
      throw httpError(400, `edge ${edge.from} -> ${edge.to}: arrow must be forward, back, both or none`);
    }
    // Mermaid has no head-at-the-start link, so "back" is a reversed forward
    const [from, to] = arrow === "back" ? [edge.to, edge.from] : [edge.from, edge.to];
    const link = links[arrow === "back" ? "forward" : arrow];
    const label = edge.label ? `|${quoteLabel(edge.label)}|` : "";
    lines.push(`  ${safeIds.get(from)} ${link}${label} ${safeIds.get(to)}`);
  }

  lines.push(...styles.map((s) => `  ${s}`));
  const reverse = new Map([...safeIds].map(([original, safe]) => [safe, original]));
  return { mermaid: lines.join("\n"), idMap: reverse };
};

const lighten = (hex: string) => {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const n = parseInt(h.slice(0, 6), 16);
  const f = (v: number) => Math.round(v + (255 - v) * 0.7).toString(16).padStart(2, "0");
  return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
};

// ---------------------------------------------------------------------------
// skeleton post-processing

const applyStyle = (skeleton: any[], style: DiagramStyle) => {
  const preset = STYLE_PRESETS[style];
  for (const el of skeleton) {
    // sketch keeps what the source set (Mermaid draws its title bands with
    // roughness 0); the other styles are crisp throughout
    if (el.type !== "text" && (style !== "sketch" || el.roughness === undefined)) {
      el.roughness = preset.roughness;
    }
    if (el.type === "text") {
      el.fontFamily = preset.fontFamily;
      if (typeof el.text === "string") el.text = decodeEntities(el.text);
    }
    if (el.label && typeof el.label === "object") {
      el.label.fontFamily = preset.fontFamily;
      if (typeof el.label.text === "string") el.label.text = decodeEntities(el.label.text);
    }
    if (el.type === "rectangle" && style === "technical") el.roundness = null;
    else if ((el.type === "rectangle" || el.type === "diamond") && style !== "sketch" && el.roundness === undefined) {
      el.roundness = el.type === "rectangle" ? preset.roundness : null;
    }
  }
};

const MAX_SKELETON = 20_000;

const finish = (
  skeleton: any[],
  files: Record<string, any>,
  style: DiagramStyle,
  idMap?: Map<string, string>,
) => {
  if (skeleton.length > MAX_SKELETON) throw httpError(400, `diagrams are limited to ${MAX_SKELETON} elements`);
  applyStyle(skeleton, style);
  const converted = convertToExcalidrawElements(skeleton as any, {
    regenerateIds: false,
    renderEnvironment: renderEnvironment as any,
  });
  const elements = restoreElements(converted as any, null) as any[];
  if (idMap) {
    // remember the agent's own id when it had to be made Mermaid-safe
    for (const el of elements) {
      const original = idMap.get(el.id);
      if (original !== undefined && original !== el.id) {
        el.customData = { ...(el.customData ?? {}), nodeId: original };
      }
    }
  }
  return newSceneDocument(elements, files);
};

// ---------------------------------------------------------------------------
// public entry points

export type CompileInput = {
  mermaid?: string;
  graph?: GraphSpec;
  elements?: any[];
  style?: DiagramStyle;
  /** flowchart/state edges as orthogonal elbow arrows instead of curves */
  elbow?: boolean;
  /** graph only: color groups automatically (default) or leave plain */
  palette?: "auto" | "none";
  /** base font size for Mermaid diagrams (default 20) */
  fontSize?: number;
};

export type CompileResult = { scene: SceneDocument; mermaid?: string };

const MAX_MERMAID = 200_000;

// conversions share process globals (the DOM shim), so run one at a time
let queue: Promise<unknown> = Promise.resolve();
const serialized = <T>(task: () => Promise<T>): Promise<T> => {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
};

const fromMermaid = (source: string, input: CompileInput, idMap?: Map<string, string>) =>
  serialized(async () => {
    if (typeof source !== "string" || !source.trim()) throw httpError(400, "mermaid must be a non-empty string");
    if (source.length > MAX_MERMAID) throw httpError(400, `mermaid source is limited to ${MAX_MERMAID} characters`);
    let parsed;
    try {
      parsed = await parseMermaidToExcalidraw(source, {
        elbow: input.elbow ?? false,
        themeVariables: { fontSize: `${Math.min(Math.max(input.fontSize ?? 20, 8), 72)}px` },
      } as any);
    } catch (error: any) {
      throw httpError(422, `Mermaid could not be converted: ${error?.message ?? error}`);
    }
    const skeleton = (parsed?.elements ?? []) as any[];
    if (!skeleton.length) throw httpError(422, "the Mermaid source produced no elements");
    return finish(skeleton, (parsed as any).files ?? {}, input.style ?? "sketch", idMap);
  });

export const compileDiagram = async (input: CompileInput): Promise<CompileResult> => {
  const style = input.style ?? "sketch";
  if (!STYLES.includes(style)) throw httpError(400, `style must be one of ${STYLES.join(", ")}`);
  const modes = ["mermaid", "graph", "elements"].filter((k) => (input as any)[k] !== undefined);
  if (modes.length !== 1) {
    throw httpError(400, "give exactly one of: mermaid (Mermaid source), graph (nodes/edges spec), elements (skeleton list)");
  }

  if (input.mermaid !== undefined) {
    return { scene: await fromMermaid(input.mermaid, input) };
  }
  if (input.graph !== undefined) {
    const { mermaid, idMap } = graphToMermaid(input.graph, input.palette ?? "auto");
    return { scene: await fromMermaid(mermaid, input, idMap), mermaid };
  }
  if (!Array.isArray(input.elements) || !input.elements.length) {
    throw httpError(400, "elements must be a non-empty array of element skeletons");
  }
  const ids = new Set<string>();
  for (const el of input.elements) {
    if (!el || typeof el !== "object" || typeof el.type !== "string") {
      throw httpError(400, "every element needs a string type");
    }
    if (el.id !== undefined) {
      if (ids.has(el.id)) throw httpError(400, `duplicate element id "${el.id}"`);
      ids.add(el.id);
    }
  }
  const skeleton = structuredClone(input.elements);
  return { scene: await serialized(async () => finish(skeleton, {}, style)) };
};

export { serialized as runSerialized, applyStyle as applyStyleToSkeleton };
