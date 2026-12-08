// The attempt log (docs/oracle.md §20.22 round 3): an attempt carries the URL it is for and the clock check at its
// time, so a restart asks only the URLs never attempted in a slot, and a re-ingest cannot pin a slot whose clock was
// bad. An attempt written without the new fields (an older archive) counts for every URL of its slot.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openArchive } from "../../src/archive.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const SLOT = Date.UTC(2026, 11, 10, 12);
const HOUR = 3_600_000;

describe("archive attempts: url and clock", () => {
  it("attemptedUrls lists the URLs of the slot; an attempt without a url means every URL (null)", () => {
    const a = openArchive(makeTmpDir("arch-att"));
    assert.deepEqual(a.attemptedUrls(7, SLOT), { all: false, urls: [] });
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 1000, HOUR, 10, { url: "https://x/1" }));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 2000, HOUR, 10, { url: "https://x/2" }));
    assert.deepEqual(a.attemptedUrls(7, SLOT), {
      all: false,
      urls: ["https://x/1", "https://x/2"],
    });
    assert.deepEqual(a.attemptedUrls(7, SLOT + HOUR), { all: false, urls: [] });
    assert.ok(a.tryAttempt(8, SLOT, SLOT + 3000, HOUR, 10));
    assert.deepEqual(a.attemptedUrls(8, SLOT), { all: true, urls: [] });
    a.close();
  });
  it("attemptClockBad is true only for a slot with an attempt recorded with a bad clock", () => {
    const a = openArchive(makeTmpDir("arch-clock"));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 1000, HOUR, 10, { url: "u1", clockOk: true }));
    assert.equal(a.attemptClockBad(7, SLOT), false);
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 2000, HOUR, 10, { url: "u2", clockOk: false }));
    assert.equal(a.attemptClockBad(7, SLOT), true);
    assert.equal(a.attemptClockBad(7, SLOT + HOUR), false);
    assert.equal(a.attemptClockBad(9, SLOT), false);
    a.close();
  });
  it("dropAttempt removes the attempt of one URL (a call that was never sent)", () => {
    const a = openArchive(makeTmpDir("arch-drop"));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 1000, HOUR, 10, { url: "u1" }));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 2000, HOUR, 10, { url: "u2" }));
    a.dropAttempt(7, SLOT, "u2");
    assert.deepEqual(a.attemptedUrls(7, SLOT), { all: false, urls: ["u1"] });
    a.close();
  });
  it("the cap still counts every attempt", () => {
    const a = openArchive(makeTmpDir("arch-cap"));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 1000, HOUR, 2, { url: "u1" }));
    assert.ok(a.tryAttempt(7, SLOT, SLOT + 2000, HOUR, 2, { url: "u2" }));
    assert.equal(a.tryAttempt(7, SLOT, SLOT + 3000, HOUR, 2, { url: "u3" }), false);
    a.close();
  });
});
