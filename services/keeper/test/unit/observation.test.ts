// docs/services.md §2.5 ObservationSource: `none` (always null, default) and `fixture` (JSON file
// keyed by market_id; null + error log when the entry's source_id or rules_hash differ).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FixtureObservationSource, NoneObservationSource } from "../../src/observation.ts";
import { createLogger } from "../../../common/src/log.ts";
import { captureLog, writeJson } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { pdas, sha256 } from "../../../common/test/helpers/program.ts";

const dir = makeTmpDir("obs");
const rules = sha256("rules 4");
const raw = sha256("POWOBS/1\nsource_id=7\n");
const market = {
  address: pdas.market(4n)[0],
  market_id: 4n,
  source_id: 7,
  rules_hash: rules,
  window_start: 1_800_000_000n,
  window_end: 1_800_259_200n,
  threshold_mm: 300,
};

/** Fixture file format (TEST-CONTRACT.md): keys are decimal market_ids; hashes are 64 lowercase hex. */
function fixtureFile(entries: Record<string, unknown>): string {
  return writeJson(dir, `fx-${Math.random().toString(36).slice(2)}.json`, entries);
}

const entry = {
  source_id: 7,
  rules_hash: rules.toString("hex"),
  value_mm: 312,
  observed_until: 1_800_100_000,
  raw_data_hash: raw.toString("hex"),
};

describe("NoneObservationSource", () => {
  it("always returns null", async () => {
    assert.equal(await new NoneObservationSource().get(market), null);
  });
});

describe("FixtureObservationSource", () => {
  it("returns the entry for the market_id with typed fields", async () => {
    const src = new FixtureObservationSource(
      fixtureFile({ "4": entry }),
      createLogger({ write: () => undefined }),
    );
    const o = await src.get(market);
    assert.ok(o);
    assert.equal(o.value_mm, 312);
    assert.equal(o.observed_until, 1_800_100_000n);
    assert.deepEqual(Buffer.from(o.raw_data_hash), raw);
  });

  it("no entry for the market → null", async () => {
    const src = new FixtureObservationSource(
      fixtureFile({ "5": entry }),
      createLogger({ write: () => undefined }),
    );
    assert.equal(await src.get(market), null);
  });

  it("entry with another source_id → null and an error log", async () => {
    const log = captureLog();
    const src = new FixtureObservationSource(
      fixtureFile({ "4": { ...entry, source_id: 8 } }),
      createLogger({ write: log.write }),
    );
    assert.equal(await src.get(market), null);
    assert.ok(log.records().some((r) => r.level === "error"));
  });

  it("entry with another rules_hash → null and an error log", async () => {
    const log = captureLog();
    const src = new FixtureObservationSource(
      fixtureFile({ "4": { ...entry, rules_hash: sha256("other").toString("hex") } }),
      createLogger({ write: log.write }),
    );
    assert.equal(await src.get(market), null);
    assert.ok(log.records().some((r) => r.level === "error"));
  });
});
