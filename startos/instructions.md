# Excalidraw

You've installed Excalidraw, an open-source virtual whiteboard with a hand-drawn look, together with a diagram engine that lets AI agents and scripts create, edit and render diagrams on your server. Nothing needs configuring: the service starts on its own and is immediately usable.

## Documentation

- [Excalidraw documentation](https://docs.excalidraw.com/): upstream docs for the editor and its features.
- [Excalidraw upstream repo](https://github.com/excalidraw/excalidraw): the source this package builds.

## What you get on StartOS

- **Your own Excalidraw instance**, served from your Start9 server. The page loads nothing from third-party hosts: no analytics, no Google Fonts, no excalidraw.com services.
- **Live collaboration and share links** that run on this server, end-to-end encrypted.
- **A diagram engine for AI agents and scripts**: describe a diagram as Mermaid or as a list of nodes and edges, and the server lays it out, renders it, checks it and saves it.
- **Optional local AI** for the editor's Text to diagram and Wireframe to code dialogs, using a model you run yourself.

## Getting started

1. Open Excalidraw's **Dashboard** tab.
2. Click the **Web UI** interface to open the whiteboard in your browser.
3. Start drawing. Your work is saved automatically as you go.

## Where your drawings live

The canvas you are working on is kept **in your browser's local storage, on the device you're drawing from**. It does not sync between devices, and clearing your browser's site data clears it. Use **Export** (menu → Save to file) for anything important.

To keep drawings on the server (and in StartOS backups), save them as **server scenes**: in the menu or the command palette (Ctrl/Cmd+P), use **Save to server** and **Open from server**. The first use asks for your **API token**: get it from **Actions → Show API Token** and paste it once; your browser remembers it. Every save keeps the previous version, so an agent or a mistake can always be undone.

## Live collaboration and share links

**Live collaboration** (the people icon) and **Share link** work as on excalidraw.com, but through this server. Drawings are encrypted in the browser with a key that stays in the link, so the server only stores ciphertext. Anyone you give a link to must be able to reach your server's Web UI address. Rooms nobody has used for 90 days are removed.

## Connect an AI agent (MCP)

Agents such as Claude Code can create and edit diagrams on this server through the Model Context Protocol. Run **Actions → Connect an AI Agent (MCP)**: it shows a ready-made command with your token. Replace `<address>` with the **Scenes API** address from the Interfaces section and run it, for example:

```sh
claude mcp add --transport http excalidraw https://<scenes-api-address>/mcp \
  --header "Authorization: Bearer <token>"
```

The agent can then:

- **create** diagrams from Mermaid or a compact node/edge spec, in a hand-drawn (sketch), clean or technical style, and sees a PNG preview of each result;
- **check** them: dangling arrows, overlapping shapes, low-contrast colors and text that does not fit are reported back;
- **edit** by node id (relabel, recolor, move, resize, connect, add, delete), **render** PNG or SVG, **search** your scenes by their text, and **restore** earlier versions.

Each diagram it saves comes with a link that opens it in the Web UI.

## Local AI in the editor (optional)

The editor's **Text to diagram** and **Wireframe to code** dialogs can use a model you run yourself. Run **Actions → Configure AI Model** and enter the address of any OpenAI-compatible server (for Ollama: `http://<host>:11434/v1`) and a model name. Your prompts and drawings go only to that server. The dialogs need the same API token as server scenes. Leave the address empty to turn AI off.

## Scenes API (for CLIs and scripts)

Everything above is also a REST API on the **Scenes API** interface (the Web UI proxies it at `/api` too). Every request except `/api/health` needs the bearer token from **Actions → Show API Token**; rotate it any time with **Actions → Rotate API Token**. The full description is at `/api/openapi.json`.

```sh
BASE=https://<scenes-api-address>   # no trailing slash
TOKEN=<from Show API Token>
AUTH="Authorization: Bearer $TOKEN"

# create a diagram from Mermaid and save it as "pipeline"
curl -H "$AUTH" -H 'content-type: application/json' $BASE/api/diagrams \
  -d '{"name":"pipeline","style":"clean","mermaid":"flowchart LR\n a[Ingest] --> b{Valid?}\n b -->|yes| c[(Store)]"}'

curl -H "$AUTH" -o pipeline.png "$BASE/api/scenes/pipeline/render.png"   # render (also .svg .jpeg .webp)
curl -H "$AUTH" $BASE/api/scenes/pipeline/outline                        # compact text outline
curl -H "$AUTH" $BASE/api/scenes/pipeline/validate                       # quality checks
curl -H "$AUTH" "$BASE/api/scenes?q=postgres"                            # search
curl -H "$AUTH" -T drawing.excalidraw -X PUT $BASE/api/scenes/drawing    # upload a file
curl -H "$AUTH" -o drawing.excalidraw $BASE/api/scenes/drawing           # download
curl -H "$AUTH" $BASE/api/scenes/drawing/history                         # saved versions
```

Scene names may contain letters, digits, spaces and `. _ ( ) -` (up to 128 characters).

## Backups

StartOS backups include your server scenes with their history, collaboration rooms and share links, the API token and the AI settings. The per-browser canvas is not on the server: save or export anything important.

## Limitations

- **Excalidraw+ features** (cloud workspaces, comments, presentations) belong to the commercial excalidraw.com service and are not part of this package; their links and promotions are hidden.
- **The public library browser** ("Browse libraries") still links to libraries.excalidraw.com.
- Diagram shapes come from Excalidraw: hexagon and database nodes are drawn as rectangles.
