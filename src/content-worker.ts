/**
 * Content worker (script `cf-demo-b3nd-content`).
 *
 * Independent script — does not own a DO class. Cross-script-binds to
 * `B3ndDo` defined in the HTTP-API worker (`cf-demo-b3nd`). Forwards
 * only `/api/v1/content/*` requests; anything else is 404'd here.
 */
import { handle, makeForwarder } from "./lib/forward";

interface Env {
  B3ND_DO: DurableObjectNamespace;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/v1/content/")) {
      return new Response(
        "404: this worker only serves /api/v1/content/*\n",
        { status: 404 },
      );
    }
    return handle(request, makeForwarder(env.B3ND_DO), "content");
  },
};
