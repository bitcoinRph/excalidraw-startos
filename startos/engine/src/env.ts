// Headless host environment for upstream Excalidraw code. Imported first by
// the entry point: upstream modules read some globals at evaluation time.
//
// - `window` is declared (as undefined) because upstream reads `window?.X`,
//   which throws a ReferenceError when the binding does not exist at all.
// - `document`, `DOMParser` and `OffscreenCanvas` back the Mermaid converter
//   (Pele parses its SVG output with DOMParser and measures labels on a
//   canvas). The document is linkedom's, with `createElement("canvas")`
//   answered by @napi-rs/canvas so measurement uses the real fonts.
import { createCanvas, Image, Path2D } from "@napi-rs/canvas";
import { DOMParser, parseHTML } from "linkedom";

const g = globalThis as any;

g.window ??= undefined;

const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
const createElement = document.createElement.bind(document);
(document as any).createElement = (tag: string, ...rest: unknown[]) =>
  String(tag).toLowerCase() === "canvas"
    ? (createCanvas(1, 1) as unknown)
    : createElement(tag, ...(rest as []));

g.document ??= document;
g.DOMParser ??= DOMParser;
g.OffscreenCanvas ??= class {
  constructor(width: number, height: number) {
    return createCanvas(width, height);
  }
};

/** the RenderEnvironment upstream's exportScene / converters accept */
export const renderEnvironment = {
  createCanvas: () => createCanvas(1, 1) as unknown as HTMLCanvasElement,
  createImage: () => new Image() as unknown as HTMLImageElement,
  createPath: (svgPath: string) => new Path2D(svgPath) as unknown as Path2D,
  document: document as unknown as Document,
  // fonts are registered process-wide with @napi-rs/canvas at startup
  loadFonts: async () => {},
};
