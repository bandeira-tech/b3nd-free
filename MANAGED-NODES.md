# Using b3nd to manage b3nd — the path to runtime rig composition

What it would look like to drive runtime changes on the deployed CF
nodes the same way `b3nd/libs/b3nd-managed-node` already drives
container-based nodes. Goal: add/remove peers, swap backends, and
compose new Protocol Interface Nodes (PINs) onto the rig **without
redeploying the Worker**.

## What's already in `b3nd/libs/b3nd-managed-node`

A node holds three runtime-mutable pieces of state, each stored as a
b3nd record under canonical mutable URIs:

| What                | URI                                                  | Carries                                |
|---------------------|------------------------------------------------------|----------------------------------------|
| Operator config     | `mutable://accounts/{opKey}/nodes/{nodeId}/config`   | signed + encrypted `ManagedNodeConfig` |
| Node status         | `mutable://accounts/{nodeKey}/status`                | signed + encrypted heartbeat           |
| Software update     | `mutable://accounts/{opKey}/nodes/{nodeId}/update`   | signed `ModuleUpdate` (module specs)   |

The `config-watcher.ts` polls the config URI, decrypts/verifies, and
calls `onConfigChange` when it sees a new record. `update-protocol.ts`
does the same for module updates. The runner reacts: rebuilds the
client list, restarts the HTTP server, swaps in new modules.

Three properties make this work:
1. **Identity is the address.** A config "for node X" is whatever the
   operator's key signs under that node's URI — readable by anyone,
   actionable only by the holder of the node's private key.
2. **The control plane is b3nd itself.** No special gRPC or REST API;
   the operator writes config records like any other client.
3. **The runner is the only thing that needs the private key.** Public
   readers see encrypted blobs.

## How to apply this to the CF DO node

The piece that does need to change *isn't* the Worker (Workers can't
hot-reload code at runtime — every deploy is a new bundle). It's the
**Rig instance inside the DO**. The DO is "always-on" (or close
enough); it can subscribe to config changes and rebuild its
`routes` map on the fly.

### Topology

```
                           ┌────────────────────────────┐
operator (CLI / webrig)  ─►│ config node                │
  rig.receive([config])    │  (memory / another DO /    │
                           │   any b3nd node — just     │
                           │   has to be reachable)     │
                           └────────────────────────────┘
                                       ▲ observe
                                       │
                           ┌────────────────────────────┐
                           │ B3ndDo (the deployed node) │
                           │  ─ owns its rig            │
                           │  ─ owns its identity key   │
                           │  ─ subscribes to config    │
                           │    URI via observe         │
                           │  ─ on change → rebuild     │
                           │    rig.routes              │
                           └────────────────────────────┘
```

The config node is just another b3nd node. It can be a memory store
running in the operator's CLI, a second DO singleton, or any HTTP
node. The deployed DO needs only the URL + the operator's pubkey to
verify signatures.

### What lives in the rig

The rig that the DO holds today:

```ts
new Rig({
  routes: {
    receive: [connection(saveClient, ["**"])],
    read:    [connection(saveClient, ["**"])],
    observe: [connection(saveClient, ["**"])],
  },
})
```

One client (the SqliteStore-backed SaveClient), three routes, a single
catch-all pattern. To compose PINs at runtime, the routes need to grow
arrays of connections, each with its own pattern, picked from the
config:

```ts
{
  routes: {
    receive: [
      connection(saveClient,      ["**"]),                     // local persistence
      connection(peerHttpClient,  ["mutable://app/**"]),       // forward to a peer
      connection(consoleClient,   ["audit://**"]),             // sink to logs
    ],
    read: [connection(saveClient, ["**"])],
    observe: [
      connection(saveClient,      ["**"]),
      connection(peerWsClient,    ["events://**"]),            // subscribe upstream
    ],
  },
}
```

The DO already knows how to do this — `connection()` and `Rig` are
the same primitives that b3nd-web-rig uses to wire its in-browser rig.
Adding a watcher that recomputes this from a `BackendSpec[]` /
`PeerSpec[]` list is straightforward.

## Concrete steps (smallest viable first)

### 1. Give the DO an identity + operator pubkey

Two CF secrets: `B3ND_NODE_PRIVKEY_HEX` (node's signing+encryption
key) and `B3ND_OPERATOR_PUBKEY_HEX`. Set via wrangler:

```sh
echo "<hex>" | env -u CLOUDFLARE_API_TOKEN npx wrangler secret put B3ND_NODE_PRIVKEY_HEX
echo "<hex>" | env -u CLOUDFLARE_API_TOKEN npx wrangler secret put B3ND_OPERATOR_PUBKEY_HEX
```

The DO reads them in its constructor.

### 2. Wire a config-watcher in the DO

In `src/durable-object.ts`, after building the rig:

