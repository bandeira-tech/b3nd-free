/**
 * Per-isolate cached Rig + PostgresStore over Neon — back on Edge by
 * pre-bundling b3nd-move + b3nd-save + b3nd-core into `b3nd-bundle.js`.
 * Vercel's Edge bundler never resolves a `@jsr/*` specifier and so
 * never fires its blocklist on `b3nd-move`. Neon's serverless driver
 * is Edge-safe by itself.
 *
 * The SqlExecutor adapter is the Postgres analogue of cloudflare's
 * SqliteExecutor: same shape, different driver.
 */
import { Pool } from "@neondatabase/serverless";
import {
  BYTES_ENTITY,
  connection,
  mapToBytes,
  PostgresStore,
  Rig,
  SaveClient,
  type SqlExecutor,
} from "./b3nd-bundle.js";

const TABLE_PREFIX = "b3nd";

interface CachedRig {
  rig: Rig;
}

declare global {
  // eslint-disable-next-line no-var
  var __b3ndRig: Promise<CachedRig> | undefined;
}

async function build(databaseUrl: string): Promise<CachedRig> {
  const pool = new Pool({ connectionString: databaseUrl });

  const executor: SqlExecutor = {
    query: async (sql, args = []) => {
      const res = await pool.query(sql, args as unknown[]);
      return { rows: res.rows, rowCount: res.rowCount ?? undefined };
    },
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx: SqlExecutor = {
          query: async (sql, args = []) => {
            const res = await client.query(sql, args as unknown[]);
            return { rows: res.rows, rowCount: res.rowCount ?? undefined };
          },
          transaction: () => {
            throw new Error("nested transactions are not supported");
          },
        };
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };

  const store = new PostgresStore(TABLE_PREFIX, executor);
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  const client = new SaveClient(mapToBytes, BYTES_ENTITY, store);

  const rig = new Rig({
    routes: {
      receive: [connection(client, ["**"])],
      read: [connection(client, ["**"])],
      observe: [connection(client, ["**"])],
    },
  });
  return { rig };
}

export function getRig(databaseUrl: string): Promise<CachedRig> {
  if (!globalThis.__b3ndRig) globalThis.__b3ndRig = build(databaseUrl);
  return globalThis.__b3ndRig;
}
