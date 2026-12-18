/**
 * Open-node mode — what a stranger may do on a node anyone can reach.
 *
 * Off unless configured: with none of the settings below present,
 * `openConfig` returns null and the Durable Object wires the Rig
 * exactly as it did before this file existed.
 *
 *   B3ND_OPEN_PREFIXES      comma-separated URI prefixes the node serves
 *   B3ND_MAX_PAYLOAD_BYTES  bytes in one payload
 *   B3ND_MAX_BATCH          outputs in one receive
 *   B3ND_MAX_LOCATORS       locators in one read, patterns in one observe
 *   B3ND_MAX_OUTPUTS        outputs the node holds
 *   B3ND_TTL_SECONDS        how long an output is kept after it was written
 *
 * When on, `OpenNode` sits between the transports and the Rig as a
 * `ProtocolInterfaceNode`, so `httpApi` keeps owning the wire: a refusal
 * of one output is that output's result, and a call the node will not
 * decide at all is a `BadRequest`, which the dispatcher renders as 400.
 *
 * Two things the store's layout allows are done in SQL next to it, on
 * the table `SqliteStore` writes (`uri` primary key, `updated_at` set
 * by every write): the output ceiling counts its rows, and expiry
 * deletes the rows whose `updated_at` is older than the TTL.
 */
import type { Rig } from "@jsr/bandeira-tech__b3nd-core/rig";
import type {
  Output,
  ProtocolInterfaceNode,
  ReceiveResult,
  StatusResult,
} from "@jsr/bandeira-tech__b3nd-core/types";
import { BadRequest } from "@jsr/bandeira-tech__b3nd-move/router/errors";
import { log } from "./lib/forward";

/** The settings as wrangler hands them over: a `[vars]` entry is a string or a number. */
export interface OpenEnv {
  B3ND_OPEN_PREFIXES?: string;
  B3ND_MAX_PAYLOAD_BYTES?: string | number;
  B3ND_MAX_BATCH?: string | number;
  B3ND_MAX_LOCATORS?: string | number;
  B3ND_MAX_OUTPUTS?: string | number;
  B3ND_TTL_SECONDS?: string | number;
}

export interface OpenConfig {
  /** Each ends in `/`. Empty when the node serves any URI. */
  prefixes: string[];
  maxPayloadBytes?: number;
  maxBatch?: number;
  maxLocators?: number;
  maxOutputs?: number;
  ttlSeconds?: number;
}

/** What `status().details.profile` says about the image. */
export interface OpenProfile {
  name: string;
  /** Whether the image serves `observe`. */
  observe: boolean;
}

/** The four routes of the HTTP binding. In open mode nothing else is served. */
const BINDING_ROUTES = new Set([
  "/api/v1/status",
  "/api/v1/receive",
  "/api/v1/read",
  "/api/v1/observe",
]);

/** `decodeUrlList` in b3nd-move refuses a longer list, so no batch is larger. */
const URL_LIST_MAX = 1024;

const FULL = "This node is full; try again later";

function positiveInt(name: string, raw: unknown): number | undefined {
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (text === "") return undefined;
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) {
    // A cap the operator set and the node ignored would be worse than
    // a node that does not start.
    throw new Error(`${name} must be a positive integer, got "${text}"`);
  }
  return n;
}

