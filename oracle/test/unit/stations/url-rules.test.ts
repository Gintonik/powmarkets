// docs/oracle.md §21.4 URL rules 1–7 and §21.12 "URL rules" list, O44: oracle/src/stations.ts `urlProblem`.
// Written from the spec only.
//
// ASSUMED INTERFACE: urlProblem(text: string, hosts: readonly string[]) -> null | { rule: number; detail: string }
//   (the spec names `urlProblem(text, hosts)`; the return shape is assumed: null = accepted, else the number of
//   the §21.4 rule that refuses it).
// §21.12a item 1 (binding): when several rules fail, the reported one is the first of: scheme, user info, IP
// literal, localhost or private name, non-ASCII or IDN host, port, host not in the lists, path or template.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { urlProblem } from "../../../src/stations.ts";

const HOSTS = ["wcc.sc.egov.usda.gov", "host.gov", "a.localhost", "nas.local", "xn--wcc-xyz.gov"];

function refused(text: string, rules: number[], hosts: readonly string[] = HOSTS): void {
  const p = urlProblem(text, hosts);
  assert.ok(p !== null, `${JSON.stringify(text)} was accepted`);
  assert.ok(
    rules.includes(p.rule),
    `${JSON.stringify(text)} refused by rule ${String(p.rule)}, expected one of ${rules.join(",")}: ${p.detail}`,
  );
  assert.equal(typeof p.detail, "string");
}

describe("§21.12 URL list: each refused with its rule", () => {
  const cases: [string, string, number[]][] = [
    ["user:pass@", "https://user:pass@host.gov/", [3]],
    ["user@", "https://u@host.gov/", [3]],
    ["IPv4 dotted", "https://127.0.0.1/", [4]],
    ["IPv4 decimal", "https://2130706433/", [4]],
    ["IPv4 hex", "https://0x7f.1/", [4]],
    ["IPv4 octal", "https://0177.0.0.1/", [4]],
    ["IPv6 literal", "https://[::1]/", [4]],
    ["public IPv4", "https://8.8.8.8/", [4]],
    ["localhost", "https://localhost/", [6]],
    ["*.localhost", "https://a.localhost/", [6]],
    ["*.local", "https://nas.local/", [6]],
    ["punycode label", "https://xn--wcc-xyz.gov/", [5]],
    ["Cyrillic look-alike host", "https://wсс.sc.egov.usda.gov/", [1]],
    ["upper-case host", "https://HOST.gov/", [2]],
    ["explicit :443", "https://host.gov:443/", [3]],
    ["other port", "https://host.gov:8443/", [3]],
    ["trailing dot", "https://host.gov./", [2, 5]],
    ["http scheme", "http://host.gov/", [2]],
    ["fragment", "https://host.gov/page#x", [3]],
    ["empty fragment", "https://host.gov/#", [3]],
    ["space", "https://host.gov/a b", [1]],
    ["backslash", "https://host.gov\\a", [1]],
    ["dot segment", "https://host.gov/a/../b", [2]],
    ["no path (not the parser's href)", "https://host.gov", [2]],
    ["not a URL", "wcc.sc.egov.usda.gov/x", [2]],
    ["TAB", "https://host.gov/\tx", [1]],
    ["non-ASCII in path", "https://host.gov/café", [1]],
  ];
  for (const [what, url, rules] of cases)
    it(`${what}: ${JSON.stringify(url)} -> rule ${rules.join(" or ")}`, () => {
      refused(url, rules);
    });

  it("a canonical official URL is accepted", () => {
    assert.equal(
      urlProblem(
        "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=766:UT:SNTL&elements=SNWD&duration=HOURLY&periodRef=END&returnFlags=false",
        ["wcc.sc.egov.usda.gov"],
      ),
      null,
    );
  });
});

