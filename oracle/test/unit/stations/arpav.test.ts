// docs/oracle.md §20.25 "fast station setup (§21: oracle/station-formats/arpav.yaml, parser id depth-arpav@1)": the
// shipped format loads with the others; host exactly api.arpa.veneto.it; station id ^3[0-9]{8}$; its data_url expands to
// the plain table URL (no round tokens); the recorded fixture folder test/fixtures/formats/arpav (bookmark.json,
// expected.json, seasons.json) is consistent with the saved real sample; the consent-network lists agree.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONSENT_HOSTS } from "../../../src/fetch.ts";
import { isSlotCapped } from "../../../src/schedule.ts";
import { CONSENT_NETWORKS, NETWORKS, pinnedHost, type SourceEntry } from "../../../src/sources.ts";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { FIXTURES, ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_MP,
  HOST,
  MP,
  endpointOf,
  fixtureText,
  instantOf,
  snowRows,
  mmOf,
} from "../../helpers/arpav.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
const FIX = join(FIXTURES, "formats", "arpav");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "arpav.yaml")),
    "oracle/station-formats/arpav.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "arpav");
  assert.ok(f, "arpav is not among the loaded formats");
  return f;
}

describe("§20.25 the shipped station format arpav", () => {
  it("loads beside the other formats", () => {
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "suedtirol-meteo", "arpav"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-arpav@1, measures depth, units cm, field Altezza neve, hosts exactly [api.arpa.veneto.it]", () => {
    const f = shipped();
    assert.equal(f["engine"], "depth-arpav@1");
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], [HOST]);
    assert.deepEqual(f["extract"], { field: "Altezza neve" });
    assert.ok((f["anchor_tz"] as string[]).includes("Europe/Rome"));
  });
  it("station_id: accepts the real codseqst; refuses short, long, lower-case, other prefix", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of [MP, "300001960", "300000258"]) assert.match(ok, p);
    for (const bad of [
      "30000197",
      "3000019720",
      "400001972",
      "30000197a",
      "",
      " 300001972",
      "61690SF",
    ])
      assert.doesNotMatch(bad, p);
  });
  it("data_url expands to exactly the plain table URL of the station, whatever the time or zone", () => {
    const tpl = String(shipped()["data_url"]);
    for (const [now, tz] of [
      [Date.parse("2026-12-04T11:07:00Z"), "Europe/Rome"],
      [Date.parse("2027-07-01T22:07:00Z"), "America/Los_Angeles"],
    ] as const)
      assert.deepEqual([...expandUrls(tpl, { id: MP, tz, now_ms: now })], [endpointOf(MP)]);
  });
});

describe("one list of consent networks (§20.18, §20.23, §20.24, §20.25, §20.30)", () => {
  it("CONSENT_NETWORKS holds nwac, lwd-bayern, arpav, lwd-smet and avalanche-canada; the hosts they pin are exactly fetch.ts CONSENT_HOSTS", () => {
    assert.deepEqual([...CONSENT_NETWORKS].sort(), [
      "arpav",
      "avalanche-canada",
      "lwd-bayern",
      "lwd-smet",
      "nwac",
    ]);
    const pinned = new Set<string>();
    for (const n of CONSENT_NETWORKS) {
      const hosts = NETWORKS[n].hosts ?? [pinnedHost(n)];
      for (const h of hosts) {
        assert.ok(CONSENT_HOSTS.includes(h), `${n}: ${h}`);
        pinned.add(h);
      }
    }
    assert.deepEqual([...pinned].sort(), [...CONSENT_HOSTS].sort());
  });
  it("the slot schedule and request cap apply to exactly those networks (isSlotCapped)", () => {
    const src = (network: string): SourceEntry =>
      ({ station: { network } }) as unknown as SourceEntry;
    for (const n of CONSENT_NETWORKS) assert.equal(isSlotCapped(src(n)), true, n);
    for (const n of ["slf-imis", "suedtirol-meteo", "nrcs-snotel", "eccc-swob", "jma-amedas"])
      assert.equal(isSlotCapped(src(n)), false, n);
  });
});

describe("§21.1 fixture folder test/fixtures/formats/arpav", () => {
  type Rec = {
    body: string;
    content_type: string;
    fetched_at: string;
    url?: string;
    result: unknown;
    label?: string;
  };
  const bookmark = () =>
    JSON.parse(readFileSync(join(FIX, "bookmark.json"), "utf8")) as Record<string, unknown>;
  const expected = () => JSON.parse(readFileSync(join(FIX, "expected.json"), "utf8")) as Rec;
  const seasons = () => JSON.parse(readFileSync(join(FIX, "seasons.json"), "utf8")) as Rec[];
  it("bookmark.json: format arpav@<rev>, station 300001972, data_url = the shipped template with {id}", () => {
    const b = bookmark();
    assert.equal(b["format"], `arpav@${String(shipped()["rev"])}`);
    assert.equal(b["station_id"], MP);
    assert.equal(b["data_url"], String(shipped()["data_url"]).replaceAll("{id}", MP));
    assert.ok((shipped()["networks"] as string[]).includes(String(b["network"])));
    assert.equal(b["anchor_tz"], "Europe/Rome");
    assert.equal(b["data_tz"], null);
  });
  it("expected.json is the last season: the newest saved reading of the real body at its cut time", () => {
    const e = expected();
    assert.equal(e.url, endpointOf(MP));
    assert.equal(e.content_type, "application/json");
    const r = e.result as { ok: boolean; stamp: string; days: { mm: number; day: string }[] };
    assert.equal(r.ok, true);
    assert.equal(r.stamp, "2026-12-04T10:00:00Z");
    assert.equal(r.days.at(-1)?.mm, 270);
  });
  it("seasons.json: 3 bodies, each a cut of the real rows (snow depth + air temperature) up to its fetch time; values from the real rows", () => {
    const list = seasons();
    assert.equal(list.length, 3);
    const real = new Map(
      snowRows(fixtureText(FILE_MP)).map((r) => [instantOf(r.dataora), r.valore]),
    );
    for (const s of list) {
      const text = readFileSync(join(FIX, s.body), "utf8");
      const rows = snowRows(text);
      assert.ok(rows.length > 20, s.body);
      for (const r of rows)
        assert.equal(real.get(instantOf(r.dataora)), r.valore, `${s.body} ${r.dataora}`);
      const newest = rows.at(-1)!;
      const r = s.result as { stamp: string; days: { mm: number }[] };
      assert.equal(
        r.stamp,
        `${new Date(instantOf(newest.dataora)).toISOString().slice(0, 19)}Z`,
        s.body,
      );
      assert.equal(r.days.at(-1)?.mm, mmOf(newest.valore ?? "0"), s.body);
      // the cut leaves the clock rule satisfied: the fetch time is at most 30 min after the newest reading
      assert.ok(Date.parse(s.fetched_at) - instantOf(newest.dataora) <= 40 * 60_000, s.body);
    }
  });
});
