/**
 * cf.demo.b3nd — B3nd HTTP API node, in-memory backend, accept-everything routes.
 *
 * Wiring:
 *   MemoryStore (b3nd-save) ──► SaveClient[BYTES_ENTITY, mapToBytes]
 *                              └─► Rig.routes { receive, read, observe } @ "**"
 *                                  └─► httpApi (b3nd-move) ──► fetch(request)
 *
 * State lives in the isolate's heap. Cold starts wipe it. That's fine here —
 * this image exists to prove the wiring and exercise transports.
 */
import { connection, Rig } from "@bandeira-tech/b3nd-core";
import { httpApi } from "@bandeira-tech/b3nd-move/http/service";
import {
  mapToBytes,
  SaveClient,
} from "@bandeira-tech/b3nd-save/clients";
import { BYTES_ENTITY } from "@bandeira-tech/b3nd-save";
import { MemoryStore } from "@bandeira-tech/b3nd-save/memory";

interface Env {
  B3ND_NODE_NAME: string;
}

type ApiHandler = (req: Request) => Promise<Response>;

let cached: { api: ApiHandler; node: string } | null = null;

async function buildApi(env: Env): Promise<ApiHandler> {
  const node = env.B3ND_NODE_NAME ?? "cf.demo.b3nd";
  if (cached && cached.node === node) return cached.api;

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

  // b3nd-move's npm build vendors its own copy of b3nd-core (dnt), so the
  // `Rig` constructor we imported is nominally distinct from the one
  // `httpApi` expects. Same runtime shape — cast at this boundary only.
  const api = httpApi(rig as unknown as Parameters<typeof httpApi>[0], {
    statusMeta: { node, image: "cf.demo.b3nd", backend: "memory" },
  });
  cached = { api, node };
  return api;
}

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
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
      const api = await buildApi(env);
      const res = await api(request);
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
