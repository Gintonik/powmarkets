// `inbox submit --relayed`, `inbox link`, `inbox list` (docs/oracle.md §13 "Transitional mode", §14.4).
//   node src/inbox/cli.ts submit --relayed [--sender NAME] [--note TEXT] < report.txt
//   node src/inbox/cli.ts link <storm_id> <resort> <market_id>
//   node src/inbox/cli.ts list
// Exit codes: 0 done, 1 rejected submission or refused link, 2 usage error or start-up refusal.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Buffer } from "node:buffer";
import { submit } from "./intake.ts";
import { createLogger, type Logger } from "./log.ts";
import { LogNotifier, type Notifier } from "./notify.ts";
import { isStormId } from "./powscout.ts";
import { loadRegions, type Region } from "./regions.ts";
import { RefusalError } from "./refusal.ts";
import { openInboxStore, type InboxStore } from "./store.ts";

export interface CliIo {
  env: Record<string, string | undefined>; // INBOX_DB (required), INBOX_REGIONS, INBOX_NOTIFIER
  stdin?: string | Uint8Array;
  now?: () => number;
  notifier?: Notifier;
  logger?: Logger;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

const DEFAULT_REGIONS = fileURLToPath(new URL("../../../config/regions.yaml", import.meta.url));
const SENDER_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_STDIN_BYTES = 1024 * 1024;
const U64_MAX = 18_446_744_073_709_551_615n;

class UsageError extends Error {}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin) {
    const b = Buffer.from(c as Uint8Array);
    size += b.length;
    if (size > MAX_STDIN_BYTES) throw new UsageError("input is larger than 1 MiB");
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** Strict UTF-8: invalid bytes are a usage error, never replaced silently (R7). */
function decodeInput(raw: string | Uint8Array): string {
  if (typeof raw === "string") return raw;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw new UsageError("stdin is not valid UTF-8");
  }
}

interface SubmitArgs {
  sender: string;
  note: string | null;
}

function parseSubmitArgs(args: string[]): SubmitArgs {
  let relayed = false;
  let sender = "powscout";
  let note: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--relayed") relayed = true;
    else if (a === "--sender" || a === "--note") {
      const v = args[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      if (a === "--sender") {
        if (!SENDER_RE.test(v)) throw new UsageError("--sender must match ^[a-z0-9_-]{1,32}$");
        sender = v;
      } else {
        note = v;
      }
    } else {
      throw new UsageError(`unknown argument ${JSON.stringify(a.slice(0, 40))}`);
    }
  }
  if (note === null) throw new UsageError("submit needs --note TEXT (the relaying session)");
  if (!relayed)
    throw new UsageError("submit needs --relayed (form submissions go through the web page)");
  return { sender, note };
}

