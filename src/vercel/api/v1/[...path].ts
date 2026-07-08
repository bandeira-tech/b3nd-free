/**
 * HTTP-API edge function — handles every `/api/v1/*` route except
 * `/api/v1/content/*` (which belongs to the sibling content function).
 *
 * Edge runtime. b3nd-move + b3nd-save + b3nd-core are pre-bundled in
 * `lib/b3nd-bundle.js`; the bundle contains no `@jsr/*` strings, so
 * Vercel's Edge blocklist on `b3nd-move` doesn't trip.
 */
export const config = { runtime: "edge" };

import {
  httpApi,
  httpOutputsFrame,
  mcpHttpApi,
  mcpTextJsonStringify,
} from "../../lib/b3nd-bundle.js";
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
        codec: mcpTextJsonStringify(),
        name: "vercel.demo.b3nd",
        version: "0.1.0",
      })(req);
    }
    return httpApi(rig, {
      codec: httpOutputsFrame(),
      statusMeta: {
        node: "vercel.demo.b3nd",
        image: "b3nd-free/vercel",
        backend: "neon-postgres",
      },
    })(req);
  }, "http");
}
