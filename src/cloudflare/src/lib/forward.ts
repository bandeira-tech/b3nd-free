/**
 * Shared CORS + DO forwarding helpers used by both Workers in this
 * image (HTTP-API worker and Content worker). The B3ndDo singleton
 * lives in the HTTP worker (script `cf-demo-b3nd`); the Content
 * worker cross-script-binds to the same DO class.
 */
export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,mcp-session-id,authorization",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

export function withCors(res: Response): Response {
  if (res.status === 101) return res; // upgrade response — leave it alone
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) h.set(k, v);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: h,
  });
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

export type Forwarder = (req: Request) => Promise<Response>;

export function makeForwarder(
  ns: DurableObjectNamespace,
  instance = "rig",
): Forwarder {
  return (req) => ns.get(ns.idFromName(instance)).fetch(req);
}

/** Run `forward(req)` with CORS + structured logging + 500 fallback. */
export async function handle(
  req: Request,
  forward: Forwarder,
  workerLabel: string,
): Promise<Response> {
  const started = Date.now();
  const url = new URL(req.url);
  log({
    kind: "req",
    worker: workerLabel,
    method: req.method,
    path: url.pathname,
    query: url.search || undefined,
  });
  if (req.method === "OPTIONS") return preflight();
  try {
    const res = withCors(await forward(req));
    log({
      kind: "res",
      worker: workerLabel,
      method: req.method,
      path: url.pathname,
      status: res.status,
      ms: Date.now() - started,
    });
    return res;
  } catch (err) {
    log({
      kind: "err",
      worker: workerLabel,
      method: req.method,
      path: url.pathname,
      ms: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
    return new Response("internal error", {
      status: 500,
      headers: CORS_HEADERS,
    });
  }
}
