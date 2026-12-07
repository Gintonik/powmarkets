// `fit` (docs/pricing.md §11.4.10): a table from a history. No network, no chain.
import { existsSync } from "node:fs";
import { Refused, type FitArgs, type ToolIo } from "./args.ts";
import { fit } from "./fit.ts";
import { validateHistory } from "./schema.ts";
import { readJson, samePath, writeExclusive } from "./util.ts";

export function runFit(io: ToolIo, args: FitArgs): number {
  if (samePath(args.out, args.history)) throw new Refused("output would overwrite an input");
  if (existsSync(args.out)) throw new Refused(`output ${args.out} already exists`);
  const history = validateHistory(
    readJson(args.history, "the history", "the history is malformed"),
  );
  const factors = fit(history);
  writeExclusive(args.out, factors);
  io.stdout(
    `fitted ${history.rows.length.toString()} rows into table version ${factors.version.toString()}: ${args.out}`,
  );
  return 0;
}
