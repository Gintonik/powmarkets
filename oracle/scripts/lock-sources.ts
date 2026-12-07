// Writes oracle/sources.lock.json from oracle/sources.yaml (docs/oracle.md §3.9 "Lock generation",
// D38). Locks every enabled and retired entry as { sha256: lockHash, parser_hash }. Existing lock
// entries are kept; new ones are added; if a locked entry's frozen fields changed, or it vanished,
// nothing is written and the entry is named (exit 2). The output is deterministic.
//   node scripts/lock-sources.ts [--dry-run] <sources.yaml> <sources.lock.json>
import { readFileSync, writeFileSync } from "node:fs";
import { lockHash, parseLockText, parserHash, parseSourcesText } from "../src/sources.ts";
import type { LockEntry } from "../src/sources.ts";

export function buildLock(
  sourcesYamlText: string,
  existingLockText: string | null,
): { lockText: string } | { refusal: string; exitCode: 2 } {
  const refuse = (err: unknown): { refusal: string; exitCode: 2 } => ({
    refusal: err instanceof Error ? err.message : String(err),
    exitCode: 2,
  });
  try {
    const { entries, raws } = parseSourcesText(sourcesYamlText);
    const existing =
      existingLockText === null ? new Map<number, LockEntry>() : parseLockText(existingLockText);

    const computed = new Map<number, LockEntry>();
    for (const e of entries.values())
      if (e.status !== "recording")
        computed.set(e.id, {
          sha256: lockHash(raws.get(e.id)),
          parser_hash: parserHash(raws.get(e.id)),
        });

    const ids = [...existing.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const old = existing.get(id);
      const now = computed.get(id);
      if (old === undefined) continue;
      if (now === undefined)
        return {
          refusal: `config: lock: locked source ${id} is missing from sources.yaml or is not enabled or retired`,
          exitCode: 2,
        };
      if (old.sha256 !== now.sha256 || old.parser_hash !== now.parser_hash)
        return {
          refusal: `config: source ${id}: a frozen field changed (a new source id is needed)`,
          exitCode: 2,
        };
    }

    const out: Record<string, LockEntry> = {};
    for (const id of [...computed.keys()].sort((a, b) => a - b)) {
      const c = computed.get(id);
      if (c !== undefined) out[String(id)] = { sha256: c.sha256, parser_hash: c.parser_hash };
    }
    return { lockText: `${JSON.stringify({ version: 1, entries: out }, null, 2)}\n` };
  } catch (err) {
    return refuse(err);
  }
}

function main(argv: string[]): number {
  const dryRun = argv.includes("--dry-run");
  const args = argv.filter((a) => a !== "--dry-run");
  const [yamlPath, lockPath] = args;
  if (args.length !== 2 || yamlPath === undefined || lockPath === undefined) {
    process.stderr.write(
      "usage: node scripts/lock-sources.ts [--dry-run] <sources.yaml> <sources.lock.json>\n",
    );
    return 1;
  }
  let yamlText: string;
  try {
    yamlText = readFileSync(yamlPath, "utf8");
  } catch {
    process.stderr.write(`config: cannot read ${yamlPath}\n`);
    return 2;
  }
  let existing: string | null = null;
  try {
    existing = readFileSync(lockPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`config: cannot read ${lockPath}
`);
      return 2;
    }
  }
  const r = buildLock(yamlText, existing);
  if ("refusal" in r) {
    process.stderr.write(`${r.refusal}\n`);
    return r.exitCode;
  }
  if (dryRun) {
    const before = existing === null ? {} : (JSON.parse(existing) as { entries: object }).entries;
    const after = (JSON.parse(r.lockText) as { entries: Record<string, unknown> }).entries;
    const lines: string[] = [];
    for (const id of Object.keys(after)) lines.push(`${id in before ? "=" : "+"} source ${id}`);
    lines.push(
      existing === r.lockText
        ? "dry run: the lock is up to date"
        : "dry run: the lock would change",
    );
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }
  if (existing !== r.lockText) writeFileSync(lockPath, r.lockText);
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
