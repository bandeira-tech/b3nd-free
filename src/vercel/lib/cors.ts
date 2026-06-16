/**
 * Shared CORS + structured logging used by both Vercel Edge functions
 * in this image. Parallel to `forward.ts` in the cloudflare image.
 */
export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,mcp-session-id,authorization",
  "access-control-expose-headers": "mcp-session-id",
  "access-control-max-age": "86400",
};

export function withCors(res: Response): Response {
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

/** Run `fn()` with CORS + structured logging + 500 fallback. */
export async function handle(
  req: Request,
  fn: () => Promise<Response>,
  label: string,
): Promise<Response> {
  const url = new URL(req.url);
  const started = Date.now();
  log({
    kind: "req",
    fn: label,
    method: req.method,
    path: url.pathname,
    query: url.search || undefined,
  });
  if (req.method === "OPTIONS") return preflight();
  try {
    const res = withCors(await fn());
    log({
      kind: "res",
      fn: label,
      method: req.method,
      path: url.pathname,
      status: res.status,
      ms: Date.now() - started,
    });
    return res;
  } catch (err) {
    log({
      kind: "err",
      fn: label,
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
