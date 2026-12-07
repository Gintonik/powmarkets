// Entry of the opening-odds admin tool (docs/pricing.md §11): `price | attach | learn | fit`.
//   node oracle/tools/opening-odds/cli.ts <command> <flags>
// Reads public web data and local files, writes files. Only `learn` reads the chain (read-only, ./chain.ts). No keys, no settlement input from forecasts.
// Exit codes (§11.8): 0 done, 3 priced but DO NOT OPEN, 1 network or file I/O error, 2 refused.
import { LocalRecordError, toolMain } from "./files.ts";
import {
  Failed,
  Refused,
  parseAttachArgs,
  parseFitArgs,
  parseLearnArgs,
  parsePriceArgs,
  type ToolIo,
} from "./args.ts";
import { runAttach } from "./attach.ts";
import { runLearn } from "./learn.ts";
import { runFit } from "./runfit.ts";
import { runPrice } from "./price.ts";

const COMMANDS = "price | attach | learn | fit";

/** Runs one command; resolves to the exit code. Never throws. */
export async function run(io: ToolIo): Promise<number> {
  const refuse = (message: string): number => {
    io.stderr(message.startsWith("refused: ") ? message : `refused: ${message}`);
    return 2;
  };
  const [command, ...rest] = io.argv;
  try {
    switch (command) {
      case "price":
        return await runPrice(io, parsePriceArgs(rest));
      case "attach":
        return await runAttach(io, parseAttachArgs(rest));
      case "learn":
        return await runLearn(io, parseLearnArgs(rest));
      case "fit":
        return runFit(io, parseFitArgs(rest));
      default:
        return refuse(`unknown command ${JSON.stringify(command ?? "")} (${COMMANDS})`);
    }
  } catch (e) {
    if (e instanceof Refused) return refuse(e.message);
    if (e instanceof LocalRecordError) return refuse(e.message);
    const message = e instanceof Error ? e.message : String(e);
    // a failure of the network or of a file is an `error:`; anything else is a bug in the tool
    const io_failure =
      e instanceof Failed ||
      (e instanceof Error &&
        "code" in e &&
        typeof e.code === "string" &&
        /^E[A-Z0-9]+$/.test(e.code));
    io.stderr(`${io_failure ? "error" : "internal error"}: ${message}`);
    return 1;
  }
}

if (import.meta.main) await toolMain(run);
