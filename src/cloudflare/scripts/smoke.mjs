#!/usr/bin/env node
/**
 * scripts/smoke.mjs — post-deploy smoke test for the b3nd-free cloudflare image
 *
 * Verifies: status, content write+read round-trip, MCP initialize.
 *
 * Usage:
 *   BASE_URL=https://cf-demo-b3nd.<subdomain>.workers.dev \
 *   CONTENT_URL=https://cf-demo-b3nd-content.<subdomain>.workers.dev \
 *   node scripts/smoke.mjs
 *
 *   npm run smoke   # BASE_URL (and optionally CONTENT_URL) must be set in env
 *
 * Env vars:
 *   BASE_URL       required  main HTTP-API worker URL (no trailing slash)
 *   CONTENT_URL    optional  content worker URL; defaults to BASE_URL
 *                            (useful for local dev where both workers are on
 *                            the same host but different ports: set
 *                            CONTENT_URL=http://localhost:8789)
 */

import { randomBytes } from "crypto";

// ── env ───────────────────────────────────────────────────────────────────────

const BASE_URL = (process.env.BASE_URL ?? "").replace(/\/$/, "");
if (!BASE_URL) {
  console.error("Error: BASE_URL is required");
  console.error(
    "  e.g. BASE_URL=https://cf-demo-b3nd.<subdomain>.workers.dev node scripts/smoke.mjs"
  );
  process.exit(1);
}
const CONTENT_URL = (process.env.CONTENT_URL ?? BASE_URL).replace(/\/$/, "");

// ── helpers ───────────────────────────────────────────────────────────────────

let pass = 0;
let fail = 0;

function ok(label) {
  console.log(`  ✓ ${label}`);
  pass++;
}

function ko(label, detail = "") {
  console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
  fail++;
}

function check(label, condition, detail = "") {
  if (condition) ok(label);
  else ko(label, detail);
}

// ── 1. status ─────────────────────────────────────────────────────────────────

console.log(`\n[1/4] GET ${BASE_URL}/api/v1/status`);
let statusBody;
try {
  const res = await fetch(`${BASE_URL}/api/v1/status`);
  statusBody = await res.json().catch(() => null);
  check("HTTP 200", res.status === 200, `got ${res.status}`);
  check("status=healthy", statusBody?.status === "healthy", `got ${JSON.stringify(statusBody?.status)}`);
  check("node field present", typeof statusBody?.node === "string", `got ${JSON.stringify(statusBody?.node)}`);
  check("image field present", typeof statusBody?.image === "string", `got ${JSON.stringify(statusBody?.image)}`);
  if (statusBody) console.log(`     node=${statusBody.node}, image=${statusBody.image}, backend=${statusBody.backend}`);
} catch (err) {
  ko("status request failed", String(err));
}

// ── 2. content write ──────────────────────────────────────────────────────────

const smokeSlug = randomBytes(4).toString("hex");
const smokeUri = `bytes://smoke/${smokeSlug}`;
const smokeUriEncoded = encodeURIComponent(smokeUri);
const smokePayload = `b3nd-smoke-${Date.now()}`;

console.log(`\n[2/4] POST ${CONTENT_URL}/api/v1/content/${smokeUri}`);
try {
  const res = await fetch(`${CONTENT_URL}/api/v1/content/${smokeUriEncoded}`, {
    method: "POST",
    body: smokePayload,
    headers: { "content-type": "application/octet-stream" },
  });
  check("write HTTP 200", res.status === 200, `got ${res.status}: ${await res.text().catch(() => "")}`);
} catch (err) {
  ko("content write failed", String(err));
}

// ── 3. content read (round-trip) ──────────────────────────────────────────────

console.log(`\n[3/4] GET ${CONTENT_URL}/api/v1/content/${smokeUri}`);
try {
  const res = await fetch(`${CONTENT_URL}/api/v1/content/${smokeUriEncoded}`);
  const body = await res.text();
  check("read HTTP 200", res.status === 200, `got ${res.status}`);
  check("round-trip payload matches", body === smokePayload, `got "${body}", expected "${smokePayload}"`);
} catch (err) {
  ko("content read failed", String(err));
}

// ── 4. MCP initialize ─────────────────────────────────────────────────────────

console.log(`\n[4/4] POST ${BASE_URL}/api/v1/mcp  (MCP initialize)`);
try {
  const res = await fetch(`${BASE_URL}/api/v1/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "smoke", version: "0" },
      },
      id: 1,
    }),
  });
  // Streamable HTTP MCP responds 200 with JSON or SSE; either is fine.
  check("MCP HTTP 200", res.status === 200, `got ${res.status}: ${await res.text().catch(() => "")}`);
} catch (err) {
  ko("MCP request failed", String(err));
}

// ── summary ───────────────────────────────────────────────────────────────────

console.log(`\n${"─".repeat(50)}`);
console.log(`  ${pass + fail} checks: ${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.error("  SMOKE FAILED");
  process.exit(1);
}
console.log("  SMOKE OK");
