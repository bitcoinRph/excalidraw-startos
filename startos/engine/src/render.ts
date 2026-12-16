// Headless rendering through upstream's own exportScene, so a server render
// matches what the editor draws (same renderer, same fonts).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { exportScene } from "@excalidraw/excalidraw/scene/export";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";

import { renderEnvironment } from "./env";

import type { SceneDocument } from "./scene";

export type RenderFormat = "png" | "jpeg" | "webp" | "svg";

export type RenderOptions = {
  format?: RenderFormat;
  /** pixel density multiplier for raster formats (default 2) */
  scale?: number;
  /** cap the longest side (raster pixels at scale 1) */
  maxSize?: number;
  dark?: boolean;
  /** false for transparent, a color string to override, default scene bg */
  background?: boolean | string;
  padding?: number;
  /** export only this frame (id or name) */
  frame?: string;
  /** svg: embed the fonts it uses (default true) */
  embedFonts?: boolean;
};

export type RenderResult = {
  body: Buffer;
  contentType: string;
  width: number;
  height: number;
};

/** hard cap on raster output so one request cannot exhaust memory */
const MAX_PIXELS = 24_000_000;

const CONTENT_TYPES: Record<RenderFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
};

let fontsRoot = "";
const fontDataCache = new Map<string, string>();

export const setRenderFontsRoot = (root: string) => {
  fontsRoot = root;
};

/** family name in the SVG -> font files to embed (subset-split families) */
const EMBEDDABLE: Record<string, { dir: string; prefix: string }> = {
  Excalifont: { dir: "fonts/Excalifont", prefix: "Excalifont" },
  Nunito: { dir: "fonts/Nunito", prefix: "Nunito" },
  "Comic Shanns": { dir: "fonts/ComicShanns", prefix: "ComicShanns" },
  "Liberation Sans": { dir: "fonts/LiberationSans", prefix: "Liberation" },
  Cascadia: { dir: "fonts/CascadiaCode", prefix: "Cascadia" },
  Virgil: { dir: "fonts/Virgil", prefix: "Virgil" },
  "Lilita One": { dir: "fonts/Lilita", prefix: "Lilita" },
};

const fontFaceCSS = (family: string): string => {
  const cached = fontDataCache.get(family);
  if (cached !== undefined) return cached;
  const spec = EMBEDDABLE[family];
  let css = "";
  if (spec && fontsRoot) {
    try {
      const dir = join(fontsRoot, spec.dir);
      for (const file of readdirSync(dir).filter((f: string) => f.endsWith(".woff2"))) {
        const data = readFileSync(join(dir, file)).toString("base64");
        css += `@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${data}) format("woff2");}`;
      }
    } catch {
      css = "";
    }
  }
  fontDataCache.set(family, css);
  return css;
};

const embedSvgFonts = (svg: string): string => {
  const used = new Set<string>();
  for (const match of svg.matchAll(/font-family="([^"]+)"/g)) {
    const first = match[1].split(",")[0].trim().replace(/^['"]|['"]$/g, "");
    if (EMBEDDABLE[first]) used.add(first);
  }
  if (!used.size) return svg;
  const css = [...used].map(fontFaceCSS).join("");
  if (!css) return svg;
  // upstream already writes a <defs><style class="style-fonts"> block when it
  // inlines fonts itself; with inlining skipped we add our own
  const style = `<defs><style class="style-fonts">${css}</style></defs>`;
  return svg.replace(/(<svg\b[^>]*>)/, `$1${style}`);
};

const findFrame = (elements: readonly any[], frame?: string) => {
  if (!frame) return undefined;
  return elements.find(
    (el) =>
      !el.isDeleted &&
      (el.type === "frame" || el.type === "magicframe") &&
      (el.id === frame || el.name === frame),
  );
};

export const renderScene = async (
  scene: SceneDocument,
  options: RenderOptions = {},
): Promise<RenderResult> => {
  const format: RenderFormat = options.format ?? "png";
  if (!CONTENT_TYPES[format]) throw Object.assign(new Error(`unsupported format "${format}"`), { status: 400 });

  const elements = restoreElements(scene.elements as any, null, {
    deleteInvisibleElements: true,
  }).filter((el: any) => !el.isDeleted);
  if (!elements.length) {
    throw Object.assign(new Error("the scene has no visible elements to render"), { status: 422 });
  }
  const frameElement = findFrame(elements, options.frame);
  if (options.frame && !frameElement) {
    throw Object.assign(new Error(`no frame with id or name "${options.frame}"`), { status: 404 });
  }

  const viewBackgroundColor = scene.appState?.viewBackgroundColor ?? "#ffffff";
  const canvasBackgroundColor =
    options.background === false
      ? false
      : typeof options.background === "string"
        ? options.background
        : viewBackgroundColor;

  const baseConfig: Record<string, unknown> = {
    environment: renderEnvironment,
    theme: options.dark ? "dark" : "light",
    canvasBackgroundColor,
    padding: options.padding ?? 16,
    exportingFrame: frameElement,
  };

  const data = {
    elements,
    appState: { viewBackgroundColor },
    files: scene.files ?? {},
  };

  if (format === "svg") {
    const svg: any = await exportScene({
      type: "svg",
      data,
      config: { ...baseConfig, skipInliningFonts: true },
    } as any);
    let markup: string = svg.outerHTML;
    if (options.embedFonts !== false) markup = embedSvgFonts(markup);
    return {
      body: Buffer.from(markup, "utf8"),
      contentType: CONTENT_TYPES.svg,
      width: Number(svg.getAttribute("width")) || 0,
      height: Number(svg.getAttribute("height")) || 0,
    };
  }

  const requestedScale = Math.min(Math.max(options.scale ?? 2, 0.1), 8);
  const config: Record<string, unknown> = {
    ...baseConfig,
    // keep the raster within the pixel budget whatever scale was asked for
    scale: (width: number, height: number) =>
      Math.min(requestedScale, Math.sqrt(MAX_PIXELS / Math.max(1, width * height))),
  };
  if (options.maxSize) config.maxWidthOrHeight = Math.max(16, Math.min(options.maxSize, 8192));

  const canvas: any = await exportScene({ type: "canvas", data, config } as any);
  const body: Buffer =
    format === "jpeg"
      ? await canvas.encode("jpeg", 90)
      : format === "webp"
        ? await canvas.encode("webp", 90)
        : await canvas.encode("png");
  return { body, contentType: CONTENT_TYPES[format], width: canvas.width, height: canvas.height };
};
