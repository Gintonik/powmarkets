// Fixtures and a strict reader for the `recent` view of the inbox (docs/oracle.md §14.6, `recent [N]`):
// oracle/src/inbox/recent.ts and `scripts/devnet-inbox-system.sh recent`.
//
// Submissions are written through the real store (src/inbox/store.ts), with results from the real
// parser where the text is a valid report, and hand-built ParseResults where the test needs hostile
// strings the parser would never let through (the store stores whatever result it is given).
//
// parseRecent() reads the output strictly by the §14.6 grammar:
//   #<id> <received UTC> <source> <status> sender=<JSON-quoted>
//     line <n>, <key or -> : <JSON-quoted message>                      (rejected: every stored error)
//     <type> storm_id=<q> resort=<q> rank=<n or -> line=<n>              (accepted: every block)
//     heartbeat <UTC>                                                    (accepted: every heartbeat)
// Two readings the spec leaves open are accepted: a UTC time with or without milliseconds
// (`2026-12-01T08:00:00Z` / `2026-12-01T08:00:00.000Z`, one style throughout), and the error key bare
// (only when it is a plain identifier) or JSON-quoted. Blocks come before heartbeats.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parsePowscout, type ParseError, type ParseResult } from "../../src/inbox/powscout.ts";
import { openInboxStore, type InboxStore, type SubmissionSource } from "../../src/inbox/store.ts";
import {
  HOUR,
  NOW,
  ctx,
  edit,
  fullReport,
  heartbeat,
  pickFields,
  readingFields,
  report,
} from "./powscout.ts";

export const SECOND = 1000;

/** Characters §14.6 requires escaped: control, format, line and paragraph separators. */
export const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Values that must never be printed (§14.6: body, token, form secret, nonce, credentials). */
export interface Markers {
  body: string;
  token: string;
  secret: string;
  nonce: string;
}

/** The markers as [name, value] pairs. */
export function markerEntries(m: Markers): [string, string][] {
  return [
    ["body", m.body],
    ["token", m.token],
    ["secret", m.secret],
    ["nonce", m.nonce],
  ];
}

export function newMarkers(): Markers {
  const r = () => randomBytes(9).toString("hex");
  return {
    body: `BODYMARK${r()}`,
    token: `TOKENMARK${r()}`,
    secret: `SECRETMARK${r()}`,
    nonce: `NONCEMARK${r()}`,
  };
}

export interface Sub {
  sender: string;
  source: SubmissionSource;
  at: number;
  body: string;
  result: ParseResult;
  form?: string | null;
  note?: string | null;
}

/** A submission parsed by the real parser at its receipt time. */
export function parsed(
  body: string,
  at: number,
  sender = "powscout",
  source: SubmissionSource = "json",
): Sub {
  return {
    sender,
    source,
    at,
    body,
    result: parsePowscout(body, ctx({ now: at, relayed: source === "relayed" })),
  };
}

export function record(store: InboxStore, s: Sub): number {
  return store.recordSubmission({
    sender: s.sender,
    source: s.source,
    form: s.form !== undefined ? s.form : s.source === "relayed" ? null : "report",
    note: s.note ?? null,
    received_at: s.at,
    body: s.body,
    result: s.result,
  }).id;
}

/**
 * The standard set (oldest first, whole seconds, received_at increasing with id):
 * accepted with 3 blocks + 1 heartbeat (form), rejected by the parser (json), accepted heartbeat only
 * (relayed), rejected with a key-less error (hand-built), accepted PICK rank 2 (hand-built).
 * Every body carries the markers; a nonce marker is consumed.
 */
