/**
 * b3nd-node-d1: a b3nd node in one file, on Cloudflare Workers and D1.
 * --------------------------------------------------------------------
 * An independent implementation of the b3nd HTTP binding, written from the
 * protocol document and nothing else. It imports no b3nd package.
 * The one thing it borrows is experimental and not in that document: a
 * locator with a variable left in it (an RFC 6570 URI Template) is answered
 * with the template module of the b3nd-save spike, bundled beside this file
 * as ./template.js. Everything else here is its own.
 * It began as the demo node behind b3nd.org and is the same code, made
 * configurable and given four more schemes.
 *
 *   GET  /                              a pointer: name, status route, README
 *   GET  /api/v1/status
 *   POST /api/v1/receive?u=<url-list>   body: bytes-list(4) of payloads
 *   POST /api/v1/read?u=<url-list>      response: outputs-frame
 *   POST /api/v1/observe                501: this node does not observe
 *
 * Storage is one D1 (SQLite) table bound as DB: uri, payload, expires.
 * The table is created on the first request, so a fresh database works.
 *
 * A URI on this node is <scheme>://<root><space>/<rest>. <root> is one of
 * the roots the operator configured (B3ND_ROOTS), <space> is one more path
 * segment, and the scheme picks a behaviour:
 *
 *   mutable://    a second receive replaces the value
 *   immutable://  write-once: a second receive is refused
 *   retract://    stores nothing; stops the node serving the same path
 *                 under mutable://
 *   receipt://    play money: any payload, stored like a mutable output
 *   priced://     accepted only while its space holds a live receipt
 *
 * All of them live in the one table, keyed by the full URI.
 *
 * It is a small public node and it says so in status():
 *   - it only accepts URIs under its roots;
 *   - payloads are capped, batches are capped, the table is capped;
 *   - everything expires B3ND_TTL_SECONDS after it was written;
 *   - a listing must sit inside one space, never at the shared root.
 *
 * There is no delete in the protocol: a sender cannot make a node forget.
 * This node has its own agreement instead, and says so in status(): any
 * output sent to retract://<path> stops it serving mutable://<path>. That
 * is this node's word, carried by an ordinary receive; all a caller can
 * check is that a read then misses.
 * Payment is the same kind of thing: a condition this node sets before it
 * accepts, answered as `accepted: false`. Nothing in the wire changes.
 * It has no authentication: whoever knows a space's address can read and
 * change what is in it. The random id in that address is all that keeps
 * two visitors apart.
 *
 * Check it with the runner in b3nd-move:
 *   deno run --allow-net conformance/run.ts https://<this deployment>
 */

import { matcher, plan, TemplateError, toSql } from "./template.js";

const SOURCE =
  "https://github.com/bandeira-tech/b3nd-free/tree/chore/bump-to-current-releases/src/cloudflare-d1";
const README =
  "https://github.com/bandeira-tech/b3nd-free/blob/chore/bump-to-current-releases/src/cloudflare-d1/README.md";

// What an operator sets in [vars], and what applies when they do not.
const DEFAULT_NAME = "b3nd-node-d1";
const DEFAULT_ROOTS = "open/learn/,open/b3nd-conformance/,open/b3nd-demo/";
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_MAX_ROWS = 5000; // the whole node; writes are refused past it
const DEFAULT_MAX_PAYLOAD_BYTES = 16 * 1024;
// D1 refuses a row over 2 MB. Above this the setting is brought down to it,
// so an oversized payload is a refusal here and not a failure in the store.
const PAYLOAD_BYTES_CEILING = 1_000_000;

// What an operator does not set.
const MAX_BATCH = 64;
const MAX_URI_BYTES = 480;
const MAX_LISTED = 1000;
const MAX_LOCATORS = 64; // per read: each one is a query

