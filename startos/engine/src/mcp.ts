// Model Context Protocol endpoint (Streamable HTTP transport, stateless,
// JSON responses). Agents connect with the service's API token:
//
//   claude mcp add --transport http excalidraw https://<host>/mcp \
//     --header "Authorization: Bearer <token>"
//
// Tools return compact text (outlines rather than raw scene JSON) and, where
// it helps, a rendered PNG so a multimodal agent can see what it drew.
import { NODE_SHAPES, NAMED_COLORS, STYLES } from "./compile";
import { checkName } from "./store";
import { outlineScene } from "./summary";

import type { DiagramService } from "./service";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PREVIEW_MAX = 1600;

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

const text = (value: unknown): ToolResult["content"][number] => ({
  type: "text",
  text: typeof value === "string" ? value : JSON.stringify(value, null, 1),
});

const STYLE_SCHEMA = {
  type: "string",
  enum: [...STYLES],
  description: "sketch = hand-drawn Excalidraw look (default); clean = crisp lines and a rounded sans font; technical = crisp, square corners, Helvetica-like font",
};

const GRAPH_SCHEMA = {
  type: "object",
  description: "A node/edge spec laid out automatically (layered layout). Prefer this or mermaid over hand-placed elements.",
  properties: {
    direction: { type: "string", enum: ["LR", "RL", "TB", "BT"], description: "flow direction (default LR)" },
    nodes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "your id for the node; reuse it in edges and later edits" },
          label: { type: "string", description: "text shown (defaults to id); \\n for line breaks" },
          shape: { type: "string", enum: [...NODE_SHAPES] },
          color: { type: "string", description: `a name (${Object.keys(NAMED_COLORS).join(", ")}) or hex` },
          group: { type: "string", description: "id of the group (box) the node sits in" },
        },
        required: ["id"],
      },
    },
    edges: {
      type: "array",
      items: {
        type: "object",
        properties: {
          from: { type: "string" },
          to: { type: "string" },
          label: { type: "string" },
          style: { type: "string", enum: ["solid", "dashed", "dotted", "thick"] },
          arrow: { type: "string", enum: ["forward", "back", "both", "none"] },
        },
        required: ["from", "to"],
      },
    },
    groups: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          parent: { type: "string", description: "id of an enclosing group" },
          color: { type: "string" },
        },
        required: ["id"],
      },
    },
  },
  required: ["nodes"],
};

const SOURCE_PROPERTIES = {
  mermaid: {
    type: "string",
    description: "Mermaid source: flowchart, sequenceDiagram, classDiagram, erDiagram, stateDiagram-v2 and the other types Excalidraw's Mermaid import supports. Converted with the same converter as the editor.",
  },
  graph: GRAPH_SCHEMA,
  elements: {
    type: "array",
    description: "Advanced: Excalidraw element skeletons with explicit positions ({type, x, y, width, height, label: {text}, start: {id}, end: {id}, ...}), as accepted by convertToExcalidrawElements.",
    items: { type: "object" },
  },
  style: STYLE_SCHEMA,
  elbow: { type: "boolean", description: "route flowchart/state edges as orthogonal elbow arrows" },
  palette: { type: "string", enum: ["auto", "none"], description: "graph only: auto colors each top-level group (default auto)" },
};

const RENDER_PROPERTIES = {
  dark: { type: "boolean", description: "render in dark theme" },
  maxSize: { type: "number", description: `longest side in pixels (default ${PREVIEW_MAX})` },
  frame: { type: "string", description: "render only this frame (id or name)" },
};

