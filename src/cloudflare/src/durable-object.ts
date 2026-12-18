/**
 * B3ndDo — single-tenant Durable Object holding the Rig + SqliteStore.
 *
 * One singleton instance ("rig") owns all state. The Worker stays
 * stateless and forwards every request to this DO via `stub.fetch`.
 * The DO exposes the full b3nd surface (HTTP API, content GET/POST,
 * MCP, WebSocket) so the Worker doesn't need to know about routes.
 *
 * Storage: b3nd-save's SqliteStore plugged into `ctx.storage.sql`
 * via a 4-line SqliteExecutor adapter. BYTES_ENTITY is the only
 * provisioned entity — opaque bytes round-trip.
 *
 * Open mode (see ./open-node.ts) is off unless one of its settings is
 * present. When on, an `OpenNode` stands between the transports and
 * the Rig, and the alarm removes what has outlived the TTL.
 */
import { DurableObject } from "cloudflare:workers";
import { connection, Rig } from "@jsr/bandeira-tech__b3nd-core/rig";
import { mapToBytes, SaveClient } from "@jsr/bandeira-tech__b3nd-save/clients";
import { BYTES_ENTITY } from "@jsr/bandeira-tech__b3nd-save";
import {
  generateSqliteSchema,
  SqliteStore,
  type SqliteExecutor,
} from "@jsr/bandeira-tech__b3nd-save/sqlite";
import { httpApi } from "@jsr/bandeira-tech__b3nd-move/http/service";
import { httpOutputsFrame } from "@jsr/bandeira-tech__b3nd-move/codecs/http";
import { wsApi } from "@jsr/bandeira-tech__b3nd-move/ws/service";
import { wsJsonEnvelope } from "@jsr/bandeira-tech__b3nd-move/codecs/ws";
import { mcpHttpApi } from "@jsr/bandeira-tech__b3nd-move/mcp/http/service";
import { mcpTextJsonStringify } from "@jsr/bandeira-tech__b3nd-move/codecs/mcp";
import {
  httpGetContentApi,
  type PayloadResponseMap,
} from "@jsr/bandeira-tech__b3nd-move/http-get-content/service";
import { payloadResponseMap as resmapRaw } from "@jsr/bandeira-tech__b3nd-move/http-get-content/payload-response-map";
import {
  httpPostContentApi,
  type PayloadDecoder,
} from "@jsr/bandeira-tech__b3nd-move/http-post-content/service";
import { payloadDecoder as decoderRaw } from "@jsr/bandeira-tech__b3nd-move/http-post-content/payload-decoder";
import { NotFound } from "@jsr/bandeira-tech__b3nd-move/router/errors";
import {
  openConfig,
  type OpenEnv,
  OpenNode,
  openPatterns,
  openStatusMeta,
} from "./open-node";

// Re-typing: JSR .d.ts emits these as `{}` — runtime is correct.
const resmap = resmapRaw as unknown as {
  raw: (contentType: string) => PayloadResponseMap;
};
const decoder = decoderRaw as unknown as {
  raw: () => PayloadDecoder;
};

const TABLE_PREFIX = "b3nd";

export interface Env extends OpenEnv {
  B3ND_NODE_NAME: string;
  B3ND_DO: DurableObjectNamespace<B3ndDo>;
}

type Handler = (req: Request) => Promise<Response>;

export class B3ndDo extends DurableObject<Env> {
  private readonly rig: Rig;
  /** Null unless an open-mode setting is present. */
  private readonly open: OpenNode | null;
  private readonly httpHandler: Handler;
  private readonly contentGet: Handler;
  private readonly contentPost: Handler;
  private readonly mcpHandler: Handler;
  private readonly wsAttach: ReturnType<typeof wsApi>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    const sql = ctx.storage.sql;

    // Run CREATE TABLE once. `generateSqliteSchema` returns a single
    // CREATE TABLE IF NOT EXISTS statement with comments — strip those
    // and exec the non-empty statements.
    ctx.blockConcurrencyWhile(async () => {
      const ddl = generateSqliteSchema(TABLE_PREFIX);
      const statements = ddl
        .split(";")
        .map((s) =>
          s
            .split("\n")
            .filter((l) => !l.trim().startsWith("--"))
            .join("\n")
            .trim()
        )
        .filter((s) => s.length > 0);
      for (const stmt of statements) sql.exec(stmt);
    });

    const executor: SqliteExecutor = {
      query: (q, args = []) => {
        const cursor = sql.exec(q, ...args);
        return { rows: cursor.toArray() as Record<string, unknown>[] };
      },
      transaction: (fn) => ctx.storage.transactionSync(() => fn(executor)),
    };

    const store = new SqliteStore(TABLE_PREFIX, executor);
    // Provision BYTES_ENTITY so SqliteStore tracks it for status.schema.
    // The DDL above already created the underlying table — provisionEntity
    // only records the schema name on the store.
    void store.provisionEntity(store.entitySupport(BYTES_ENTITY));
    const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);

    // Open mode. `open` is null unless one of its settings is present,
    // and with null `patterns` is ["**"] and `pin` is the Rig itself, as
    // before. A malformed setting throws here, so the node refuses to
    // serve instead of serving unguarded.
    const open = openConfig(env);
    const patterns = openPatterns(open);
    const routes = {
      receive: [connection(client, patterns)],
      read: [connection(client, patterns)],
      observe: [connection(client, patterns)],
    };
    this.rig = new Rig({ routes });
    const guard = open
      ? new OpenNode(
        open,
        this.rig,
        ctx,
        store.entitySupport(BYTES_ENTITY).tableName,
      )
      : null;
    this.open = guard;
    const pin = guard ?? this.rig;
    // Outputs written before a restart, or before a TTL was set, still
    // need their alarm.
    if (guard) ctx.blockConcurrencyWhile(() => guard.arm());

    const node = env.B3ND_NODE_NAME ?? "cf.demo.b3nd";
    this.httpHandler = httpApi(pin, {
      codec: httpOutputsFrame(),
      statusMeta: {
        node,
        image: "b3nd-free/cloudflare",
        backend: "do-sqlite",
        ...openStatusMeta(open, {
          name: node,
          observe: routes.observe.length > 0,
        }),
      },
    });

    const rawEncode = resmap.raw("application/octet-stream");
    this.contentGet = httpGetContentApi(pin, {
      payloadResponseMap: (req, output) => {
        if (output[1] == null) throw new NotFound();
        return rawEncode(req, output);
      },
    });
    this.contentPost = httpPostContentApi(pin, {
      payloadDecoder: decoder.raw(),
    });
    this.mcpHandler = mcpHttpApi(pin, {
      codec: mcpTextJsonStringify(),
      name: "cf.demo.b3nd",
      version: "0.1.0",
    });
    this.wsAttach = wsApi(pin, { codec: wsJsonEnvelope() });
  }

  override async alarm(): Promise<void> {
    await this.open?.alarm();
  }

  override async fetch(request: Request): Promise<Response> {
    if (this.open) {
      const screened = await this.open.screen(request);
      if (screened instanceof Response) return screened;
      request = screened;
    }
    const url = new URL(request.url);

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();
      this.wsAttach(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname.startsWith("/api/v1/mcp")) return this.mcpHandler(request);
    if (url.pathname.startsWith("/api/v1/content/")) {
      return request.method === "POST"
        ? this.contentPost(request)
        : this.contentGet(request);
    }
    return this.httpHandler(request);
  }
}
