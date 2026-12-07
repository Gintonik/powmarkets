// Kurodake (2026-12-04): a 12 h market under a 2 h config default. The result panel and the challenge button
// must both follow the market's own report.dispute_deadline, on the same clock.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { allowedActions } from "../../src/lib/status.ts";
import { fmtLeft } from "../../src/client/time.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

const PROPOSED_AT = 1_796_382_450;
const DEADLINE = 1_796_425_650; // proposed_at + 43 200 (12 h), not + 7 200 (the config default)

describe("challenge window follows the market's own deadline", () => {
  it("open 2 h after the proposal (past the config default), closed at the deadline", () => {
    assert.ok(allowedActions("result_in", true, PROPOSED_AT + 7_200 + 1, DEADLINE).has("challenge"));
    assert.ok(allowedActions("result_in", true, DEADLINE - 1, DEADLINE).has("challenge"));
    assert.ok(!allowedActions("result_in", true, DEADLINE, DEADLINE).has("challenge"));
    assert.ok(!allowedActions("result_in", true, DEADLINE + 60, DEADLINE).has("challenge"));
  });
  it("the countdown reads like the spec's example", () => {
    assert.equal(fmtLeft(DEADLINE - (DEADLINE - (9 * 3600 + 41 * 60))), "9h\u00A041m");
  });
  it("the page never gates on a 0 clock and gives the panel the same clock as the button", () => {
    const p = read("src/pages/m/index.tsx");
    assert.doesNotMatch(p, /nowS \?\? 0/);
    assert.match(p, /allowedActions\(phase, n\.rulesOk, clockS, m\.report\?\.dispute_deadline \?\? null\)/);
    assert.match(p, /actions=\{actions\}\s+now=\{clockS\}/);
  });
  it("panel wording: countdown while open, 'final any moment' after; the button only while allowed", () => {
    const r = read("src/components/ResultPanel.tsx");
    assert.match(r, /Challenge window closes in <span className="mono">\{fmtLeft\(left\)\}<\/span>\. Pays out after that\./);
    assert.match(r, /The challenge window has closed; it will be final any moment\./);
    assert.match(r, /\{actions\.has\("challenge"\) && \(/);
    assert.doesNotMatch(r, /unless someone\s+challenges it/);
  });
});

describe("landing: the finished-markets section", () => {
  it("is headed Settling, not Lifts closed (lifts really are closed at some resorts)", () => {
    const p = read("src/pages/index.tsx");
    assert.match(p, /<h2>Settling<\/h2>\s*<span>Waiting for a result, settled, or called off<\/span>/);
    assert.doesNotMatch(p, /Lifts closed/);
  });
});

describe("settled result panels", () => {
  it("say where it settled, without Lifts closed", () => {
    const r = read("src/components/ResultPanel.tsx");
    assert.doesNotMatch(r, /Lifts closed/);
    assert.equal(r.split("{val && <p>{`Settled at ${val} from ${src}.${earlyNote}`}</p>}").length - 1, 1);
    assert.equal(r.split("{val && <p>{`Settled at ${val} from ${src}.`}</p>}").length - 1, 1);
  });
});
