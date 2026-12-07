// docs/pricing.md A23.3, A23.4: the build stamp, in two steps. `record` (before tsc) hashes every source .ts;
// `stamp` (after tsc) writes <dist>/build-stamp.json with the RECORDED hash of the source behind every built
// .js under dist/oracle and dist/services, and refuses if a source changed during the build. The built
// create-market checks the stamp before anything else and refuses a build older than its sources. The stamp
// guards against accidents (a forgotten rebuild, an edit during a build), not against someone who can write
// the repo or dist. Node built-ins only.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

export const STAMP_NAME = "build-stamp.json";
export const STAMP_KIND = "pow.oracle-build/1";
export const RECORD_NAME = ".build-sources.json";

export interface BuildStamp {
  kind: "pow.oracle-build/1";
  sources: Record<string, string>;
}
export type StampCheck = { ok: true } | { ok: false; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;
const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const atRoot = (root: string, rel: string): string => join(root, ...rel.split("/"));

/** Every file under dir ending in `suffix` (symlinks not followed), "/"-separated, relative to base. */
function filesUnder(
  dir: string,
  base: string,
  suffix: string,
  skip: ReadonlySet<string> = new Set(),
): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!skip.has(e.name)) out.push(...filesUnder(p, base, suffix, skip));
    } else if (e.isFile() && e.name.endsWith(suffix))
      out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}

const NO_SOURCE_DIRS = new Set(["node_modules", "dist", "test"]);

/** Step 1 (before tsc): sha256 of every .ts under oracle/src, oracle/tools, services/*\/src, into the record. */
export function recordSources(repoRoot: string, distDir: string): Record<string, string> {
  const dirs = [join(repoRoot, "oracle", "src"), join(repoRoot, "oracle", "tools")];
  const servicesDir = join(repoRoot, "services");
  if (existsSync(servicesDir))
    for (const e of readdirSync(servicesDir, { withFileTypes: true }))
      if (e.isDirectory() && e.name !== "node_modules") dirs.push(join(servicesDir, e.name, "src"));
  const files = dirs.flatMap((d) => filesUnder(d, repoRoot, ".ts", NO_SOURCE_DIRS)).sort();
  const sources: Record<string, string> = {};
  for (const rel of files) sources[rel] = sha256(readFileSync(atRoot(repoRoot, rel)));
  mkdirSync(distDir, { recursive: true });
  const record = join(distDir, RECORD_NAME);
  const tmp = `${record}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(sources, null, 2)}\n`);
    renameSync(tmp, record);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return sources;
}

function readRecord(distDir: string): Record<string, string> {
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(join(distDir, RECORD_NAME), "utf8"));
  } catch {
    throw new Error(`no readable source record (${RECORD_NAME}); run the record step first`);
  }
  if (typeof j !== "object" || j === null || Array.isArray(j))
    throw new Error(`source record (${RECORD_NAME}) is malformed`);
  return j as Record<string, string>;
}

function stampFromRecord(repoRoot: string, distDir: string): BuildStamp {
  const record = readRecord(distDir);
  const js = [
    ...filesUnder(join(distDir, "oracle"), distDir, ".js"),
    ...filesUnder(join(distDir, "services"), distDir, ".js"),
  ].sort();
  const sources: Record<string, string> = {};
  for (const rel of js) {
    const ts = rel.replace(/\.js$/, ".ts");
    let bytes: Buffer | null = null;
    try {
      bytes = readFileSync(atRoot(repoRoot, ts));
    } catch {
      bytes = null;
    }
    if (bytes === null) throw new Error(`built file ${rel} has no source ${ts}`);
    const recorded = record[ts];
    if (typeof recorded !== "string" || !HEX64.test(recorded))
      throw new Error(`source ${ts} (built as ${rel}) was not recorded before the build`);
    if (sha256(bytes) !== recorded) throw new Error(`source ${ts} changed during the build`);
    sources[ts] = recorded;
  }
  return { kind: STAMP_KIND, sources };
}

