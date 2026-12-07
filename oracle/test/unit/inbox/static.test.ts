// docs/oracle.md §13/§14.4: the inbox is keyless (no chain key, no oracle key, no operator credentials),
// makes no outbound network calls and never fetches anything written in a submission; our server
// never fetches snow-forecast.com or snowly.eu. Checked on the source text of oracle/src/inbox.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { INBOX_SRC } from "../../helpers/paths.ts";

const EXPECTED = [
  "powscout.ts",
  "regions.ts",
  "store.ts",
  "server.ts",
  "nonce.ts",
  "ratelimit.ts",
  "notify.ts",
  "intake.ts",
  "cli.ts",
  "main.ts",
  "log.ts",
  "refusal.ts",
];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|js|mjs|cjs|mts|cts)$/.test(name)) out.push(p);
  }
  return out;
}

/** Source without comments (strings are kept). Good enough for these checks. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function specifiers(src: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g;
  for (const m of src.matchAll(re)) out.push(m[1]!);
  return out;
}

const ALLOWED_NODE = new Set([
  "node:http",
  "node:crypto",
  "node:fs",
  "node:fs/promises",
  "node:path",
  "node:url",
  "node:os",
  "node:process",
  "node:util",
  "node:sqlite",
  "node:buffer",
  "node:stream",
  "node:stream/promises",
  "node:events",
  "node:timers",
  "node:timers/promises",
  "node:string_decoder",
  "node:assert",
  "node:assert/strict",
]);
const ALLOWED_PACKAGES = new Set(["yaml"]);

function files(): { path: string; rel: string; src: string }[] {
  assert.ok(existsSync(INBOX_SRC), "oracle/src/inbox does not exist yet");
  const all = walk(INBOX_SRC);
  return all.map((p) => ({
    path: p,
    rel: relative(INBOX_SRC, p),
    src: stripComments(readFileSync(p, "utf8")),
  }));
}

describe("static checks on oracle/src/inbox", () => {
  it("has the modules of the test contract", () => {
    for (const f of EXPECTED)
      assert.ok(existsSync(join(INBOX_SRC, f)), `missing oracle/src/inbox/${f}`);
  });

  it("imports only node built-ins it needs, `yaml`, and its own modules (no chain, key or signer code)", () => {
    for (const f of files()) {
      for (const spec of specifiers(f.src)) {
        if (spec.startsWith(".")) {
          const target = resolve(dirname(f.path), spec);
          assert.ok(
            target.startsWith(INBOX_SRC.endsWith(sep) ? INBOX_SRC : INBOX_SRC + sep),
            `${f.rel} imports ${spec}, outside oracle/src/inbox`,
          );
        } else if (spec.startsWith("node:")) {
          assert.ok(ALLOWED_NODE.has(spec), `${f.rel} imports ${spec}`);
        } else {
          assert.ok(ALLOWED_PACKAGES.has(spec), `${f.rel} imports package ${spec}`);
        }
      }
    }
  });

  it("uses no dynamic import or require", () => {
    for (const f of files()) {
      assert.ok(!/\bimport\s*\(/.test(f.src), `${f.rel} uses dynamic import()`);
      assert.ok(!/\brequire\s*\(/.test(f.src), `${f.rel} uses require()`);
      assert.ok(!/\bcreateRequire\b/.test(f.src), `${f.rel} uses createRequire`);
      assert.ok(!/process\.binding|process\.dlopen/.test(f.src), `${f.rel} loads native code`);
    }
  });

  it("makes no outbound network call", () => {
    for (const f of files()) {
      for (const [what, re] of [
        ["fetch()", /\bfetch\s*\(/],
        ["globalThis.fetch", /\bglobalThis\s*\.\s*fetch\b/],
        ["WebSocket", /\bWebSocket\b/],
        ["XMLHttpRequest", /\bXMLHttpRequest\b/],
        ["EventSource", /\bEventSource\b/],
        ["undici", /\bundici\b/],
        ["http.request/get", /\bhttps?\s*\.\s*(request|get)\s*\(/],
        [
          "named request/get import from node:http",
          /import\s*\{[^}]*\b(request|get|Agent|globalAgent)\b[^}]*\}\s*from\s*["']node:http["']/,
        ],
        ["net.connect / createConnection", /\b(connect|createConnection)\s*\(/],
      ] as const) {
        assert.ok(!re.test(f.src), `${f.rel} contains ${what}`);
      }
      const ns = /import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*["']node:http["']/.exec(f.src);
      if (ns) {
        const re = new RegExp(`\\b${ns[1]!}\\s*\\.\\s*(request|get|Agent|globalAgent)\\b`);
        assert.ok(!re.test(f.src), `${f.rel} uses ${ns[1]!}.request/get`);
      }
    }
  });

  it("touches no chain, key or signer material", () => {
    for (const f of files()) {
      for (const [what, re] of [
        ["@solana", /@solana\//],
        ["anchor", /@coral-xyz|@anchor-lang/],
        ["Keypair", /\bKeypair\b/],
        ["secretKey", /\bsecretKey\b/],
        ["ed25519 signing", /\bed25519\b|\bnacl\b|tweetnacl/i],
        ["keys/ directory", /["'`][^"'`]*\bkeys\//],
        ["oracle signer env", /ORACLE_SIGNER|ORACLE_IPC_TOKEN|KEEPER_ORACLE_KEYPAIRS/],
        ["RPC", /\bRPC_URL\b|\bConnection\s*\(/],
        ["signer IPC socket", /pow-oracle\/signer|signer-\d\.sock/],
      ] as const) {
        assert.ok(!re.test(f.src), `${f.rel} references ${what}`);
      }
    }
  });

  it("never names snow-forecast.com or snowly.eu", () => {
    for (const p of walk(INBOX_SRC)) {
      const raw = readFileSync(p, "utf8").toLowerCase();
      assert.ok(
        !raw.includes("snow-forecast.com"),
        `${relative(INBOX_SRC, p)} names snow-forecast.com`,
      );
      assert.ok(!raw.includes("snowly.eu"), `${relative(INBOX_SRC, p)} names snowly.eu`);
    }
  });

  it("spawns no processes and opens no worker", () => {
    for (const f of files()) {
      assert.ok(
        !/child_process|worker_threads|node:cluster/.test(f.src),
        `${f.rel} can spawn code`,
      );
    }
  });
});
