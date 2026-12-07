// Milestone S, keeper env for KEEPER_OBSERVATION_SOURCE=signers (docs/oracle.md §19.3 "Sources and signers",
// §19.2 "Rate limits"; services.md amendments 1–3 and 7; O31: the keeper loads no oracle key).
//
// ASSUMED INTERFACE (services/keeper/src/settings.ts, extended):
//   KeeperSettings.observationSource: "none" | "fixture" | "signers";
//   KeeperSettings.signerSockets: { a: string; b: string; c: string } | null;     // from KEEPER_SIGNERS
//   KeeperSettings.signerTokenPaths: { a: string; b: string; c: string } | null;  // from KEEPER_SIGNER_TOKENS
//   KeeperSettings.signerTimeoutMs: number;                                       // KEEPER_SIGNER_TIMEOUT_MS
//   assertObservationSourceAllowed("signers", "devnet" | "localnet") passes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertObservationSourceAllowed, parseKeeperEnv } from "../../src/settings.ts";
import { RefusalError } from "../../../common/src/refusal.ts";

const SOCKS =
  "a=/run/pow-oracle/signer-a.sock,b=/run/pow-oracle/signer-b.sock,c=/run/pow-oracle/signer-c.sock";
const TOKS =
  "a=/run/credentials/pow-keeper.service/oracle-ipc-token-a,b=/run/credentials/pow-keeper.service/oracle-ipc-token-b,c=/run/credentials/pow-keeper.service/oracle-ipc-token-c";
const env = (
  over: Record<string, string | undefined> = {},
): Record<string, string | undefined> => ({
  RPC_URL: "http://127.0.0.1:8899",
  KEEPER_OBSERVATION_SOURCE: "signers",
  KEEPER_INTERVAL_S: "60",
  KEEPER_SIGNERS: SOCKS,
  KEEPER_SIGNER_TOKENS: TOKS,
  ...over,
});
type S = ReturnType<typeof parseKeeperEnv> & {
  signerSockets?: Record<string, string> | null;
  signerTokenPaths?: Record<string, string> | null;
  signerTimeoutMs?: number;
};
function refusedEnv(e: Record<string, string | undefined>, what: string): void {
  assert.throws(
    () => parseKeeperEnv(e),
    (x: unknown) => {
      assert.ok(x instanceof RefusalError, `expected RefusalError, got ${String(x)}`);
      assert.equal(x.code, "env");
      return true;
    },
    what,
  );
}

describe("keeper env: KEEPER_OBSERVATION_SOURCE=signers (§19.3)", () => {
  it("parses: source signers, the three sockets and token paths by letter, timeout default 10000", () => {
    const s = parseKeeperEnv(env()) as S;
    assert.equal(s.observationSource, "signers");
    assert.deepEqual(s.signerSockets, {
      a: "/run/pow-oracle/signer-a.sock",
      b: "/run/pow-oracle/signer-b.sock",
      c: "/run/pow-oracle/signer-c.sock",
    });
    assert.equal(
      s.signerTokenPaths?.["b"],
      "/run/credentials/pow-keeper.service/oracle-ipc-token-b",
    );
    assert.equal(s.signerTimeoutMs, 10_000);
    assert.deepEqual(s.oracleKeypairPaths, []);
  });
  it("KEEPER_ORACLE_KEYPAIRS non-empty with signers → env refusal (the keeper never loads an oracle key)", () => {
    parseKeeperEnv(env()); // control: the signers source itself parses
    refusedEnv(
      env({ KEEPER_ORACLE_KEYPAIRS: "/home/pow/pow-markets/keys/oracle-1.json" }),
      "oracle keys",
    );
  });
  it("KEEPER_INTERVAL_S 59 with signers → refused; 60 accepted", () => {
    refusedEnv(env({ KEEPER_INTERVAL_S: "59" }), "interval 59");
    assert.equal(parseKeeperEnv(env({ KEEPER_INTERVAL_S: "60" })).intervalS, 60);
    assert.equal(parseKeeperEnv(env({ KEEPER_INTERVAL_S: undefined })).intervalS, 120);
  });
  it("KEEPER_SIGNER_TIMEOUT_MS 1000–30000", () => {
    assert.equal(
      (parseKeeperEnv(env({ KEEPER_SIGNER_TIMEOUT_MS: "1000" })) as S).signerTimeoutMs,
      1000,
    );
    assert.equal(
      (parseKeeperEnv(env({ KEEPER_SIGNER_TIMEOUT_MS: "30000" })) as S).signerTimeoutMs,
      30_000,
    );
    refusedEnv(env({ KEEPER_SIGNER_TIMEOUT_MS: "999" }), "999");
    refusedEnv(env({ KEEPER_SIGNER_TIMEOUT_MS: "30001" }), "30001");
    refusedEnv(env({ KEEPER_SIGNER_TIMEOUT_MS: "1e4" }), "1e4");
  });
  it("KEEPER_SIGNERS / KEEPER_SIGNER_TOKENS missing, duplicated, an unknown letter, or a letter without its token → refused", () => {
    parseKeeperEnv(env()); // control: the complete env parses
    refusedEnv(env({ KEEPER_SIGNERS: undefined }), "no sockets");
    refusedEnv(env({ KEEPER_SIGNER_TOKENS: undefined }), "no tokens");
    refusedEnv(env({ KEEPER_SIGNERS: SOCKS + ",a=/run/pow-oracle/x.sock" }), "dup a");
    refusedEnv(env({ KEEPER_SIGNERS: SOCKS.replace("c=", "d=") }), "letter d");
    refusedEnv(env({ KEEPER_SIGNERS: SOCKS.replace("/run", "run") }), "relative socket path");
    refusedEnv(
      env({ KEEPER_SIGNER_TOKENS: TOKS.split(",").slice(0, 2).join(",") }),
      "c has a socket but no token",
    );
  });
  it("the signers source is allowed on devnet and localnet (unlike fixture)", () => {
    assert.equal(parseKeeperEnv(env()).observationSource, "signers");
    assertObservationSourceAllowed("signers", "devnet");
    assertObservationSourceAllowed("signers", "localnet");
    assert.throws(() => {
      assertObservationSourceAllowed("fixture", "devnet");
    });
  });
});
