// Scene linting: structural errors that break the editor (dangling bindings,
// duplicate ids) and layout problems a reader would notice (overlaps, text
// overflowing its shape, floating arrows). Each issue names the element ids
// involved so an agent can fix exactly those.
import { indexById, labelOf } from "./scene";

import type { SceneDocument } from "./scene";

export type Issue = {
  severity: "error" | "warning" | "info";
  code: string;
  message: string;
  ids: string[];
};

const SHAPES = new Set(["rectangle", "diamond", "ellipse", "stickynote", "image", "embeddable", "iframe"]);
const MAX_OVERLAP_CHECK = 2500;

const box = (el: any) => {
  const w = Math.abs(el.width ?? 0);
  const h = Math.abs(el.height ?? 0);
  const x = (el.width ?? 0) < 0 ? el.x + el.width : el.x;
  const y = (el.height ?? 0) < 0 ? el.y + el.height : el.y;
  return { x, y, w, h };
};

const overlapArea = (a: ReturnType<typeof box>, b: ReturnType<typeof box>) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
};

const contains = (outer: ReturnType<typeof box>, inner: ReturnType<typeof box>) =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  inner.x + inner.w <= outer.x + outer.w + 1 &&
  inner.y + inner.h <= outer.y + outer.h + 1;

/** relative luminance difference, enough to flag text that can't be read */
const luminance = (color: string) => {
  const m = /^#([0-9a-f]{6})/i.exec(color ?? "");
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const ch = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
};
const contrast = (a: string, b: string) => {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

export const validateScene = (doc: SceneDocument) => {
  const issues: Issue[] = [];
  const add = (severity: Issue["severity"], code: string, message: string, ids: string[]) =>
    issues.push({ severity, code, message, ids });

  // duplicate ids, across deleted elements too: the editor keys by id
  const seen = new Map<string, number>();
  for (const el of doc.elements) {
    if (!el?.id) {
      add("error", "missing-id", "an element has no id", []);
      continue;
    }
    seen.set(el.id, (seen.get(el.id) ?? 0) + 1);
  }
  for (const [id, count] of seen) {
    if (count > 1) add("error", "duplicate-id", `${count} elements share the id "${id}"`, [id]);
  }

  const all = indexById(doc.elements);
  const live = doc.elements.filter((el) => el && !el.isDeleted);
  const byId = indexById(live);

  for (const el of live) {
    // text <-> container
    if (el.type === "text" && el.containerId) {
      const container = byId.get(el.containerId);
      if (!container) {
        add("error", "dangling-container", `text "${(el.text ?? "").slice(0, 40)}" is bound to a missing container ${el.containerId}`, [el.id]);
      } else if (!(container.boundElements ?? []).some((b: any) => b?.id === el.id)) {
        add("error", "unlinked-label", `container ${container.id} does not list its label ${el.id} in boundElements`, [container.id, el.id]);
      }
    }
    for (const bound of el.boundElements ?? []) {
      const target = all.get(bound?.id);
      if (!target || target.isDeleted) {
        add("error", "dangling-bound-element", `${el.id} lists ${bound?.type ?? "an element"} ${bound?.id} in boundElements, but it does not exist`, [el.id]);
      }
    }
    // arrow bindings
    if (el.type === "arrow" || el.type === "line") {
      for (const end of ["startBinding", "endBinding"] as const) {
        const binding = el[end];
        if (!binding?.elementId) continue;
        const target = byId.get(binding.elementId);
        if (!target) {
          add("error", "dangling-binding", `arrow ${el.id} ${end === "startBinding" ? "starts" : "ends"} at missing element ${binding.elementId}`, [el.id]);
        } else if (!(target.boundElements ?? []).some((b: any) => b?.id === el.id)) {
          add("error", "one-way-binding", `arrow ${el.id} is bound to ${target.id}, which does not list it back`, [el.id, target.id]);
        }
      }
      if (el.type === "arrow" && !el.startBinding && !el.endBinding) {
        add("info", "floating-arrow", `arrow ${el.id} is not connected to anything at either end`, [el.id]);
      }
    }
    if (el.frameId && !byId.get(el.frameId)) {
      add("error", "dangling-frame", `${el.id} belongs to a missing frame ${el.frameId}`, [el.id]);
    }
    if (el.type === "image" && el.fileId && !doc.files?.[el.fileId]) {
      add("warning", "missing-image-file", `image ${el.id} has no file data (${el.fileId}); it renders as a placeholder`, [el.id]);
    }
    // text overflow / readability
    if (el.type === "text") {
      if ((el.fontSize ?? 20) < 10) {
        add("info", "tiny-text", `text ${el.id} is ${el.fontSize}px and will be hard to read`, [el.id]);
      }
      const container = el.containerId ? byId.get(el.containerId) : null;
      if (container && SHAPES.has(container.type)) {
        const t = box(el);
        const c = box(container);
        if (t.w > c.w + 2 || t.h > c.h + 2) {
          add("warning", "text-overflow", `label "${(el.text ?? "").slice(0, 40)}" (${Math.round(t.w)}x${Math.round(t.h)}) is larger than its ${container.type} ${container.id} (${Math.round(c.w)}x${Math.round(c.h)})`, [container.id, el.id]);
        }
        const bg = container.backgroundColor;
        if (bg && bg !== "transparent" && el.strokeColor) {
          const ratio = contrast(el.strokeColor, bg);
          if (ratio !== null && ratio < 2) {
            add("warning", "low-contrast", `label of ${container.id} (${el.strokeColor} on ${bg}) has a contrast ratio of ${ratio.toFixed(1)}`, [container.id, el.id]);
          }
        }
      }
    }
  }

  // overlapping shapes: siblings (same frame), neither containing the other
  const shapes = live.filter((el) => SHAPES.has(el.type)).slice(0, MAX_OVERLAP_CHECK);
  const boxes = shapes.map(box);
  for (let i = 0; i < shapes.length; i++) {
    for (let j = i + 1; j < shapes.length; j++) {
      if ((shapes[i].frameId ?? null) !== (shapes[j].frameId ?? null)) continue;
      const a = boxes[i];
      const b = boxes[j];
      if (contains(a, b) || contains(b, a)) continue;
      const area = overlapArea(a, b);
      const smaller = Math.min(a.w * a.h, b.w * b.h);
      if (smaller > 0 && area / smaller > 0.15) {
        const la = labelOf(shapes[i], byId);
        const lb = labelOf(shapes[j], byId);
        add("warning", "overlap", `${shapes[i].type} ${shapes[i].id}${la ? ` "${la.slice(0, 30)}"` : ""} overlaps ${shapes[j].type} ${shapes[j].id}${lb ? ` "${lb.slice(0, 30)}"` : ""} by ${Math.round((area / smaller) * 100)}%`, [shapes[i].id, shapes[j].id]);
      }
    }
  }
  if (live.filter((el) => SHAPES.has(el.type)).length > MAX_OVERLAP_CHECK) {
    add("info", "overlap-check-truncated", `only the first ${MAX_OVERLAP_CHECK} shapes were checked for overlaps`, []);
  }

  const counts = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity]++;
  return { ok: counts.error === 0, counts, issues };
};
