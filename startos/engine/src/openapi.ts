// OpenAPI description of the REST API, served at /api/openapi.json so CLIs,
// agents and code generators can discover it.
import { NODE_SHAPES, STYLES } from "./compile";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ "application/json": { schema } });
const ok = (description: string, schema: unknown = { type: "object" }) => ({ description, content: json(schema) });
const nameParam = { name: "name", in: "path", required: true, schema: { type: "string" }, description: "scene name (file stem, .excalidraw optional)" };
const errors = {
  "400": ok("invalid request", ref("Error")),
  "401": ok("missing or invalid bearer token", ref("Error")),
  "404": ok("no such scene", ref("Error")),
};

const renderQuery = [
  { name: "scale", in: "query", schema: { type: "number", default: 2 }, description: "pixel density (raster formats), 0.1-8" },
  { name: "maxSize", in: "query", schema: { type: "integer" }, description: "cap on the longest side in pixels" },
  { name: "dark", in: "query", schema: { type: "boolean" } },
  { name: "background", in: "query", schema: { type: "string" }, description: '"false" for transparent, or a CSS color' },
  { name: "padding", in: "query", schema: { type: "integer", default: 16 } },
  { name: "frame", in: "query", schema: { type: "string" }, description: "render one frame (id or name)" },
  { name: "embedFonts", in: "query", schema: { type: "boolean", default: true }, description: "svg only" },
];