describe("§21.12a item 1: the first failing rule in the binding order is reported", () => {
  it("scheme before user info, IP literal and port", () => {
    refused("http://u:p@127.0.0.1:8080/", [2], ["host.gov"]);
  });
  it("user info before IP literal and port", () => {
    refused("https://u:p@127.0.0.1:8080/", [3], ["host.gov"]);
  });
  it("IP literal before port and host-not-listed", () => {
    refused("https://10.0.0.1:8080/", [4], ["host.gov"]);
  });
  it("localhost before port and host-not-listed", () => {
    refused("https://a.localhost:8080/", [6], ["host.gov"]);
  });
  it("IDN host before port and host-not-listed", () => {
    refused("https://xn--wcc-xyz.gov:8080/", [5], ["host.gov"]);
  });
  it("port before host-not-listed", () => {
    refused("https://evil.gov:8080/", [3], ["host.gov"]);
  });
  it("host-not-listed before path (dot segment)", () => {
    refused("https://evil.gov/a/../b", [7], ["host.gov"]);
  });
});

describe("rule 1: ≤ 300 printable ASCII characters", () => {
  const base = "https://host.gov/";
  it("300 characters are accepted, 301 refused", () => {
    const ok = base + "a".repeat(300 - base.length);
    assert.equal(ok.length, 300);
    assert.equal(urlProblem(ok, ["host.gov"]), null);
    refused(ok + "a", [1], ["host.gov"]);
  });
  for (const [what, ch] of [
    ["DEL", "\u007f"],
    ["NUL", "\u0000"],
    ["LF", "\n"],
    ["zero-width space", "​"],
    ["full-width slash", "／"],
  ] as const)
    it(`${what} is refused`, () => {
      refused(`https://host.gov/a${ch}b`, [1], ["host.gov"]);
    });
});

describe("rule 4: IP literals in every form", () => {
  for (const u of [
    "https://[::ffff:127.0.0.1]/",
    "https://[fe80::1]/",
    "https://127.1/",
    "https://0x7f000001/",
    "https://017700000001/",
    "https://192.168.1.10/",
    "https://10.0.0.1/",
  ])
    it(`${u} is refused`, () => {
      refused(u, [4], [new URL(u).hostname]);
    });
});

describe("rule 5: host label shape", () => {
  const ok = (host: string): void => {
    assert.equal(urlProblem(`https://${host}/`, [host]), null, host);
  };
  it("accepts 2–10 labels, digits and inner hyphens, an alphabetic last label", () => {
    ok("data.geo.admin.ch");
    ok("a1-b2.example-weather.gov");
    ok(["a", "b", "c", "d", "e", "f", "g", "h", "i", "gov"].join("."));
    ok(`${"a".repeat(63)}.gov`);
  });
  for (const [what, host] of [
    ["one label", "intranet"],
    ["eleven labels", ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "gov"].join(".")],
    ["64-character label", `${"a".repeat(64)}.gov`],
    ["leading hyphen", "-wx.host.gov"],
    ["trailing hyphen", "wx-.host.gov"],
    ["numeric last label", "host.123"],
    ["xn-- label (not first)", "wx.xn--80ak6aa92e.com"],
    ["underscore", "wx_1.host.gov"],
  ] as const)
    it(`${what} (${host}) is refused`, () => {
      refused(`https://${host}/`, [2, 4, 5], [host]);
    });
  it("> 253 characters in total is refused", () => {
    const host =
      Array.from("abcdefghi")
        .map((c) => c.repeat(28))
        .join(".") + ".gov";
    assert.ok(host.length > 253);
    refused(`https://${host}/`, [5], [host]);
  });
});

describe("rule 6: local and special-use names", () => {
  for (const host of [
    "printer.localhost",
    "nas.local",
    "metadata.internal",
    "router.lan",
    "box.home.arpa",
    "1.0.0.127.in-addr.arpa",
    "wx.test",
    "wx.example",
    "wx.invalid",
    "abcdefghijklmnop.onion",
  ])
    it(`${host} is refused`, () => {
      refused(`https://${host}/`, [6], [host]);
    });
  it("example.org is not a special-use suffix (only .example is)", () => {
    assert.equal(urlProblem("https://example.org/", ["example.org"]), null);
  });
});

describe("rule 7: the host must be in the given list", () => {
  it("a host not in the list is refused, even a sub-domain of a listed host", () => {
    refused("https://evil.gov/", [7], ["host.gov"]);
    refused("https://a.host.gov/", [7], ["host.gov"]);
    refused("https://host.gov.evil.com/", [7], ["host.gov"]);
  });
  it("an empty list refuses everything", () => {
    refused("https://host.gov/", [7], []);
  });
});
