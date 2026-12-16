// Build-time switches for a self-hosted deployment (StartOS package), active
// when VITE_APP_STORAGE_BACKEND=self-hosted:
//
// - collaboration rooms, shared images and share links use the service's own
//   storage: imports of ./firebase resolve to ./selfHostedStorage instead
//   (same exports), so the Firebase SDK is not bundled at all;
// - index.html loses the third-party analytics script, the Excalidraw+
//   auto-redirect and the Google Fonts preconnects, so the page makes no
//   requests to outside hosts on load.
//
// Kept in its own file so upstream's vite.config.mts only gains two lines.
import path from "path";
import { fileURLToPath } from "url";

import type { Plugin } from "vite";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const FIREBASE_IMPORT = /(^|\/)firebase$/;

export const selfHostedPlugin = (enabled: boolean): Plugin => ({
  name: "excalidraw-self-hosted",
  enforce: "pre",
  resolveId(source, importer) {
    if (
      !enabled ||
      !importer ||
      !FIREBASE_IMPORT.test(source) ||
      !source.startsWith(".") ||
      importer.includes("node_modules")
    ) {
      return null;
    }
    const resolved = path.resolve(path.dirname(importer), source);
    if (resolved !== path.resolve(appDir, "data/firebase")) {
      return null;
    }
    return path.resolve(appDir, "data/selfHostedStorage.ts");
  },
  transformIndexHtml: {
    order: "post",
    handler(html) {
      if (!enabled) {
        return html;
      }
      return (
        html
          // analytics loader (between its two marker comments)
          .replace(
            /<!-- 100% privacy friendly analytics -->[\s\S]*?<!-- end LEGACY GOOGLE ANALYTICS -->/,
            "",
          )
          // Excalidraw+ auto-redirect
          .replace(
            /<script>(?:(?!<\/script>)[\s\S])*excplus-autoredirect(?:(?!<\/script>)[\s\S])*<\/script>/,
            "",
          )
          // fonts are served locally
          .replace(
            /\s*<link rel="preconnect" href="https:\/\/fonts\.(googleapis|gstatic)\.com"[^>]*\/>/g,
            "",
          )
      );
    },
  },
});
