# b3nd-node-d1

A b3nd node as one Cloudflare Worker over one D1 table.

It implements the b3nd HTTP binding (draft 0) and was written from the
protocol document. It imports no b3nd package. The Worker is one file,
[`src/worker.js`](./src/worker.js). Beside it sits
[`src/template.js`](./src/template.js), a dependency-free copy of the URI
Template module from the `b3nd-save` spike, used for one experimental feature
(template locators, below).

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bandeira-tech/b3nd-free/tree/chore/bump-to-current-releases/src/cloudflare-d1)

| Route                               | Answer                                                 |
| ----------------------------------- | ------------------------------------------------------ |
| `GET /`                             | JSON: the node's name, the status route, this README   |
| `GET /api/v1/status`                | what the node is and what it serves                    |
| `POST /api/v1/receive?u=<url-list>` | one `{ accepted, error? }` per output                  |
| `POST /api/v1/read?u=<url-list>`    | an outputs-frame, one slot per locator                 |
| `POST /api/v1/observe`              | `501`: this node does not observe                      |
| `OPTIONS` anything                  | `204` with CORS headers that allow any origin          |

The wire is specified in `b3nd-move`, `docs/http-binding.md`, and the
operations in `b3nd-core`, `docs/protocol.md`.

The node has no authentication. Whoever knows the address of a space can read
and change what is in it. Everything it stores expires. Treat it as a public
scratch node, not as a place to keep anything.

## Deploy

### With the button

Cloudflare documents the button as follows: it copies this directory into a
repository of your own, creates the D1 database, writes the new database id
into the configuration and deploys the Worker. The table is created by the
Worker on its first request, so there is no migration to run.

The button has not been tried from this directory yet. If it stops, the steps
by hand below do the same thing.

### By hand

```sh
cd src/cloudflare-d1
npx wrangler d1 create b3nd-node-d1
```

The command prints a `database_id`. Put it in [`wrangler.toml`](./wrangler.toml)
in place of `REPLACE_WITH_YOUR_D1_DATABASE_ID`, then:

```sh
npx wrangler deploy
curl https://b3nd-node-d1.<your-subdomain>.workers.dev/api/v1/status
```

`status` answers `healthy` with HTTP 200 when the database is bound, and
`unhealthy` with 503 when it is not.

### Locally

```sh
npx wrangler dev
```

This runs against a local database under `.wrangler/` and needs no account.
The placeholder `database_id` is fine here. The rate limit is enforced
locally too.

## Configuration

Set these under `[vars]` in `wrangler.toml`, or in the Worker's settings.

| Variable                 | Default                                                   | Meaning                                                           |
| ------------------------ | --------------------------------------------------------- | ----------------------------------------------------------------- |
| `B3ND_NODE_NAME`         | `b3nd-node-d1`                                            | The name given at `GET /` and in `status().details.profile.name`. |
| `B3ND_ROOTS`             | `open/learn/,open/b3nd-conformance/,open/b3nd-demo/` | Comma-separated roots the node accepts URIs under.                |
| `B3ND_TTL_SECONDS`       | `86400`                                                   | How long an output is kept after it was written.                  |
| `B3ND_MAX_ROWS`          | `5000`                                                    | How many outputs the whole node holds.                            |
| `B3ND_MAX_PAYLOAD_BYTES` | `16384`                                                   | The largest payload accepted. At most 1,000,000.                  |

| Binding | Kind          | Required | Meaning                                              |
| ------- | ------------- | -------- | ---------------------------------------------------- |
| `DB`    | D1 database   | yes      | The store. One table, `outputs (uri, payload, expires)`. |
| `RATE`  | Rate limiting | no       | 120 requests per 60 seconds per client address.      |

A root is an authority and a first path segment, such as `open/my-app/`. A
leading slash is dropped and a missing trailing slash is added. An entry with
whitespace, `*`, `?`, `#`, `{`, `}` or `//` in it is ignored. If no usable
root is left, the defaults apply.

A number that is not a positive integer falls back to its default. The values
in effect are in `status()`: the roots under `resources`, the payload cap and
the expiry under `details.limits`.

Keep `open/b3nd-conformance/` among the roots if you want to run the
conformance runner without `--prefix`.

## URIs and behaviours

A URI on this node has the form

```
<scheme>://<root><space>/<rest>
```

`<root>` is one of the configured roots. `<space>` is one more path segment,
which the sender picks; a random id is the usual choice, because it is the
only thing that keeps two senders apart. `<rest>` is one or more further
segments. A URI may not contain `*`, `?` or `#` and may not end with `/`.

The scheme picks what the node does with a `receive`. All schemes are stored
in the one table, keyed by the full URI, with the same caps and the same
expiry.

| Scheme         | On `receive`                                                                                                                                                           | On `read`                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `mutable://`   | Stored. A second receive to the same URI replaces the value.                                                                                                           | The value, or a miss.       |
| `immutable://` | Stored once. While that value is live, another receive to the URI is refused: `already written: immutable:// outputs are write-once on this node`.                     | The value, or a miss.       |
| `retract://`   | Stores nothing. `retract://<path>` makes the node stop serving `mutable://<path>`. The payload is not read.                                                            | Always a miss.              |
| `receipt://`   | Play money. Any payload, stored like a mutable output.                                                                                                                 | The value, or a miss.       |
| `priced://`    | Stored only while the same space holds at least one live `receipt://` output. Otherwise refused: `payment required: this node takes play money. Send any output to receipt://<root><space>/<id> first`. | The value, or a miss. Open. |

Some details:

