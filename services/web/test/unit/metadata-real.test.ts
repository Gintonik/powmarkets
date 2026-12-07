// The real config files load through the web's own metadata loader (2026-12-03): a display.yaml block that the web
// refuses (e.g. a station_note over 200 characters) once passed the gate and failed only at install. This test loads
// oracle/sources.yaml, oracle/sources.lock.json, oracle/display.yaml and config/regions.yaml exactly as pow-web does.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadMetadata } from "../../src/metadata.ts";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

describe("the repo's real sources.yaml + display.yaml load through loadMetadata (as pow-web at start)", () => {
  it("loads without a refusal, and every enabled display block is within the web's limits", () => {
    const md = loadMetadata({
      sourcesPath: join(REPO, "oracle", "sources.yaml"),
      lockPath: join(REPO, "oracle", "sources.lock.json"),
      displayPath: join(REPO, "oracle", "display.yaml"),
      regionsPath: join(REPO, "config", "regions.yaml"),
    });
    assert.ok(md.sources.size > 0, "sources loaded");
    assert.ok(md.display.size > 0, "display loaded");
    for (const [id, d] of md.display) {
      assert.ok(md.sources.has(id), `display block ${String(id)} has a source`);
      const note = (d as { station_note?: unknown }).station_note;
      if (typeof note === "string")
        assert.ok(
          note.length <= 200,
          `station_note of ${String(id)} is ${String(note.length)} characters`,
        );
    }
  });
});
