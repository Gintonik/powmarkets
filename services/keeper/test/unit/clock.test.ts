// docs/services.md §2.2 step 1: `now` = Clock sysvar unix_timestamp (i64 LE at offset 32); the
// server's wall clock is never used for chain decisions.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Connection } from "@solana/web3.js";
import { CLOCK_SYSVAR, parseClockUnixTimestamp, readChainNow } from "../../src/clock.ts";
import { CLOCK_SYSVAR_ID } from "../../../common/test/helpers/env.ts";
import { startStubRpc, type StubRpc } from "../../../common/test/helpers/rpc-stub.ts";

function clockData(ts: bigint): Buffer {
  const b = Buffer.alloc(40);
  b.writeBigUInt64LE(123n, 0); // slot
  b.writeBigInt64LE(1n, 8); // epoch_start_timestamp
  b.writeBigUInt64LE(2n, 16); // epoch
  b.writeBigUInt64LE(3n, 24); // leader_schedule_epoch
  b.writeBigInt64LE(ts, 32); // unix_timestamp
  return b;
}

describe("parseClockUnixTimestamp", () => {
  it("reads i64 LE at offset 32", () => {
    assert.equal(parseClockUnixTimestamp(clockData(1_800_000_123n)), 1_800_000_123n);
  });
  it("handles negative and extreme values", () => {
    assert.equal(parseClockUnixTimestamp(clockData(-5n)), -5n);
    assert.equal(parseClockUnixTimestamp(clockData(2n ** 63n - 1n)), 2n ** 63n - 1n);
  });
  it("throws on short data", () => {
    assert.equal(parseClockUnixTimestamp(clockData(7n)), 7n); // control
    assert.throws(() => parseClockUnixTimestamp(Buffer.alloc(39)));
  });
  it("uses the Clock sysvar address", () => {
    assert.ok(CLOCK_SYSVAR.equals(CLOCK_SYSVAR_ID));
  });
});

describe("readChainNow", () => {
  let stub: StubRpc;
  after(async () => {
    await stub.close();
  });

  it("returns the chain time, not the wall clock", async () => {
    const chainTs = 1_234_567_890n; // far from Date.now()
    stub = await startStubRpc((method, params) => {
      if (method === "getAccountInfo" && params[0] === CLOCK_SYSVAR_ID.toBase58()) {
        return {
          context: { slot: 1 },
          value: {
            data: [clockData(chainTs).toString("base64"), "base64"],
            executable: false,
            lamports: 1_169_280,
            owner: "Sysvar1111111111111111111111111111111111111",
            rentEpoch: 0,
            space: 40,
          },
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    const conn = new Connection(stub.url, "confirmed");
    assert.equal(await readChainNow(conn), chainTs);
    const call = stub.calls.find((c) => c.method === "getAccountInfo");
    assert.ok(call);
    const cfg = call.params[1] as { commitment?: string } | undefined;
    assert.equal(cfg?.commitment, "confirmed", "reads at confirmed");
  });
});