/** Read the settings. Null when none is present: open mode is off. */
export function openConfig(env: OpenEnv): OpenConfig | null {
  const prefixes = String(env.B3ND_OPEN_PREFIXES ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    // A prefix names a path. Without the slash, `…/notes` would also
    // cover `…/notes-of-someone-else/`.
    .map((p) => (p.endsWith("/") ? p : `${p}/`));
  for (const p of prefixes) {
    if (/[*?]/.test(p)) {
      throw new Error(`B3ND_OPEN_PREFIXES: "${p}" is not a literal prefix`);
    }
  }
  const cfg: OpenConfig = {
    prefixes,
    maxPayloadBytes: positiveInt(
      "B3ND_MAX_PAYLOAD_BYTES",
      env.B3ND_MAX_PAYLOAD_BYTES,
    ),
    maxBatch: positiveInt("B3ND_MAX_BATCH", env.B3ND_MAX_BATCH),
    maxLocators: positiveInt("B3ND_MAX_LOCATORS", env.B3ND_MAX_LOCATORS),
    maxOutputs: positiveInt("B3ND_MAX_OUTPUTS", env.B3ND_MAX_OUTPUTS),
    ttlSeconds: positiveInt("B3ND_TTL_SECONDS", env.B3ND_TTL_SECONDS),
  };
  const on = prefixes.length > 0 ||
    Object.values(cfg).some((v) => typeof v === "number");
  return on ? cfg : null;
}

/** The patterns the Rig's connections serve: the open prefixes, or everything. */
export function openPatterns(cfg: OpenConfig | null): string[] {
  return cfg && cfg.prefixes.length > 0
    ? cfg.prefixes.map((p) => `${p}**`)
    : ["**"];
}

/** What open mode adds to `statusMeta`. Nothing when it is off. */
export function openStatusMeta(
  cfg: OpenConfig | null,
  profile: OpenProfile,
): Record<string, unknown> {
  if (!cfg) return {};
  return {
    details: {
      // A limit that is not set is left out.
      limits: {
        payloadBytes: cfg.maxPayloadBytes,
        batch: cfg.maxBatch,
        locatorsPerRead: cfg.maxLocators,
        outputs: cfg.maxOutputs,
        expiresAfterSeconds: cfg.ttlSeconds,
      },
      profile: {
        name: profile.name,
        implementation:
          "the b3nd reference stack: b3nd-core, b3nd-move, b3nd-save",
        runtime: "Cloudflare Workers",
        store: "Durable Object SQLite",
        source:
          "https://github.com/bandeira-tech/b3nd-free/tree/chore/bump-to-current-releases/src/cloudflare",
        observe: profile.observe,
      },
    },
  };
}

export class OpenNode implements ProtocolInterfaceNode {
  private readonly cfg: OpenConfig;
  private readonly rig: Rig;
  private readonly sql: SqlStorage;
  private readonly storage: DurableObjectStorage;
  /** The table `SqliteStore` keeps the outputs in. */
  private readonly table: string;
  /**
   * New URIs whose write is under way, with how many writes are waiting
   * on each. Every entry holds one place under the output ceiling.
   */
  private readonly pending = new Map<string, number>();
  /** Whether an alarm is set for the oldest output's expiry. */
  private armed = false;

  constructor(
    cfg: OpenConfig,
    rig: Rig,
    ctx: DurableObjectState,
    table: string,
  ) {
    this.cfg = cfg;
    this.rig = rig;
    this.sql = ctx.storage.sql;
    this.storage = ctx.storage;
    this.table = table;
  }

  // ── The four operations ──────────────────────────────────────────

  status(): Promise<StatusResult> {
    return this.rig.status();
  }

  async receive(outs: Output[]): Promise<ReceiveResult[]> {
    const { maxBatch, maxOutputs, ttlSeconds } = this.cfg;
    if (maxBatch !== undefined && outs.length > maxBatch) {
      throw new BadRequest(
        `At most ${maxBatch} outputs per receive on this node`,
      );
    }

    const results: ReceiveResult[] = new Array(outs.length);
    const admitted: number[] = [];
    const held: string[] = [];
    // The ceiling. Nothing is awaited from here to the end of the loop,
    // and a Durable Object runs one piece of JavaScript at a time, so no
    // other request counts or reserves in between. A new URI takes a
    // place in `pending` before the loop moves on and keeps it until its
    // write has settled, so two requests at the ceiling cannot both get
    // the last place.
    let used: number | undefined;
    for (let i = 0; i < outs.length; i++) {
      const [uri, payload] = outs[i];
      const refusal = this.refusal(uri, payload);
      if (refusal) {
        results[i] = { accepted: false, error: refusal };
        continue;
      }
      if (maxOutputs !== undefined && !this.has(uri)) {
        if (!this.pending.has(uri)) {
          used ??= this.used();
          if (used >= maxOutputs) {
            results[i] = { accepted: false, error: FULL };
            continue;
          }
          used++;
        }
        this.pending.set(uri, (this.pending.get(uri) ?? 0) + 1);
        held.push(uri);
      }
      admitted.push(i);
    }
    if (admitted.length === 0) return results;

    try {
      const op = this.rig.receive(admitted.map((i) => outs[i]));
      const answered = await op;
      admitted.forEach((i, k) => {
        results[i] = answered[k];
      });
      // The Rig answers once its pipeline has decided and hands the
      // outputs to the store after that. The places stay held until the
      // store has answered too: from then on the row itself is counted.
      await op.settled;
    } finally {
      for (const uri of held) {
        const waiting = (this.pending.get(uri) ?? 1) - 1;
        if (waiting > 0) this.pending.set(uri, waiting);
        else this.pending.delete(uri);
      }
    }
    if (ttlSeconds !== undefined && !this.armed) await this.arm();
    return results;
  }

  read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    this.checkLocators(urls, "read");
    return this.rig.read<T>(urls);
  }

  // Not a generator: a locator the node will not serve has to throw
  // before the response starts, or it could not be answered 400.
  observe(
    urls: string[],
    signal: AbortSignal,
  ): AsyncIterable<readonly string[]> {
    this.checkLocators(urls, "observe");
    return this.rig.observe(urls, signal);
  }

  // ── Before the wire is read ──────────────────────────────────────

  /**
   * Decide what can be decided from the request alone. Returns the
   * request to serve, or the answer.
   *
   * The limits are defined for the four routes of the HTTP binding. The
   * WebSocket, MCP and content routes reach the same Rig with their own
   * payload shapes and no per-call rate limit, so in open mode they are
   * not served.
   */
  async screen(req: Request): Promise<Request | Response> {
    const path = new URL(req.url).pathname;
    if (!BINDING_ROUTES.has(path)) {
      return new Response(
        "Not Found: in open mode this node serves status, receive, read and observe only",
        { status: 404 },
      );
    }
    const max = this.maxBodyBytes();
    if (
      max === undefined || path !== "/api/v1/receive" ||
      req.method !== "POST" || !req.body
    ) {
      return req;
    }
    const tooLarge = () =>
      new Response(`Body exceeds ${max} bytes on this node`, { status: 413 });
    if (Number(req.headers.get("content-length") ?? 0) > max) {
      return tooLarge();
    }
    // A body that does not declare its length is counted as it arrives,
    // so the node never holds more of it than the largest batch it
    // takes. Past the cap the rest is read and dropped, not cancelled:
    // under `wrangler dev` a cancelled upload made the next caller's
    // request fail.
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size <= max) chunks.push(value);
      else chunks.length = 0;
    }
    if (size > max) return tooLarge();
    return new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: new Blob(chunks),
    });
  }

  // ── Expiry ───────────────────────────────────────────────────────

  /**
   * The Durable Object's alarm: remove every output written more than
   * the TTL ago, then sleep until the next one is due.
   *
   * `updated_at` has one-second resolution and the comparison is
   * strict, so an output is kept for at least the TTL and removed
   * within about a second after it.
   */
  async alarm(): Promise<void> {
    const { ttlSeconds } = this.cfg;
    this.armed = false;
    if (ttlSeconds === undefined) return;
    const removed = this.sql.exec(
      `DELETE FROM "${this.table}" WHERE updated_at < datetime('now', ?) RETURNING uri`,
      `-${ttlSeconds} seconds`,
    ).toArray().length;
    log({ kind: "expire", removed });
    await this.arm();
  }

  /** Set the alarm for the moment the oldest output expires. */
  async arm(): Promise<void> {
    const { ttlSeconds } = this.cfg;
    if (ttlSeconds === undefined) return;
    const oldest = this.sql.exec<{ at: number | null }>(
      `SELECT CAST(strftime('%s', MIN(updated_at)) AS INTEGER) AS at FROM "${this.table}"`,
    ).one().at;
    if (oldest === null) return;
    // Never sooner than a second from now: an alarm that found nothing
    // to remove must not come straight back.
    await this.storage.setAlarm(
      Math.max((oldest + ttlSeconds + 1) * 1000, Date.now() + 1000),
    );
    this.armed = true;
  }

  // ── Internals ────────────────────────────────────────────────────

  /** Why this output is refused, or null. */
  private refusal(uri: string, payload: unknown): string | null {
    const { prefixes, maxPayloadBytes } = this.cfg;
    if (
      prefixes.length > 0 &&
      !prefixes.some((p) => uri.startsWith(p) && uri.length > p.length)
    ) {
      return `This node only accepts URIs under ${prefixes.join(" or ")}`;
    }
    if (!(payload instanceof Uint8Array)) {
      return "This node only accepts a payload of bytes";
    }
    if (maxPayloadBytes !== undefined && payload.byteLength > maxPayloadBytes) {
      return `Payload exceeds ${maxPayloadBytes} bytes on this node`;
    }
    return null;
  }

  private checkLocators(locators: string[], op: "read" | "observe"): void {
    const { maxLocators } = this.cfg;
    if (maxLocators !== undefined && locators.length > maxLocators) {
      throw new BadRequest(
        `At most ${maxLocators} locators per ${op} on this node`,
      );
    }
    for (const locator of locators) {
      const problem = this.locatorProblem(locator, op);
      if (problem) throw new BadRequest(problem);
    }
  }

  /** Why this locator is not served, or null. */
  private locatorProblem(
    locator: string,
    op: "read" | "observe",
  ): string | null {
    const { prefixes } = this.cfg;
    if (prefixes.length === 0) return null;
    // Only a read locator carries a query. An observe pattern is matched whole.
    const q = op === "read" ? locator.indexOf("?") : -1;
    const uri = q < 0 ? locator : locator.slice(0, q);
    const fn = q < 0 ? null : new URLSearchParams(locator.slice(q + 1)).get("fn");
    // What the node walks is the part before the first wildcard segment.
    const star = uri.indexOf("*");
    const walked = star < 0 ? uri : uri.slice(0, uri.lastIndexOf("/", star) + 1);
    const spaces = prefixes.filter((p) => walked.startsWith(p));
    if (spaces.length === 0) {
      return `This node only serves locators under ${prefixes.join(" or ")}`;
    }
    // A listing, or a pattern, answers with other URIs. It has to sit
    // inside one space: a prefix, then one whole segment, then `/`.
    // The store matches a listing prefix as a string, so `…/ab` would
    // reach every space whose name starts with `ab`. With no `fn=` the
    // store reads a locator that ends in `/` as `fn=ls`.
    const lists = star >= 0 ||
      (fn === null ? uri.endsWith("/") : fn !== "read");
    if (
      lists && !spaces.every((p) => /^[^/]+\//.test(walked.slice(p.length)))
    ) {
      return `List inside a space, for example ${prefixes[0]}<your id>/`;
    }
    return null;
  }

  /** The largest receive body in which no payload is over its cap. */
  private maxBodyBytes(): number | undefined {
    const { maxPayloadBytes, maxBatch } = this.cfg;
    if (maxPayloadBytes === undefined) return undefined;
    // Each payload travels behind a four-byte length.
    return (maxBatch ?? URL_LIST_MAX) * (maxPayloadBytes + 4);
  }

  /** Outputs the node holds, plus the places taken by writes under way. */
  private used(): number {
    let n = this.sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM "${this.table}"`,
    ).one().n;
    for (const uri of this.pending.keys()) {
      if (!this.has(uri)) n++;
    }
    return n;
  }

  private has(uri: string): boolean {
    return this.sql.exec(
      `SELECT 1 FROM "${this.table}" WHERE uri = ? LIMIT 1`,
      uri,
    ).toArray().length > 0;
  }
}
