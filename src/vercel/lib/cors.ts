/**
 * Shared CORS + structured logging + Node↔fetch adapter for the two
 * Vercel Node functions in this image.
 *
 * Vercel Node runtime hands handlers a Node `IncomingMessage` /
 * `ServerResponse`. b3nd-move handlers are written against the Web
 * fetch standard (`Request` in, `Response` out). `handle()` bridges
 * the two: it wraps the inbound IncomingMessage as a `Request`, runs
 * the inner fetch-style function, then streams the resulting
 * `Response` back to the ServerResponse.
 *
 * Parallel to `forward.ts` in the cloudflare image — same CORS +
 * logging story, just with the extra IncomingMessage adapter the
 * cloudflare side doesn't need.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,mcp-session-id,authorization",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

export function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

async function bufferBody(req: IncomingMessage): Promise<Uint8Array | undefined> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function toFetchRequest(req: IncomingMessage): Promise<Request> {
  const host = req.headers.host ?? "localhost";
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined) ?? "https";
  const url = `${proto}://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else headers.set(k, v);
  }
  const body = await bufferBody(req);
  return new Request(url, {
    method: req.method ?? "GET",
    headers,
    body: body ? (body as BodyInit) : undefined,
  });
}

async function sendResponse(
  res: ServerResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * Bridge: take a Node req/res pair, hand the inner function a fetch
 * `Request`, send its `Response` back over the ServerResponse. Adds
 * CORS to every response and OPTIONS preflight.
 */
export async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  fn: (fetchReq: Request) => Promise<Response>,
  label: string,
): Promise<void> {
  const started = Date.now();
  const path = (req.url ?? "/").split("?")[0];
  log({
    kind: "req",
    fn: label,
    method: req.method,
    path,
  });
  if (req.method === "OPTIONS") {
    await sendResponse(res, preflightResponse());
    return;
  }
  try {
    const fetchReq = await toFetchRequest(req);
    const out = await fn(fetchReq);
    await sendResponse(res, out);
    log({
      kind: "res",
      fn: label,
      method: req.method,
      path,
      status: out.status,
      ms: Date.now() - started,
    });
  } catch (err) {
    log({
      kind: "err",
      fn: label,
      method: req.method,
      path,
      ms: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
    res.statusCode = 500;
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    res.end("internal error");
  }
}
