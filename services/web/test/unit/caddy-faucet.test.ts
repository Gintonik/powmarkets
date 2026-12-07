// docs/webapp.md §1.3 and W15: the faucet is reached from the site only through Caddy:
// POST /api/faucet → rewrite to /faucet → reverse_proxy 127.0.0.1:8787, 1 KB body cap, ahead of the
// /api/* handler (pow-web is not in the path). Caddy replaces any client X-Forwarded-For with the
// real client address because no trusted_proxies are configured, so nothing may re-introduce the
// client's header. Static text checks only (no caddy binary on pow-dev); the full `caddy adapt`
// route-order test of §9(d) belongs to the Caddy test set.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SERVICES_ROOT } from "../../../common/test/helpers/env.ts";

const PATH = resolve(SERVICES_ROOT, "caddy/Caddyfile");
const text = () => readFileSync(PATH, "utf8");
const strip = (s: string) =>
  s
    .split("\n")
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter((l) => l !== "")
    .join("\n");

/** The body of the `{ ... }` block that starts at `start` (brace matching). */
function blockAt(s: string, start: number): string {
  const open = s.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++;
    if (s[i] === "}" && --depth === 0) return s.slice(open + 1, i);
  }
  throw new Error("unbalanced braces");
}

describe("Caddyfile faucet route", () => {
  it("the @faucet matcher is exactly POST + path /api/faucet", () => {
    const s = strip(text());
    const m = blockAt(s, s.indexOf("@faucet {"));
    assert.deepEqual(
      m
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .sort(),
      ["method POST", "path /api/faucet"],
    );
  });
  it("handle @faucet: 1KB body cap, rewrite to /faucet, proxy to 127.0.0.1:8787 and nothing else", () => {
    const s = strip(text());
    const h = blockAt(s, s.indexOf("handle @faucet"));
    assert.match(h, /request_body\s*\{\s*max_size 1KB\s*\}/);
    assert.match(h, /^rewrite \* \/faucet$/m);
    assert.match(h, /^reverse_proxy 127\.0\.0\.1:8787$/m);
    assert.ok(!/header_up/i.test(h), "no header_up in the faucet route");
  });
  it("the faucet route comes before handle /api/* and after the inbox", () => {
    const s = strip(text());
    const inbox = s.indexOf("handle /in/*");
    const faucet = s.indexOf("handle @faucet");
    const api = s.indexOf("handle /api/*");
    assert.ok(inbox >= 0 && faucet > inbox && api > faucet, `${inbox} ${faucet} ${api}`);
  });
  it("the inbox drops Via with a deferred header rule (header_down -Via ran too early: verify (d))", () => {
    const s = strip(text());
    const start = s.indexOf("handle /in/*");
    const block = s.slice(start, s.indexOf("handle @faucet"));
    assert.match(block, /header \{\s*defer\s*-Via\s*\}\s*reverse_proxy 127\.0\.0\.1:8788/);
    assert.doesNotMatch(block, /header_down -Via/);
  });
  it("no trusted_proxies and no X-Forwarded-For passthrough anywhere", () => {
    const s = strip(text());
    assert.ok(!/trusted_proxies/.test(s));
    assert.ok(!/header_up\s+[+]?X-Forwarded-For/i.test(s));
  });
  it("the faucet's /health is not routed publicly", () => {
    assert.ok(
      !/8787/.test(
        strip(text()).replace(/handle @faucet[\s\S]*?reverse_proxy 127\.0\.0\.1:8787/, ""),
      ),
    );
  });
});
