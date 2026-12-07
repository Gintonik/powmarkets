// docs/services.md §2.5 + SPEC §5.1: the 175-byte report, byte by byte; nonce rule;
// the encoder rejects outcome 2 (VOID is never proposed) and re-checks the market PDA.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { buildReport, REPORT_DOMAIN_TAG, REPORT_LEN, reportNonce } from "../../src/report.ts";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { pdas, refReportBytes, sha256 } from "../../../common/test/helpers/program.ts";

const MARKET_ID = 0x0102030405060708n;
const MARKET = pdas.market(MARKET_ID)[0];
const RULES = sha256("pow.markets rules v2\nmarket_id: 72623859790382856\n");
const RAW = sha256("POWOBS/1\n");

const fields = {
  programId: PROGRAM_ID,
  market: MARKET,
  market_id: MARKET_ID,
  source_id: 0xbeef,
  rules_hash: RULES,
  outcome: 1 as const,
  value_mm: 0xdeadbeef,
  observed_until: -2n, // i64, little-endian two's complement
  raw_data_hash: RAW,
  nonce: 0xfedcba9876543210n,
};

describe("report constants", () => {
  it("REPORT_LEN = 175 and the domain tag is ASCII POW_MARKETS_RPT1", () => {
    assert.equal(REPORT_LEN, 175);
    assert.deepEqual(Buffer.from(REPORT_DOMAIN_TAG), Buffer.from("POW_MARKETS_RPT1", "ascii"));
  });
});

