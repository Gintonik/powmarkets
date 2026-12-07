// docs/oracle.md §20.21, §20.25: evidence bundles bind a saved suedtirol-meteo / arpav body to its station by file name.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE_BODY_NETWORKS, parseEvidenceBody } from "../../../src/evidence-bodies.ts";
import { loadSources } from "../../../src/sources.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import {
  ARPAV_ID,
  FILE_MP,
  MP_FETCHED_AT,
  ORN,
  MP,
  arpavDoc,
  arpavEntry,
  fixtureText,
} from "../../helpers/arpav.ts";
import {
  AV_ID,
  FILE_DEFAULT as FILE_AV,
  DEFAULT_FETCHED_AT as AV_FETCHED_AT,
  avDoc,
  avEntry,
  fixtureText as avText,
  wrongStationBody,
} from "../../helpers/avalanche-canada.ts";
import {
  FILE_61690SF,
  SUED_ID,
  fixtureText as suedText,
  suedtirolDoc,
  suedtirolEntry,
} from "../../helpers/suedtirol.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const fa = writeDepthSources(makeTmpDir("eb-a"), arpavDoc([arpavEntry()]));
const fs_ = writeDepthSources(makeTmpDir("eb-s"), suedtirolDoc([suedtirolEntry()]));
const fv = writeDepthSources(makeTmpDir("eb-v"), avDoc([avEntry()]));
const v = loadSources(fv.sources, fv.lock).get(AV_ID)!;
const a = loadSources(fa.sources, fa.lock).get(ARPAV_ID)!;
const s = loadSources(fs_.sources, fs_.lock).get(SUED_ID)!;

describe("evidence bodies are bound to their station by file name", () => {
  it("arpav: its own file reads (the real body, capture 19:28:28Z); another codseqst or no code is refused", () => {
    const body = fixtureText(FILE_MP);
    assert.equal(
      parseEvidenceBody(a, `arpav-${MP}.json`, body, MP_FETCHED_AT).readings.length,
      136,
    );
    for (const n of [`arpav-${ORN}.json`, "arpav.json", `x-arpav-${MP}.json`])
      assert.throws(() => parseEvidenceBody(a, n, body, MP_FETCHED_AT), /file name/, n);
  });
  it("arpav: Ornella's real body under the Monte Piana file name is refused (arpav_codice)", () => {
    assert.throws(
      () =>
        parseEvidenceBody(
          a,
          `arpav-${MP}.json`,
          fixtureText("meteogrammi-tabella-300001960.json"),
          MP_FETCHED_AT,
        ),
      /arpav_codice/,
    );
  });
  it("arpav: a capture stamp earlier than the body's aggiornamento - 10 min is refused", () => {
    assert.throws(
      () =>
        parseEvidenceBody(a, `arpav-${MP}.json`, fixtureText(FILE_MP), MP_FETCHED_AT - 20 * 60_000),
      /clock/,
    );
  });
  it("suedtirol-meteo: its own file reads; another station code or none is refused", () => {
    const body = suedText(FILE_61690SF);
    assert.ok(parseEvidenceBody(s, "suedtirol-61690SF.json", body, 0).readings.length > 100);
    for (const n of ["suedtirol-74200MS.json", "suedtirol.json"])
      assert.throws(() => parseEvidenceBody(s, n, body, 0), /file name/, n);
  });
  it("avalanche-canada: its own file reads (the real body); another station id, none, or a prefix is refused", () => {
    const body = avText(FILE_AV);
    assert.equal(
      parseEvidenceBody(v, "avalanche-canada-20.json", body, AV_FETCHED_AT).readings.length,
      168,
    );
    for (const n of [
      "avalanche-canada-21.json",
      "avalanche-canada-200.json",
      "avalanche-canada.json",
      "x-avalanche-canada-20.json",
    ])
      assert.throws(() => parseEvidenceBody(v, n, body, AV_FETCHED_AT), /file name/, n);
  });
  it("avalanche-canada: another station's rows under the entry's file name are refused", () => {
    assert.throws(
      () => parseEvidenceBody(v, "avalanche-canada-20.json", wrongStationBody(), AV_FETCHED_AT),
      /stationId/,
    );
  });
  it("scripts/verify-evidence.ts reads every EVIDENCE_BODY_NETWORKS network only through parseEvidenceBody", () => {
    const src = readFileSync(join(ORACLE_ROOT, "scripts", "verify-evidence.ts"), "utf8");
    assert.match(src, /EVIDENCE_BODY_NETWORKS\.includes\(net\)[^]*parseEvidenceBody/);
    for (const n of [
      "suedtirol-meteo",
      "arpav",
      "avalanche-canada",
      "lwd-bayern",
      "lwd-smet",
      "bc-asws",
      "swob-bc-tran",
      "geosphere-tawes",
      "slf-imis",
      "nwac",
    ])
      assert.ok(EVIDENCE_BODY_NETWORKS.includes(n), n);
  });
});
