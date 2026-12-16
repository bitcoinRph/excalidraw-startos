// Targeted edits to a stored scene, by element id (or the id an agent gave a
// node in a graph spec). Geometry follow-ups use upstream helpers: labels are
// re-measured and re-centered, and arrows bound to a moved shape re-route.
import {
  convertToExcalidrawElements,
  newTextElement,
  redrawTextBoundingBox,
  Scene,
  updateBoundElements,
} from "@excalidraw/element";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";

import { renderEnvironment } from "./env";
import { applyStyleToSkeleton, resolveColor, runSerialized, STYLES } from "./compile";
import { httpError } from "./scene";

import type { DiagramStyle } from "./compile";
import type { SceneDocument } from "./scene";

export type EditOperation =
  | { op: "update"; id: string; label?: string; text?: string; color?: string; fill?: string; stroke?: string; strokeStyle?: "solid" | "dashed" | "dotted"; fontSize?: number; link?: string | null; opacity?: number }
  | { op: "move"; id: string; dx?: number; dy?: number; x?: number; y?: number }
  | { op: "resize"; id: string; width?: number; height?: number }
  | { op: "delete"; id: string; cascade?: boolean }
  | { op: "connect"; from: string; to: string; label?: string; style?: "solid" | "dashed" | "dotted"; arrow?: "forward" | "both" | "none"; elbow?: boolean; id?: string }
  | { op: "add"; elements: any[] };

const MAX_OPS = 500;

const finite = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw httpError(400, `${name} must be a finite number`);
  return value;
};

