// docs/oracle.md §20.10 (display wording for v4 markets) and §13.3: loadDisplay accepts an optional
// per-source `station_note`: plain text, at most 200 characters, the same text rules as the other
// display text keys (no Cc, Cf, Zl, Zp characters); anything else is refused naming the source_id
// and the key.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadDisplay } from "../../src/display.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const ID = 4711;
const opts = {
  sources: new Set([ID]) as ReadonlySet<number>,
  regions: new Set(["Alps"]) as ReadonlySet<string>,
};
const dir = makeTmpDir("display-station-note");
let n = 0;

/** A YAML double-quoted scalar with every non-printable-ASCII character escaped. */
const q = (s: string) =>
  JSON.stringify(s).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
/** One display entry; `note` is raw YAML for station_note (undefined → key absent). */
function file(note: string | undefined): string {
  const p = join(dir, `d${n++}.yaml`);
  writeFileSync(
    p,
    [
      "version: 1",
      "sources:",
      `  ${ID}:`,
      '    name: "NRCS SNOTEL Example Mid"',
      '    url: "https://example.org/snotel"',
      '    field_label: "Snow depth (SNWD)"',
      '    place: "Example mid station"',
      '    region: "Alps"',
      "    lat: 60.965",
      "    lon: -149.09",
      "    elevation_m: 457",
      '    units_hint: "us"',
      ...(note === undefined ? [] : [`    station_note: ${note}`]),
      "",
    ].join("\n"),
  );
  return p;
}
function refused(path: string): void {
  assert.throws(
    () => loadDisplay(path, opts),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      assert.ok(e.message.includes(String(ID)), `message should name ${ID}: ${e.message}`);
      assert.ok(
        e.message.includes("station_note"),
        `message should name station_note: ${e.message}`,
      );
      return true;
    },
  );
}
const note = (p: string) =>
  (loadDisplay(p, opts).get(ID) as unknown as Record<string, unknown>)["station_note"];

describe("display.yaml station_note (optional)", () => {
  it("absent → undefined, the entry loads", () => {
    assert.equal(note(file(undefined)), undefined);
  });
  it("plain text loads as given", () => {
    const s = "Depth gain at NRCS SNOTEL Example Mid (457 m), days end 08:00 local";
    assert.equal(note(file(q(s))), s);
  });
  it("non-ASCII text loads (only Cc/Cf/Zl/Zp are refused)", () => {
    const s = "倶知安 AMeDAS — depth gain, days end 09:00 local";
    assert.equal(note(file(q(s))), s);
  });
  it("200 characters load", () => {
    assert.equal(note(file(q("n".repeat(200)))), "n".repeat(200));
  });
  it("200 accented characters load (characters, not bytes)", () => {
    assert.equal(note(file(q("é".repeat(200)))), "é".repeat(200));
  });
  it("201 characters are refused", () => {
    refused(file(q("n".repeat(201))));
  });
  for (const [name, ch] of [
    ["LF", "\n"],
    ["CR", "\r"],
    ["TAB", "\t"],
    ["NUL", "\u0000"],
    ["BEL", "\u0007"],
    ["DEL", "\u007f"],
    ["NEL (C1)", "\u0085"],
    ["U+200B (Cf)", "​"],
    ["U+FEFF (Cf)", "﻿"],
    ["U+202E (Cf)", "‮"],
    ["U+00AD (Cf)", "­"],
    ["U+2028 (Zl)", " "],
    ["U+2029 (Zp)", " "],
  ] as const) {
    it(`containing ${name} is refused`, () => {
      refused(file(q(`Depth gain${ch}at the station`)));
    });
  }
  for (const [label, raw] of [
    ["a number", "5"],
    ["true", "true"],
    ["null", "null"],
    ["a list", '["a", "b"]'],
    ["a map", "{ text: a }"],
  ] as const) {
    it(`a non-string (${label}) is refused`, () => {
      refused(file(raw));
    });
  }
});