// The schemes whose outputs are stored, and so can be read and listed.
const STORED = ["mutable", "immutable", "priced", "receipt"];
// This node's agreement for taking an output back: the same path under
// another scheme. The payload of a retraction is not read. It maps to
// mutable:// and to nothing else.
const RETRACT = "retract";

const BEHAVIOURS = [
  {
    scheme: "mutable",
    does: "Stores the payload at the URI, and a later receive to the same URI replaces it.",
  },
  {
    scheme: "immutable",
    does: "Stores the payload at the URI once, and refuses any later receive to that URI while the value is live.",
  },
  {
    scheme: "retract",
    does: "Stores nothing: any output sent to retract://<path> stops the node serving mutable://<path>, " +
      "and an immutable:// output cannot be retracted.",
  },
  {
    scheme: "receipt",
    does: "Play money: any payload sent to receipt://<root><space>/<id> is stored like a mutable output " +
      "and counts as payment for that space.",
  },
  {
    scheme: "priced",
    does: "Accepts and stores an output only while its space holds at least one live receipt:// output; anyone may read it.",
  },
];

const FULL = "This node is full; try again later";
const ALREADY_WRITTEN = "already written: immutable:// outputs are write-once on this node";
const NOT_RETRACTABLE =
  "cannot retract: immutable:// outputs are write-once on this node, and retract:// only takes back mutable://";

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const API = "/api/v1/";
const METHODS = { status: "GET", receive: "POST", read: "POST", observe: "POST" };

class WireError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env, _ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    try {
      const cfg = configOf(env);
      const url = new URL(request.url);
      if (url.pathname === "/") {
        if (request.method !== "GET") return text("Method Not Allowed", 405, { Allow: "GET" });
        return json({ node: cfg.name, status: `${API}status`, readme: README }, 200);
      }
      const op = url.pathname.startsWith(API)
        ? url.pathname.slice(API.length).replace(/\/+$/, "")
        : "";
      if (!Object.hasOwn(METHODS, op)) throw new WireError(404, "Not Found");
      if (request.method !== METHODS[op]) {
        return text("Method Not Allowed", 405, { Allow: METHODS[op] });
      }
      if (op === "status") return status(cfg, env);
      if (op === "observe") throw new WireError(501, "This node does not serve observe");
      // Only when the operator bound a rate limiter. One count per address,
      // shared by receive and read.
      if (env.RATE) {
        const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const { success } = await env.RATE.limit({ key });
        if (!success) throw new WireError(429, "Too many requests from this address; try again shortly");
      }
      if (!env.DB) throw new WireError(503, "This deployment has no store bound");
      const u = url.searchParams.get("u");
      if (!u) throw new WireError(400, "Missing ?u= URL list");
      const strings = decodeUrlList(u);
      const limit = op === "receive" ? MAX_BATCH : MAX_LOCATORS;
      if (strings.length > limit) {
        throw new WireError(400, `At most ${limit} per ${op} on this node`);
      }
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (declared > cfg.maxBodyBytes) {
        throw new WireError(413, `Body exceeds ${cfg.maxBodyBytes} bytes`);
      }
      const db = await ready(env.DB);
      return op === "receive"
        ? await receive(cfg, db, strings, request)
        : await read(cfg, db, strings);
    } catch (e) {
      if (e instanceof WireError) return text(e.message, e.status);
      // Never hand a stranger the store's own error text.
      console.error("b3nd node:", e);
      return text("Internal error", 500);
    }
  },
};

// ── configuration ───────────────────────────────────────────────────

