// Every consent network has its own refusal wording (no empty "()" fallback in the loader).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONSENT_NETWORKS, CONSENT_WORDING } from "../../src/sources.ts";

describe("CONSENT_WORDING covers CONSENT_NETWORKS", () => {
  it("each consent network has a what and a spec section", () => {
    for (const n of CONSENT_NETWORKS) {
      const w = CONSENT_WORDING[n];
      assert.ok(w !== undefined && w.what !== "" && /^§\d+\.\d+$/.test(w.sec), n);
    }
  });
  it("no wording exists for a network that is not a consent network", () => {
    for (const k of Object.keys(CONSENT_WORDING))
      assert.ok((CONSENT_NETWORKS as readonly string[]).includes(k), k);
  });
});