describe("buildReport: golden layout (SPEC §5.1)", () => {
  const bytes = Buffer.from(buildReport(fields));

  it("is exactly 175 bytes", () => {
    assert.equal(bytes.length, 175);
  });

  it("equals the offset-by-offset reference encoder", () => {
    const ref = refReportBytes({
      market: MARKET,
      marketId: MARKET_ID,
      sourceId: 0xbeef,
      rulesHash: RULES,
      outcome: 1,
      valueMm: 0xdeadbeef,
      observedUntil: -2n,
      rawDataHash: RAW,
      nonce: 0xfedcba9876543210n,
    });
    assert.deepEqual(bytes, ref);
  });

  it("field by field", () => {
    assert.equal(bytes.subarray(0, 16).toString("ascii"), "POW_MARKETS_RPT1");
    assert.deepEqual(bytes.subarray(16, 48), PROGRAM_ID.toBuffer());
    assert.deepEqual(bytes.subarray(48, 80), MARKET.toBuffer());
    assert.deepEqual([...bytes.subarray(80, 88)], [8, 7, 6, 5, 4, 3, 2, 1]);
    assert.deepEqual([...bytes.subarray(88, 90)], [0xef, 0xbe]);
    assert.deepEqual(bytes.subarray(90, 122), RULES);
    assert.equal(bytes[122], 1);
    assert.deepEqual([...bytes.subarray(123, 127)], [0xef, 0xbe, 0xad, 0xde]);
    assert.deepEqual(
      [...bytes.subarray(127, 135)],
      [0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
    );
    assert.deepEqual(bytes.subarray(135, 167), RAW);
    assert.deepEqual(
      [...bytes.subarray(167, 175)],
      [0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe],
    );
  });

  it("frozen golden digest", () => {
    // Pinned so the reference encoder itself cannot drift unnoticed.
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal(digest, GOLDEN_REPORT_SHA256);
  });

  it("YES is encoded as outcome byte 0", () => {
    const b = buildReport({ ...fields, outcome: 0 });
    assert.equal(b[122], 0);
  });
});

describe("buildReport: rejections", () => {
  // Control: the same encoder accepts the valid fields, so a rejection below is a real check
  // and not an encoder that throws on everything.
  beforeEach(() => {
    assert.equal(buildReport(fields).length, 175);
  });

  it("rejects outcome 2 (VOID is never proposed)", () => {
    assert.throws(() => buildReport({ ...fields, outcome: 2 as unknown as 0 }));
  });
  it("rejects outcome 3 and 255", () => {
    assert.throws(() => buildReport({ ...fields, outcome: 3 as unknown as 0 }));
    assert.throws(() => buildReport({ ...fields, outcome: 255 as unknown as 0 }));
  });
  it("rejects a market address that is not PDA ['market', market_id LE]", () => {
    assert.throws(() => buildReport({ ...fields, market: Keypair.generate().publicKey }));
    assert.throws(() => buildReport({ ...fields, market: pdas.market(MARKET_ID + 1n)[0] }));
  });
  it("rejects a market PDA of another program ID", () => {
    const other = Keypair.generate().publicKey;
    assert.throws(() => buildReport({ ...fields, programId: other }));
  });
  it("rejects hashes that are not 32 bytes", () => {
    assert.throws(() => buildReport({ ...fields, rules_hash: new Uint8Array(31) }));
    assert.throws(() => buildReport({ ...fields, rules_hash: new Uint8Array(33) }));
    assert.throws(() => buildReport({ ...fields, raw_data_hash: new Uint8Array(31) }));
  });
  it("rejects out-of-range integers", () => {
    assert.throws(() => buildReport({ ...fields, value_mm: -1 }));
    assert.throws(() => buildReport({ ...fields, value_mm: 2 ** 32 }));
    assert.throws(() => buildReport({ ...fields, value_mm: 1.5 }));
    assert.throws(() => buildReport({ ...fields, source_id: 65_536 }));
    assert.throws(() => buildReport({ ...fields, source_id: -1 }));
    assert.throws(() => buildReport({ ...fields, observed_until: 2n ** 63n }));
    assert.throws(() => buildReport({ ...fields, observed_until: -(2n ** 63n) - 1n }));
    assert.throws(() => buildReport({ ...fields, nonce: -1n }));
    assert.throws(() => buildReport({ ...fields, nonce: 2n ** 64n }));
  });
  it("accepts the integer extremes", () => {
    const id = 2n ** 64n - 1n;
    const b = Buffer.from(
      buildReport({
        ...fields,
        market_id: id,
        market: pdas.market(id)[0],
        value_mm: 2 ** 32 - 1,
        source_id: 65_535,
        observed_until: 2n ** 63n - 1n,
        nonce: 2n ** 64n - 1n,
      }),
    );
    assert.equal(b.readBigUInt64LE(80), id);
    assert.equal(b.readBigInt64LE(127), 2n ** 63n - 1n);
    assert.equal(b.readBigUInt64LE(167), 2n ** 64n - 1n);
  });
});

describe("reportNonce = max(now, last_report_nonce + 1) as u64", () => {
  it("now > last + 1 → now", () => {
    assert.equal(reportNonce(1_000n, 10n), 1_000n);
  });
  it("now = last + 1 → now", () => {
    assert.equal(reportNonce(11n, 10n), 11n);
  });
  it("now = last → last + 1", () => {
    assert.equal(reportNonce(10n, 10n), 11n);
  });
  it("now < last → last + 1", () => {
    assert.equal(reportNonce(5n, 10n), 11n);
  });
  it("fresh market (last = 0) → now", () => {
    assert.equal(reportNonce(1_800_000_000n, 0n), 1_800_000_000n);
  });
  it("last = u64::MAX − 1 → u64::MAX", () => {
    assert.equal(reportNonce(5n, 2n ** 64n - 2n), 2n ** 64n - 1n);
  });
  it("last = u64::MAX → throws (no valid nonce left)", () => {
    assert.equal(reportNonce(5n, 2n ** 64n - 2n), 2n ** 64n - 1n); // control
    assert.throws(() => reportNonce(5n, 2n ** 64n - 1n));
  });
  it("now before the unix epoch is not used as a nonce", () => {
    assert.equal(reportNonce(-5n, 0n), 1n);
  });
});

// sha256 of the golden report above, computed with the SPEC §5.1 reference encoder.
const GOLDEN_REPORT_SHA256 = "d0f54222e90b834c5e6f78198c567c661684d14bf62cf8b13ed3723cfffa8a22";
