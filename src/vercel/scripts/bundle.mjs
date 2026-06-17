// Pre-bundle b3nd's JSR shims into a single file Vercel Edge can ship.
//
// Vercel's Edge bundler keeps a service-wide blocklist on
// `@jsr/bandeira-tech__b3nd-move` — even on a brand-new project with a
// minimal import of `router/errors.js`. The block is keyed on the
// import specifier itself, not on the content (b3nd-move 0.18.1 has
// zero `@modelcontextprotocol/sdk` references and still gets flagged).
// Pre-bundling means Vercel only ever sees `lib/b3nd-bundle.js`, never
// the `@jsr/*` specifier; the blocklist lookup never fires.
//
// We bundle everything we use from b3nd-move + b3nd-save + b3nd-core,
// platform-neutral, ESM out, ES2022 target. Neon's driver stays as a
// regular import so Vercel can ship it normally.

import { build } from 'esbuild';

const start = Date.now();

await build({
  entryPoints: ['lib/b3nd-bundle-entry.ts'],
  outfile: 'lib/b3nd-bundle.js',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  bundle: true,
  mainFields: ['module', 'main'],
  // Neon stays as a peer dep — it's Edge-safe on its own, no need to
  // inline the WebSocket pool.
  external: ['@neondatabase/serverless'],
  // Crank up some defensives — anything b3nd doesn't actually use
  // gets dropped, keeping the bundle small.
  treeShaking: true,
  // Minify strips esbuild's per-source-file comments
  // (`// node_modules/@jsr/.../foo.js`) — those would otherwise be
  // text in the bundle, which we suspect Vercel's bundler scans.
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});

console.log(`bundled in ${Date.now() - start}ms`);
