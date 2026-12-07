// Token images for wallets (SPEC v0.10 §7.6): the label JSONs (token-labels branch) name
// https://pow.markets/brand/tokens/<name>.png. Each is a real PNG, 512x512, with the .png name so Caddy's file server
// sends image/png; nothing in the Caddyfile overrides the type for /brand/.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("token images", () => {
  for (const name of ["yes", "no", "lp", "powusd"]) {
    it(`${name}.png: a PNG, 512 x 512, under 64 KiB`, () => {
      const b = readFileSync(`${APP}public/brand/tokens/${name}.png`);
      assert.deepEqual(b.subarray(0, 8), PNG_SIGNATURE);
      assert.equal(b.subarray(12, 16).toString("latin1"), "IHDR");
      assert.deepEqual([b.readUInt32BE(16), b.readUInt32BE(20)], [512, 512]);
      assert.ok(b.length < 64 * 1024, `${b.length} bytes`);
    });
  }
  it("served as image/png (no Content-Type override for /brand/), readable cross-origin (SPEC v0.10 §7.6)", () => {
    const caddy = readFileSync(`${REPO}services/caddy/Caddyfile`, "utf8");
    for (const line of caddy.split("\n")) assert.ok(!(/brand/.test(line) && /Content-Type/i.test(line)), line);
    assert.match(caddy, /@tokenFiles \{\s*path \/brand\/tokens\/\*\s*method GET HEAD\s*\}\s*header @tokenFiles Access-Control-Allow-Origin "\*"/);
    // only there: no site-wide CORS
    assert.equal((caddy.match(/Access-Control-Allow-Origin/g) ?? []).length, 1);
  });
  it("made by the brand scripts (outlined Rubik Black, brand colours only)", () => {
    const g = readFileSync(`${APP}scripts/brand/tokens.py`, "utf8");
    for (const hex of ["#0E2A47", "#3FA9F5", "#FFFFFF", "#1FA67A", "#E5484D"]) assert.ok(g.includes(hex), hex);
    assert.match(g, /\("yes", "YES", YES, WHITE\)/);
    assert.match(g, /\("powusd", "USD", WHITE, NAVY\)/);
  });
});
