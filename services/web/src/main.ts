// pow-web entry point: exit 2 on a RefusalError, 1 on a crash, 0 on SIGTERM/SIGINT.
// `--rebuild-index` deletes index.sqlite (only) before starting; the indexer rebuilds it from chain.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createLogger, parseLogLevel } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { reloadMetadata, startWeb, type WebServer } from "./server.ts";
import { parseWebEnv } from "./settings.ts";

async function main(): Promise<void> {
  let logger = createLogger();
  let web: WebServer & { port: number };
  try {
    const s = parseWebEnv(process.env);
    logger = createLogger({ level: parseLogLevel(s.logLevel) });
    if (process.argv.includes("--rebuild-index")) {
      for (const ext of ["", "-wal", "-shm"])
        rmSync(join(s.dbDir, "index.sqlite") + ext, { force: true });
      logger.info("index_deleted_for_rebuild");
    }
    const started = await startWeb(process.env, { logger });
    web = started;
    const log = logger;
    process.on("SIGHUP", () => {
      reloadMetadata(started, s, log);
    });
  } catch (e) {
    if (e instanceof RefusalError) {
      // The cluster guard already logged its own refusal line.
      if (e.code !== "cluster_guard") logger.error("refused", { code: e.code, message: e.message });
      process.exit(e.exitCode);
    }
    logger.error("crash", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  logger.info("web_listening", { port: web.port });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void web.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e: unknown) => {
  createLogger().error("crash", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
