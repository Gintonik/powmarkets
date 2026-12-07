// docs/webapp.md §3.2 phase table (first matching row wins), on the shared table
// web/test/fixtures/phases.json that app/src/lib/status.ts marketPhase must also pass.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { phaseOf } from "../../src/phase.ts";

interface Row {
  note: string;
  status: "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
  outcome: "Yes" | "No" | "Void" | null;
  window_end: number;
  chain_now: number;
  paused: boolean;
  phase: string;
}
const table = JSON.parse(
  readFileSync(new URL("../fixtures/phases.json", import.meta.url), "utf8"),
) as {
  rows: Row[];
};

describe("phaseOf (shared table)", () => {
  it("the table covers every phase", () => {
    assert.deepEqual([...new Set(table.rows.map((r) => r.phase))].sort(), [
      "called_off",
      "challenged",
      "open",
      "opening",
      "paused",
      "result_in",
      "settled_no",
      "settled_yes",
      "waiting",
    ]);
  });
  for (const r of table.rows) {
    it(`${r.note} (paused=${r.paused}) → ${r.phase}`, () => {
      assert.equal(
        phaseOf(
          { status: r.status, outcome: r.outcome, window_end: BigInt(r.window_end) },
          BigInt(r.chain_now),
          r.paused,
        ),
        r.phase,
      );
    });
  }
});