export const editScene = (doc: SceneDocument, operations: EditOperation[], style: DiagramStyle = "sketch") =>
  runSerialized(async () => {
    if (!Array.isArray(operations) || operations.length === 0) throw httpError(400, "operations must be a non-empty array");
    if (operations.length > MAX_OPS) throw httpError(400, `at most ${MAX_OPS} operations per edit`);
    if (!STYLES.includes(style)) throw httpError(400, `style must be one of ${STYLES.join(", ")}`);

    const scene = new Scene(restoreElements(doc.elements as any, null) as any);
    const env = renderEnvironment as any;
    const results: Array<{ op: string; id?: string; ids?: string[] }> = [];

    const all = () => scene.getElementsIncludingDeleted() as any[];
    const resolve = (ref: string) => {
      if (typeof ref !== "string" || !ref) throw httpError(400, "every operation needs an element id");
      const live = all().filter((el) => !el.isDeleted);
      const found = live.find((el) => el.id === ref) ?? live.find((el) => el.customData?.nodeId === ref);
      if (!found) throw httpError(404, `no element with id "${ref}"`);
      return found;
    };
    const boundText = (el: any) => {
      const ref = (el.boundElements ?? []).find((b: any) => b?.type === "text");
      const text = ref ? scene.getElement(ref.id) : null;
      return text && !(text as any).isDeleted ? (text as any) : null;
    };
    const mutate = (el: any, updates: Record<string, unknown>) =>
      scene.mutateElement(el, updates as any, { informMutation: false, isDragging: false });

    const setLabel = (el: any, label: string) => {
      if (el.type === "text") {
        mutate(el, { text: label, originalText: label });
        const container = el.containerId ? scene.getElement(el.containerId) : null;
        redrawTextBoundingBox(el, container as any, scene, env);
        return;
      }
      const existing = boundText(el);
      if (existing) {
        mutate(existing, { text: label, originalText: label });
        redrawTextBoundingBox(existing, el, scene, env);
        return;
      }
      if (!label) return;
      const text = newTextElement({
        text: label,
        x: el.x,
        y: el.y,
        containerId: el.id,
        textAlign: "center",
        verticalAlign: "middle",
        fontFamily: (STYLE_FONT as any)[style],
        strokeColor: el.strokeColor,
        renderEnvironment: env,
      } as any);
      scene.insertElement(text);
      mutate(el, { boundElements: [...(el.boundElements ?? []), { type: "text", id: text.id }] });
      redrawTextBoundingBox(text, el, scene, env);
    };

    const deleteElement = (el: any, cascade: boolean, deleted: string[]) => {
      if (el.isDeleted) return;
      mutate(el, { isDeleted: true });
      deleted.push(el.id);
      const text = boundText(el);
      if (text) {
        mutate(text, { isDeleted: true });
        deleted.push(text.id);
      }
      // detach from a container listing it
      if (el.containerId) {
        const container = scene.getElement(el.containerId) as any;
        if (container) mutate(container, { boundElements: (container.boundElements ?? []).filter((b: any) => b.id !== el.id) });
      }
      for (const ref of el.boundElements ?? []) {
        if (ref.type !== "arrow") continue;
        const arrow = scene.getElement(ref.id) as any;
        if (!arrow || arrow.isDeleted) continue;
        if (cascade) deleteElement(arrow, cascade, deleted);
        else {
          const updates: Record<string, unknown> = {};
          if (arrow.startBinding?.elementId === el.id) updates.startBinding = null;
          if (arrow.endBinding?.elementId === el.id) updates.endBinding = null;
          mutate(arrow, updates);
        }
      }
      // arrows: unlist from the shapes they were bound to
      for (const end of ["startBinding", "endBinding"]) {
        const target = el[end]?.elementId ? (scene.getElement(el[end].elementId) as any) : null;
        if (target) mutate(target, { boundElements: (target.boundElements ?? []).filter((b: any) => b.id !== el.id) });
      }
      if (el.type === "frame" || el.type === "magicframe") {
        for (const child of all().filter((c) => c.frameId === el.id && !c.isDeleted)) mutate(child, { frameId: null });
      }
    };

    /** convert new skeletons, letting arrows bind to shapes already in the scene */
    const addSkeletons = (skeletons: any[]) => {
      if (!Array.isArray(skeletons) || !skeletons.length) throw httpError(400, "add needs a non-empty elements array");
      const fresh = structuredClone(skeletons);
      const newIds = new Set(fresh.map((s: any) => s.id).filter(Boolean));
      for (const id of newIds) {
        if (scene.getElement(id as string)) throw httpError(409, `an element with id "${id}" already exists`);
      }
      // proxies: copies of referenced existing shapes so the converter can
      // compute bindings against their real geometry
      const proxies = new Map<string, any>();
      for (const s of fresh) {
        for (const end of [s.start, s.end]) {
          const ref = end?.id;
          if (!ref || newIds.has(ref) || proxies.has(ref)) continue;
          const target = resolve(ref);
          end.id = target.id;
          proxies.set(target.id, target);
        }
      }
      applyStyleToSkeleton(fresh, style);
      const proxySkeletons = [...proxies.values()].map((t) => ({
        type: t.type === "stickynote" ? "rectangle" : t.type,
        id: t.id,
        x: t.x,
        y: t.y,
        width: t.width,
        height: t.height,
        angle: t.angle,
      }));
      const converted = convertToExcalidrawElements([...proxySkeletons, ...fresh] as any, {
        regenerateIds: false,
        renderEnvironment: env,
      }) as any[];
      const added: string[] = [];
      for (const el of converted) {
        const proxyOf = proxies.get(el.id);
        if (proxyOf) {
          const extra = (el.boundElements ?? []).filter(
            (b: any) => !(proxyOf.boundElements ?? []).some((e: any) => e.id === b.id),
          );
          if (extra.length) mutate(proxyOf, { boundElements: [...(proxyOf.boundElements ?? []), ...extra] });
          continue;
        }
        scene.insertElement(el);
        added.push(el.id);
      }
      return added;
    };

    for (const operation of operations) {
      switch (operation?.op) {
        case "update": {
          const el = resolve(operation.id);
          const updates: Record<string, unknown> = {};
          if (operation.color !== undefined) {
            const [fill, stroke] = resolveColor(operation.color)!;
            updates.backgroundColor = fill;
            updates.strokeColor = stroke;
            if (el.fillStyle === undefined || el.backgroundColor === "transparent") updates.fillStyle = "solid";
          }
          if (operation.fill !== undefined) {
            // a hex value is used as given; a name picks the palette's fill shade
            updates.backgroundColor = operation.fill === "transparent" ? "transparent" : resolveColor(operation.fill)![0];
            if (operation.fill !== "transparent" && el.backgroundColor === "transparent") updates.fillStyle = "solid";
          }
          if (operation.stroke !== undefined) {
            // a hex value is used as given; a name picks the palette's stroke shade
            const stroke = String(operation.stroke);
            updates.strokeColor = stroke.startsWith("#") ? resolveColor(stroke)![0] : resolveColor(stroke)![1];
          }
          if (operation.strokeStyle !== undefined) {
            if (!["solid", "dashed", "dotted"].includes(operation.strokeStyle)) throw httpError(400, "strokeStyle must be solid, dashed or dotted");
            updates.strokeStyle = operation.strokeStyle;
          }
          if (operation.opacity !== undefined) updates.opacity = Math.min(100, Math.max(0, finite(operation.opacity, "opacity")!));
          if (operation.link !== undefined) updates.link = operation.link || null;
          if (Object.keys(updates).length) mutate(el, updates);
          const label = operation.label ?? operation.text;
          if (label !== undefined) setLabel(el, String(label));
          if (operation.fontSize !== undefined) {
            const text = el.type === "text" ? el : boundText(el);
            if (!text) throw httpError(400, `${el.id} has no text to resize`);
            mutate(text, { fontSize: Math.min(256, Math.max(4, finite(operation.fontSize, "fontSize")!)) });
            redrawTextBoundingBox(text, el.type === "text" ? null : el, scene, env);
          }
          results.push({ op: "update", id: el.id });
          break;
        }
        case "move": {
          const el = resolve(operation.id);
          const dx = operation.x !== undefined ? finite(operation.x, "x")! - el.x : finite(operation.dx, "dx") ?? 0;
          const dy = operation.y !== undefined ? finite(operation.y, "y")! - el.y : finite(operation.dy, "dy") ?? 0;
          const moved = [el];
          if (el.type === "frame" || el.type === "magicframe") {
            moved.push(...all().filter((c) => c.frameId === el.id && !c.isDeleted));
          }
          for (const m of [...moved]) {
            const text = boundText(m);
            if (text) moved.push(text);
          }
          for (const m of moved) mutate(m, { x: m.x + dx, y: m.y + dy });
          for (const m of moved) updateBoundElements(m, scene, { simultaneouslyUpdated: moved, renderEnvironment: env });
          results.push({ op: "move", id: el.id });
          break;
        }
        case "resize": {
          const el = resolve(operation.id);
          const width = finite(operation.width, "width");
          const height = finite(operation.height, "height");
          if ((width !== undefined && width <= 0) || (height !== undefined && height <= 0)) throw httpError(400, "width and height must be positive");
          mutate(el, { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) });
          const text = boundText(el);
          if (text) redrawTextBoundingBox(text, el, scene, env);
          updateBoundElements(el, scene, { renderEnvironment: env });
          results.push({ op: "resize", id: el.id });
          break;
        }
        case "delete": {
          const el = resolve(operation.id);
          const deleted: string[] = [];
          deleteElement(el, operation.cascade !== false, deleted);
          results.push({ op: "delete", ids: deleted });
          break;
        }
        case "connect": {
          const from = resolve(operation.from);
          const to = resolve(operation.to);
          const fc = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
          const tc = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
          const arrow: any = {
            type: "arrow",
            x: fc.x,
            y: fc.y,
            width: tc.x - fc.x,
            height: tc.y - fc.y,
            points: [[0, 0], [tc.x - fc.x, tc.y - fc.y]],
            start: { id: from.id },
            end: { id: to.id },
            strokeStyle: operation.style ?? "solid",
            startArrowhead: operation.arrow === "both" ? "arrow" : null,
            endArrowhead: operation.arrow === "none" ? null : "arrow",
          };
          if (operation.id) arrow.id = operation.id;
          if (operation.elbow) arrow.elbowed = true;
          if (operation.label) arrow.label = { text: operation.label };
          const ids = addSkeletons([arrow]);
          results.push({ op: "connect", ids });
          break;
        }
        case "add": {
          results.push({ op: "add", ids: addSkeletons(operation.elements) });
          break;
        }
        default:
          throw httpError(400, `unknown op "${(operation as any)?.op}": use update, move, resize, delete, connect or add`);
      }
    }

    const elements = restoreElements(scene.getElementsIncludingDeleted() as any, null) as any[];
    return { scene: { ...doc, elements }, results };
  });

const STYLE_FONT: Record<DiagramStyle, number> = { sketch: 5, clean: 6, technical: 9 };
