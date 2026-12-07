// docs/services.md §1 "Logging": JSON lines to stdout; never log secret keys, the RPC URL's
// path/query, or a signed report before it has landed. LOG_LEVEL default info.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLogger, redactRpcUrl } from "../../src/log.ts";
import { captureLog } from "../helpers/misc.ts";

describe("createLogger", () => {
  it("writes one JSON object per line with level and msg plus the fields", () => {
    const log = captureLog();
    const l = createLogger({ write: log.write });
    l.info("cycle", { markets_seen: 3, slot: 12n });
    l.warn("ALERT", { kind: "dispute_new" });
    const r = log.records();
    assert.equal(r.length, 2);
    assert.equal(r[0]!.level, "info");
    assert.equal(r[0]!.msg, "cycle");
    assert.equal(r[0]!.markets_seen, 3);
    assert.equal(r[0]!.slot, "12", "bigint fields are written as decimal strings");
    assert.equal(r[1]!.level, "warn");
    assert.equal(r[1]!.msg, "ALERT");
  });

  it("default level is info: debug is dropped", () => {
    const log = captureLog();
    const l = createLogger({ write: log.write });
    l.debug("noise");
    l.info("kept");
    assert.deepEqual(
      log.records().map((x) => x.msg),
      ["kept"],
    );
  });

  it("level warn drops info and debug, keeps warn and error", () => {
    const log = captureLog();
    const l = createLogger({ level: "warn", write: log.write });
    l.debug("a");
    l.info("b");
    l.warn("c");
    l.error("d");
    assert.deepEqual(
      log.records().map((x) => x.msg),
      ["c", "d"],
    );
  });

  it("level debug keeps everything", () => {
    const log = captureLog();
    const l = createLogger({ level: "debug", write: log.write });
    l.debug("a");
    l.info("b");
    assert.equal(log.records().length, 2);
  });

  it("a multi-line string field still produces a single line", () => {
    const log = captureLog();
    const l = createLogger({ write: log.write });
    l.error("boom", { stack: "line1\nline2" });
    assert.equal(log.lines.length, 1);
  });
});

describe("redactRpcUrl", () => {
  it("keeps scheme, host and port only", () => {
    assert.equal(
      redactRpcUrl("https://rpc.example.test/v2/SECRET?api-key=K"),
      "https://rpc.example.test",
    );
    assert.equal(redactRpcUrl("http://127.0.0.1:8899/"), "http://127.0.0.1:8899");
    assert.equal(
      redactRpcUrl("http://user:pw@rpc.example.test:1234/x"),
      "http://rpc.example.test:1234",
    );
  });

  it("never returns the input for an unparseable URL", () => {
    const out = redactRpcUrl("::not a url with SECRET::");
    assert.ok(!out.includes("SECRET"));
  });
});
