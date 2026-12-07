import { createLogger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { makeRedactor, redactingLogger, startRelay } from "./server.ts";

// §13 ruling 21: crash and refusal lines pass through the RPC URL redactor too.
const logger = redactingLogger(createLogger(), makeRedactor(process.env.RELAY_RPC_URL ?? ""));

async function main(): Promise<void> {
  let relay;
  try {
    relay = await startRelay(process.env);
  } catch (e) {
    if (e instanceof RefusalError) {
      // The cluster guard already logged its own refusal line.
      if (e.code !== "cluster_guard") logger.error("refused", { code: e.code, message: e.message });
      process.exit(e.exitCode);
    }
    logger.error("crash", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  logger.info("relay_listening", { port: relay.port });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void relay.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e: unknown) => {
  logger.error("crash", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
