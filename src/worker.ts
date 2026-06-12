/**
 * cf.demo.b3nd — B3nd node, in-memory backend, accept-everything routes.
 *
 * Four transports share one Rig and one fetch handler:
 *
 *   GET  /api/v1/status               ─► httpApi              (rig.status)
 *   POST /api/v1/{receive,read,observe} ─► httpApi
 *   GET  /api/v1/content/<uri>        ─► httpGetContentApi    (rig.read, JSON)
 *   POST /api/v1/content/<uri>        ─► httpPostContentApi   (rig.receive)
 *   *    /api/v1/mcp                  ─► mcpHttpApi           (MCP Streamable HTTP)
 *
 * State lives in the isolate's heap. Cold starts wipe it — by design.
 */
import { connection, Rig } from "@jsr/bandeira-tech__b3nd-core";
import { httpApi } from "@jsr/bandeira-tech__b3nd-move/http/service";
import {
  httpGetContentApi,
  type PayloadResponseMap,
} from "@jsr/bandeira-tech__b3nd-move/http-get-content/service";
import { NotFound } from "@jsr/bandeira-tech__b3nd-move/router/errors";
import { payloadResponseMap as resmapRaw } from "@jsr/bandeira-tech__b3nd-move/http-get-content/payload-response-map";
import {
  httpPostContentApi,
  type PayloadDecoder,
} from "@jsr/bandeira-tech__b3nd-move/http-post-content/service";
import { payloadDecoder as decoderRaw } from "@jsr/bandeira-tech__b3nd-move/http-post-content/payload-decoder";
import { mcpHttpApi } from "@jsr/bandeira-tech__b3nd-move/mcp/http/service";

// JSR-published .d.ts emits `payloadResponseMap` / `payloadDecoder` as `{}`
// (upstream b3nd-move type-emit bug; runtime is correct). Re-typing locally.
const resmap = resmapRaw as unknown as {
  json: () => PayloadResponseMap;
  text: (contentType?: string) => PayloadResponseMap;
  raw: (contentType: string) => PayloadResponseMap;
  fromField: (
    name: string,
    init?: { contentType?: string },
  ) => PayloadResponseMap;
  fixed: (init: { contentType?: string }) => PayloadResponseMap;
  byExtension: (
    map: Record<string, PayloadResponseMap>,
  ) => PayloadResponseMap;
  byPayloadField: (
    name: string,
    map: Record<string, PayloadResponseMap>,
  ) => PayloadResponseMap;
};
const decoder = decoderRaw as unknown as {
  json: () => PayloadDecoder;
  text: () => PayloadDecoder;
  raw: () => PayloadDecoder;
  intoField: (
    name: string,
    init?: { keepContentType?: boolean },
  ) => PayloadDecoder;
  byContentType: (
    map: Record<string, PayloadDecoder> & { default?: PayloadDecoder },
  ) => PayloadDecoder;
};
import {
  mapToBytes,
  SaveClient,
} from "@jsr/bandeira-tech__b3nd-save/clients";
import { BYTES_ENTITY } from "@jsr/bandeira-tech__b3nd-save";
import { MemoryStore } from "@jsr/bandeira-tech__b3nd-save/memory";

interface Env {
  B3ND_NODE_NAME: string;
}

type Handler = (req: Request) => Promise<Response>;

interface Stack {
  api: Handler;
  contentGet: Handler;
  contentPost: Handler;
  mcp: Handler;
  node: string;
}

let cached: Stack | null = null;

async function buildStack(env: Env): Promise<Stack> {
  const node = env.B3ND_NODE_NAME ?? "cf.demo.b3nd";
  if (cached && cached.node === node) return cached;

  const store = new MemoryStore();
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);

  const rig = new Rig({
    routes: {
      receive: [connection(client, ["**"])],
      read: [connection(client, ["**"])],
      observe: [connection(client, ["**"])],
    },
  });

  const api = httpApi(rig, {
    statusMeta: { node, image: "cf.demo.b3nd", backend: "memory" },
  });

  // BYTES_ENTITY round-trips opaque bytes only — content-type isn't preserved.
  // POST: request body → Uint8Array → SaveClient wraps as `{payload: bytes}`.
  // GET:  rig.read → SaveClient unwraps to Uint8Array → raw body, octet-stream.
  const rawEncode = resmap.raw("application/octet-stream");
  const contentGet = httpGetContentApi(rig, {
    payloadResponseMap: (req, output) => {
      if (output[1] == null) throw new NotFound();
      return rawEncode(req, output);
    },
  });
  const contentPost = httpPostContentApi(rig, {
    payloadDecoder: decoder.raw(),
  });

  const mcp = mcpHttpApi(rig, { name: "cf.demo.b3nd", version: "0.1.0" });

  cached = { api, contentGet, contentPost, mcp, node };
  return cached;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
}

function pickHandler(stack: Stack, request: Request, url: URL): Handler {
  if (url.pathname.startsWith("/api/v1/mcp")) {
    return stack.mcp;
  }
  if (url.pathname.startsWith("/api/v1/content/")) {
    return request.method === "POST" ? stack.contentPost : stack.contentGet;
  }
  return stack.api;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    log({
      kind: "req",
      method: request.method,
      path: url.pathname,
      query: url.search || undefined,
    });
    try {
      const stack = await buildStack(env);
      const handler = pickHandler(stack, request, url);
      const res = await handler(request);
      log({
        kind: "res",
        method: request.method,
        path: url.pathname,
        status: res.status,
        ms: Date.now() - started,
      });
      return res;
    } catch (err) {
      log({
        kind: "err",
        method: request.method,
        path: url.pathname,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      return new Response("internal error", { status: 500 });
    }
  },
};
