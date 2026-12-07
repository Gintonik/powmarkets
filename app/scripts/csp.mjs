// Content-Security-Policy for the static pages (docs/webapp.md §1.4, W16).
//   node scripts/csp.mjs --out-dir <dir> --write <file> [--hosts <json>]
// Scans every .html file under --out-dir. Every inline <script> that is not JSON data is listed in script-src by
// its sha256 (never 'unsafe-inline'). Exits 1 when something cannot be covered by a hash: an unterminated
// <script>, an inline event-handler attribute (onclick= ...), or a javascript: URL. Writes exactly one line
// `Content-Security-Policy "<policy>"` for Caddy to import.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The one place where hosts are listed. Re-check against Privy's CSP guide whenever Privy is upgraded.
const PRIVY_CONNECT = ["https://auth.privy.io", "https://*.rpc.privy.systems"];
const PRIVY_FRAME = ["https://auth.privy.io", "https://challenges.cloudflare.com"];
const PRIVY_CHILD = ["https://auth.privy.io"];
const PRIVY_SCRIPT = ["https://challenges.cloudflare.com"];
// Only when WalletConnect / Coinbase WalletLink is enabled (hosts.walletConnect = true).
const WALLETCONNECT_CONNECT = [
  "wss://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "wss://www.walletlink.org",
  "https://explorer-api.walletconnect.com",
];
const WALLETCONNECT_FRAME = ["https://verify.walletconnect.com", "https://verify.walletconnect.org"];

function fail(msg, code = 1) {
  process.stderr.write(`csp: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (v === undefined) fail(`missing value for ${k}`, 2);
    if (k === "--out-dir") o.outDir = v;
    else if (k === "--write") o.write = v;
    else if (k === "--hosts") o.hosts = v;
    else fail(`unknown argument ${k}`, 2);
  }
  if (!o.outDir || !o.write) fail("usage: csp.mjs --out-dir <dir> --write <file> [--hosts <json>]", 2);
  return o;
}

function* walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (p.endsWith(".html")) yield p;
  }
}

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

function inlineScripts(html) {
  const found = [];
  for (const m of html.matchAll(SCRIPT_RE)) {
    const attrs = m[1];
    if (/\bsrc\s*=/.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? "";
    if (type === "application/json" || type === "application/ld+json") continue;
    if (m[2].trim() === "") continue;
    found.push(m[2]);
  }
  return found;
}

/** Things a script hash cannot cover; they would need 'unsafe-inline' or 'unsafe-hashes', which we never add. */
function uncoverable(html) {
  const opens = (html.match(/<script[\s>]/gi) ?? []).length;
  const closes = (html.match(/<\/script\s*>/gi) ?? []).length;
  if (opens !== closes) return "unterminated <script> tag";
  const noScripts = html.replace(SCRIPT_RE, "");
  if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(noScripts)) return "inline event-handler attribute";
  if (/(?:href|src|action)\s*=\s*["']?\s*javascript:/i.test(noScripts)) return "javascript: URL";
  return null;
}

function buildPolicy({ hashes = [], walletConnect = false, devnetWss = null } = {}) {
  const connect = ["'self'", ...PRIVY_CONNECT];
  const frame = [...PRIVY_FRAME];
  const child = [...PRIVY_CHILD];
  if (walletConnect) {
    connect.push(...WALLETCONNECT_CONNECT);
    frame.push(...WALLETCONNECT_FRAME);
    child.push(...WALLETCONNECT_FRAME);
  }
  if (devnetWss) connect.push(devnetWss);
  return [
    "default-src 'self'",
    `script-src 'self' ${[...hashes.map((h) => `'${h}'`), ...PRIVY_SCRIPT].join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    // map.pow.markets: the market page's map thumbnail (/data/thumbs/<id>.webp, 2026-12-04)
    "img-src 'self' data: blob: https://map.pow.markets",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    `frame-src ${frame.join(" ")}`,
    `child-src ${child.join(" ")}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  let hosts = {};
  if (o.hosts) {
    try {
      hosts = JSON.parse(o.hosts);
    } catch {
      fail("--hosts is not JSON", 2);
    }
  }
  const used = new Set();
  try {
    for (const file of walk(o.outDir)) {
      const html = readFileSync(file, "utf8");
      const problem = uncoverable(html);
      if (problem) fail(`${problem} in ${file}`);
      for (const body of inlineScripts(html)) used.add(`sha256-${createHash("sha256").update(body, "utf8").digest("base64")}`);
    }
  } catch (e) {
    if (e && e.code === "ENOENT") fail(`--out-dir ${o.outDir} not found`, 2);
    throw e;
  }
  const policy = buildPolicy({
    hashes: [...used].sort(),
    walletConnect: hosts.walletConnect === true,
    devnetWss: typeof hosts.devnetWss === "string" ? hosts.devnetWss : null,
  });
  mkdirSync(dirname(o.write), { recursive: true });
  writeFileSync(o.write, `Content-Security-Policy "${policy}"\n`);
}

main();
