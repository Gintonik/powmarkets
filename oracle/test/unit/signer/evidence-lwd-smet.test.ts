// docs/oracle.md §20.23 with §20.14.11: the evidence bundle of an lwd-smet market. Real rounds (the archived gzip file as
// served) are written to depth/ as <capture stamp>_lwd-smet-<ID>.smet.gz byte for byte, anchors.csv has the anchors, and
// `scripts/verify-evidence.ts` recomputes them from the gzip bodies; a body renamed for another station, a corrupt body and
// a body of another station are FAIL lines (never a stack trace). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observe } from "../../../src/settle.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { checkerRound, freshChecker, lookup, sec, v4Spec } from "../../helpers/depth-auto.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import {
  ANCHORS,
  DAY,
  HOUR,
  TIROL_AUTO_ID,
  gzFixture,
  lwdAutoEntry,
  lwdDoc,
  rawResponse,
  utc,
} from "../../helpers/lwd-smet.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const d = lwdDoc([lwdAutoEntry("tirol")]);
const files = writeDepthSources(makeTmpDir("lwd-evidence-src"), d, lockFor(d));
const SRC: SourceEntry = loadSources(files.sources, files.lock).get(TIROL_AUTO_ID)!;

// anchors 08:00 Europe/Vienna = 07:00Z on 2026-12-02, 12-03, 12-04; the 11:00 local slot is anchor + 3 h
const A = [0, 1, 2].map((i) => utc(2026, 12, 2, 7) + i * DAY);
const WS = A[0]!;
const WE = A[2]!;
const MARKET = "EvLwdSmet11111111111111111111111111111111111";

function makeBundle(body: (id: string) => Uint8Array = () => gzFixture("SAUL2")): {
  dir: string;
  c: ReturnType<typeof freshChecker>;
} {
  const c = freshChecker("lwd-evidence");
  for (const a of A)
    checkerRound(c, SRC, a + 3 * HOUR, {
      web: (u, at) => rawResponse(body(u), u, at),
    });
  const r = observe(v4Spec(SRC, WS, WE, 500), lookup(c.pins), WE + 6 * HOUR);
  const o = r.observation;
  const dir = writeEvidence({
    stateDir: c.stateDir,
    market: MARKET,
    onchain: {
      market_id: "9",
      status: "Disputed",
      source_id: SRC.id,
      report_value_mm: o?.value_mm ?? null,
      report_observed_until: o === null ? null : o.observed_until.toString(),
      report_raw_data_hash: o?.raw_data_hash ?? null,
      dispute_deadline: "0",
    },
    rulesText: null,
    entry: SRC,
    backup: null,
    observation: o,
    verdict: "agree",
    archive: c.archive,
    pins: c.pins,
    sinceMs: WS - DAY,
    window: { start_s: sec(WS), end_s: sec(WE) },
  });
  return { dir, c };
}
const verify = (dir: string) =>
  spawnSync(process.execPath, [join(ORACLE_ROOT, "scripts", "verify-evidence.ts"), dir], {
    cwd: ORACLE_ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });

describe("§20.23 evidence of an lwd-smet market", () => {
  const { dir, c } = makeBundle();
  it("depth/ holds the archived gzip bodies byte for byte, named <stamp>_lwd-smet-SAUL2.smet.gz", () => {
    const names = readdirSync(join(dir, "depth")).sort();
    assert.equal(names.length, 3, names.join(" "));
    for (const n of names) {
      assert.match(n, /^\d{8}T\d{6}Z_lwd-smet-SAUL2\.smet\.gz$/);
      assert.deepEqual(
        new Uint8Array(readFileSync(join(dir, "depth", n))),
        new Uint8Array(gzFixture("SAUL2")),
      );
    }
    assert.ok(c.archive.listFetches(TIROL_AUTO_ID).length === 3);
  });
  it("anchors.csv has the three anchors with the independent values 698, 682, 670 mm", () => {
    const text = readFileSync(join(dir, "anchors.csv"), "utf8");
    const rows = text.trimEnd().split("\n").slice(1);
    assert.equal(rows.length, 3);
    for (const [i, [, mm]] of [
      ANCHORS["SAUL2"]![2]!,
      ANCHORS["SAUL2"]![3]!,
      ANCHORS["SAUL2"]![4]!,
    ].entries())
      assert.ok(rows[i]!.split(",").includes(String(mm)), rows[i]);
  });
  it("verify-evidence passes: it reads the gzip bodies with the settlement reader and recomputes the anchors", () => {
    const r = verify(dir);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!/FAIL/.test(r.stdout), r.stdout);
    assert.ok(/PASS/.test(r.stdout));
  });
  it("a body renamed for another station is a FAIL line, not a crash", () => {
    const copy = join(makeTmpDir("lwd-evidence-copy"), "b");
    cpSync(dir, copy, { recursive: true });
    for (const n of readdirSync(join(copy, "depth")))
      renameSync(join(copy, "depth", n), join(copy, "depth", n.replace("SAUL2", "SGIG2")));
    const r = verify(copy);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /FAIL/);
    assert.ok(!/at .*\.ts:\d+/.test(r.stderr), r.stderr);
  });
  it("a corrupted gzip body and a body that is not gzip are FAIL lines, not a crash", () => {
    for (const make of [
      (b: Buffer) => Buffer.concat([b.subarray(0, b.length - 20), Buffer.alloc(20)]),
      () => Buffer.from("SMET 1.2 ASCII\n"),
    ]) {
      const copy = join(makeTmpDir("lwd-evidence-bad"), "b");
      cpSync(dir, copy, { recursive: true });
      const n = readdirSync(join(copy, "depth"))[0]!;
      writeFileSync(join(copy, "depth", n), make(readFileSync(join(copy, "depth", n))));
      const r = verify(copy);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /FAIL/);
      assert.ok(!/at .*\.ts:\d+/.test(r.stderr), r.stderr);
    }
  });
});
