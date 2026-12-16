// Local AI bridge for the editor's "Text to diagram" and "Wireframe to code"
// dialogs. excalidraw.com sends these to its hosted AI service; here they go
// to a chat-completions endpoint you run yourself (Ollama, LM Studio,
// llama.cpp server, vLLM, LocalAI, ... anything OpenAI-compatible), so
// prompts and drawings stay on your server.
//
//   POST /api/ai/v1/ai/text-to-diagram/chat-streaming   { messages }
//   POST /api/ai/v1/ai/diagram-to-code/generate-streaming  { texts, image, theme }
//
// Both answer with the SSE format the editor expects:
//   data: {"type":"content","delta":"..."}   ...   data: {"type":"done"}   data: [DONE]
import { readJSON } from "./http";

import type { IncomingMessage, ServerResponse } from "node:http";

export type AiConfig = {
  /** base URL of an OpenAI-compatible API, e.g. http://ollama.embassy:11434/v1 */
  baseUrl: string;
  model: string;
  /** optional bearer key for the endpoint */
  apiKey?: string;
  /** model for diagram-to-code (needs vision); defaults to `model` */
  visionModel?: string;
};

const TEXT_TO_DIAGRAM_SYSTEM = `You turn requests into Mermaid diagrams for Excalidraw.
Reply with Mermaid source only: no prose, no explanation, no code fences.
Supported diagram types: flowchart (preferred), sequenceDiagram, classDiagram, erDiagram.
Rules for flowcharts:
- Start with "flowchart TD" (or LR for pipelines and timelines).
- Short node ids (a, api, db) and quoted labels: api["API gateway"].
- Shapes: ["box"], ("rounded"), {"decision"}, [("database")], (("circle")), [/"input"/].
- Group related nodes with subgraph id["Title"] ... end.
- Label edges only when it adds meaning: a -->|"SQL"| db. Use -.-> for async or optional flows.
- Keep it readable: at most about 30 nodes, labels under 40 characters.
When the user asks for a change, reply with the complete updated diagram.`;

const DIAGRAM_TO_CODE_SYSTEM = `You are a front-end developer. Turn the wireframe image into a single self-contained HTML file with inline CSS (and inline JS only if the wireframe implies interaction).
Reply with the HTML only, starting with <!DOCTYPE html>: no prose and no code fences.
Match the layout, the text and the hierarchy of the wireframe; use a clean, modern style.`;

const MAX_BODY = 12 * 1024 * 1024;
const TIMEOUT_MS = 300_000;

/** the editor shows an error response's body as-is, so errors are plain text */
const plain = (res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers }).end(message);
};

const sse = (res: ServerResponse, payload: unknown) => {
  res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`);
};

/** strip ``` fences a model adds despite instructions */
const stripFences = (text: string) =>
  text.replace(/^\s*```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");

export class AiBridge {
  constructor(private readonly config: AiConfig | null) {}

  get enabled() {
    return !!this.config;
  }

  describe() {
    return this.config
      ? { enabled: true, model: this.config.model, visionModel: this.config.visionModel ?? this.config.model }
      : { enabled: false };
  }

  /** returns false when the path is not an AI route */
  async handle(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
    // parts: ["api", "ai", "v1", "ai", <kind>, <action>]
    if (parts[1] !== "ai") return false;
    const route = parts.slice(2).join("/");
    const kind =
      route === "v1/ai/text-to-diagram/chat-streaming"
        ? "text"
        : route === "v1/ai/diagram-to-code/generate-streaming"
          ? "code"
          : null;
    if (!kind) {
      plain(res, 404, "not found");
      return true;
    }
    if (req.method !== "POST") {
      plain(res, 405, "method not allowed", { allow: "POST" });
      return true;
    }
    if (!this.config) {
      plain(res, 503, "No AI model is configured. In StartOS, run the 'Configure AI Model' action and point it at an OpenAI-compatible server such as Ollama.");
      return true;
    }

    const body = await readJSON(req, MAX_BODY);
    let messages: Array<{ role: string; content: unknown }>;
    let model = this.config.model;
    if (kind === "text") {
      const incoming = Array.isArray(body.messages) ? body.messages : [];
      const turns = incoming
        .filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string")
        .slice(-20)
        .map((m: any) => ({ role: m.role, content: m.content.slice(0, 20_000) }));
      if (!turns.length) {
        plain(res, 400, "messages are required");
        return true;
      }
      messages = [{ role: "system", content: TEXT_TO_DIAGRAM_SYSTEM }, ...turns];
    } else {
      if (typeof body.image !== "string" || !body.image.startsWith("data:image/")) {
        plain(res, 400, "image (data URL) is required");
        return true;
      }
      const texts = Array.isArray(body.texts) ? body.texts.filter((t: unknown) => typeof t === "string").join("\n") : "";
      model = this.config.visionModel ?? this.config.model;
      messages = [
        { role: "system", content: DIAGRAM_TO_CODE_SYSTEM },
        {
          role: "user",
          content: [
            { type: "text", text: `Theme: ${body.theme === "dark" ? "dark" : "light"}.${texts ? `\nText in the wireframe:\n${texts.slice(0, 20_000)}` : ""}` },
            { type: "image_url", image_url: { url: body.image } },
          ],
        },
      ];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    let upstream: Response;
    try {
      upstream = await fetch(`${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model, messages, stream: true }),
        signal: controller.signal,
      });
    } catch (err: any) {
      clearTimeout(timer);
      plain(res, 502, `Cannot reach the AI server at ${this.config.baseUrl}: ${err?.cause?.code ?? err?.message ?? err}`);
      return true;
    }
    if (!upstream.ok || !upstream.body) {
      clearTimeout(timer);
      const detail = (await upstream.text().catch(() => "")).slice(0, 500);
      plain(res, upstream.status === 429 ? 429 : 502, `The AI server answered ${upstream.status}${detail ? `: ${detail}` : ""}`);
      return true;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });

    // relay deltas; models often wrap the answer in fences, so hold back
    // the first characters until we know whether a fence opens the reply
    let pending = "";
    let started = false;
    let finishReason: string | null = null;
    const emit = (delta: string) => {
      if (!delta) return;
      if (!started) {
        pending += delta;
        if (pending.length < 12 && !pending.includes("\n")) return;
        started = true;
        delta = pending.replace(/^\s*```[a-zA-Z]*\s*\n?/, "");
        pending = "";
      }
      sse(res, { type: "content", delta });
    };

    try {
      const decoder = new TextDecoder();
      let buffer = "";
      let tail = "";
      for await (const chunk of upstream.body as any) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let event: any;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }
          if (event.error) throw new Error(event.error.message ?? String(event.error));
          const choice = event.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const delta: string = choice?.delta?.content ?? "";
          // keep a short tail so a closing fence can be dropped at the end
          const text = tail + delta;
          tail = text.slice(-8);
          emit(text.slice(0, -8));
        }
      }
      if (!started) {
        started = true;
        tail = pending + tail;
      }
      const last = stripFences(tail);
      if (last) sse(res, { type: "content", delta: last });
      sse(res, { type: "done", finishReason: finishReason ?? "stop" });
    } catch (err: any) {
      sse(res, { type: "error", error: { message: err?.name === "AbortError" ? "the AI request timed out" : (err?.message ?? String(err)), status: 502 } });
    } finally {
      clearTimeout(timer);
      sse(res, "[DONE]");
      res.end();
    }
    return true;
  }
}
