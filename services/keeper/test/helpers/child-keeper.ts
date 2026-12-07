// Child-process keeper for the concurrency tests: runs exactly one cycle with a shared KEEPER_DB
// and prints `SUMMARY <json>`. Argument: one JSON object with
//   rpcUrl, configPath, payerPath, dbPath, alertsFile,
//   nowMs?        wall clock for the alert outbox (ms),
//   hangMarker?   if set, the notifier writes this file and then never returns (to be killed).
import { writeFileSync } from "node:fs";
import { loadKeypairFile } from "../../../common/src/keys.ts";
import type { Alert, Notifier } from "../../src/notifier.ts";
import { FileNotifier, makeKeeper } from "./setup.ts";
import { bigintReplacer } from "../../../common/test/helpers/misc.ts";

const a = JSON.parse(process.argv[2] ?? "{}") as Record<string, string>;

class HangingNotifier implements Notifier {
  async notify(alert: Alert): Promise<void> {
    if (alert.text === "") return;
    writeFileSync(a.hangMarker!, "claimed");
    await new Promise<void>(() => undefined);
  }
}

const nowMs = a.nowMs ? Number(a.nowMs) : undefined;
const keeper = makeKeeper({
  rpcUrl: a.rpcUrl!,
  configPath: a.configPath!,
  payer: loadKeypairFile(a.payerPath!),
  dbPath: a.dbPath!,
  notifier: a.hangMarker ? new HangingNotifier() : new FileNotifier(a.alertsFile!),
  now: nowMs !== undefined ? () => nowMs : undefined,
});
const summary = await keeper.runCycle();
process.stdout.write(`SUMMARY ${JSON.stringify(summary, bigintReplacer)}\n`);
keeper.close();
process.exit(0);
