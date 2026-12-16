// Registers the app's own font files with @napi-rs/canvas, under the family
// names upstream writes into its CSS font strings (see FONT_FAMILY and
// getFontFamilyFallbacks in @excalidraw/common). The files come from the web
// build that nginx serves, so server renders use the exact fonts the editor
// does and the image carries no second copy.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { GlobalFonts } from "@napi-rs/canvas";

/** build sub-directory -> family name(s) upstream asks the canvas for */
const FAMILIES: Record<string, string[]> = {
  Excalifont: ["Excalifont"],
  Nunito: ["Nunito"],
  ComicShanns: ["Comic Shanns"],
  LiberationSans: ["Liberation Sans", "Helvetica", "Arial", "sans-serif"],
  CascadiaCode: ["Cascadia"],
  Virgil: ["Virgil"],
  Lilita: ["Lilita One"],
  Xiaolai: ["Xiaolai"],
};

export const registerFonts = (fontsRoot: string) => {
  const registered: Record<string, number> = {};
  const add = (path: string, family: string) => {
    if (GlobalFonts.registerFromPath(path, family)) {
      registered[family] = (registered[family] ?? 0) + 1;
    }
  };

  const fontsDir = join(fontsRoot, "fonts");
  for (const [dir, families] of Object.entries(FAMILIES)) {
    let files: string[] = [];
    try {
      files = readdirSync(join(fontsDir, dir)).filter((f) => f.endsWith(".woff2"));
    } catch {
      continue;
    }
    for (const file of files) {
      for (const family of families) add(join(fontsDir, dir, file), family);
    }
  }
  // the UI font sits at the web root
  for (const file of ["Assistant-Regular.woff2"]) {
    try {
      if (statSync(join(fontsRoot, file)).isFile()) add(join(fontsRoot, file), "Assistant");
    } catch {
      // optional
    }
  }
  return registered;
};
