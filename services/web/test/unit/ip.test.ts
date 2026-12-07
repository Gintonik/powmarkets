// docs/webapp.md §1.3: pow-web uses the same client-IP rule as the faucet (rightmost XFF entry, only
// when the TCP peer is 127.0.0.1/::1 and WEB_TRUST_PROXY=1; IPv6 grouped by /48), and §3.1: logs
// carry a salted hash, never the full IP. W15: no client-supplied XFF is trusted from elsewhere.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clientIp, ipHash } from "../../src/ip.ts";
import { clientIp as faucetClientIp } from "../../../faucet/src/ip.ts";

const CASES: [string, string | undefined, boolean][] = [
  ["127.0.0.1", undefined, false],
  ["127.0.0.1", "203.0.113.7", false],
  ["127.0.0.1", "203.0.113.7", true],
  ["127.0.0.1", "198.51.100.1, 203.0.113.7", true],
  ["::1", "198.51.100.1,203.0.113.7", true],
  ["10.0.0.5", "203.0.113.7", true],
  ["203.0.113.9", "1.1.1.1", true],
  ["127.0.0.1", undefined, true],
  ["2001:db8:1:2::1", undefined, false],
  ["127.0.0.1", "2001:db8:1:2:3:4:5:6", true],
];

describe("clientIp is the faucet's rule", () => {
  for (const [peer, xff, trust] of CASES) {
    it(`peer ${peer}, xff ${String(xff)}, trust ${trust}`, () => {
      assert.equal(clientIp(peer, xff, trust), faucetClientIp(peer, xff, trust));
    });
  }
});

describe("clientIp", () => {
  it("without trust: XFF ignored", () => {
    assert.equal(
      clientIp("127.0.0.1", "203.0.113.7", false),
      clientIp("127.0.0.1", undefined, false),
    );
  });
  it("trust + loopback: rightmost XFF entry; spoofed left entries do not matter", () => {
    assert.equal(
      clientIp("127.0.0.1", "1.1.1.1, 9.9.9.9, 203.0.113.7", true),
      clientIp("203.0.113.7", undefined, false),
    );
  });
  it("trust + non-loopback peer: the peer (XFF from elsewhere never trusted)", () => {
    assert.equal(clientIp("10.0.0.5", "203.0.113.7", true), clientIp("10.0.0.5", undefined, false));
  });
  it("IPv6 grouped by /48 (faucet rule, main 04cd58e): key h0:h1:h2::/48", () => {
    assert.equal(clientIp("2001:db8:1:2::1", undefined, false), "2001:db8:1::/48");
    assert.equal(
      clientIp("2001:db8:1:2::1", undefined, false),
      clientIp("2001:db8:1:ffff::9", undefined, false),
    );
    assert.notEqual(
      clientIp("2001:db8:1:2::1", undefined, false),
      clientIp("2001:db8:2:2::1", undefined, false),
    );
  });
});

describe("ipHash", () => {
  const salt = new Uint8Array(32).fill(7);
  it("deterministic for one salt, differs across salts and IPs", () => {
    assert.equal(ipHash("203.0.113.7", salt), ipHash("203.0.113.7", salt));
    assert.notEqual(ipHash("203.0.113.7", salt), ipHash("203.0.113.8", salt));
    assert.notEqual(ipHash("203.0.113.7", salt), ipHash("203.0.113.7", new Uint8Array(32).fill(8)));
  });
  it("never contains the IP", () => {
    for (const ip of ["203.0.113.7", "2001:db8:1::"]) {
      const h = ipHash(ip, salt);
      assert.ok(!h.includes(ip), h);
      assert.ok(!h.includes("203.0.113"), h);
    }
  });
});
