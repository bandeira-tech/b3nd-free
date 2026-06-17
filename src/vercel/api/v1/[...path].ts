/**
 * HTTP-API node function — handles every `/api/v1/*` route except
 * `/api/v1/content/*` (which belongs to the sibling content function).
 *
 * Mirrors the cloudflare HTTP worker except WS and MCP. WS is dropped
 * because Vercel free-tier doesn't support long-lived upgrades. MCP is
 * dropped because Vercel Edge's bundler keeps `b3nd-move` on a service-
 * wide blocklist (keyed on the package name, not content — confirmed
 * with a fresh-project diagnostic on 2026-06-17, even on b3nd-move
 * 0.18.1 with zero SDK references). Default Node runtime is used
 * (omitting the `config` export).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { httpApi } from "@jsr/bandeira-tech__b3nd-move/http/service";
import { getRig } from "../../lib/rig.js";
import { handle } from "../../lib/cors.js";

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handle(req, res, async (fetchReq) => {
    const url = new URL(fetchReq.url);
    if (url.pathname.startsWith("/api/v1/content/")) {
      return new Response(
        "404: content routes are served by api/v1/content/*\n",
        { status: 404 },
      );
    }
    if (url.pathname.startsWith("/api/v1/mcp")) {
      return new Response(
        "404: MCP not supported on this image — use the cloudflare image\n",
        { status: 404 },
      );
    }
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      return new Response("500: DATABASE_URL not set\n", { status: 500 });
    }
    const { rig } = await getRig(databaseUrl);
    return httpApi(rig, {
      statusMeta: {
        node: "vercel.demo.b3nd",
        image: "vercel.demo.b3nd",
        backend: "neon-postgres",
      },
    })(fetchReq);
  }, "http");
}
