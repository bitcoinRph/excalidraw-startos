// Compact, token-efficient views of a scene for agents: what is in it, how it
// is connected and where, without the per-element render bookkeeping (seeds,
// version nonces, fractional indices, point arrays) a raw .excalidraw file
// carries.
import { indexById, labelOf, liveElements } from "./scene";

import type { SceneDocument } from "./scene";

const SHAPES = new Set(["rectangle", "diamond", "ellipse", "stickynote", "image", "embeddable", "iframe"]);
const r = (n: number) => Math.round(n);

type Node = {
  id: string;
  type: string;
  label?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fill?: string;
  stroke?: string;
  frame?: string;
  link?: string;
  nodeId?: string;
};
type Edge = {
  id: string;
  type: string;
  from?: string;
  to?: string;
  label?: string;
  style?: string;
  elbow?: boolean;
};

export type SceneSummary = {
  elements: number;
  bounds: { x: number; y: number; w: number; h: number } | null;
  nodes: Node[];
  edges: Edge[];
  texts: Array<{ id: string; text: string; x: number; y: number; container?: string }>;
  frames: Array<{ id: string; name: string; x: number; y: number; w: number; h: number; children: number }>;
  other: Record<string, number>;
};

export const summarizeScene = (doc: SceneDocument): SceneSummary => {
  const live = liveElements(doc);
  const byId = indexById(live);
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const texts: SceneSummary["texts"] = [];
  const frames: SceneSummary["frames"] = [];
  const other: Record<string, number> = {};
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const frameChildren = new Map<string, number>();
  for (const el of live) {
    if (el.frameId) frameChildren.set(el.frameId, (frameChildren.get(el.frameId) ?? 0) + 1);
  }

  for (const el of live) {
    const x = el.x ?? 0;
    const y = el.y ?? 0;
    const w = Math.abs(el.width ?? 0);
    const h = Math.abs(el.height ?? 0);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);

    if (SHAPES.has(el.type)) {
      const label = labelOf(el, byId);
      const node: Node = { id: el.id, type: el.type, x: r(x), y: r(y), w: r(w), h: r(h) };
      if (label) node.label = label;
      if (el.backgroundColor && el.backgroundColor !== "transparent") node.fill = el.backgroundColor;
      if (el.strokeColor && el.strokeColor !== "#1e1e1e") node.stroke = el.strokeColor;
      if (el.frameId) node.frame = el.frameId;
      if (el.link) node.link = el.link;
      if (el.customData?.nodeId) node.nodeId = el.customData.nodeId;
      nodes.push(node);
    } else if (el.type === "arrow" || el.type === "line") {
      const edge: Edge = { id: el.id, type: el.type };
      if (el.startBinding?.elementId) edge.from = el.startBinding.elementId;
      if (el.endBinding?.elementId) edge.to = el.endBinding.elementId;
      const label = labelOf(el, byId);
      if (label) edge.label = label;
      if (el.strokeStyle && el.strokeStyle !== "solid") edge.style = el.strokeStyle;
      if (el.elbowed) edge.elbow = true;
      edges.push(edge);
    } else if (el.type === "text") {
      // labels are reported on their container
      if (el.containerId && byId.has(el.containerId)) continue;
      texts.push({ id: el.id, text: el.originalText ?? el.text ?? "", x: r(x), y: r(y) });
    } else if (el.type === "frame" || el.type === "magicframe") {
      frames.push({ id: el.id, name: el.name ?? "", x: r(x), y: r(y), w: r(w), h: r(h), children: frameChildren.get(el.id) ?? 0 });
    } else {
      other[el.type] = (other[el.type] ?? 0) + 1;
    }
  }

  return {
    elements: live.length,
    bounds: live.length ? { x: r(minX), y: r(minY), w: r(maxX - minX), h: r(maxY - minY) } : null,
    nodes,
    edges,
    texts,
    frames,
    other,
  };
};

const q = (text: string) => JSON.stringify(text);

/**
 * A line-per-item outline, roughly a third the size of the JSON summary:
 *   node api rectangle "API Gateway" @120,40 200x80 fill=#a5d8ff
 *   edge e1 api -> db "SQL" dashed
 */
export const outlineScene = (doc: SceneDocument): string => {
  const s = summarizeScene(doc);
  const lines: string[] = [];
  if (s.bounds) {
    lines.push(`# ${s.elements} elements, bounds @${s.bounds.x},${s.bounds.y} ${s.bounds.w}x${s.bounds.h}`);
  } else {
    lines.push("# empty scene");
  }
  for (const f of s.frames) lines.push(`frame ${f.id} ${q(f.name)} @${f.x},${f.y} ${f.w}x${f.h} children=${f.children}`);
  for (const n of s.nodes) {
    const extra = [
      n.fill ? `fill=${n.fill}` : "",
      n.stroke ? `stroke=${n.stroke}` : "",
      n.frame ? `frame=${n.frame}` : "",
      n.nodeId ? `nodeId=${q(n.nodeId)}` : "",
      n.link ? `link=${q(n.link)}` : "",
    ].filter(Boolean);
    lines.push(`node ${n.id} ${n.type}${n.label ? ` ${q(n.label)}` : ""} @${n.x},${n.y} ${n.w}x${n.h}${extra.length ? ` ${extra.join(" ")}` : ""}`);
  }
  for (const e of s.edges) {
    const ends = `${e.from ?? "?"} ${e.type === "line" ? "--" : "->"} ${e.to ?? "?"}`;
    lines.push(`edge ${e.id} ${ends}${e.label ? ` ${q(e.label)}` : ""}${e.style ? ` ${e.style}` : ""}${e.elbow ? " elbow" : ""}`);
  }
  for (const t of s.texts) lines.push(`text ${t.id} ${q(t.text)} @${t.x},${t.y}`);
  for (const [type, count] of Object.entries(s.other)) lines.push(`# ${count} ${type} element(s) not listed`);
  return lines.join("\n");
};

/** plain text of a scene, for search */
export const sceneText = (doc: SceneDocument): string =>
  liveElements(doc)
    .map((el) => (el.type === "text" ? el.originalText ?? el.text : el.type === "frame" ? el.name : ""))
    .filter(Boolean)
    .join("\n");