export const openApiDocument = (version: string) => ({
  openapi: "3.1.0",
  info: {
    title: "Excalidraw (StartOS) API",
    version,
    description:
      "Create, edit, render and validate Excalidraw diagrams on your own server. Diagrams can be written as Mermaid, as a compact graph spec, or as Excalidraw element skeletons; the server lays them out, sizes text, binds arrows and renders PNG/SVG with the editor's own renderer. The same operations are available to AI agents over MCP at /mcp.",
  },
  servers: [{ url: "/" }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "the service's API token (StartOS action: Show API Token)" } },
    schemas: {
      Error: { type: "object", properties: { error: { type: "string" } } },
      Scene: {
        type: "object",
        description: "an .excalidraw document",
        properties: {
          type: { const: "excalidraw" },
          version: { type: "integer" },
          elements: { type: "array", items: { type: "object" } },
          appState: { type: "object" },
          files: { type: "object" },
        },
      },
      GraphSpec: {
        type: "object",
        required: ["nodes"],
        properties: {
          direction: { enum: ["TD", "TB", "BT", "LR", "RL"] },
          nodes: {
            type: "array",
            items: {
              type: "object",
              required: ["id"],
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                shape: { enum: [...NODE_SHAPES] },
                color: { type: "string", description: "palette name (blue, green, ...) or #hex" },
                group: { type: "string" },
              },
            },
          },
          edges: {
            type: "array",
            items: {
              type: "object",
              required: ["from", "to"],
              properties: {
                from: { type: "string" },
                to: { type: "string" },
                label: { type: "string" },
                style: { enum: ["solid", "dashed", "dotted", "thick"] },
                arrow: { enum: ["forward", "back", "both", "none"] },
              },
            },
          },
          groups: {
            type: "array",
            items: { type: "object", required: ["id"], properties: { id: { type: "string" }, label: { type: "string" }, parent: { type: "string" }, color: { type: "string" } } },
          },
        },
      },
      CreateDiagram: {
        type: "object",
        description: "exactly one of mermaid, graph or elements",
        properties: {
          name: { type: "string", description: "save under this name; omit for an unsaved preview" },
          mermaid: { type: "string" },
          graph: ref("GraphSpec"),
          elements: { type: "array", items: { type: "object" }, description: "Excalidraw element skeletons" },
          style: { enum: [...STYLES], default: "sketch" },
          elbow: { type: "boolean", description: "right-angle arrows" },
          palette: { enum: ["auto", "none"], default: "auto" },
          fontSize: { type: "number" },
          overwrite: { type: "boolean" },
        },
      },
      EditOperation: {
        type: "object",
        required: ["op"],
        properties: {
          op: { enum: ["update", "move", "resize", "delete", "connect", "add"] },
          id: { type: "string" },
        },
        additionalProperties: true,
        description: "see the edit_diagram MCP tool for the fields of each op",
      },
      Validation: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          counts: { type: "object" },
          issues: { type: "array", items: { type: "object", properties: { severity: { enum: ["error", "warning", "info"] }, code: { type: "string" }, message: { type: "string" }, ids: { type: "array", items: { type: "string" } } } } },
        },
      },
    },
  },
  paths: {
    "/api/health": { get: { security: [], summary: "liveness, version and enabled features", responses: { "200": ok("ok") } } },
    "/api/scenes": {
      get: {
        summary: "list saved scenes, or search names and text with ?q=",
        parameters: [{ name: "q", in: "query", schema: { type: "string" } }],
        responses: { "200": ok("scenes", { type: "array", items: { type: "object" } }), ...errors },
      },
    },
    "/api/scenes/{name}": {
      parameters: [nameParam],
      get: { summary: "the stored .excalidraw document (ETag; If-None-Match)", responses: { "200": ok("scene", ref("Scene")), "304": { description: "not modified" }, ...errors } },
      put: {
        summary: "save a scene (If-Match for optimistic concurrency)",
        requestBody: { required: true, content: json(ref("Scene")) },
        responses: { "200": ok("replaced"), "201": ok("created"), "412": ok("ETag mismatch", ref("Error")), ...errors },
      },
      delete: { summary: "delete (the last version stays in history)", responses: { "204": { description: "deleted" }, ...errors } },
    },
    "/api/scenes/{name}/outline": { parameters: [nameParam], get: { summary: "compact text outline of nodes, edges and frames", responses: { "200": { description: "outline", content: { "text/plain": { schema: { type: "string" } } } }, ...errors } } },
    "/api/scenes/{name}/summary": { parameters: [nameParam], get: { summary: "structured summary: nodes, edges, frames, bounds", responses: { "200": ok("summary"), ...errors } } },
    "/api/scenes/{name}/source": { parameters: [nameParam], get: { summary: "the Mermaid / graph source a scene was generated from", responses: { "200": ok("source"), ...errors } } },
    "/api/scenes/{name}/validate": { parameters: [nameParam], get: { summary: "check bindings, overlaps, contrast, text fit", responses: { "200": ok("validation", ref("Validation")), ...errors } } },
    "/api/scenes/{name}/render.{format}": {
      parameters: [nameParam, { name: "format", in: "path", required: true, schema: { enum: ["png", "svg", "jpeg", "webp"] } }, ...renderQuery],
      get: { summary: "render with the editor's own renderer and fonts", responses: { "200": { description: "image" }, ...errors } },
    },
    "/api/scenes/{name}/edit": {
      parameters: [nameParam],
      post: {
        summary: "apply edit operations (by element id or node id)",
        requestBody: { required: true, content: json({ type: "object", required: ["operations"], properties: { operations: { type: "array", items: ref("EditOperation") }, style: { enum: [...STYLES] } } }) },
        responses: { "200": ok("edited"), "412": ok("ETag mismatch", ref("Error")), ...errors },
      },
    },
    "/api/scenes/{name}/regenerate": {
      parameters: [nameParam],
      post: { summary: "re-generate from new Mermaid / graph source", requestBody: { content: json(ref("CreateDiagram")) }, responses: { "200": ok("regenerated"), "409": ok("edited by hand since generated", ref("Error")), ...errors } },
    },
    "/api/scenes/{name}/history": { parameters: [nameParam], get: { summary: "saved revisions, newest first", responses: { "200": ok("revisions"), ...errors } } },
    "/api/scenes/{name}/history/{revision}": {
      parameters: [nameParam, { name: "revision", in: "path", required: true, schema: { type: "string" } }],
      get: { summary: "one saved revision", responses: { "200": ok("scene", ref("Scene")), ...errors } },
    },
    "/api/scenes/{name}/restore": {
      parameters: [nameParam],
      post: { summary: "restore a revision", requestBody: { required: true, content: json({ type: "object", required: ["revision"], properties: { revision: { type: "string" } } }) }, responses: { "200": ok("restored"), ...errors } },
    },
    "/api/diagrams": {
      post: {
        summary: "compile Mermaid / graph spec / skeletons into a laid-out scene; saved when name is given",
        requestBody: { required: true, content: json(ref("CreateDiagram")) },
        responses: { "200": ok("preview (unsaved)"), "201": ok("saved"), "409": ok("name taken", ref("Error")), ...errors },
      },
    },
    "/api/render": {
      post: {
        summary: "stateless render: pass a scene, or diagram source, plus render options",
        parameters: [{ name: "format", in: "query", schema: { enum: ["png", "svg", "jpeg", "webp"], default: "png" } }, ...renderQuery],
        requestBody: { required: true, content: json({ oneOf: [{ type: "object", properties: { scene: ref("Scene") } }, ref("CreateDiagram")] }) },
        responses: { "200": { description: "image" }, ...errors },
      },
    },
    "/api/validate": {
      post: { summary: "stateless validation of a scene", requestBody: { required: true, content: json({ type: "object", properties: { scene: ref("Scene") } }) }, responses: { "200": ok("validation", ref("Validation")), ...errors } },
    },
    "/mcp": {
      post: {
        summary: "Model Context Protocol endpoint (Streamable HTTP, JSON-RPC 2.0) for AI agents",
        requestBody: { required: true, content: json({ type: "object" }) },
        responses: { "200": ok("JSON-RPC response"), "202": { description: "notification accepted" }, "401": ok("missing or invalid bearer token", ref("Error")) },
      },
    },
  },
});
