// Small HTTP helpers: JSON responses, bounded body reading, bearer auth.
import { createHash, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";

import type { IncomingMessage, ServerResponse } from "node:http";

export const send = (
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  let data: Buffer =
    Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const out: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  };
  // compress larger text payloads (scenes, outlines, SVG) when the client allows
  const type = out["content-type"];
  if (
    data.length > 1024 &&
    /json|svg|text|javascript/.test(type) &&
    /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) &&
    !out["content-encoding"]
  ) {
    data = gzipSync(data, { level: 6 });
    out["content-encoding"] = "gzip";
    out.vary = "accept-encoding";
  }
  if (status === 204 || status === 304) {
    res.writeHead(status, out);
    res.end();
    return;
  }
  out["content-length"] = String(data.length);
  res.writeHead(status, out);
  res.end(req.method === "HEAD" ? undefined : data);
};

export const fail = (req: IncomingMessage, res: ServerResponse, status: number, error: string) =>
  send(req, res, status, { error });

export const readBody = (req: IncomingMessage, limit: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(Object.assign(new Error(`body larger than ${limit} bytes`), { status: 413 }));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error(`body larger than ${limit} bytes`), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

export const readJSON = async (req: IncomingMessage, limit: number): Promise<any> => {
  const body = await readBody(req, limit);
  if (!body.length) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw Object.assign(new Error("body is not valid JSON"), { status: 400 });
  }
};

export const makeAuthorizer = (token: string) => {
  const expected = createHash("sha256").update(token).digest();
  return (req: IncomingMessage) => {
    if (!token) return false;
    const header = String(req.headers.authorization ?? "");
    const provided = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!provided) return false;
    // hash both sides so timingSafeEqual gets equal-length buffers
    return timingSafeEqual(createHash("sha256").update(provided).digest(), expected);
  };
};

export const bool = (value: string | null) =>
  value === null ? undefined : !["0", "false", "no", "off", ""].includes(value.toLowerCase());

export const num = (value: string | null) => {
  if (value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw Object.assign(new Error(`"${value}" is not a number`), { status: 400 });
  return n;
};
