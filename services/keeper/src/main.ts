import { RefusalError } from "../../common/src/refusal.ts";
import { createLogger } from "../../common/src/log.ts";
import { startKeeper } from "./keeper.ts";
import { parseKeeperEnv } from "./settings.ts";

async function main(): Promise<void> {
  const logger = createLogger();
  let keeper;
  try {
    keeper = await startKeeper(process.env);
  } catch (e) {
    if (e instanceof RefusalError) {
      // The cluster guard already logged its own refusal line.
      if (e.code !== "cluster_guard") logger.error("refused", { code: e.code, message: e.message });
      process.exit(e.exitCode);
    }
    logger.error("crash", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  const intervalS = parseKeeperEnv(process.env).intervalS;
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void keeper.stop().then(() => {
      keeper.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  keeper.start(intervalS);
}

main().catch((e: unknown) => {
  createLogger().error("crash", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
