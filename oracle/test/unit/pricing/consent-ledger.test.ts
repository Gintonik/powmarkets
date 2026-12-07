// docs/pricing.md A21.2 and docs/oracle.md §20.18, §20.23-§20.25: the one request ledger serves every consent network
// (sources.ts CONSENT_NETWORKS). Its key pattern is built from that list and each plan's station-id format: a request of
// one network must never make the ledger "malformed" for the others, and a key of no consent network is refused before
// anything is written. A real temp ledger, no network.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONSENT_NETWORKS } from "../../../src/sources.ts";
import { checkGate, isLedgerKey, sendWithLedger } from "../../../tools/opening-odds/nwac-ledger.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const calls = installOfflineFetch();
after(() => {
  assert.equal(calls(), 0, "globalThis.fetch was called");
});

/** One valid station key per consent network (the plans' station-id formats). */
const KEYS: Record<string, string> = {
  nwac: "nwac:27",
  "lwd-bayern": "lwd-bayern:2",
  arpav: "arpav:300001972",
  "lwd-smet": "lwd-smet:SAUL2",
  "avalanche-canada": "avalanche-canada:20",
};
const T = Date.UTC(2026, 11, 4, 14); // 15:00 / 14:00 local in the zones below
const send = (path: string, key: string, tz: string, at: number) =>
  sendWithLedger(
    path,
    key,
    tz,
    () => at,
    () => Promise.resolve(),
    () => Promise.resolve("x"),
  );

describe("the consent-network ledger key pattern follows CONSENT_NETWORKS", () => {
  it("each consent network has a price key that matches, and nothing else does", () => {
    assert.deepEqual(Object.keys(KEYS).sort(), [...CONSENT_NETWORKS].sort());
    for (const n of CONSENT_NETWORKS) assert.ok(isLedgerKey(KEYS[n]!), KEYS[n]);
    for (const bad of [
      "",
      "nwac",
      "nwac:",
      "nwac:0",
      "nwac:10000",
      "lwd-bayern:1000",
      "arpav:30000197",
      "arpav:400001972",
      "avalanche-canada:0",
      "avalanche-canada:10000",
      "avalanche-canada:020",
      "avalanche-canada:",
      "lwd-smet:saul2",
      "lwd-smet:SAU2",
      "slf-imis:WFJ2",
      "eccc-swob:1",
      "nrcs-snotel:1",
      "x:1",
    ])
      assert.ok(!isLedgerKey(bad), bad);
  });
});

describe("one real ledger shared by all consent networks", () => {
  it("an arpav and an lwd-smet request, then checkGate for nwac:27 does not throw (the ledger stays well-formed)", async () => {
    const path = join(makeTmpDir("consent-ledger"), "nwac-requests.json");
    assert.equal((await send(path, "arpav:300001972", "Europe/Rome", T)).sent, true);
    assert.equal((await send(path, "lwd-smet:SAUL2", "Europe/Vienna", T)).sent, true);
    assert.doesNotThrow(() => checkGate(path, "nwac:27", "America/Los_Angeles", T));
    assert.equal(checkGate(path, "nwac:27", "America/Los_Angeles", T).limited, false);
    assert.equal(checkGate(path, "arpav:300001972", "Europe/Rome", T + 10 * 60_000).limited, true);
    assert.equal(checkGate(path, "lwd-smet:SAUL2", "Europe/Vienna", T + 10 * 60_000).limited, true);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8")) as object).sort(), [
      "arpav:300001972",
      "lwd-smet:SAUL2",
    ]);
  });
  it("a key of no consent network is refused by sendWithLedger and checkGate before anything is written", async () => {
    const path = join(makeTmpDir("consent-ledger-bad"), "nwac-requests.json");
    let sent = false;
    await assert.rejects(
      sendWithLedger(
        path,
        "slf-imis:WFJ2",
        "Europe/Zurich",
        () => T,
        () => Promise.resolve(),
        () => {
          sent = true;
          return Promise.resolve("x");
        },
      ),
      /not a consent-network station key/,
    );
    assert.equal(sent, false);
    assert.ok(!existsSync(path), "no ledger written");
    assert.throws(() => checkGate(path, "arpav:12", "Europe/Rome", T), /not a consent-network/);
  });
  it("a ledger with a key of another network is malformed", () => {
    const path = join(makeTmpDir("consent-ledger-mal"), "nwac-requests.json");
    writeFileSync(path, JSON.stringify({ "slf-imis:WFJ2": ["2026-12-04T14:00:00Z"] }));
    assert.throws(() => checkGate(path, "nwac:27", "UTC", T), /malformed/);
  });
});