export function standardSubs(m: Markers, t0 = NOW): Sub[] {
  const chat = `${m.body} chat line\ntoken: ${m.token}\nhttps://pow.markets/in/${m.secret}/report\n`;
  const a = parsed(`${chat}${fullReport()}\n${heartbeat(t0 - HOUR)}`, t0, "snowbot", "form");
  assert.deepEqual(a.result.errors, [], "fixture: the full report must be accepted");
  assert.equal(a.result.heartbeats.length, 1, "fixture: one heartbeat");
  const b = parsed(
    `${chat}${report(edit(pickFields(), { rank: "7" }), readingFields())}`,
    t0 + 60 * SECOND,
  );
  assert.ok(b.result.errors.length > 0, "fixture: rank 7 must be rejected");
  const c = parsed(heartbeat(t0 + 60 * SECOND), t0 + 120 * SECOND, "relay", "relayed");
  assert.deepEqual(c.result.errors, [], "fixture: a heartbeat alone must be accepted");
  const d: Sub = {
    sender: "powscout",
    source: "json",
    at: t0 + 180 * SECOND,
    body: `${chat}nothing here`,
    result: {
      reports: [],
      heartbeats: [],
      errors: [
        { line: 0, key: null, message: "no report or heartbeat found" },
        { line: 2, key: "storm_id", message: "unknown region code" },
      ],
    },
  };
  const e: Sub = {
    sender: "powscout",
    source: "json",
    at: t0 + 240 * SECOND,
    body: `${chat}${fullReport()}`,
    result: {
      reports: [
        {
          line: 4,
          blocks: [
            {
              type: "PICK",
              line: 5,
              fields: {
                type: "PICK",
                storm_id: "ALPS-2026-12-01",
                rank: "2",
                resort: "Val d'Isère",
                run_time_utc: "2026-12-01T04:00Z",
              },
            },
          ],
        },
      ],
      heartbeats: [],
      errors: [],
    },
  };
  return [a, b, c, d, e];
}

/** `n` small accepted heartbeat-only submissions after `t0` (for the limit tests). */
export function fillerSubs(n: number, t0: number): Sub[] {
  const out: Sub[] = [];
  for (let i = 0; i < n; i++) {
    const at = t0 + (i + 1) * SECOND;
    out.push({
      sender: `scout${String(i)}`,
      source: "json",
      at,
      body: `filler ${String(i)}`,
      result: { reports: [], heartbeats: [{ line: 1, at: at - (at % 60_000) }], errors: [] },
    });
  }
  return out;
}

/** Hostile text: ANSI escapes, RLO (U+202E), newlines, CR, separators, zero-width, BOM, NEL, DEL. */
export const HOSTILE =
  'ev\u001b[31mil\u001b[0m \u202egnp.exe\n#99 2026-12-01T08:00:00Z json accepted sender="x"\r\u2028\u2029\u200b\ufeff\u0085\u007f\t"q"\\';

export function hostileSubs(t0: number): Sub[] {
  const rejected: Sub = {
    sender: `rej${HOSTILE}`,
    source: "form",
    at: t0,
    body: "x",
    result: {
      reports: [],
      heartbeats: [],
      errors: [
        { line: 3, key: `k${HOSTILE}`, message: `msg${HOSTILE}` },
        { line: 0, key: null, message: `\n  line 1, - : "forged"\n#1 forged` },
      ],
    },
  };
  const accepted: Sub = {
    sender: `acc${HOSTILE}`,
    source: "json",
    at: t0 + SECOND,
    body: "y",
    result: {
      reports: [
        {
          line: 1,
          blocks: [
            {
              type: "MARKET_READING",
              line: 2,
              fields: {
                type: "MARKET_READING",
                storm_id: `S${HOSTILE}`,
                resort: `R${HOSTILE}`,
                run_time_utc: "2026-12-01T04:00Z",
              },
            },
          ],
        },
      ],
      heartbeats: [],
      errors: [],
    },
  };
  return [rejected, accepted];
}

/** Records the subs and, when given, consumes the nonce marker and writes an alert holding markers. */
export function seed(store: InboxStore, subs: Sub[], m?: Markers): void {
  for (const s of subs) record(store, s);
  if (m) {
    assert.ok(store.consumeNonce(m.nonce, NOW, NOW));
    store.bumpCounter("ip_hour", m.secret, 1);
  }
}

/** A closed fixture DB at `path` holding `subs`. */
export function makeDb(path: string, subs: Sub[], m?: Markers): void {
  const store = openInboxStore(path);
  seed(store, subs, m);
  store.close();
}

