// Bundles the engine (and upstream Excalidraw sources it uses) into a single
// ESM file for Node. Native and optional modules stay external and are
// installed next to the bundle at runtime.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
// esbuild comes from the monorepo's own dev dependencies
const { build } = await import(pathToFileURL(resolve(repo, "node_modules/esbuild/lib/main.js")).href);
const entries = process.argv.slice(2);

await build({
  entryPoints: entries.length ? entries : ["src/main.ts"],
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: false,
  legalComments: "none",
  // workspace packages resolve to their sources, as in the app's own build
  conditions: ["excalidraw-source"],
  alias: { "@excalidraw/excalidraw": resolve(repo, "packages/excalidraw") },
  nodePaths: [resolve(repo, "packages/excalidraw/node_modules"), resolve(repo, "node_modules")],
  external: ["@napi-rs/canvas", "bufferutil", "utf-8-validate"],
  loader: {
    ".woff2": "empty",
    ".scss": "empty",
    ".css": "empty",
    ".png": "empty",
    ".jpg": "empty",
    ".svg": "text",
  },
  define: {
    "import.meta.env": JSON.stringify({ PROD: true, MODE: "production" }),
    "process.env.NODE_ENV": '"production"',
  },
  banner: {
    js: "import { createRequire as __engineCreateRequire } from 'node:module'; const require = __engineCreateRequire(import.meta.url);",
  },
  logLevel: "warning",
});
