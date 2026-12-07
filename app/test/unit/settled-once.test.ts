// A settled market page names the reported number once in its top box.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const page = readFileSync(join(import.meta.dirname, "../../src/pages/m/index.tsx"), "utf8");

describe("settled market page", () => {
  it("no big reported number under the goal bar when the bar already shows it", () => {
    assert.match(
      page,
      /const reportOnBar = m\.report !== null && phase !== "called_off" && soFarMmOf\(m\) === m\.report\.value_mm;/,
    );
    assert.match(page, /\{\(open \|\| !reportOnBar\) && \(\s*<div className="odds-row">/);
  });
});