/** Moves everything in the WAL into the main file and truncates the WAL (the store stays open). */
export function checkpoint(path: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

// ---------------------------------------------------------------- the expected view

export interface RecentBlock {
  type: string;
  storm_id: string;
  resort: string;
  rank: number | null;
  line: number;
}
export interface RecentRecord {
  id: number;
  received: number;
  source: string;
  status: string;
  sender: string;
  errors: ParseError[];
  blocks: RecentBlock[];
  heartbeats: number[];
}

/** What §14.6 says `recent` shows for the `limit` newest submissions of a store. */
export function expected(store: InboxStore, limit: number): RecentRecord[] {
  const subs = store.listSubmissions().slice(-limit).reverse();
  const hbs = store.listHeartbeats();
  return subs.map((s) => ({
    id: s.id,
    received: s.received_at,
    source: s.source,
    status: s.status,
    sender: s.sender,
    errors: s.status === "rejected" ? s.errors.map((e) => ({ ...e })) : [],
    blocks:
      s.status === "accepted"
        ? store.listBlocks({ submission_id: s.id }).map((b) => ({
            type: b.type,
            storm_id: b.storm_id,
            resort: b.resort,
            rank: b.rank,
            line: b.line,
          }))
        : [],
    heartbeats:
      s.status === "accepted" ? hbs.filter((h) => h.submission_id === s.id).map((h) => h.at) : [],
  }));
}

/** expected() from a DB file (opened through the real store, then closed). */
export function expectedFromFile(path: string, limit: number): RecentRecord[] {
  const store = openInboxStore(path);
  try {
    return expected(store, limit);
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------- the strict reader

const TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z`;

/** Reads one JSON string token at s[i]; returns its value and the index after it. */
function jsonAt(s: string, i: number, where: string): [string, number] {
  if (s[i] !== '"')
    throw new Error(`${where}: expected a JSON-quoted string at column ${String(i)}`);
  let j = i + 1;
  while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
  if (j >= s.length) throw new Error(`${where}: unterminated JSON string`);
  const raw = s.slice(i, j + 1);
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new Error(`${where}: not a valid JSON string: ${raw}`);
  }
  return [v as string, j + 1];
}

function expectRest(s: string, i: number, lit: string, where: string): number {
  if (s.slice(i, i + lit.length) !== lit)
    throw new Error(`${where}: expected ${JSON.stringify(lit)} at column ${String(i)}`);
  return i + lit.length;
}

export interface ParsedRecent {
  records: RecentRecord[];
  /** "ms" when times carry milliseconds, "s" otherwise; null without any time. */
  timeStyle: "ms" | "s" | null;
}

/** Parses `recent` output strictly; throws on any line outside the §14.6 grammar. */
export function parseRecent(text: string): ParsedRecent {
  if (text === "") return { records: [], timeStyle: null };
  if (!text.endsWith("\n")) throw new Error("output does not end with a newline");
  const lines = text.slice(0, -1).split("\n");
  const records: RecentRecord[] = [];
  const styles = new Set<"ms" | "s">();
  const time = (t: string) => {
    styles.add(t.includes(".") ? "ms" : "s");
    return Date.parse(t);
  };
  const head = new RegExp(`^#(\\d+) (${TIME}) (form|json|relayed) (accepted|rejected) sender=`);
  const errHead = /^ {2}line (\d+), /;
  const blockHead = /^ {2}(PICK|MARKET_READING|AFTER_STORM) storm_id=/;
  const hb = new RegExp(`^ {2}heartbeat (${TIME})$`);
  lines.forEach((l, n) => {
    const where = `output line ${String(n + 1)} ${JSON.stringify(l)}`;
    let m: RegExpExecArray | null;
    const cur = records[records.length - 1];
    if ((m = head.exec(l))) {
      const [sender, end] = jsonAt(l, m[0].length, where);
      if (end !== l.length) throw new Error(`${where}: text after the sender`);
      records.push({
        id: Number(m[1]),
        received: time(m[2]!),
        source: m[3]!,
        status: m[4]!,
        sender,
        errors: [],
        blocks: [],
        heartbeats: [],
      });
    } else if ((m = errHead.exec(l))) {
      if (!cur || cur.status !== "rejected")
        throw new Error(`${where}: error line outside a rejected submission`);
      let i = m[0].length;
      let key: string | null;
      if (l.startsWith("- : ", i)) {
        key = null;
        i += 1;
      } else if (l[i] === '"') {
        [key, i] = jsonAt(l, i, where);
      } else {
        const k = /^[A-Za-z0-9_]+/.exec(l.slice(i));
        if (!k)
          throw new Error(`${where}: the key is neither -, a plain identifier nor JSON-quoted`);
        key = k[0];
        i += k[0].length;
      }
      i = expectRest(l, i, " : ", where);
      const [message, end] = jsonAt(l, i, where);
      if (end !== l.length) throw new Error(`${where}: text after the message`);
      cur.errors.push({ line: Number(m[1]), key, message });
    } else if ((m = blockHead.exec(l))) {
      if (!cur || cur.status !== "accepted")
        throw new Error(`${where}: block line outside an accepted submission`);
      if (cur.heartbeats.length > 0) throw new Error(`${where}: a block after a heartbeat`);
      const [storm, i1] = jsonAt(l, m[0].length, where);
      const [resort, i2] = jsonAt(l, expectRest(l, i1, " resort=", where), where);
      const tail = /^ rank=(\d+|-) line=(\d+)$/.exec(l.slice(i2));
      if (!tail) throw new Error(`${where}: expected " rank=<n or -> line=<n>" at the end`);
      cur.blocks.push({
        type: m[1]!,
        storm_id: storm,
        resort,
        rank: tail[1] === "-" ? null : Number(tail[1]),
        line: Number(tail[2]),
      });
    } else if ((m = hb.exec(l))) {
      if (!cur || cur.status !== "accepted")
        throw new Error(`${where}: heartbeat outside an accepted submission`);
      cur.heartbeats.push(time(m[1]!));
    } else {
      throw new Error(`${where}: not a line of the §14.6 format`);
    }
  });
  if (styles.size > 1) throw new Error("UTC times mix the with- and without-milliseconds styles");
  return { records, timeStyle: styles.size === 0 ? null : [...styles][0]! };
}

/** The output holds exactly `want`, in the §14.6 format, and nothing unescaped. */
export function assertRecent(text: string, want: RecentRecord[], label = "recent"): void {
  const show = `\n--- output\n${text}`;
  const bad = text.replaceAll("\n", "").match(new RegExp(UNSAFE.source, "gu")) ?? [];
  assert.deepEqual(
    bad.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`),
    [],
    `${label}: unescaped control/format/separator characters${show}`,
  );
  let got: ParsedRecent;
  try {
    got = parseRecent(text);
  } catch (e) {
    assert.fail(`${label}: ${(e as Error).message}${show}`);
  }
  assert.deepEqual(got.records, want, `${label}: wrong submissions or details${show}`);
}

/** The `recent` lines inside a larger stdout (the script may print other lines around them). */
export function recentBlock(stdout: string): string {
  const lines = stdout.split("\n");
  const start = lines.findIndex((l) => /^#\d+ /.test(l));
  if (start < 0) return "";
  let end = start;
  while (end < lines.length && (/^#\d+ /.test(lines[end]!) || lines[end]!.startsWith("  "))) end++;
  return `${lines.slice(start, end).join("\n")}\n`;
}

// ---------------------------------------------------------------- audit: values the store's own code never writes

/** OSC "set window title" (ESC ] … BEL), CSI clear screen, and the C1 single-byte CSI (U+009B). */
export const OSC = "\u001b]0;pwned\u0007";
export const CSI = "\u001b[2J";
export const C1CSI = "\u009b31m";

/**
 * A DB as a tampered or inconsistent file could hold it (audit, review of `recent`): ESC/OSC/C1 in
 * submissions.source and .status (CHECK constraints bypassed), in blocks.type, non-numeric
 * blocks.line and blocks.rank, and string / ESC-laden `line` values inside the stored errors JSON.
 * ids stay integers (INTEGER PRIMARY KEY cannot hold text). All ASCII apart from the hostile bytes.
 * `checked: false` leaves source and status alone: those break their CHECK constraints, which
 * PRAGMA quick_check reports, so a quick_check'ing caller refuses the file before recent.ts runs.
 */
export function makeTaintedDb(path: string, opts: { checked?: boolean } = {}): void {
  const at = NOW;
  const accepted: Sub = {
    sender: "powscout",
    source: "json",
    at,
    body: "a",
    result: {
      reports: [
        {
          line: 1,
          blocks: [
            {
              type: "PICK",
              line: 2,
              fields: {
                type: "PICK",
                storm_id: "ALPS-2026-12-01",
                rank: "1",
                resort: "Cervinia",
                run_time_utc: "2026-12-01T04:00Z",
              },
            },
          ],
        },
      ],
      heartbeats: [{ line: 3, at: at - (at % 60_000) }],
      errors: [],
    },
  };
  const rejected: Sub = {
    sender: "powscout",
    source: "form",
    at: at + SECOND,
    body: "b",
    result: { reports: [], heartbeats: [], errors: [{ line: 1, key: "rank", message: "m" }] },
  };
  const third: Sub = { ...rejected, at: at + 2 * SECOND, body: "c" };
  makeDb(path, [accepted, rejected, third]);
  const db = new DatabaseSync(path);
  try {
    if (opts.checked !== false) {
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("UPDATE submissions SET source = ? WHERE id = 1").run(`json${OSC}`);
      db.prepare("UPDATE submissions SET status = ? WHERE id = 3").run(`rejected${CSI}`);
    }
    db.prepare("UPDATE submissions SET errors = ? WHERE id = 2").run(
      JSON.stringify([
        { line: `3${CSI}`, key: "rank", message: "m" },
        { line: "7x", key: null, message: "n" },
        { line: OSC, key: "k", message: "o" },
      ]),
    );
    db.prepare("UPDATE blocks SET type = ?, line = ?, rank = ? WHERE submission_id = 1").run(
      `PICK${OSC}`,
      `5${CSI}`,
      `2${C1CSI}`,
    );
    const r = db
      .prepare("SELECT typeof(line) AS l, typeof(rank) AS k FROM blocks WHERE submission_id = 1")
      .get() as { l: string; k: string };
    assert.deepEqual(
      { ...r },
      { l: "text", k: "text" },
      "fixture: line and rank must be stored as text",
    );
  } finally {
    db.close();
  }
}

/**
 * Terminal safety of a `recent` output: no character below U+0020 other than LF, none in
 * U+007F–U+009F (checked as characters: the UTF-8 bytes 0x80–0x9F of ordinary letters are fine), and
 * no `line`/`rank` value printed raw unless it is digits (or `-`), or JSON-quoted.
 */
export function assertTerminalSafe(text: string, label: string): void {
  const show = `\n--- ${label}\n${JSON.stringify(text)}`;
  for (const c of text) {
    const n = c.codePointAt(0)!;
    assert.ok(
      !((n < 0x20 && n !== 0x0a) || (n >= 0x7f && n <= 0x9f)),
      `${label}: raw U+${n.toString(16).padStart(4, "0")}${show}`,
    );
  }
  for (const l of text.split("\n")) {
    assert.doesNotMatch(
      l,
      /\b(?:rank|line)=(?!(?:\d+|-)(?: |$)|")/,
      `${label}: a non-numeric rank=/line= printed raw: ${JSON.stringify(l)}${show}`,
    );
    assert.doesNotMatch(
      l,
      /^ {2}line (?!\d+, |")/,
      `${label}: a non-numeric error line printed raw: ${JSON.stringify(l)}${show}`,
    );
    assert.doesNotMatch(
      l,
      /^#(?!\d+ )/,
      `${label}: a non-numeric id printed raw: ${JSON.stringify(l)}${show}`,
    );
  }
}