export const TOOLS = [
  {
    name: "create_diagram",
    title: "Create diagram",
    description:
      "Create a diagram from Mermaid source, a node/edge graph spec, or element skeletons, lay it out, and save it on the server as an Excalidraw scene the user can open and edit. Give exactly one of mermaid, graph, elements. Returns the scene outline, layout warnings and (by default) a PNG preview to check the result. Without a name it is only previewed, not saved.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "scene name to save as (letters, digits, spaces, . _ ( ) -)" },
        ...SOURCE_PROPERTIES,
        overwrite: { type: "boolean", description: "replace an existing scene with that name" },
        preview: { type: "boolean", description: "include a PNG preview (default true)" },
      },
    },
    annotations: { destructiveHint: false, idempotentHint: false },
  },
  {
    name: "edit_diagram",
    title: "Edit diagram",
    description:
      "Apply targeted operations to a saved scene by element id (see get_diagram for ids; a node created from a graph spec keeps your id). Ops: update {id, label?, color?, fill?, stroke?, strokeStyle?, fontSize?, link?, opacity?}; move {id, dx/dy or x/y}; resize {id, width?, height?}; delete {id, cascade? (default true: also removes arrows attached)}; connect {from, to, label?, style?, arrow?, elbow?}; add {elements: [skeletons]} (start/end ids may reference existing shapes). Labels re-measure and bound arrows re-route automatically. Operations apply in order, atomically.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        operations: { type: "array", items: { type: "object" } },
        etag: { type: "string", description: "fail if the scene changed since you read this ETag" },
        preview: { type: "boolean", description: "include a PNG preview (default false)" },
      },
      required: ["name", "operations"],
    },
    annotations: { destructiveHint: false },
  },
  {
    name: "update_diagram_source",
    title: "Re-generate diagram",
    description:
      "Re-generate a scene that was created from Mermaid or a graph spec with new source (a fresh layout). Refused if the scene was edited by hand since, unless force is true; the previous version is kept in history.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, ...SOURCE_PROPERTIES, force: { type: "boolean" }, preview: { type: "boolean" } },
      required: ["name"],
    },
    annotations: { destructiveHint: true },
  },
  {
    name: "get_diagram",
    title: "Read diagram",
    description:
      "Read a saved scene. format outline (default) = one line per node/edge/text with ids, labels, positions and colors (compact); summary = the same as JSON; source = the Mermaid/graph it was generated from; scene = the full .excalidraw JSON (large, rarely needed).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, format: { type: "string", enum: ["outline", "summary", "source", "scene"] } },
      required: ["name"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "render_diagram",
    title: "Render diagram",
    description: "Render a saved scene to an image with the editor's own renderer: PNG (returned as an image) or SVG (returned as text).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, format: { type: "string", enum: ["png", "svg"] }, ...RENDER_PROPERTIES },
      required: ["name"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_diagrams",
    title: "List diagrams",
    description: "List saved scenes, optionally filtered by a query matched against names and the text inside the diagrams.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "validate_diagram",
    title: "Check diagram",
    description: "Lint a saved scene: broken bindings, duplicate ids, overlapping shapes, labels overflowing their shapes, low-contrast text, floating arrows. Each issue names the element ids to fix.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "diagram_history",
    title: "Diagram history",
    description: "List the saved revisions of a scene (every save and delete keeps the previous version), or restore one by passing restore: <revision id>.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, restore: { type: "string" } }, required: ["name"] },
    annotations: { destructiveHint: false },
  },
  {
    name: "delete_diagram",
    title: "Delete diagram",
    description: "Delete a saved scene. Its last version stays in history and can be restored with diagram_history.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    annotations: { destructiveHint: true },
  },
];

const INSTRUCTIONS = `Excalidraw diagram server. Workflow: create_diagram (prefer mermaid or graph; the server does layout, text sizing and arrow binding) -> look at the PNG preview and the validation issues -> fix with edit_diagram (by element id) or update_diagram_source -> give the user the openUrl. Use get_diagram (outline) to read an existing scene before editing it. Every change is kept in history.`;

export class McpServer {
  constructor(
    private readonly service: DiagramService,
    private readonly info: { version: string; openUrl: (name: string) => string | undefined },
  ) {}

  private async preview(name: string | undefined, doc: any, wanted: boolean, dark = false) {
    if (!wanted) return [];
    try {
      const rendered = doc
        ? await this.service.renderDocument(doc, { format: "png", maxSize: PREVIEW_MAX, scale: 1, dark })
        : await this.service.render(name!, { format: "png", maxSize: PREVIEW_MAX, scale: 1, dark });
      return [{ type: "image" as const, data: rendered.body.toString("base64"), mimeType: "image/png" }];
    } catch (error: any) {
      return [text(`(no preview: ${error?.message ?? error})`)];
    }
  }

  async callTool(name: string, args: any): Promise<ToolResult> {
    const a = args ?? {};
    switch (name) {
      case "create_diagram": {
        const result = await this.service.create(a);
        const report = {
          saved: result.saved,
          name: (result as any).name,
          etag: (result as any).etag,
          openUrl: (result as any).name ? this.info.openUrl((result as any).name) : undefined,
          elements: result.scene.elements.length,
          validation: result.validation,
        };
        return {
          content: [text(report), text(outlineScene(result.scene)), ...(await this.preview(undefined, result.scene, a.preview !== false))],
          structuredContent: report,
        };
      }
      case "edit_diagram": {
        const result = await this.service.edit(a.name, a.operations, { ifMatch: a.etag });
        const report = { name: result.name, etag: result.etag, results: result.results, validation: result.validation, openUrl: this.info.openUrl(result.name) };
        return { content: [text(report), ...(await this.preview(undefined, result.scene, a.preview === true))], structuredContent: report };
      }
      case "update_diagram_source": {
        const result = await this.service.regenerate(a.name, a);
        const report = { name: (result as any).name, etag: (result as any).etag, openUrl: this.info.openUrl(a.name), validation: result.validation };
        return { content: [text(report), text(outlineScene(result.scene)), ...(await this.preview(undefined, result.scene, a.preview !== false))], structuredContent: report };
      }
      case "get_diagram": {
        if (a.format === "source") return { content: [text(await this.service.source(a.name))] };
        const result: any = await this.service.get(a.name, a.format ?? "outline");
        const head = { name: result.name, etag: result.etag, modified: result.modified, generatedFrom: result.generatedFrom, openUrl: this.info.openUrl(result.name) };
        const body = result.outline ?? result.summary ?? result.scene;
        return { content: [text(head), text(body)] };
      }
      case "render_diagram": {
        const format = a.format === "svg" ? "svg" : "png";
        const rendered = await this.service.render(a.name, { format, dark: a.dark, frame: a.frame, maxSize: a.maxSize ?? (format === "png" ? PREVIEW_MAX : undefined), scale: format === "png" ? 1 : undefined });
        if (format === "svg") return { content: [text(rendered.body.toString("utf8"))] };
        return { content: [{ type: "image", data: rendered.body.toString("base64"), mimeType: "image/png" }, text({ width: rendered.width, height: rendered.height })] };
      }
      case "list_diagrams": {
        const hits = await this.service.store.search(typeof a.query === "string" ? a.query : "", 200);
        return { content: [text(hits.map((h) => ({ ...h, openUrl: this.info.openUrl(h.name) })))] };
      }
      case "validate_diagram":
        return { content: [text(await this.service.validate(a.name))] };
      case "diagram_history": {
        if (a.restore) return { content: [text(await this.service.restore(a.name, a.restore))] };
        return { content: [text(await this.service.store.history(checkName(a.name)))] };
      }
      case "delete_diagram": {
        const name = checkName(a.name);
        const removed = await this.service.store.remove(name);
        if (!removed) return { content: [text(`no scene named "${name}"`)], isError: true };
        return { content: [text({ deleted: name, restorable: true })] };
      }
      default:
        throw Object.assign(new Error(`unknown tool "${name}"`), { rpc: -32602 });
    }
  }

  /** handle one JSON-RPC message; returns the response, or null for notifications */
  async handle(message: any): Promise<any | null> {
    const id = message?.id;
    const isRequest = id !== undefined && id !== null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const error = (code: number, msg: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: msg } });

    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return error(-32600, "invalid JSON-RPC request");
    }
    if (!isRequest) return null; // notifications (initialized, cancelled, ...)

    try {
      switch (message.method) {
        case "initialize": {
          const requested = message.params?.protocolVersion;
          return reply({
            protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "excalidraw-startos", title: "Excalidraw (self-hosted)", version: this.info.version },
            instructions: INSTRUCTIONS,
          });
        }
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          const { name, arguments: args } = message.params ?? {};
          if (!TOOLS.some((t) => t.name === name)) return error(-32602, `unknown tool "${name}"`);
          try {
            return reply(await this.callTool(name, args));
          } catch (err: any) {
            // tool failures are results the agent can read and act on
            return reply({ content: [text(`Error${err?.status ? ` ${err.status}` : ""}: ${err?.message ?? err}`)], isError: true });
          }
        }
        case "resources/list":
          return reply({ resources: [] });
        case "prompts/list":
          return reply({ prompts: [] });
        default:
          return error(-32601, `method not found: ${message.method}`);
      }
    } catch (err: any) {
      return error(-32603, err?.message ?? "internal error");
    }
  }
}