/**
 * Step 2 (after tsc): the stamp from the record, written atomically. Always removes the record; on any
 * refusal throws and also removes an older stamp.
 */
export function writeBuildStamp(repoRoot: string, distDir: string): BuildStamp {
  const target = join(distDir, STAMP_NAME);
  const tmp = join(distDir, `.${STAMP_NAME}.${process.pid}.tmp`);
  try {
    const stamp = stampFromRecord(repoRoot, distDir);
    writeFileSync(tmp, `${JSON.stringify(stamp, null, 2)}\n`);
    renameSync(tmp, target);
    return stamp;
  } catch (e) {
    rmSync(tmp, { force: true });
    rmSync(target, { force: true });
    throw e;
  } finally {
    rmSync(join(distDir, RECORD_NAME), { force: true });
  }
}

/** `oracle/….ts` or `services/….ts`: plain relative, "/"-separated, no empty, "." or ".." segment. */
function isStampKey(k: string): boolean {
  if (!/^(oracle|services)\//.test(k) || !k.endsWith(".ts")) return false;
  return k.split("/").every((s) => s !== "" && s !== "." && s !== ".." && !/[\\\0:]/.test(s));
}

/**
 * Reads <distDir>/build-stamp.json and the listed sources under repoRoot. Reasons: "no build stamp",
 * "build stamp unreadable", "<path> is gone since the build" (not a regular file, by lstat, never opened
 * otherwise), "<path> changed since the build"; the first bad key in sorted order.
 */
export function checkBuildStamp(
  repoRoot: string,
  distDir: string,
  opts: { mustList?: readonly string[] } = {},
): StampCheck {
  const file = join(distDir, STAMP_NAME);
  if (!existsSync(file)) return { ok: false, reason: "no build stamp" };
  const unreadable: StampCheck = { ok: false, reason: "build stamp unreadable" };
  let sources: Record<string, string>;
  try {
    const j: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof j !== "object" || j === null || Array.isArray(j)) return unreadable;
    const o = j as Record<string, unknown>;
    if (o.kind !== STAMP_KIND) return unreadable;
    const s = o.sources;
    if (typeof s !== "object" || s === null || Array.isArray(s)) return unreadable;
    const entries = Object.entries(s);
    if (entries.length === 0) return unreadable;
    for (const [k, v] of entries)
      if (!isStampKey(k) || typeof v !== "string" || !HEX64.test(v)) return unreadable;
    sources = s as Record<string, string>;
  } catch {
    return unreadable;
  }
  for (const must of opts.mustList ?? []) if (!Object.hasOwn(sources, must)) return unreadable;
  for (const key of Object.keys(sources).sort()) {
    const gone: StampCheck = { ok: false, reason: `${key} is gone since the build` };
    const p = atRoot(repoRoot, key);
    let bytes: Buffer;
    try {
      if (!lstatSync(p).isFile()) return gone;
      bytes = readFileSync(p);
    } catch {
      return gone;
    }
    if (sha256(bytes) !== sources[key])
      return { ok: false, reason: `${key} changed since the build` };
  }
  return { ok: true };
}

if (import.meta.main) {
  try {
    const [step, rootArg, distArg] = process.argv.slice(2);
    if (step !== "record" && step !== "stamp")
      throw new Error("usage: build-stamp.ts record|stamp [<repoRoot> <distDir>]");
    let root = rootArg;
    if (root === undefined) {
      const { repoRoot } = await import("./shared.ts");
      root = repoRoot();
    }
    const dist = distArg ?? join(root, "oracle", "dist");
    if (step === "record") {
      const n = Object.keys(recordSources(root, dist)).length;
      process.stdout.write(`build record: ${n} sources\n`);
    } else {
      const n = Object.keys(writeBuildStamp(root, dist).sources).length;
      process.stdout.write(`build stamp: ${n} sources\n`);
    }
  } catch (e) {
    process.stderr.write(`build-stamp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
