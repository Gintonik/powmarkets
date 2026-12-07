// The tests decode instructions with a copy of the program IDL (app/test/fixtures/pow_markets.idl.json),
// because target/ is not in git. When a built IDL is present, the copy must match it exactly; refresh with
//   cp target/idl/pow_markets.json app/test/fixtures/pow_markets.idl.json
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { IDL_BUILT, IDL_FIXTURE, DEVNET } from "../helpers/chain.ts";

describe("IDL fixture", () => {
  it("is the devnet program's IDL", () => {
    const idl = JSON.parse(readFileSync(IDL_FIXTURE, "utf8"));
    assert.equal(idl.address, DEVNET.programId);
  });
  it(
    "equals target/idl/pow_markets.json when it exists",
    { skip: !existsSync(IDL_BUILT) && "no built IDL here" },
    () => {
      assert.deepEqual(
        JSON.parse(readFileSync(IDL_FIXTURE, "utf8")),
        JSON.parse(readFileSync(IDL_BUILT, "utf8")),
      );
    },
  );
});