```ts
import { createConfigWatcher } from "@bandeira-tech/b3nd-managed-node/config-watcher";

const watcher = createConfigWatcher({
  // The config node — could be the same SaveClient if you store config
  // locally, or an HttpClient pointed at a separate control-plane node.
  configClient: new HttpClient({ url: env.B3ND_CONFIG_NODE_URL }),
  operatorPubKeyHex: env.B3ND_OPERATOR_PUBKEY_HEX,
  nodeId: "cf-demo-b3nd",
  intervalMs: 60_000,
  onConfigChange: async (cfg) => {
    this.rig = rebuildRig(cfg, store, env);   // see below
  },
});
ctx.blockConcurrencyWhile(() => watcher.start());
```

DOs are durable enough for this — the alarm API can replace the timer
to avoid burning CPU between polls (one alarm per DO at a time).

### 3. `rebuildRig` — composition from config

```ts
function rebuildRig(cfg: ManagedNodeConfig, localStore: SqliteStore, env: Env): Rig {
  const localClient = new SaveClient(mapToBytes, BYTES_ENTITY, localStore);

  const peerConns = (cfg.peers ?? []).flatMap((p) => {
    const c = new HttpClient({ url: p.url });
    const conns = [];
    if (p.direction !== "pull") conns.push(connection(c, ["**"]));   // outgoing
    if (p.direction !== "push") /* observe back, see below */ ;
    return conns;
  });

  return new Rig({
    routes: {
      receive: [connection(localClient, ["**"]), ...peerConns],
      read:    [connection(localClient, ["**"])],
      observe: [connection(localClient, ["**"]), ...peerObserveConns],
    },
  });
}
```

The `httpApi(rig)` / `wsApi(rig)` handlers don't need to know the rig
changed — but the *previous* handlers hold the old `rig` reference.
Two options:

- **Indirect via getter**: `httpApi` and `wsApi` take a `() => Rig`
  closure (small upstream change to b3nd-move). Cleanest.
- **Rewrap on each change**: rebuild the handlers when the rig
  changes, swap the cached values. Works today without upstream
  changes — just `this.httpHandler = httpApi(this.rig, opts)` inside
  `onConfigChange`.

Either path takes ~30 lines.

### 4. Operator writes config from anywhere

```ts
// operator-side (Deno CLI, webrig form, anywhere with the operator key)
import { Identity } from "@jsr/bandeira-tech__b3nd-core/identity";
import { HttpClient } from "@jsr/bandeira-tech__b3nd-move/http/client";

const op = await Identity.fromExport(opExport);
const config: ManagedNodeConfig = {
  configVersion: 1,
  nodeId: "cf-demo-b3nd",
  // ...
  peers: [{ url: "https://other.workers.dev", direction: "bidirectional" }],
};

const enc = await op.encryptToHex(config, nodePubkeyHex);   // for the node only
const sig = await op.sign(enc);
const uri = `mutable://accounts/${op.pubkey}/nodes/cf-demo-b3nd/config`;

const client = new HttpClient({ url: configNodeUrl });
await client.receive([[uri, { encrypted: enc, signature: sig }]]);
```

Within `intervalMs`, the DO sees the new record, decrypts it,
rebuilds the rig, and the next request flows through the new
composition. Webrig can host this form right next to the explorer.

## What this gives you

- **Add a peer without redeploying** — operator publishes a new
  config with one more entry in `peers`. The DO picks it up, opens
  the connection, starts forwarding.
- **Hot-swap a sub-pattern's target** — point `audit://**` from a
  console sink to a real log node.
- **Multi-tenant from one Worker** — instead of a singleton DO, use
  `getByName(tenantId)`; each DO subscribes to its tenant's config
  URI. Same code, n parallel rigs.
- **The webrig becomes an admin console** — same `receive` it already
  uses to write data writes signed configs to `mutable://…/config`.

## What it doesn't give you

- **Code updates.** `update-protocol.ts` exists for nodes that can
  `dynamic-import` new module code. CF Workers can't. To update
  Worker code you still go through `wrangler deploy`. Updates that
  amount to *configuration* (peers, patterns, backends, schema
  modules served from URLs) work fine; updates that require new
  imports do not.
- **A standalone control plane.** The config node is still a b3nd
  node and still needs deploying somewhere. The cheapest path is
  letting cf-demo-b3nd's own DO double as the config store (writes to
  `mutable://accounts/{op}/nodes/{nodeId}/config` land in the same
  SQLite), so the operator's `client.receive` and the DO's
  config-watcher hit the same place. The watcher just reads from
  `this.rig` instead of an external HttpClient.

## When to do this

Not today. It's two days of work and there are zero PINs to compose
right now. Worth doing when:

- A second deployable node exists and the two should peer.
- You want webrig forms to add backends/peers to a live node without
  a redeploy cycle.
- A protocol ships that needs per-tenant routing (each DO sees a
  different `peers` list).

The architecture above is the path; the file map under
`~/ws/b3nd/libs/b3nd-managed-node/` already has 90% of the helpers
(`config-watcher`, `update-protocol`, `node-builder`, `validators`).
The new code is the **DO-side adaptation** — secrets in env,
durable-alarm instead of setInterval, the `rebuildRig` function,
and the handler-rebind dance.
