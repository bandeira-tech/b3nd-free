/**
 * HTTP-API worker (script `cf-demo-b3nd`).
 *
 * Owns the `B3ndDo` Durable Object class and forwards every non-content
 * request to the singleton DO instance. Content routes (GET/POST under
 * `/api/v1/content/`) are 404'd here — they belong to the sibling
 * `cf-demo-b3nd-content` worker which cross-script-binds to the same DO.
 */
export { B3ndDo } from "./durable-object";

import { handle, makeForwarder, rateLimited } from "./lib/forward";

interface Env {
  B3ND_NODE_NAME: string;
  B3ND_DO: DurableObjectNamespace;
  /** Optional Rate Limiting binding (see wrangler.open.example.toml). */
  RATE?: RateLimit;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/v1/content/")) {
      return new Response(
        "404: content routes live on cf-demo-b3nd-content\n",
        { status: 404 },
      );
    }
    return handle(
      request,
      rateLimited(env.RATE, makeForwarder(env.B3ND_DO)),
      "http",
    );
  },
};
