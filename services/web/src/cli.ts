// Operator tools (run by the operator after approval):
//   cli.js nick hide <wallet> | nick unhide <wallet>   (web.sqlite, docs/webapp.md §4.6)
//   cli.js rebuild-index                              (index.sqlite from finalized chain data, §4.2)
import { join } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { assertAllowedCluster } from "../../common/src/cluster.ts";
import { loadConfig } from "../../common/src/config.ts";
import { openDb } from "../../common/src/db.ts";
import { createCoder, loadIdl } from "../../common/src/idl.ts";
import { createLogger, parseLogLevel } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { createIndexer, excludedWallets } from "./indexer/indexer.ts";
import { createNicknameStore } from "./nickname.ts";
import { createPictureStore } from "./picture.ts";
import { parseWebEnv } from "./settings.ts";
import { createSnapshotPoller } from "./snapshot.ts";

const USAGE = "usage: cli.js nick hide|unhide <wallet> | cli.js rebuild-index";

async function run(args: string[]): Promise<number> {
  const s = parseWebEnv(process.env);
  const logger = createLogger({ level: parseLogLevel(s.logLevel) });
  const config = loadConfig(s.configPath);
  const [cmd, sub, wallet] = args;

  if (cmd === "nick" && (sub === "hide" || sub === "unhide") && wallet !== undefined) {
    let key: PublicKey;
    try {
      key = new PublicKey(wallet);
    } catch {
      process.stderr.write("not a wallet address\n");
      return 2;
    }
    const db = openDb(join(s.dbDir, "web.sqlite"));
    try {
      const store = createNicknameStore(db, {
        blockedWords: [],
        roleKeys: [...excludedWallets(config)].map((k) => new PublicKey(k)),
        domain: new URL(s.origin).host,
        cluster: config.cluster,
      });
      if (sub === "hide") {
        store.hide(key.toBase58());
        // a hidden wallet loses its picture too (moderation)
        createPictureStore(db, {
          dir: join(s.dbDir, "pictures"),
          domain: new URL(s.origin).host,
          cluster: config.cluster,
          roleKeys: [],
          reencode: () => Promise.resolve(null),
        }).remove(key.toBase58());
      } else store.unhide(key.toBase58());
    } finally {
      db.close();
    }
    logger.info(`nick_${sub}`, { wallet: key.toBase58() });
    return 0;
  }

  if (cmd === "rebuild-index" && sub === undefined) {
    await assertAllowedCluster({ rpcUrl: s.rpcUrl, configCluster: config.cluster, logger });
    const coder = createCoder(loadIdl(s.idlPath, config.programId));
    const connection = new Connection(s.rpcUrl as string, "confirmed");
    const db = openDb(join(s.dbDir, "web.sqlite"));
    const poller = createSnapshotPoller({ connection, config, coder, db, logger });
    const indexer = createIndexer({
      connection,
      config,
      coder,
      dbPath: join(s.dbDir, "index.sqlite"),
      rps: s.indexRps,
      logger,
      snapshot: () => poller.current(),
    });
    try {
      await poller.pollOnce();
      await indexer.rebuild();
      logger.info("index_rebuilt", { indexed_through_slot: indexer.indexedThroughSlot() });
    } finally {
      indexer.close();
      db.close();
    }
    return 0;
  }

  process.stderr.write(USAGE + "\n");
  return 2;
}

run(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof RefusalError) {
      process.stderr.write(`refused (${e.code}): ${e.message}\n`);
      process.exit(e.exitCode);
    }
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
