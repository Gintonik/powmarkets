import { createLogger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { startFaucet } from "./server.ts";

async function main(): Promise<void> {
  const logger = createLogger();
  let faucet;
  try {
    faucet = await startFaucet(process.env);
  } catch (e) {
    if (e instanceof RefusalError) {
      // The cluster guard already logged its own refusal line.
      if (e.code !== "cluster_guard") logger.error("refused", { code: e.code, message: e.message });
      process.exit(e.exitCode);
    }
    logger.error("crash", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  logger.info("faucet_listening", { port: faucet.port });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void faucet.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e: unknown) => {
  createLogger().error("crash", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