function configOf(env) {
  const roots = rootsOf(env.B3ND_ROOTS);
  const maxPayloadBytes = Math.min(
    positiveInt(env.B3ND_MAX_PAYLOAD_BYTES, DEFAULT_MAX_PAYLOAD_BYTES),
    PAYLOAD_BYTES_CEILING,
  );
  return {
    name: String(env.B3ND_NODE_NAME ?? "").trim() || DEFAULT_NAME,
    roots: roots.length > 0 ? roots : rootsOf(DEFAULT_ROOTS),
    ttlSeconds: positiveInt(env.B3ND_TTL_SECONDS, DEFAULT_TTL_SECONDS),
    maxRows: positiveInt(env.B3ND_MAX_ROWS, DEFAULT_MAX_ROWS),
    maxPayloadBytes,
    // A receive body can hold MAX_BATCH payloads and their length prefixes.
    // Anything larger is refused before it is read.
    maxBodyBytes: MAX_BATCH * (maxPayloadBytes + 16),
  };
}

/** A var arrives as a string or a number. Anything but a positive integer is the default. */
function positiveInt(value, fallback) {
  const n = Number(value ?? NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * "open/b3nd-demo/, open/b3nd-learn" -> ["open/b3nd-demo/", "open/learn/"].
 * A root is an authority and a first path segment. An entry holding what a
 * URI on this node cannot hold is dropped.
 */
function rootsOf(value) {
  const roots = String(value ?? "")
    .split(",")
    .map((root) => root.trim().replace(/^\/+|\/+$/g, ""))
    .filter((root) => root !== "" && !/[\s*?#{}]/.test(root) && !root.includes("//"))
    .map((root) => root + "/");
  return [...new Set(roots)];
}

/**
 * Where a URI or a prefix sits: `<scheme>://<root><space>/…`. Null when it
 * is not under a configured root, or does not name a whole space (one more
 * non-empty segment, closed by its slash).
 */
function locate(cfg, string) {
  const mark = string.indexOf("://");
  if (mark < 1) return null;
  const path = string.slice(mark + 3);
  for (const root of cfg.roots) {
    if (!path.startsWith(root)) continue;
    const slash = path.indexOf("/", root.length);
    if (slash > root.length) {
      return { scheme: string.slice(0, mark), root, space: path.slice(root.length, slash) };
    }
  }
  return null;
}

// ── the four operations ─────────────────────────────────────────────

function status(cfg, env) {
  const ok = Boolean(env.DB);
  const patterns = (schemes) =>
    schemes.flatMap((scheme) => cfg.roots.map((root) => `${scheme}://${root}**`));
  const body = {
    status: ok ? "healthy" : "unhealthy",
    ...(ok ? {} : { message: "This deployment has no store bound" }),
    schema: ["sqlite:bytes"],
    fns: ["read", "ls", "find", "count"],
    resources: {
      read: patterns(STORED),
      receive: patterns([...STORED, RETRACT]),
    },
    // Proposed in protocol draft 0, section 8.1: a node names what it speaks.
    wire: { binding: "b3nd-http/draft-0", codec: "outputs-frame" },
    details: {
      profile: {
        name: cfg.name,
        implementation: "written from the b3nd protocol document; one file; imports no b3nd package",
        runtime: "Cloudflare Workers",
        store: "Cloudflare D1 (SQLite)",
        source: SOURCE,
        behaviours: BEHAVIOURS,
        observe: false,
      },
      limits: {
        payloadBytes: cfg.maxPayloadBytes,
        batch: MAX_BATCH,
        locatorsPerRead: MAX_LOCATORS,
        expiresAfterSeconds: cfg.ttlSeconds,
      },
      // Experimental, and not in the protocol document yet.
      templates: {
        about: "read takes a locator with a variable left in it (RFC 6570 URI Templates, Levels 1 to 3). " +
          "{var} stands for one path segment's worth, {+var} for any depth. The answer is the URIs that match; " +
          "?fn=count answers how many. The template must name its space before its first variable.",
        example: `${STORED[0]}://${cfg.roots[0]}<your id>/notes/{id}`,
      },
      // Not part of the protocol, which has no delete. This is what this
      // node and its callers agree on.
      retract: {
        scheme: RETRACT,
        about: `To ask this node to stop serving ${STORED[0]}://<path>, send any ` +
          `output to ${RETRACT}://<path>. The payload is not read. The node ` +
          "answers accepted and from then on answers a read of the original URI with a miss. " +
          "It maps to mutable:// only: a retraction that could only mean an immutable:// output is refused.",
      },
    },
  };
  return json(body, ok ? 200 : 503);
}

async function receive(cfg, db, uris, request) {
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > cfg.maxBodyBytes) {
    throw new WireError(413, `Body exceeds ${cfg.maxBodyBytes} bytes`);
  }
  // One body form: a bytes-list. It carries bytes and nothing else.
  const payloads = decodeBytesList(body, 4);
  if (payloads.length !== uris.length) {
    throw new WireError(
      400,
      `Payload count (${payloads.length}) does not match URI count (${uris.length})`,
    );
  }
  if (uris.length > MAX_BATCH) {
    throw new WireError(400, `Batch exceeds ${MAX_BATCH} outputs`);
  }
  const now = Math.floor(Date.now() / 1000);
  const expires = now + cfg.ttlSeconds;
  const judged = uris.map((uri, i) => judge(cfg, uri, payloads[i]));
  const results = judged.map((j) => j.error ? { accepted: false, error: j.error } : { accepted: true });
  if (!results.some((r) => r.accepted)) return json(results, 200);

  // Expired rows go first, on their own: inside the transaction below, a
  // full database would roll the purge back together with the writes.
  // After it, every row this request can meet is a live one.
  await db.prepare("DELETE FROM outputs WHERE expires <= ?1").bind(now).run();

  // Every rule below is decided by the statement that writes, not by a
  // look beforehand, so two requests racing for the same thing cannot both
  // win. The size cap is one of them: a new uri is stored only while the
  // table is under the cap; a uri that is already there may be rewritten.
  const room = "((SELECT COUNT(*) FROM outputs) < ?4 OR EXISTS (SELECT 1 FROM outputs WHERE uri = ?1))";
  const replace = " ON CONFLICT(uri) DO UPDATE SET payload = excluded.payload, expires = excluded.expires";
  const put = db.prepare(
    `INSERT INTO outputs (uri, payload, expires) SELECT ?1, ?2, ?3 WHERE ${room}${replace}`,
  );
  // Write-once: the insert that finds the uri taken changes nothing.
  const once = db.prepare(
    "INSERT INTO outputs (uri, payload, expires) SELECT ?1, ?2, ?3 " +
      "WHERE (SELECT COUNT(*) FROM outputs) < ?4 ON CONFLICT(uri) DO NOTHING",
  );
  // Priced: stored only while a live receipt sits in the same space.
  const receipt = "SELECT 1 FROM outputs WHERE uri >= ?5 AND uri < ?6 AND expires > ?7";
  const putPaid = db.prepare(
    "INSERT INTO outputs (uri, payload, expires) SELECT ?1, ?2, ?3 " +
      `WHERE EXISTS (${receipt}) AND ${room}${replace}`,
  );
  const drop = db.prepare("DELETE FROM outputs WHERE uri = ?1");
  // Asked beside a write, in the same transaction, only to word a refusal.
  const live = db.prepare("SELECT 1 AS live FROM outputs WHERE uri = ?1 AND expires > ?2");
  const paid = db.prepare(
    "SELECT 1 AS paid FROM outputs WHERE uri >= ?1 AND uri < ?2 AND expires > ?3 LIMIT 1",
  );

  // Each accepted output becomes one or two statements and a reading of
  // what they answered: null, or why the node refused after all.
  const statements = [];
  const readings = [];
  uris.forEach((uri, i) => {
    if (judged[i].error) return;
    const { scheme, root, space } = judged[i].at;
    const first = statements.length;
    // A copy: the slot is a view into the request body.
    const bytes = () => payloads[i].slice().buffer;
    let reading;
    if (scheme === RETRACT) {
      // A retraction names the output it takes back: same path, other scheme.
      const path = uri.slice(RETRACT.length);
      statements.push(drop.bind(STORED[0] + path), live.bind("immutable" + path, now));
      // Nothing mutable was there, and an immutable output is: the caller
      // can only have meant that one, and this node does not take it back.
      reading = (done) => changes(done[0]) === 0 && done[1].results.length > 0 ? NOT_RETRACTABLE : null;
    } else if (scheme === "immutable") {
      statements.push(once.bind(uri, bytes(), expires, cfg.maxRows), live.bind(uri, now));
      reading = (done) =>
        changes(done[0]) !== 0 ? null : done[1].results.length > 0 ? ALREADY_WRITTEN : FULL;
    } else if (scheme === "priced") {
      const receipts = `receipt://${root}${space}/`;
      // Everything that starts with the prefix is a byte range: see list().
      const range = [receipts, receipts.slice(0, -1) + "0", now];
      statements.push(
        paid.bind(...range),
        putPaid.bind(uri, bytes(), expires, cfg.maxRows, ...range),
      );
      reading = (done) =>
        changes(done[1]) !== 0
          ? null
          : done[0].results.length > 0
          ? FULL
          : "payment required: this node takes play money. Send any output to " +
            `${receipts}<id> first`;
    } else {
      // mutable:// and receipt://
      statements.push(put.bind(uri, bytes(), expires, cfg.maxRows));
      reading = (done) => changes(done[0]) === 0 ? FULL : null;
    }
    readings.push({ i, first, reading });
  });
  // One transaction, in order. Each statement says how many rows it
  // changed, so `accepted: true` below means stored (or, for a
  // retraction, no longer served), and a write a rule turned away says so.
  const done = await db.batch(statements);
  for (const { i, first, reading } of readings) {
    const refusal = reading(done.slice(first));
    if (refusal) results[i] = { accepted: false, error: refusal };
  }
  return json(results, 200);
}

const changes = (result) => result?.meta?.changes;

/** What can be decided from the output alone: `{ at }`, or `{ error }`. */
function judge(cfg, uri, payload) {
  const at = locate(cfg, uri);
  if (!at || !(STORED.includes(at.scheme) || at.scheme === RETRACT)) {
    return {
      error: "This node only accepts <scheme>://<root><space>/<rest>, with <scheme> one of " +
        `${[...STORED, RETRACT].join(", ")} and <root> one of ${cfg.roots.join(", ")}`,
    };
  }
  if (/[*?#{}]/.test(uri)) return { error: "A URI cannot contain *, ?, #, { or }" };
  if (uri.endsWith("/")) return { error: "A URI cannot end with /" };
  if (te.encode(uri).length > MAX_URI_BYTES) {
    return { error: `URI exceeds ${MAX_URI_BYTES} bytes` };
  }
  if (payload.length > cfg.maxPayloadBytes) {
    return { error: `Payload exceeds ${cfg.maxPayloadBytes} bytes on this node` };
  }
  return { at };
}

/** Is this prefix inside one space of a scheme this node stores? */
function inOneSpace(cfg, prefix) {
  const at = locate(cfg, prefix);
  return at !== null && STORED.includes(at.scheme);
}

async function read(cfg, db, locators) {
  const now = Math.floor(Date.now() / 1000);
  const example = `${STORED[0]}://${cfg.roots[0]}<your id>/`;
  const slots = await Promise.all(locators.map(async (locator) => {
    const q = locator.indexOf("?");
    const uri = q < 0 ? locator : locator.slice(0, q);
    const params = new URLSearchParams(q < 0 ? "" : locator.slice(q + 1));
    const fn = params.get("fn");
    // Experimental: `…/<space>/notes/{id}` lists what matches (see ask()).
    if (uri.includes("{")) return [locator, await ask(cfg, db, locator, now)];
    if (/[*]/.test(uri)) {
      throw new WireError(
        400,
        fn
          ? "This node lists by prefix only; drop the wildcard"
          : "A locator with wildcards must name its function with ?fn=",
      );
    }
    if (!fn || fn === "read") {
      const row = await db
        .prepare("SELECT payload FROM outputs WHERE uri = ?1 AND expires > ?2")
        .bind(uri, now)
        .first();
      return [locator, row ? bytesOf(row.payload) : null];
    }
    if (fn !== "ls" && fn !== "find" && fn !== "count") {
      throw new WireError(400, `Unknown read function: ${fn}`);
    }
    const prefix = uri.replace(/\/+$/, "") + "/";
    // A listing must sit inside one space: a root plus at least one more
    // segment, under one scheme. Listing the shared root would hand anyone
    // every space on the node, and the random id in a space's address is
    // the only thing that keeps two visitors apart.
    if (!inOneSpace(cfg, prefix)) {
      throw new WireError(400, "List inside a space, for example " + example);
    }
    // `count`, like `ls`, is about direct children, as on the b3nd stores.
    if (fn === "count") return [locator, await count(db, prefix, now)];
    if (params.get("format") !== "uris") {
      throw new WireError(400, "This node lists with format=uris only");
    }
    return [locator, await list(db, prefix, fn === "ls", now)];
  }));
  return new Response(encodeOutputsFrame(slots), {
    status: 200,
    headers: { ...CORS, "Content-Type": "application/octet-stream" },
  });
}

/**
 * A locator with a variable left in it: an RFC 6570 URI Template, where
 * `{var}` stands for one path segment's worth and `{+var}` for any depth.
 * The plan becomes one SQLite clause: a range on the literal prefix, then
 * GLOB and a count of "/" for the rest. It is the same translation the
 * b3nd-save spike runs against SQLite, Postgres, MySQL and Redis.
 */
async function ask(cfg, db, locator, now) {
  let p;
  try {
    p = plan(locator);
  } catch (e) {
    if (e instanceof TemplateError) throw new WireError(400, e.message);
    throw e;
  }
  const params = new URLSearchParams(p.query.slice(1));
  const fn = params.get("fn") ?? "ls";
  for (const [key, value] of params) {
    if (key === "fn" || (key === "format" && value === "uris")) continue;
    throw new WireError(400, "A template locator takes ?fn=ls, ?fn=find or ?fn=count and nothing else");
  }
  if (fn !== "ls" && fn !== "find" && fn !== "count") {
    throw new WireError(400, `A template locator cannot ask for fn=${fn}`);
  }
  // Inside one space, like every listing on this node: the template has to
  // spell out a scheme, a root and the space before its first variable.
  if (!inOneSpace(cfg, p.prefix)) {
    throw new WireError(
      400,
      "A template must name its space before its first variable, for example " +
        `${STORED[0]}://${cfg.roots[0]}<your id>/notes/{id}`,
    );
  }
  // This store refuses a GLOB pattern over 50 bytes. Past that the clause
  // selects a superset, and the plan's own matcher makes the answer exact.
  const q = toSql(p, "sqlite", { maxPatternBytes: 50 });
  const { results } = await db
    .prepare(`SELECT uri FROM outputs WHERE ${q.where} AND expires > ? ORDER BY uri LIMIT ?`)
    .bind(...q.args, now, MAX_LISTED)
    .all();
  const match = matcher(p);
  const uris = results.map((row) => row.uri).filter((uri) => q.exact || match(uri) !== null);
  return fn === "count" ? uris.length : uris;
}

// Everything that starts with the prefix is a byte range: the prefix ends in
// "/" and "0" is the next byte after it. "Direct child" is decided in SQL,
// before the limit, so a deep subtree cannot push direct children out.
const DIRECT = " AND instr(substr(uri, length(?1) + 1), '/') = 0";

async function list(db, prefix, directOnly, now) {
  const { results } = await db
    .prepare(
      "SELECT uri FROM outputs WHERE uri >= ?1 AND uri < ?2 AND expires > ?3" +
        (directOnly ? DIRECT : "") + " ORDER BY uri LIMIT ?4",
    )
    .bind(prefix, prefix.slice(0, -1) + "0", now, MAX_LISTED)
    .all();
  return results.map((row) => row.uri);
}

async function count(db, prefix, now) {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM outputs WHERE uri >= ?1 AND uri < ?2 AND expires > ?3" + DIRECT,
    )
    .bind(prefix, prefix.slice(0, -1) + "0", now)
    .first();
  return row.n;
}

/** D1 hands a BLOB back as an ArrayBuffer or as an array of numbers. */
function bytesOf(blob) {
  return blob instanceof ArrayBuffer ? new Uint8Array(blob) : Uint8Array.from(blob);
}

let schema;
/** Create the table once per isolate. Cheap, and it makes a fresh database work. */
function ready(db) {
  schema ??= db
    .batch([
      db.prepare(
        "CREATE TABLE IF NOT EXISTS outputs " +
          "(uri TEXT PRIMARY KEY, payload BLOB NOT NULL, expires INTEGER NOT NULL)",
      ),
      // The purge on every write looks rows up by expiry.
      db.prepare("CREATE INDEX IF NOT EXISTS outputs_expires ON outputs (expires)"),
    ])
    .catch((e) => {
      schema = undefined;
      throw e;
    });
  return schema.then(() => db);
}

// ── framing, as the binding document defines it ─────────────────────

function decodeBytesList(buf, lenSize) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const slots = [];
  let off = 0;
  while (off < buf.length) {
    if (off + lenSize > buf.length) throw new WireError(400, "Truncated slot length prefix");
    const len = lenSize === 2 ? view.getUint16(off, false) : view.getUint32(off, false);
    off += lenSize;
    if (off + len > buf.length) throw new WireError(400, "Truncated slot body");
    slots.push(buf.subarray(off, off + len));
    off += len;
    if (slots.length > 1024) throw new WireError(400, "List exceeds 1024 slots");
  }
  return slots;
}

function decodeUrlList(param) {
  let bytes;
  try {
    const std = param.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(std + "=".repeat((4 - (std.length % 4)) % 4));
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    throw new WireError(400, "Malformed url-list base64");
  }
  const slots = decodeBytesList(bytes, 2);
  if (slots.length === 0) throw new WireError(400, "URL list is empty");
  return slots.map((slot) => {
    if (slot.length === 0) throw new WireError(400, "Empty URL in list");
    try {
      return td.decode(slot);
    } catch {
      throw new WireError(400, "Invalid UTF-8 in URL");
    }
  });
}

function encodeOutputsFrame(outputs) {
  const parts = outputs.map(([uri, payload]) => {
    const u = te.encode(uri);
    const isBytes = payload instanceof Uint8Array;
    // flag 1: raw bytes. flag 0: JSON, where zero length means null.
    const p = isBytes
      ? payload
      : payload === null
      ? new Uint8Array(0)
      : te.encode(JSON.stringify(payload));
    return { flag: isBytes ? 1 : 0, u, p };
  });
  const total = parts.reduce((n, { u, p }) => n + 1 + 2 + u.length + 4 + p.length, 0);
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  let off = 0;
  for (const { flag, u, p } of parts) {
    buf[off] = flag;
    view.setUint16(off + 1, u.length, false);
    buf.set(u, off + 3);
    view.setUint32(off + 3 + u.length, p.length, false);
    buf.set(p, off + 7 + u.length);
    off += 7 + u.length + p.length;
  }
  return buf;
}

// ── responses ───────────────────────────────────────────────────────

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function text(message, status, extra = {}) {
  return new Response(message, {
    status,
    headers: { ...CORS, ...extra, "Content-Type": "text/plain;charset=UTF-8" },
  });
}
