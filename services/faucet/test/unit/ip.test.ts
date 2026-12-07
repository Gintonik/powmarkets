// docs/services.md §3.1 client IP: the TCP peer address, except when FAUCET_TRUST_PROXY=1 and the
// peer is 127.0.0.1/::1: then the rightmost X-Forwarded-For entry. IPv6 grouped by /48, key
// exactly `${h0}:${h1}:${h2}::/48` (lowercase hex, no leading zeros), identical to the website
// relay's keys. D8 (/56) superseded by /48 (review-4 R1). IPv4 is per-address; ::ffff:a.b.c.d is a.b.c.d.
// The faucet only binds 127.0.0.1, so a non-loopback peer cannot be produced over a real socket;
// this pure function is where that branch is tested.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clientIp } from "../../src/ip.ts";

describe("clientIp", () => {
  it("without trust: the peer, XFF ignored", () => {
    assert.equal(
      clientIp("127.0.0.1", "203.0.113.7", false),
      clientIp("127.0.0.1", undefined, false),
    );
    assert.notEqual(
      clientIp("127.0.0.1", "203.0.113.7", false),
      clientIp("203.0.113.7", undefined, false),
    );
  });

  it("trust + loopback IPv4 peer: rightmost XFF entry", () => {
    assert.equal(
      clientIp("127.0.0.1", "198.51.100.1, 203.0.113.7", true),
      clientIp("203.0.113.7", undefined, false),
    );
  });

  it("trust + loopback IPv6 peer (::1): rightmost XFF entry", () => {
    assert.equal(
      clientIp("::1", "198.51.100.1,203.0.113.7", true),
      clientIp("203.0.113.7", undefined, false),
    );
  });

  it("trust + spoofed left entries do not matter", () => {
    assert.equal(
      clientIp("127.0.0.1", "1.1.1.1, 9.9.9.9, 203.0.113.7", true),
      clientIp("127.0.0.1", "8.8.8.8, 203.0.113.7", true),
    );
  });

  it("trust + non-loopback peer: the peer, XFF ignored", () => {
    assert.equal(clientIp("10.0.0.5", "203.0.113.7", true), clientIp("10.0.0.5", undefined, false));
    assert.notEqual(
      clientIp("10.0.0.5", "203.0.113.7", true),
      clientIp("203.0.113.7", undefined, false),
    );
  });

  it("trust + loopback peer without XFF: the peer", () => {
    assert.equal(clientIp("127.0.0.1", undefined, true), clientIp("127.0.0.1", undefined, false));
  });

  it("IPv6 addresses in one /64 share a key (and so in one /48)", () => {
    assert.equal(
      clientIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd", undefined, false),
      clientIp("2001:db8:1:2::1", undefined, false),
    );
    assert.equal(
      clientIp("127.0.0.1", "2001:db8:1:2:3:4:5:6", true),
      clientIp("127.0.0.1", "2001:db8:1:2:ffff::", true),
    );
  });

  it("R1: IPv6 addresses in different /56s of one /48 share a key (D8 superseded by /48, review-4 R1)", () => {
    assert.equal(
      clientIp("2001:db8:1:2::1", undefined, false),
      clientIp("2001:db8:1:102::1", undefined, false),
    );
    assert.equal(
      clientIp("2001:db8:1::1", undefined, false),
      clientIp("2001:db8:1:ffff:ffff:ffff:ffff:ffff", undefined, false),
    );
  });

  it("R1: IPv6 addresses in adjacent /48s differ (review-4 R1)", () => {
    assert.notEqual(
      clientIp("2001:db8:1::1", undefined, false),
      clientIp("2001:db8:2::1", undefined, false),
    );
    assert.notEqual(
      clientIp("2001:db8:1:ffff:ffff:ffff:ffff:ffff", undefined, false),
      clientIp("2001:db8:2::", undefined, false),
    );
  });

  it("R1: exact key format `${h0}:${h1}:${h2}::/48`, lowercase, no leading zeros (review-4 R1)", () => {
    const key = (a: string) => clientIp(a, undefined, false);
    assert.equal(key("2001:0db8:0001:0203::5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8:1:203::5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8:1:203:0:0:192.0.2.5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8:1::192.0.2.5"), "2001:db8:1::/48");
    assert.equal(key("2001:0DB8:0001:ABCD::5"), "2001:db8:1::/48");
    assert.equal(key("2001:db8::1"), "2001:db8:0::/48");
    assert.equal(key("2a00:1450:4001:82a::200e"), "2a00:1450:4001::/48");
    assert.equal(clientIp("127.0.0.1", "2001:0db8:0001:0203::5", true), "2001:db8:1::/48");
  });

  it("IPv4 addresses are not grouped", () => {
    assert.notEqual(
      clientIp("203.0.113.7", undefined, false),
      clientIp("203.0.113.8", undefined, false),
    );
    assert.notEqual(
      clientIp("203.0.113.7", undefined, false),
      clientIp("203.0.114.7", undefined, false),
    );
  });

  it("R1: IPv4-mapped IPv6 (::ffff:a.b.c.d) keys as the IPv4 address, not a /48", () => {
    assert.equal(
      clientIp("::ffff:203.0.113.7", undefined, false),
      clientIp("203.0.113.7", undefined, false),
    );
    assert.notEqual(
      clientIp("::ffff:203.0.113.7", undefined, false),
      clientIp("::ffff:203.0.113.8", undefined, false),
    );
    assert.equal(
      clientIp("127.0.0.1", "::ffff:198.51.100.9", true),
      clientIp("198.51.100.9", undefined, false),
    );
  });
});
