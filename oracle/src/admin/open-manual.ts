// `open-manual` (docs/oracle.md §19.5): READ-ONLY. Lists the markets on a `settlement: manual` source that are
// still Created, Trading, Proposed or Disputed. Used by scripts/devnet-oracle-system.sh before the cutover steps
// (creds --oracle-keys, retire-hand-keys, switch-keeper). It sends no transaction and opens no key file.
// Exit 0: none open. Exit 1: some open (listed on stdout, one per line). Exit 2: any error (nothing is guessed).
// A market whose source id is unknown to sources.yaml counts as open (it cannot be shown to be automatic).
import { loadConfig } from "../../../services/common/src/config.ts";
import { createCoder, loadIdl } from "../../../services/common/src/idl.ts";
import { Connection } from "../../../services/common/src/solana.ts";
import { loadSources } from "../sources.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET.charAt(Number(n % 58n)) + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

class OpenManualError extends Error {
  override name = "OpenManualError";
}

const OPEN = new Set(["Created", "Trading", "Proposed", "Disputed"]);

function arg(argv: string[], name: string): string {
  const i = argv.indexOf(name);
  const v = i >= 0 ? argv[i + 1] : undefined;
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} is required`);
  return v;
}

async function main(argv: string[]): Promise<number> {
  const rpc = process.env["RPC_URL"];
  if (rpc === undefined || rpc === "") throw new Error("RPC_URL is not set");
  const config = loadConfig(arg(argv, "--config"));
  const sources = loadSources(arg(argv, "--sources"), arg(argv, "--lock"));
  const coder = createCoder(loadIdl(arg(argv, "--idl"), config.programId));
  const connection = new Connection(rpc, { commitment: "confirmed" });
  // This tool does its own scan (not the checker's): an account that carries the Market discriminator but cannot
  // be decoded must stop everything (exit 2), never be skipped, because it could be an open manual market.
  const accounts = await connection.getProgramAccounts(coder.programId, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: base58(coder.accountDiscriminator("Market")) } }],
  });
  const rows = accounts.map((a) => {
    try {
      return { account: coder.decodeMarket(a.account.data) };
    } catch {
      throw new OpenManualError(
        "a market account cannot be decoded, so the open markets are unknown",
      );
    }
  });
  const open: string[] = [];
  for (const { account: m } of rows) {
    if (!OPEN.has(m.status)) continue;
    const src = sources.get(m.source_id);
    if (src !== undefined && src.settlement === "auto") continue;
    open.push(
      `market ${m.market_id.toString()} is ${m.status} on ${src === undefined ? "an unknown source" : "a manual source"} (id ${String(m.source_id)})`,
    );
  }
  open.sort();
  if (open.length === 0) return 0;
  process.stdout.write(open.join("\n") + "\n");
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(
      `open-manual: ${e instanceof Error && e.name === "OpenManualError" ? e.message : "failed (config, sources or chain read)"}\n`,
    );
    process.exit(2);
  },
);
