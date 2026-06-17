/**
 * Per-isolate cached Rig + PostgresStore over a plain `pg.Pool`.
 *
 * Node-runtime function — Vercel Edge's bundler maintains a
 * service-wide blocklist on `@jsr/bandeira-tech__b3nd-move` (keyed on
 * the package name, not its content), so Edge is unreachable for this
 * image until either Vercel updates that list or we vendor b3nd-move
 * into a local bundle. Cold starts ~200ms slower on Node but
 * everything else works.
 *
 * The SqlExecutor adapter is the Postgres analogue of cloudflare's
 * SqliteExecutor: same shape, different driver.
 */
import pg from "pg";
import { connection, Rig } from "@jsr/bandeira-tech__b3nd-core/rig";
import { mapToBytes, SaveClient } from "@jsr/bandeira-tech__b3nd-save/clients";
import { BYTES_ENTITY } from "@jsr/bandeira-tech__b3nd-save";
import {
  PostgresStore,
  type SqlExecutor,
} from "@jsr/bandeira-tech__b3nd-save/postgres";

const TABLE_PREFIX = "b3nd";

interface CachedRig {
  rig: Rig;
}

declare global {
  // eslint-disable-next-line no-var
  var __b3ndRig: Promise<CachedRig> | undefined;
}

async function build(databaseUrl: string): Promise<CachedRig> {
  const pool = new pg.Pool({ connectionString: databaseUrl });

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