function parseLinkArgs(args: string[]): [string, string, bigint] {
  if (args.length !== 3) throw new UsageError("link needs <storm_id> <resort> <market_id>");
  const [storm, resort, market] = args as [string, string, string];
  if (!isStormId(storm)) throw new UsageError("storm_id is not a valid storm id");
  if (resort === "" || resort !== resort.trim() || Array.from(resort).length > 64) {
    throw new UsageError("resort must be 1-64 code points, without leading or trailing space");
  }
  if (!/^\d{1,20}$/.test(market)) throw new UsageError("market_id must be a decimal u64");
  const id = BigInt(market);
  if (id > U64_MAX) throw new UsageError("market_id is above u64");
  return [storm, resort, id];
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const out = io.out ?? ((s: string) => process.stdout.write(`${s}\n`));
  const err = io.err ?? ((s: string) => process.stderr.write(`${s}\n`));
  const usage = (m: string): number => {
    err(`usage error: ${m}`);
    return 2;
  };
  const [cmd, ...rest] = argv;
  if (cmd !== "submit" && cmd !== "link" && cmd !== "list") {
    return usage("commands are: submit --relayed, link, list");
  }
  const dbPath = io.env["INBOX_DB"];
  if (dbPath === undefined || dbPath === "") return usage("INBOX_DB is required");
  const notifierName = io.env["INBOX_NOTIFIER"] ?? "log";
  if (notifierName !== "log") return usage("INBOX_NOTIFIER must be log");

  let store: InboxStore | undefined;
  try {
    let submitArgs: SubmitArgs | undefined;
    let regions: Region[] = [];
    if (cmd === "submit") submitArgs = parseSubmitArgs(rest);
    else if (cmd === "list" && rest.length > 0) return usage("list takes no arguments");
    if (cmd !== "list") {
      const p = io.env["INBOX_REGIONS"];
      regions = loadRegions(p === undefined || p === "" ? DEFAULT_REGIONS : p);
    }
    let linkArgs: [string, string, bigint] | undefined;
    if (cmd === "link") linkArgs = parseLinkArgs(rest);
    const input = submitArgs ? decodeInput(io.stdin ?? (await readStdin())) : "";

    try {
      store = openInboxStore(dbPath);
    } catch {
      err("database error: the inbox database cannot be opened");
      return 2;
    }
    const now = io.now ?? Date.now;

    if (submitArgs) {
      const logger = io.logger ?? createLogger({ write: (l) => process.stderr.write(`${l}\n`) });
      const res = await submit(
        {
          store,
          regions,
          notifier: io.notifier ?? new LogNotifier(logger),
          now,
          logger,
        },
        {
          sender: submitArgs.sender,
          source: "relayed",
          form: null,
          note: submitArgs.note,
          body: input,
        },
      );
      if (res.status === "accepted") {
        out(`received, id ${String(res.id)}, ${String(res.blocks)} blocks`);
        for (const w of res.warnings ?? []) out(`warning: ${w.message}`);
        return 0;
      }
      err(`rejected, id ${String(res.id)}, ${String(res.errors.length)} errors`);
      for (const e of res.errors) err(`line ${String(e.line)}, ${e.key ?? "-"}: ${e.message}`);
      return 1;
    }
    if (linkArgs) {
      const [storm, resort, market] = linkArgs;
      const picks = store.listBlocks({ storm_id: storm }).filter((b) => b.type === "PICK");
      if (!picks.some((b) => b.resort === resort)) {
        // JSON quoting plus \uXXXX for anything a terminal could act on (C1, bidi/format, line separators)
        const q = (x: string): string =>
          JSON.stringify(x).replace(
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
            (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
          );
        const names = [...new Set(picks.map((b) => b.resort))].slice(0, 10);
        err(
          `link refused: no PICK for storm ${storm} names resort ${q(resort)}; PICK resorts for this storm: ${
            names.length > 0 ? names.map(q).join(", ") : "none"
          }`,
        );
        return 1;
      }
      const existing = store.marketFor(storm, resort);
      if (existing !== undefined && existing !== market) {
        err("link refused: that (storm_id, resort) is already linked to another market");
        return 1;
      }
      try {
        store.linkMarket(storm, resort, market, now());
      } catch (e) {
        err(`database error: ${e instanceof Error ? e.name : "unknown"}`);
        return 2;
      }
      out(`linked ${storm} ${JSON.stringify(resort)} -> ${market.toString()}`);
      return 0;
    }
    for (const s of store.listSubmissions()) {
      out(
        [
          String(s.id),
          s.status,
          s.source,
          new Date(s.received_at).toISOString(),
          s.sender,
          s.status === "rejected" ? `${String(s.errors.length)} errors` : "ok",
        ].join("\t"),
      );
    }
    return 0;
  } catch (e) {
    if (e instanceof UsageError) return usage(e.message);
    if (e instanceof RefusalError) {
      err(`refused (${e.code}): ${e.message}`);
      return 2;
    }
    err(`failed: ${e instanceof Error ? e.name : "unknown error"}`);
    return 1;
  } finally {
    store?.close();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2), { env: process.env }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
