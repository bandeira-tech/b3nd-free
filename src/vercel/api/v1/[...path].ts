/**
 * HTTP-API edge function — handles every `/api/v1/*` route except
 * `/api/v1/content/*` (which belongs to the sibling content function).
 *
 * Mirrors the cloudflare HTTP worker: status, receive, read, observe,
 * mcp. WebSocket is intentionally not implemented — Vercel free-tier
 * does not support long-lived upgrades. NDJSON `/api/v1/observe` is
 * the substitute.
 */
export const config = { runtime: "edge" };

import { httpApi } from "@jsr/bandeira-tech__b3nd-move/http/service";
import { mcpHttpApi } from "@jsr/bandeira-tech__b3nd-move/mcp/http/service";
import { getRig } from "../../lib/rig";
import { handle } from "../../lib/cors";

export default async function handler(req: Request): Promise<Response> {
  return handle(req, async () => {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/v1/content/")) {
      return new Response(
        "404: content routes are served by api/v1/content/*\n",
        { status: 404 },
      );
    }
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      return new Response("500: DATABASE_URL not set\n", { status: 500 });
    }
    const { rig } = await getRig(databaseUrl);
    if (url.pathname.startsWith("/api/v1/mcp")) {
      return mcpHttpApi(rig, {
        name: "vercel.demo.b3nd",
        version: "0.1.0",
      })(req);
    }
    return httpApi(rig, {
      statusMeta: {
        node: "vercel.demo.b3nd",
        image: "vercel.demo.b3nd",
        backend: "neon-postgres",
      },
    })(req);
  }, "http");
}
