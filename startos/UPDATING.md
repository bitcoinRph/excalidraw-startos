# Updating the upstream version

"Upstream" for this package is the Excalidraw monorepo itself: this repository is a fork of `excalidraw/excalidraw`, and the container image is built from the repo's own root `Dockerfile` (a static build of `excalidraw-app` served by nginx). There is no Docker tag pin — the packaged code is whatever the fork's `master` contains.

## Determining the upstream version

The version marker is the `@excalidraw/excalidraw` editor version at the repo root:

```sh
node -p "require('../packages/excalidraw/package.json').version"
```

Compare against upstream's latest:

```sh
gh release view -R excalidraw/excalidraw --json tagName -q .tagName
```

## Applying the bump

1. Merge the desired upstream state into this fork's `master` (`git fetch https://github.com/excalidraw/excalidraw.git master && git merge FETCH_HEAD`). Most of the wrapper lives in this directory, but the server-scenes integration also touches app code — watch for conflicts in `excalidraw-app/App.tsx` (imports, two command-palette items, the `<ServerScenesDialog>` render) and keep `excalidraw-app/components/ServerScenesDialog.*` and `excalidraw-app/data/serverScenes.ts` (fork-only files, no upstream counterpart).

   The self-hosted build adds a few more touch points:

   - `excalidraw-app/vite.config.mts`: one import, one `selfHostedPlugin(...)` line and the `localFonts` option passed to `woff2BrowserPlugin`; `excalidraw-app/vite-env.d.ts`: `VITE_APP_STORAGE_BACKEND`.
   - `excalidraw-app/data/selfHostedStorage.ts` must keep the same exports as `excalidraw-app/data/firebase.ts`. If upstream changes `firebase.ts` (new exports, changed signatures, different stored format), port the change; `pnpm test:typecheck` and the image build fail loudly if an export goes missing.
   - `excalidraw-app/vite-self-hosted.ts` strips the analytics block from `index.html` by its marker comments and the Excalidraw+ redirect by `excplus-autoredirect`; check the built `index.html` still has no `simpleanalyticscdn`.
   - Excalidraw+ links and promotions are hidden with `isSelfHosted` (`excalidraw-app/app_constants.ts`) in `App.tsx`, `AppMainMenu.tsx`, `AppWelcomeScreen.tsx` and `AppSidebar.tsx`. Upstream often adds new promotions: after a merge, search `excalidraw-app` for `VITE_APP_PLUS_` and gate any new ones.
   - `scripts/woff2/woff2-vite-plugins.js`: the `localFonts` option serves every font from the app's own origin instead of Excalidraw's CDN (set from `vite.config.mts`). Check `grep -rl digitaloceanspaces excalidraw-app/build` finds nothing after a self-hosted build.
   - `excalidraw-app/components/AI.tsx` and `packages/excalidraw/components/TTDDialog/utils/TTDStreamFetch.ts`: the `Authorization` header for the AI bridge.
   - The engine (`startos/engine`) bundles upstream `@excalidraw/element`, `@excalidraw/excalidraw/scene/export`, `data/restore` and `@excalidraw/mermaid-to-excalidraw`. After a merge run `cd startos/engine && npm ci && npm run build && npm test`; failures there mean an upstream API the engine uses changed. If upstream changes the collaboration socket protocol (`excalidraw-app/collab/Portal.tsx`), update `startos/engine/src/collab.ts` to match.

2. Update `version` in `startos/versions/current.ts` to `<editor version>:0` (bump only the `:N` downstream revision for wrapper-only changes), and write the release notes.
3. `make` — then install and verify per the packaging guide before releasing.
