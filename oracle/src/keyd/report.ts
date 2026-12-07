// The key holder's own reader of the SPEC §5.1 report (docs/oracle.md §19.1: the one allowed second reader of the
// layout, checked against services/common/src/report.ts by a golden test). It never builds a report: it only
// decides whether 175 bytes are a report this key holder may sign.
export const REPORT_LEN = 175;
export const REPORT_TAG = "POW_MARKETS_RPT1";

export interface ReportView {
  marketHex: string; // bytes 48..80
  marketId: bigint;
  sourceId: number;
  rulesHashHex: string;
  outcome: 0 | 1;
  valueMm: number;
  observedUntil: bigint;
  rawDataHashHex: string;
  nonce: bigint;
}

const HEX_REPORT = /^[0-9a-f]{350}$/;

/**
 * Check 1 of §19.1a: 350 lowercase hex characters, the tag, this program id in bytes 16..48, outcome 0 or 1.
 * Returns null on any failure.
 */
export function readReport(reportHex: unknown, programIdHex: string): ReportView | null {
  if (typeof reportHex !== "string" || !HEX_REPORT.test(reportHex)) return null;
  const b = Buffer.from(reportHex, "hex");
  if (b.length !== REPORT_LEN) return null;
  if (b.toString("ascii", 0, 16) !== REPORT_TAG) return null;
  if (b.toString("hex", 16, 48) !== programIdHex) return null;
  const outcome = b.readUInt8(122);
  if (outcome !== 0 && outcome !== 1) return null;
  return {
    marketHex: b.toString("hex", 48, 80),
    marketId: b.readBigUInt64LE(80),
    sourceId: b.readUInt16LE(88),
    rulesHashHex: b.toString("hex", 90, 122),
    outcome,
    valueMm: b.readUInt32LE(123),
    observedUntil: b.readBigInt64LE(127),
    rawDataHashHex: b.toString("hex", 135, 167),
    nonce: b.readBigUInt64LE(167),
  };
}
