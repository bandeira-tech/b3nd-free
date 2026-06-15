# Deployment update playbook

What lives where, and the order to follow when you change a lib and want
the deployed stack to pick it up.

## The fleet

| Surface             | Where                                  | Owns        | URL                                                    |
|---------------------|----------------------------------------|-------------|--------------------------------------------------------|
| HTTP API + WS + MCP | Worker `cf-demo-b3nd`                  | `B3ndDo` DO | https://cf-demo-b3nd.rafaelbandeira3.workers.dev       |
| Content API         | Worker `cf-demo-b3nd-content`          | —           | https://cf-demo-b3nd-content.rafaelbandeira3.workers.dev |
| Web UI              | Cloudflare Pages `b3nd-web-rig`        | —           | https://b3nd-web-rig.pages.dev                         |
| Lib `b3nd-core`     | JSR `@bandeira-tech/b3nd-core`         | —           | https://jsr.io/@bandeira-tech/b3nd-core                |
| Lib `b3nd-move`     | JSR `@bandeira-tech/b3nd-move`         | —           | https://jsr.io/@bandeira-tech/b3nd-move                |
| Lib `b3nd-save`     | JSR `@bandeira-tech/b3nd-save`         | —           | https://jsr.io/@bandeira-tech/b3nd-save                |

Both Workers + Pages consume the three libs via JSR. The npm-side shim
is `@jsr/bandeira-tech__<lib>` (configured via `.npmrc` pointing
`@jsr:registry=https://npm.jsr.io`).

## Cloudflare auth (one-time per machine)

The env-injected `CLOUDFLARE_API_TOKEN` lacks the right scopes. Use
OAuth instead, and run every wrangler command with the env token unset:

```sh
env -u CLOUDFLARE_API_TOKEN sh -c 'cd ~/ws/cf.demo.b3nd && npx wrangler login'
```

For every later `wrangler` / `npm run deploy` call, prefix with
`env -u CLOUDFLARE_API_TOKEN sh -c '…'`.

## Library release (b3nd-core / b3nd-move / b3nd-save)

```sh
cd ~/ws/b3nd-<name>
# 1. edit, run tests
deno task test
# 2. bump deno.json `version` + add a CHANGELOG.md entry
# 3. commit
git add . && git commit -m "feat: …"
# 4. publish to JSR (browser OAuth on first time)
deno publish
# 5. push the source
git push origin main
```

**Caching caveat — important.** JSR is fast, but the npm-shim at
`npm.jsr.io` sits behind Cloudflare with `s-maxage=86400`
(24 h) on the percent-encoded URL form that npm uses. After publish:

- JSR metadata sees the new version immediately
  (`curl https://jsr.io/@bandeira-tech/<name>/meta.json`)
- The npm-shim's plain URL refreshes within ~1 min
  (`curl https://npm.jsr.io/@jsr/bandeira-tech__<name>`)
- The encoded URL **npm itself uses**
  (`https://npm.jsr.io/@jsr%2fbandeira-tech__<name>`) stays cached
  on the edge for up to 24 h.

Result: `npm install` with a caret range (`^0.8.1`) often fails with
`ETARGET: No matching version`. Two ways out:

1. **Pin to exact** in `package.json`: `"@jsr/…b3nd-save": "0.8.1"`.
   The exact-version code path bypasses the stale manifest. Use this
   in the consumer repos.
2. **Fallback — install from tarball URL** directly:

   ```sh
   npm install --save-exact \
     https://npm.jsr.io/~/11/@jsr/bandeira-tech__b3nd-save/0.8.1.tgz
   ```

   This bakes the URL into `package.json`; switch back to the exact
   semver pin once the cache rolls over.

## Bump + redeploy: cf.demo.b3nd (both Workers)

```sh
cd ~/ws/cf.demo.b3nd
# 1. bump exact versions in package.json (e.g. b3nd-save 0.8.1 → 0.9.0)
# 2. install
npm install
npm run typecheck
# 3. deploy both Workers in one shot (http first, then content)
env -u CLOUDFLARE_API_TOKEN sh -c 'npm run deploy'
# 4. smoke
curl -sS https://cf-demo-b3nd.rafaelbandeira3.workers.dev/api/v1/status
# 5. commit + push
git add package.json package-lock.json && git commit -m "chore: bump …"
git push
```

Per-Worker deploys (if you only changed one side):

```sh
env -u CLOUDFLARE_API_TOKEN sh -c 'npm run deploy:http'
env -u CLOUDFLARE_API_TOKEN sh -c 'npm run deploy:content'
```

Local dev (no auth needed):

```sh
npm run dev            # http  on :8787
npm run dev:content    # content on :8789
```

State survives `wrangler dev` restarts in `.wrangler/state/`.

## Bump + redeploy: b3nd-web-rig (Cloudflare Pages)

```sh
cd ~/ws/b3nd-web-rig
# 1. bump exact versions in package.json
npm install
npm run build      # writes dist/
# 2. deploy
env -u CLOUDFLARE_API_TOKEN sh -c '\
  npx wrangler pages deploy dist \
    --project-name b3nd-web-rig \
    --branch main \
    --commit-dirty=true'
# 3. commit + push
git add package.json package-lock.json && git commit -m "chore: bump …"
git push
```

Local dev:

```sh
npm run dev   # :5555 — talks to whatever instances.json points at
```

`public/instances.json` controls which backends the UI connects to
(default: `cf-demo-b3nd.rafaelbandeira3.workers.dev`).

## When you change a lib used by both Workers + Pages

1. Publish the lib (steps above) — `deno publish`.
2. Bump cf.demo.b3nd, redeploy both Workers.
3. Bump b3nd-web-rig, rebuild, redeploy Pages.
4. Smoke each surface; for the WS path, `wscat` or a quick Node script
   with `WebSocketClient` from `@jsr/bandeira-tech__b3nd-move/ws/client`
   subscribed to `bytes://**` while a separate HTTP receive fires.

## Verifying the WebSocket end-to-end

```sh
cd ~/ws/cf.demo.b3nd
cat > /tmp/ws-smoke.mjs <<'EOF'
import { WebSocketClient } from "@jsr/bandeira-tech__b3nd-move/ws/client";
import { HttpClient } from "@jsr/bandeira-tech__b3nd-move/http/client";
const HOST = "cf-demo-b3nd.rafaelbandeira3.workers.dev";
const ws = new WebSocketClient({ url: `wss://${HOST}/api/v1/ws`, reconnect: { enabled: false }});
const http = new HttpClient({ url: `https://${HOST}` });
const ac = new AbortController();
(async () => { for await (const b of ws.observe(["bytes://smoke/**"], ac.signal)) console.log("PUSH:", b); })();
await new Promise(r => setTimeout(r, 400));
await http.receive([[`bytes://smoke/${Date.now()}`, new TextEncoder().encode("hi")]]);
await new Promise(r => setTimeout(r, 500));
ac.abort();
EOF
cp /tmp/ws-smoke.mjs ./ws-smoke.mjs && node ws-smoke.mjs; rm ws-smoke.mjs
```

You should see a `PUSH:` line within ~10–50 ms of the receive.

## Rolling back

Workers and Pages both keep version history; CF dashboard → Workers →
`cf-demo-b3nd` → Deployments → Rollback. Same for `cf-demo-b3nd-content`
and the Pages project. The DO's SQLite storage is not touched by a
Worker rollback — only the Worker code is restored.

If you need to wipe the DO's persisted state (development only — careful
in prod), there's no public CLI; create a fresh DO instance by changing
the singleton name in `src/http-worker.ts` (currently
`idFromName("rig")`) and redeploy.