- **Write-once is decided by the statement that writes**
  (`INSERT … ON CONFLICT DO NOTHING`), so of two requests racing for one
  `immutable://` URI exactly one is accepted. Once the value has expired the
  URI can be written again.
- **Retraction maps to `mutable://` and to nothing else.** A retraction of a
  path that holds nothing is accepted. A retraction of a path that holds no
  mutable output but does hold a live `immutable://` one is refused, since
  that output is the only thing the sender can have meant. If both exist, the
  mutable one is retracted and the immutable one stays.
- **Payment is the node's own condition for acceptance.** The protocol leaves
  that to the node, which answers with `accepted: false`. Here the condition
  is a toy: one live receipt in a space pays for every priced write in that
  space until the receipt expires. Receipts are not spent. A receipt and a
  priced output may travel in one `receive`, in that order.
- **Refusals are results, not HTTP errors.** A refused output answers `200`
  with `accepted: false` and an `error` string in its slot.

An example, with the dependency-free client from `b3nd-move`
(`conformance/pin.js`):

```js
import { fromBytes, httpPin, toBytes } from "./conformance/pin.js";

const node = httpPin("https://b3nd-node-d1.<your-subdomain>.workers.dev");
const space = crypto.randomUUID();
const at = (scheme, rest) => `${scheme}://open/b3nd-demo/${space}/${rest}`;

await node.receive([[at("priced", "article"), toBytes({ title: "hello" })]]);
// [{ accepted: false, error: "payment required: this node takes play money. …" }]

await node.receive([[at("receipt", "1"), toBytes({ coins: 1 })]]);
// [{ accepted: true }]

await node.receive([[at("priced", "article"), toBytes({ title: "hello" })]]);
// [{ accepted: true }]

const [[, payload]] = await node.read([at("priced", "article")]);
fromBytes(payload); // { title: "hello" }
```

### Reading

| Locator                              | Answer                                                |
| ------------------------------------ | ----------------------------------------------------- |
| `<uri>`                              | the stored bytes, or `null`                           |
| `<prefix>?fn=ls&format=uris`         | URIs one segment below the prefix                     |
| `<prefix>?fn=find&format=uris`       | URIs at any depth below the prefix                    |
| `<prefix>?fn=count`                  | how many URIs sit one segment below the prefix        |
| `…/<space>/notes/{id}`               | URIs that match the template                          |
| `…/<space>/notes/{id}?fn=count`      | how many match                                        |

These work for every stored scheme. A listing prefix, and the part of a
template before its first variable, must name a scheme, a root and a whole
space. A listing at a root answers `400`, and so does one under `retract://`,
which stores nothing.

Listings answer with `format=uris` only. To load what is under a prefix, list
it and then read the URIs.

Template locators are experimental and not part of the protocol document.
`{var}` stands for one path segment and `{+var}` for any depth (RFC 6570,
Levels 1 to 3).

## Limits

| Limit               | Value                                    | When it is passed                                  |
| ------------------- | ---------------------------------------- | -------------------------------------------------- |
| Payload             | `B3ND_MAX_PAYLOAD_BYTES`, 16,384 bytes   | that output is refused                             |
| URI                 | 480 bytes                                | that output is refused                             |
| Outputs per receive | 64                                       | `400`                                              |
| Locators per read   | 64                                       | `400`                                              |
| Request body        | 64 × (payload cap + 16), 1,049,600 bytes | `413`                                              |
| Rows on the node    | `B3ND_MAX_ROWS`, 5,000                   | a new URI is refused: `This node is full; try again later` |
| URIs per listing    | 1,000                                    | the listing is cut short, and nothing says so      |
| Lifetime            | `B3ND_TTL_SECONDS`, one day              | the output is no longer served                     |
| Requests            | 120 per 60 seconds per client address    | `429`, when `RATE` is bound                        |

When the node is full, a URI that is already stored can still be rewritten.

`status().details.limits` carries the payload cap, the batch size, the
locators per read and the lifetime. The other limits are only written here.

Writing an output again restarts its lifetime. Expired rows are deleted the
next time a write arrives, and are never served in between.

A template `?fn=count` counts what a template listing would return, so it
stops at 1,000. A prefix `?fn=count` is exact.

The rate limit covers `receive` and `read`. `status` and `GET /` are not
counted. The key is the `CF-Connecting-IP` header, so people behind one
address share one count. Remove the `[[ratelimits]]` block from
`wrangler.toml` to run without it. `namespace_id` in that block is any
positive integer that no other rate limiter in your account uses.

The store's own error text is never returned. Anything unexpected answers
`500 Internal error`, and the detail goes to the Worker's log.

To enforce the row cap, each write counts the rows in the table, so the work
a write does grows with the table. D1 bills by rows read. Check what that
comes to before raising `B3ND_MAX_ROWS`.

## Checking a node

The black-box conformance runner is in `b3nd-move`, under `conformance/`:

```sh
deno run --allow-net conformance/run.ts https://b3nd-node-d1.<your-subdomain>.workers.dev
```

It writes under `mutable://open/b3nd-conformance/<random id>/`. If you changed
the roots, pass `--prefix mutable://<your root><some id>`. It makes about 30
requests, well inside the rate limit.

Checked on 2026-12-18 against `wrangler dev` (wrangler 4.176.0), with the
runner from the `b3nd-move` branch `feat/protocol-draft-0`:

```
must 11/11 (1 skipped) · profile 4/4 · gaps 1 open, 7 closed
```

The skipped check is `observe`, which this node does not serve. The open gap
is number 3, full-format listings: this node lists with `format=uris` only,
so the runner cannot look.

That run was local. The same code has not been checked on a deployed Worker
from this directory: the Deploy button, a production D1 database and the
production rate limiter are untested here.
