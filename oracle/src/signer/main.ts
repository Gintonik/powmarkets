// Entry point of the checker `pow-oracle-signer@i` (docs/oracle.md §19.1 "Start order"). Any refusal is one
// `signer_refused` log line with the reason, exit 2, nothing listened on. The checker holds no key: it reads the
// chain, fetches and archives sources, pins, observes, and answers the keeper; its key holder signs.
//
//  1. assertTlsEnv   2. env key scan   3. env -> config -> cluster guard   4. sources.yaml + lock
//  5. IPC token      6. IDL -> program executable   7. state (archive, pins, prune)   7a. key holder hello
//  8. pinned fetcher 9. listen (systemd fd 3, or a path on localnet)   10. the loop
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { loadConfig } from "../../../services/common/src/config.ts";
import { createCoder, loadIdl } from "../../../services/common/src/idl.ts";
import { RefusalError } from "../../../services/common/src/refusal.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import { Connection } from "../../../services/common/src/solana.ts";
import { openArchive } from "../archive.ts";
import {
  assertTlsEnv,
  createFetcher,
  createPinnedFetch,
  memoryRobotsCache,
  systemLookup,
} from "../fetch.ts";
import type { FetchFn, LookupFn } from "../fetch.ts";
import { loadMeteofranceKey } from "../meteofrance-key.ts";
import { openPinStore } from "../pins.ts";
import { loadSources } from "../sources.ts";
import { createChainClock, createChainReader } from "./chain.ts";
import { createIpcServer } from "./ipc.ts";
import { createKeydClient } from "./keyd-client.ts";
import { createSignerService } from "./service.ts";
import {
  assertNoKeyInEnv,
  assertTestSeamsAllowed,
  loadIpcToken,
  parseSignerEnv,
} from "./settings.ts";

const TICK_MS = 15_000;

const say = (obj: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
};

/** One `signer_refused` line: the reason, never a value from the environment. */
function refused(reason: string): number {
  say({ msg: "signer_refused", reason });
  return 2;
}

/**
 * ORACLE_FETCH_FIXTURES (localnet only): `<dir>/index.json` maps a URL to `{ status, headers?, file }`; any URL
 * not listed answers 404 (so robots.txt is allowed). Replaces only the network; every other check still runs.
 */
function fixtureFetch(dir: string): FetchFn {
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as Record<
    string,
    { status?: number; headers?: Record<string, string>; file: string }
  >;
  return (url) => {
    const e = index[url];
    if (e === undefined) return Promise.resolve(new Response("not found", { status: 404 }));
    return Promise.resolve(
      new Response(readFileSync(join(dir, e.file)), {
        status: e.status ?? 200,
        headers: e.headers ?? {},
      }),
    );
  };
}

