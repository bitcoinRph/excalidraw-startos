<p align="center">
  <img src="icon.svg" alt="Excalidraw Logo" width="21%">
</p>

# Excalidraw on StartOS

> Everything not listed in this document should behave the same as upstream Excalidraw. If a feature, setting, or behavior is not mentioned here, the upstream documentation is accurate and fully applicable — see <https://docs.excalidraw.com/>.

[Excalidraw](https://github.com/excalidraw/excalidraw) is an open-source virtual whiteboard with a hand-drawn aesthetic. This repository is a fork of the upstream Excalidraw monorepo with a StartOS service package added in this `startos/` directory: the package builds the repository's own `Dockerfile` (a static build of `excalidraw-app` served by nginx) into a `.s9pk` installable on a Start9 server.

- **Upstream repo:** <https://github.com/excalidraw/excalidraw>
- **Wrapper repo:** <https://github.com/bitcoinRph/excalidraw-startos>

---

## Repository layout

Unlike most StartOS wrapper repos, the upstream source is not a submodule — this repo _is_ the upstream source (a fork), and the StartOS packaging lives entirely in `startos/`. The image is built from the repo root's `Dockerfile` (`dockerBuild` with `workdir: '..'`), so an upstream update is a merge from `excalidraw/excalidraw` plus a version bump in `startos/startos/versions/current.ts`.

## Building

With the [StartOS packaging environment](https://docs.start9.com/packaging) (start-cli, docker, node/npm, squashfs-tools) installed, initialize a packaging workspace once at the repo root, then build from `startos/`:

```sh
start-cli s9pk init-workspace .   # once, in the repo root (see StartOS compatibility below)
cd startos
npm ci
make x86        # excalidraw_x86_64.s9pk — or: make arm (aarch64), make (both)
make install    # upload to the device configured in .startos/config.yaml
```

The static site is built on the host platform inside the build stage (`FROM --platform=${BUILDPLATFORM}`), so cross-arch packing does not emulate the node build — only the tiny nginx runtime stage is per-arch.

### CI releases

The `.github/workflows/release-s9pk.yml` workflow builds both `.s9pk`s and publishes them as a GitHub release on every push to `master` that touches the package (the `startos/` wrapper, the `Dockerfile`, or the app source), and can also be run manually via workflow dispatch. Releases are keyed to the package version in `startos/startos/install/versions/` (tag `v<version>` with `:` mapped to `_`): bumping the version creates a new release, while other changes rebuild and refresh the current release's assets. Set a `DEV_KEY` repository secret (a StartOS developer key PEM) to sign CI builds with a stable identity; without it each run signs with an ephemeral key, which is fine for sideloading.

### StartOS compatibility

This wrapper follows the official packaging guide's current template (`start-cli s9pk init-package`): **`@start9labs/start-sdk` 2.0.9** (the current `start-sdk/v2.0.9` release), whose build system (`s9pk.mk`) ships inside the SDK npm package. It stamps `osVersion: 0.4.0-beta.10` into the manifest, so the package installs on StartOS **0.4.0-beta.10 or newer** — including the released 0.4.0.x line.

Pack with the **latest `start-cli/*` release** from `Start9Labs/start-technologies` (installer: `curl -fsSL https://start9.com/start-cli/install.sh | sh`). Do **not** use the CLI binary attached to other components' releases (e.g. the plain `v0.4.0-beta.*` tags) — it packs an older s9pk layout.

Packing requires a **packaging workspace** in the repo root (the parent of this directory): `start-cli s9pk init-workspace .` provisions `.startos/` with the build signing key (git-ignored — never commit it). If the scaffolded `.startos/config.yaml` contains the placeholder `host: http://dev-vm.local`, comment it out (or set your real device) — the placeholder resolves nowhere and fails bare `start-cli` commands (fixed in start-cli 1.1.1).

## Image and Container Runtime

| Property      | Value                                                                     |
| ------------- | ------------------------------------------------------------------------- |
| Image         | Built from `../Dockerfile` (static app + nginx runtime + node for the engine) |
| Architectures | x86_64, aarch64                                                            |

| Daemon    | Command                                    | Purpose                                             |
| --------- | ------------------------------------------ | --------------------------------------------------- |
| `api`     | `node /usr/lib/excalidraw-engine/main.mjs` | The engine (`startos/engine`): scenes API, diagram compiler/renderer, MCP, collaboration relay and storage, AI bridge |
| `primary` | `nginx -g 'daemon off;'`                   | Serves the app (precompressed, cached); proxies `/api/`, `/mcp` and `/socket.io/` to the engine |

Both daemons share the single `excalidraw-sub` subcontainer (so nginx reaches the engine on localhost); `primary` requires `api`.

The web app is built with `VITE_APP_STORAGE_BACKEND=self-hosted` (see `excalidraw-app/vite-self-hosted.ts`): imports of `data/firebase` resolve to `data/selfHostedStorage.ts`, collaboration and share links point at the engine, and `index.html` drops the analytics script, the Excalidraw+ redirect and the Google Fonts preconnects, fonts are served from the app itself, and Excalidraw+ links and promotions are hidden. Source maps are removed and text assets are gzipped at build time.

## Volume and Data Layout

| Volume    | Mount Point         | Purpose                                             |
| --------- | ------------------- | --------------------------------------------------- |
| `main`    | `/data`             | `/data/scenes/*.excalidraw` server scenes, with `.history/` (25 revisions per scene) and `.meta/` (generation source); `/data/shared/` encrypted collaboration rooms, files and share links |
| `startos` | _(never mounted)_   | `store.json`: the generated API token and the AI settings |

The browser canvas itself still lives in the **browser's** local storage on the client device; only scenes explicitly saved to the server (via the app's command palette or the API) are stored in `main`.

## Engine (Scenes API, diagrams, MCP)

`startos/engine` is a TypeScript service bundled with esbuild into one ESM file, together with the upstream element, layout and export code it uses, so server renders and generated scenes match the editor exactly. Its only runtime dependency outside the bundle is `@napi-rs/canvas` (native, installed for musl per architecture). It listens on port 3040 on all container interfaces. StartOS exposes it as the **Scenes API** interface; nginx also proxies it on the UI port.

Private routes need `Authorization: Bearer <token>` and fail closed (503) without a configured token. The OpenAPI description is served at `/api/openapi.json`.

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/health` | GET | Liveness, version, enabled features (no auth) |
| `/api/scenes` | GET | List scenes; `?q=` searches names and text |
| `/api/scenes/<name>` | GET, PUT, DELETE | Scene document; ETag, `If-None-Match`, `If-Match` (412) |
| `/api/scenes/<name>/render.(png\|svg\|jpeg\|webp)` | GET | Render (`scale`, `maxSize`, `dark`, `background`, `padding`, `frame`, `embedFonts`) |
| `/api/scenes/<name>/(outline\|summary\|source\|validate\|history)` | GET | Text outline, structured summary, generation source, quality checks, revisions |
| `/api/scenes/<name>/(edit\|regenerate\|restore)` | POST | Edit operations by id; re-layout from new source; restore a revision |
| `/api/diagrams` | POST | Compile Mermaid / graph spec / skeletons (saved when `name` is given) |
| `/api/render`, `/api/validate` | POST | Stateless render / validation |
| `/mcp`, `/api/mcp` | POST | MCP (Streamable HTTP, stateless JSON-RPC): `create_diagram`, `edit_diagram`, `update_diagram_source`, `get_diagram`, `render_diagram`, `list_diagrams`, `validate_diagram`, `diagram_history`, `delete_diagram` |
| `/api/ai/v1/ai/...` | POST | Editor AI dialogs, streamed from the configured OpenAI-compatible server |
| `/api/rooms/<id>`, `/api/files/...`, `/api/v2/...` | GET, PUT, POST | Collaboration rooms, files, share links: **public**, ciphertext only, size-capped, rate-limited, quota-bound |
| `/socket.io/` | WebSocket | Live-collaboration relay (excalidraw-room protocol) |

Tests: `cd startos/engine && npm ci && npm run build && npm test` (end-to-end against the built bundle; fonts come from `excalidraw-app/build` when present).

The web app integrates with the scenes routes ("Save to server" / "Open from server": `excalidraw-app/components/ServerScenesDialog.tsx`, `excalidraw-app/data/serverScenes.ts`); the commands appear only when `/api/health` responds.

## File Models

| File                       | Volume    | Contents                             |
| -------------------------- | --------- | ------------------------------------ |
| `store.json` (`storeJson`) | `startos` | `apiToken` (generated on first init); `ai` (`baseUrl`, `model`, `visionModel`, `apiKey`) from Configure AI Model |

## Dependencies

None.

## Network Access and Interfaces

| Interface  | Id    | Type | Port | Description                                      |
| ---------- | ----- | ---- | ---- | ------------------------------------------------ |
| Web UI     | `ui`  | ui   | 80   | The web interface of Excalidraw                  |
| Scenes API | `api` | api  | 3040 | Dedicated API interface for CLIs/scripts; Web UI also proxies `/api` |

The Web UI and Scenes API are exported from separate MultiHost origins so StartOS surfaces a distinct API address/port for CLI use.

## Installation and First-Run Flow

Nothing to configure: install, start, open the address, draw. The API token is generated automatically on first init (`startos/init/apiToken.ts`); users only need it if they use the scenes API or the in-app server-scenes commands (**Show API Token** action).

## Actions

| Action             | Id                 | Behavior                                        |
| ------------------ | ------------------ | ----------------------------------------------- |
| Show API Token     | `show-api-token`   | Displays the stored token (masked, copyable)    |
| Connect an AI Agent (MCP) | `connect-agent` | Shows the `claude mcp add` command with the token filled in |
| Configure AI Model | `configure-ai`     | Sets (or clears) the OpenAI-compatible server and model for the editor's AI dialogs; the engine restarts |
| Rotate API Token   | `rotate-api-token` | Generates + stores a new token, returns it; the engine restarts via the reactive store read in `main.ts` |

## Tasks

None.

## Health Checks

| Check     | Displayed       | Method                 |
| --------- | --------------- | ---------------------- |
| `api`     | "Scenes API"    | Port 3040 is listening (the engine) |
| `primary` | "Web Interface" | Port 80 is listening   |

## Backups and Restore

`sdk.Backups.ofVolumes('main', 'startos')`: backups contain the server scenes with their history, collaboration rooms and share links, the API token and the AI settings. The per-browser canvas is still client-side and never in backups.

## Limitations and Differences

1. **The live canvas is client-side.** Only explicitly saved server scenes persist on the server; the working canvas remains in browser storage.
2. **Excalidraw+** (the commercial cloud offering) is not part of the open-source app; the self-hosted build hides its links, promotions, sidebar tabs and export options (`isSelfHosted` in `excalidraw-app/app_constants.ts`).
3. **Library browsing** still opens libraries.excalidraw.com.
4. **Shapes**: generated hexagon and database nodes render as rectangles (Excalidraw has no such shapes).

---

## Quick Reference for AI Consumers

```yaml
package_id: excalidraw
image: built from ../Dockerfile (dockerBuild, workdir '..')
architectures:
  - x86_64
  - aarch64
subcontainers:
  - excalidraw-sub # shared by both daemons
daemons:
  - api # node /usr/lib/excalidraw-engine/main.mjs (port 3040)
  - primary # nginx, requires api
volumes:
  main: /data # /data/scenes (+ .history, .meta), /data/shared (collaboration)
  startos: null # store.json (apiToken), never mounted
file_models:
  - store.json # { apiToken, ai } on the startos volume
startos_managed_env_vars:
  - EXCALIDRAW_API_TOKEN # from store.json, into the engine
  - EXCALIDRAW_API_PORT # 3040
  - EXCALIDRAW_API_DATA # /data/scenes
  - EXCALIDRAW_SHARED_DATA # /data/shared
  - EXCALIDRAW_WEB_ROOT # /usr/share/nginx/html (fonts for rendering)
  - EXCALIDRAW_AI_BASE_URL / _MODEL / _VISION_MODEL / _API_KEY # from store.json ai
mcp_endpoint: <api or ui address>/mcp # bearer token
dependencies: []
interfaces:
  ui: { type: ui, port: 80 }
  api: { type: api, port: 3040, auth: bearer token }
actions:
  - show-api-token
  - connect-agent
  - configure-ai
  - rotate-api-token
tasks: []
health_checks:
  - api # displayed "Scenes API"
  - primary # displayed "Web Interface"
```


## Server scene UI links

CLI-created diagrams remain stored in the StartOS scenes API. For easy human review, use `excalidraw-cli open-url <scene>` to print a Web UI link like `/?serverScene=<scene>`; the UI opens that server-stored scene, asks before replacing an active canvas, and keeps the scene name as the save-back target. Public excalidraw.com links are optional exports, not the source of truth.
