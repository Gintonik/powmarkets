// docs/services.md §2.6: failures classified by IDL error name. Benign → info log, no alert;
// blockhash expiry / RPC timeout → transient (decided again next cycle); anything else → error.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  SendTransactionError,
  TransactionExpiredBlockheightExceededError,
  TransactionExpiredTimeoutError,
} from "@solana/web3.js";
import { BENIGN_ERRORS, classifyFailure } from "../../src/classify.ts";
import { createCoder, loadIdl } from "../../../common/src/idl.ts";
import { IDL_PATH, PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { errorCode, idlJson } from "../../../common/test/helpers/program.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";

const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));

const TABLE = {
  finalize: ["InvalidState", "DisputeWindowOpen"],
  void_market: ["InvalidState", "TooEarly"],
  void_stale_dispute: ["InvalidState", "RulingTimeoutNotReached"],
  propose_resolution: ["InvalidState", "StaleReport", "ReportTooLate", "InvalidReport"],
} as const;
type Ix = keyof typeof TABLE;
const ACTIONS = Object.keys(TABLE) as Ix[];

/** The error shapes web3.js 1.98 produces for a program error. */
function shapes(code: number, ixIndex = 1): { label: string; err: unknown }[] {
  const hex = code.toString(16);
  return [
    { label: "TransactionError object", err: { InstructionError: [ixIndex, { Custom: code }] } },
    {
      label: "SendTransactionError (preflight)",
      err: new SendTransactionError({
        action: "simulate",
        signature: "",
        transactionMessage: `Transaction simulation failed: Error processing Instruction ${ixIndex}: custom program error: 0x${hex}`,
        logs: [
          "Program 2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb invoke [1]",
          `Program log: AnchorError occurred. Error Code: X. Error Number: ${code}. Error Message: x.`,
          `Program 2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb failed: custom program error: 0x${hex}`,
        ],
      }),
    },
    {
      label: "confirmation failure Error",
      err: new Error(
        `Transaction 5xyz failed ({"err":{"InstructionError":[${ixIndex},{"Custom":${code}}]}})`,
      ),
    },
  ];
}

describe("classifyFailure: benign table, per action", () => {
  for (const action of ACTIONS) {
    for (const name of TABLE[action]) {
      for (const s of shapes(errorCode(name))) {
        it(`${action} + ${name} (${s.label}) → benign`, () => {
          const r = classifyFailure(action, s.err, coder);
          assert.equal(r.kind, "benign");
          assert.equal(r.name, name);
        });
      }
    }
  }
});

describe("classifyFailure: every other IDL error is a real error", () => {
  for (const action of ACTIONS) {
    const benign = new Set<string>(TABLE[action]);
    for (const e of idlJson.errors) {
      if (benign.has(e.name)) continue;
      it(`${action} + ${e.name} → error`, () => {
        const r = classifyFailure(action, { InstructionError: [1, { Custom: e.code }] }, coder);
        assert.equal(r.kind, "error");
        assert.equal(r.name, e.name);
      });
    }
  }

  it("a benign name of another action is not benign here (DisputeWindowOpen for void_market)", () => {
    assert.equal(
      classifyFailure(
        "void_market",
        { InstructionError: [0, { Custom: errorCode("DisputeWindowOpen") }] },
        coder,
      ).kind,
      "error",
    );
    assert.equal(
      classifyFailure(
        "finalize",
        { InstructionError: [0, { Custom: errorCode("TooEarly") }] },
        coder,
      ).kind,
      "error",
    );
  });

  for (const name of [
    "WrongSource",
    "UnknownSigner",
    "NotEnoughSigners",
    "InvalidSignatureInstruction",
    "UnexpectedInstruction",
    "OutcomeNotAllowed",
    "ReportMismatch",
  ]) {
    it(`propose_resolution + ${name} → error (spec examples)`, () => {
      assert.equal(
        classifyFailure(
          "propose_resolution",
          { InstructionError: [1, { Custom: errorCode(name) }] },
          coder,
        ).kind,
        "error",
      );
    });
  }

  it("a non-program error (SPL Token custom 1, insufficient funds) → error with no name", () => {
    const r = classifyFailure(
      "void_stale_dispute",
      { InstructionError: [2, { Custom: 1 }] },
      coder,
    );
    assert.equal(r.kind, "error");
    assert.equal(r.name, null);
  });

  it("a runtime error (InvalidAccountData) → error", () => {
    assert.equal(
      classifyFailure("finalize", { InstructionError: [0, "InvalidAccountData"] }, coder).kind,
      "error",
    );
  });

  it("an unknown thrown value → error", () => {
    assert.equal(classifyFailure("finalize", new Error("something odd"), coder).kind, "error");
    assert.equal(classifyFailure("finalize", "weird", coder).kind, "error");
  });
});

describe("classifyFailure: transient", () => {
  it("block height exceeded (blockhash expiry) → transient", () => {
    assert.equal(
      classifyFailure("finalize", new TransactionExpiredBlockheightExceededError("5xyz"), coder)
        .kind,
      "transient",
    );
  });
  it("confirmation timeout → transient", () => {
    assert.equal(
      classifyFailure("void_market", new TransactionExpiredTimeoutError("5xyz", 30), coder).kind,
      "transient",
    );
  });
  it("BlockhashNotFound → transient", () => {
    assert.equal(classifyFailure("void_market", "BlockhashNotFound", coder).kind, "transient");
    assert.equal(
      classifyFailure(
        "void_market",
        new SendTransactionError({
          action: "simulate",
          signature: "",
          transactionMessage: "Transaction simulation failed: Blockhash not found",
          logs: [],
        }),
        coder,
      ).kind,
      "transient",
    );
  });
});

describe("classifyFailure: matching is by IDL name, not by number", () => {
  it("with an IDL whose codes are shifted, the shifted InvalidState code is benign and 6002 is not", () => {
    const shifted = JSON.parse(JSON.stringify(idlJson)) as typeof idlJson;
    for (const e of shifted.errors) e.code += 1000;
    const p = join(makeTmpDir("classify"), "shifted.json");
    writeFileSync(p, JSON.stringify(shifted));
    const c2 = createCoder(loadIdl(p, PROGRAM_ID));
    assert.equal(
      classifyFailure("finalize", { InstructionError: [0, { Custom: 7002 }] }, c2).kind,
      "benign",
    );
    assert.equal(
      classifyFailure("finalize", { InstructionError: [0, { Custom: 6002 }] }, c2).kind,
      "error",
    );
  });
});

describe("BENIGN_ERRORS", () => {
  it("is exactly the §2.6 table", () => {
    for (const a of ACTIONS) assert.deepEqual([...BENIGN_ERRORS[a]].sort(), [...TABLE[a]].sort());
    assert.deepEqual(Object.keys(BENIGN_ERRORS).sort(), [...ACTIONS].sort());
  });
});