export async function runSigner(env: Record<string, string | undefined>): Promise<number> {
  try {
    // 1: before any other code reads the environment or opens a connection
    try {
      assertTlsEnv(env);
    } catch (e) {
      return refused(e instanceof Error ? e.message : "TLS environment refused");
    }
    // 2: no key in the environment
    assertNoKeyInEnv(env);
    // 3: env -> config -> cluster guard
    const s = parseSignerEnv(env);
    const config = loadConfig(s.configPath);
    const cluster = await assertAllowedCluster({
      rpcUrl: s.rpcUrl,
      configCluster: config.cluster,
    });
    assertTestSeamsAllowed(s, cluster);
    // 4: sources.yaml and its lock (every §3.9 refusal applies)
    let sources: ReturnType<typeof loadSources>;
    try {
      sources = loadSources(s.sourcesPath, s.lockPath);
    } catch (e) {
      throw new RefusalError("config", `sources: ${e instanceof Error ? e.message : "refused"}`);
    }
    // 5: the IPC token; the checker loads no key
    const token = loadIpcToken(s.tokenPath);
    // 6: IDL and the program
    const coder = createCoder(loadIdl(s.idlPath, config.programId));
    const connection = new Connection(s.rpcUrl, { commitment: "confirmed" });
    const program = await connection
      .getAccountInfo(config.programId, "confirmed")
      .catch(() => null);
    if (!program?.executable)
      throw new RefusalError("program", "no executable account at programId");
    // 7: state
    if (!existsSync(s.stateDir)) mkdirSync(s.stateDir, { recursive: true, mode: 0o700 });
    let archive: ReturnType<typeof openArchive>;
    let pins: ReturnType<typeof openPinStore>;
    try {
      archive = openArchive(s.stateDir);
      pins = openPinStore(s.stateDir, { signerIndex: s.index, now: Date.now });
    } catch (e) {
      throw new RefusalError("config", `state: ${e instanceof Error ? e.message : "refused"}`);
    }
    let keydDown = false;
    // 7a: the key holder's public key must be this signer's Config key and differ from every other role key
    const own = config.oracleSigners[s.index];
    if (own === undefined)
      throw new RefusalError("key", "config has no oracle signer at this index");
    assertDistinctFromRoles("oracle", own, [
      ["admin", config.admin],
      ["the powUSD mint authority", config.powusdMintAuthority],
      ["the faucet wallet", config.faucetWallet],
      ["the keeper", config.keeper],
      ...config.oracleSigners
        .map((k, i): [string, typeof own] => [`oracle signer ${String(i)}`, k])
        .filter((_, i) => i !== s.index),
    ]);
    const keyd = createKeydClient({ path: s.keydSocket, pubkey: own.toBytes() });
    try {
      const h = await keyd.hello();
      if (h.pubkey_hex !== Buffer.from(own.toBytes()).toString("hex"))
        throw new RefusalError(
          "key",
          "the key holder's public key is not this signer's Config key",
        );
      if (h.state !== "ok") say({ msg: "keyd_not_ok" });
    } catch (e) {
      if (e instanceof RefusalError) throw e;
      // A key holder that is down leaves the checker running but unable to sign (§19.1 step 7a).
      keydDown = true;
      say({ msg: "keyd_down", index: s.letter });
    }
    // 8a: the Meteo-France API key (§20.22), read once from $CREDENTIALS_DIRECTORY/meteofrance-apikey. Never logged:
    // a missing or invalid credential only turns the network off in this process (no request is ever sent)
    const mfKey = loadMeteofranceKey(env);
    // 8: the fetcher (production passes no test knobs)
    const lookup: LookupFn =
      s.fetchFixtures === null ? systemLookup : () => Promise.resolve(["93.184.216.34"]);
    const fetcher = createFetcher({
      fetch:
        s.fetchFixtures === null ? createPinnedFetch(systemLookup) : fixtureFetch(s.fetchFixtures),
      lookup,
      robots: memoryRobotsCache(),
      now: Date.now,
      timeoutMs: s.httpTimeoutMs,
      meteofranceKey: mfKey.ok ? mfKey.key : null,
    });
    const offset = s.testNowOffsetMs ?? 0;
    const wallNow = (): number => Date.now() + offset;
    const clock = createChainClock({ wallNow, monoNow: () => performance.now() });
    const service = createSignerService({
      settings: s,
      config,
      sources,
      archive,
      pins,
      chain: createChainReader(connection, coder),
      clock,
      keyd,
      fetcher,
      ownPubkey: own,
      wallNow,
      log: (msg, fields) => {
        say({ msg, ...fields });
      },
    });
    if (!mfKey.ok && [...sources.values()].some((e) => e.station?.network === "meteofrance-obs")) {
      say({ msg: mfKey.error });
      if (mfKey.error === "meteofrance_key_invalid")
        service.alert(
          "meteofrance_key_invalid",
          `meteofrance_key_invalid:${s.letter}:${new Date().toISOString().slice(0, 10)}`,
        );
    }
    if (keydDown)
      service.alert("keyd_down", `keyd_down:${s.letter}:${new Date().toISOString().slice(0, 10)}`);
    // 9: listen
    const ipc = createIpcServer({
      letter: s.letter,
      index: s.index,
      token,
      handlers: service.handlers,
      now: wallNow,
      alert: (kind, subject) => {
        service.alert(kind, subject);
      },
    });
    if (s.listen.kind === "systemd") {
      if (env["LISTEN_PID"] !== String(process.pid) || env["LISTEN_FDS"] !== "1")
        throw new RefusalError("env", "no socket was passed by systemd (LISTEN_PID, LISTEN_FDS)");
      await ipc.listen({ fd: 3 });
    } else await ipc.listen({ path: s.listen.path });
    // 10: the loop
    const timer = setInterval(() => {
      service.tick().catch((e: unknown) => {
        say({ msg: "tick_failed", error: e instanceof Error ? e.message : "unknown" });
      });
    }, TICK_MS);
    service.tick().catch((e: unknown) => {
      say({ msg: "tick_failed", error: e instanceof Error ? e.message : "unknown" });
    });
    say({ msg: "signer_started", index: s.letter, cluster });
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        clearInterval(timer);
        service.stop();
        resolve();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
    await ipc.close();
    // let the tick and the source rounds in flight finish before the archive closes (a hung host: give up after 15 s)
    const cap = { hit: false };
    await Promise.race([
      service.idle(),
      new Promise<void>((r) => {
        setTimeout(() => {
          cap.hit = true;
          r();
        }, 15_000).unref();
      }),
    ]);
    if (cap.hit) {
      const ids = service.pending();
      if (ids.length > 0) say({ msg: "shutdown_lanes_abandoned", source_ids: ids });
      else say({ msg: "shutdown_tick_abandoned" }); // no lane is running: the tick in flight held the shutdown
    }
    pins.close();
    archive.close();
    return 0;
  } catch (e) {
    if (e instanceof RefusalError) return refused(`${e.code}: ${e.message}`);
    say({ msg: "signer_crash", error: e instanceof Error ? e.message.split("\n")[0] : "unknown" });
    return 1;
  }
}

if (import.meta.main) {
  void runSigner(process.env).then((code) => {
    process.exit(code);
  });
}
