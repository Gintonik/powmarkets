// docs/services.md §2.4: Notifier interface; LogNotifier writes one `warn` JSON line `ALERT`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LogNotifier } from "../../src/notifier.ts";
import { createLogger } from "../../../common/src/log.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";

describe("LogNotifier", () => {
  it("writes exactly one warn line with msg ALERT and the alert fields", async () => {
    const log = captureLog();
    const n = new LogNotifier(createLogger({ write: log.write }));
    await n.notify({
      kind: "dispute_new",
      market: "9xgMtPMnB6NrJJKHWAPad6kJrKibPWuPsZB72CCWgijn",
      market_id: 3n,
      resort: "Cervinia",
      disputed_at: 1_800_000_000n,
      ruling_deadline: 1_800_604_800n,
      text: "Market 3 (Cervinia) was disputed; rule by the deadline.",
    });
    const r = log.records();
    assert.equal(r.length, 1);
    assert.equal(r[0]!.level, "warn");
    assert.equal(r[0]!.msg, "ALERT");
    assert.equal(r[0]!.kind, "dispute_new");
    assert.equal(r[0]!.market, "9xgMtPMnB6NrJJKHWAPad6kJrKibPWuPsZB72CCWgijn");
    assert.equal(r[0]!.market_id, "3");
    assert.equal(r[0]!.resort, "Cervinia");
    assert.equal(r[0]!.ruling_deadline, "1800604800");
    assert.equal(typeof r[0]!.text, "string");
  });

  it("accepts a low_sol alert without market fields", async () => {
    const log = captureLog();
    await new LogNotifier(createLogger({ write: log.write })).notify({
      kind: "low_sol",
      text: "keeper SOL low",
    });
    assert.equal(log.byMsg("ALERT").length, 1);
  });
});
