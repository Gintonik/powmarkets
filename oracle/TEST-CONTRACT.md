# Oracle test contract, milestone 1: the PowScout inbox

This is the API that `oracle/test/unit/inbox/*.test.ts` import. Source of truth: docs/oracle.md §13,
§14.4, §14.5, §16 and Appendix A (amended after review 1; items R1–R15 are tested in
`review1.test.ts`). Same conventions as `services/TEST-CONTRACT.md`: ESM TypeScript run by
Node 24 type stripping (erasable syntax only, `.ts` import extensions), wall clocks injected as
`now: () => number` returning **milliseconds**, a start-up refusal throws `RefusalError` (exit 2).

Run: `cd oracle && npm test` (also `npm run typecheck`, `npm run lint`, `npm run fmt:check`).

Everything under `oracle/src/inbox/` may import only its own modules, `yaml`, and these built-ins:
`node:http` (server side only: no `request`/`get`/`Agent`), `node:crypto`, `node:fs`,
`node:fs/promises`, `node:path`, `node:url`, `node:os`, `node:process`, `node:util`, `node:sqlite`,
`node:buffer`, `node:stream`, `node:stream/promises`, `node:events`, `node:timers`,
`node:timers/promises`, `node:string_decoder`, `node:assert`. No `fetch`, no dynamic `import()`, no
`require`, no child processes, nothing from chain, key or signer code (checked by `static.test.ts`).

## `oracle/src/inbox/refusal.ts`

```ts
export type RefusalCode = "env" | "secret" | "regions" | "db";
export class RefusalError extends Error {
  readonly code: RefusalCode;
  readonly exitCode: 2;
  constructor(code: RefusalCode, message: string);
}
```

Messages never contain the content of a secret file (path secret, token hashes, nonce key).

## `oracle/src/inbox/log.ts`

```ts
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}
export function createLogger(opts?: { level?: LogLevel; write?: (line: string) => void }): Logger;
```

As `services/common/src/log.ts`: one JSON object per line `{"level","msg",...fields}`. No log line
ever contains the path secret (so never log a raw request URL), a token, a token hash, the nonce key
or a nonce.

## `oracle/src/inbox/regions.ts`

```ts
export interface Region {
  name: string; // what PowScout writes in `region:` (exact match)
  code: string; // storm id prefix
  season?: { from: string; to: string }; // v0.9 (D31); absent = in season all year
}
export function loadRegions(path: string): Region[]; // RefusalError("regions")
```

YAML `regions:` → list of `{ name, code }`, order kept. Refused: missing/unreadable file, malformed
YAML, no `regions` list, empty list, an entry without a string `name` or `code`, an empty name,
a code not matching `^[A-Z][A-Z0-9]{1,15}$`, a duplicate name, a duplicate code.
`config/regions.yaml` holds the 10 regions of SPEC §6.5 (Alps ALPS, Balkans BALKANS, Caucasus
CAUCASUS, Scandinavia SCANDI, Rockies ROCKIES, Alaska ALASKA, Pacific NW PNW, Japan JAPAN, Andes
ANDES, New Zealand NZ) in that order.

(v0.9, D31, tested in `regions.test.ts` "season" suites) An optional `season: { from, to }` per
region: both keys required, no other key, each a string `MM-DD` that is a real date in a non-leap
year (`02-29`, `13-01`, `04-31`, `11-1`, `1101`, numbers, padded strings refused); `from == to`
and `from > to` (wrap) are allowed. A region without `season` has no `season` property (or
`undefined`). The shipped file gives Alps, Balkans, Caucasus, Scandinavia, Rockies, Alaska, Pacific
NW, Japan `11-01`–`04-30` and Andes, New Zealand `05-01`–`10-31`.
(Review) Any other key on a region item (`seasons`, `Season`, …) is refused; the message names it.

## `oracle/src/inbox/powscout.ts` (pure, no I/O)

```ts
export const MAX_INPUT_BYTES: 32768;
export const MAX_LINE_CHARS: 1100;
export const MAX_BLOCKS: 12;
export const MAX_REPORTS: 4;
export const POWSCOUT_KEYS: readonly string[]; // every A.4 key, in A.4 table order
export type BlockType = "PICK" | "MARKET_READING" | "AFTER_STORM";
export interface ParseContext {
  now: number; // receipt time, ms
  relayed?: boolean; // true → run_time_utc may be 48 h old instead of 6 h
  regions: readonly Region[];
}
export interface ParseError {
  line: number; // 1-based, counted over the whole input after CRLF → LF; 0 = the input as a whole
  key: string | null; // an A.4 key (one of POWSCOUT_KEYS) or null; never an unknown key name (R9)
  message: string; // never quotes the offending value or any other input text
}
export interface ParsedBlock {
  type: BlockType;
  line: number; // the block's `type:` line
  fields: Readonly<Record<string, string>>; // every key of the block → its trimmed raw value ("unknown" kept)
}
export interface ParsedReport {
  line: number; // the header line
  blocks: ParsedBlock[];
}
export interface Heartbeat {
  line: number;
  at: number; // ms, the <utc> of the heartbeat line
}
export interface ParseResult {
  reports: ParsedReport[];
  heartbeats: Heartbeat[];
  errors: ParseError[]; // sorted by line; non-empty → reports and heartbeats are both []
}
export function parsePowscout(text: string, ctx: ParseContext): ParseResult;
```

Exactly Appendix A, plus these resolutions of points the spec leaves open:

- Size is counted in UTF-8 bytes of the input as given; the size error and "no report and no
  heartbeat found" (empty input, chat only) are `{ line: 0, key: null }`.
- Control characters are every C0 (except LF and TAB), DEL and C1 (U+0080–U+009F), anywhere in the
  input (also in chat noise), after CRLF → LF; a lone CR is an error. TAB is allowed outside reports
  and refused inside a value (error on that line and key).
- A line whose trimmed text is `POWSCOUT REPORT v2` opens a report; one whose trimmed text is
  `POWSCOUT REPORT v1` is an error whose message contains `v1 not accepted, send v2`. A report with
  no `END`, a header inside an open report, and a report with no block are errors on the header line.
  Lines that contain only spaces count as blank.
- A block's first line must be `type: …`; anything else is an error on that line.
- Missing required key: error on the block's `type:` line with that key. Value errors: on the value's
  line with its key. Cross-key errors (window instants, chance order, storm id vs region or window
  date) carry one of the keys involved.
- `models_cm` must name each of the four models exactly once (all four present, `unknown` allowed per
  model); a PICK needs at least two numeric values.
- `chance_*`: the non-`unknown` values present must be non-increasing from 20 to 80 cm.
- `storm_window_local` and `storm_window_utc` must be the same instants, and each local offset must be
  the zone's real offset (`resort_timezone`) at that instant.
- `settlement_value_now`: the `<local>` and `<utc>` stamps must be the same instant.
- `storm_id` date: `|date − UTC calendar date of the storm_window_utc start| ≤ 3 days` when the block
  has `storm_window_utc`. This also covers the A.7 "storm_id collision" rule (a reused id with a far
  window or another region code fails the per-block check), so there is no cross-submission check.
- `country` must be an assigned ISO 3166-1 alpha-2 code (e.g. `ZZ` is refused).
- `run_time_utc`: `run ≤ now` and `now − run ≤ 6 h` (relayed `48 h`), both inclusive.
- Heartbeat: a line outside reports exactly `POWSCOUT <utc> — no picks` or `POWSCOUT <utc> - no picks`;
  `<utc>` obeys the `run_time_utc` freshness rule (not future, ≤ 6 h, relayed ≤ 48 h), else an error on
  that line (R8).
- Near-miss lines (R3, narrowed in v0.9 by D32): a line outside a report whose trimmed text
  matches `^POWSCOUT\s+(REPORT\b|\d{4}-)` (case-insensitive) and is neither the exact v2 header,
  the v1 header (its own error) nor a valid heartbeat is an error on that line, key null
  (`POWSCOUT REPORT V2`, `… v3`, `… v2 (draft)`, `POWSCOUT <utc>-no picks`,
  `POWSCOUT 2026-11-30 no picks`). Every other line is chat, including `PowScout summary: …`,
  `POWSCOUTING`, `PowScout here` and a bare `POWSCOUT`.
- At most `MAX_REPORTS` (4) reports per input (R3). A repeated `(storm_id, rank)` among the PICK
  blocks of one input (same or different report) is an error, key `storm_id` or `rank`.
- Unknown keys: the error has `key: null`, and no message contains the unknown key's name (R9).
- `resort_timezone` must be an Area/City zone: `Etc/*`, `UTC`, `GMT` and other non-Area/City names
  are refused; a zone whose offset cannot be computed is an error, never a pass (R8).
- When the block has `resort_timezone`, the `<local>` offset of `settlement_value_now` must be the
  zone's real offset at that instant (R8).
- Values containing a Unicode format character (Cf: bidi controls, zero-width characters, BOM, soft
  hyphen), U+2028, U+2029 (Zl, Zp) or NBSP (U+00A0) are errors on that line and key; such characters
  are never trimmed away (R8). Resolution kept in v0.9: NBSP stays refused in every value,
  including the free-text keys below.

v0.9 parser changes (D31, D32; tested in `batch2.test.ts`, plus updated cases in
`powscout.test.ts`, `review1.test.ts`, `notify.test.ts`):

- `POWSCOUT_KEYS` follows the v0.9 A.4 table order: `forecast_top_cm`, `forecast_bottom_cm`,
  `fair_line_cm` move after `confidence`, followed by the new optional key `settlement_stamp`
  (`full` | `date-only`, default `full`), then `settlement_source_url` … as before.
- Free-text display keys `base_depth_cm`, `lifts_open`, `open_status`, `freezing_level_m`, `wind`,
  `settlement_updates`, `resort_station` (≤ 300 characters), `other_sources` (≤ 1000) and
  `notes` (≤ 1000): any text without Unicode Cc (TAB included), Cf, Zl, Zp (or NBSP, above); no
  other syntax check.
- `confidence`: the separator is `-`, `—` (U+2014) or `–` (U+2013); nothing else.
- `forecast_top_cm`, `forecast_bottom_cm`, `fair_line_cm`: `snow` or a bare `^\d{1,4}(\.\d)?$`
  (cm). `after_storm_total_cm` stays `snow` only. `fields` keep the raw value (`"25"`).
- `settlement_value_now` stays strict. With `settlement_stamp: date-only` its `<local>` time must be
  `T00:00` and `<utc>` the same instant; the error key is `settlement_value_now` or
  `settlement_stamp`.
- Seasons: a `PICK` whose `storm_window_utc` start UTC date (`MM-DD`) is outside its region's
  `season` (inclusive; wrapping when `from > to`) is an error with the exact message
  `region <name> is off-season (<from>–<to>)` (U+2013), key `region` or `storm_window_utc`, on
  that key's line or the block's `type:` line. Regions come from `ctx.regions`; one without
  `season` is always in season. `MARKET_READING` and `AFTER_STORM` are never season-checked.

## `oracle/src/inbox/store.ts` (`node:sqlite`)

```ts
export type SubmissionSource = "form" | "json" | "relayed";
export interface NewSubmission {
  sender: string;
  source: SubmissionSource;
  form: string | null; // HTTP page: "report" | "pick" | "crosscheck"; null for relayed
  note: string | null; // relayed: the relaying session
  received_at: number; // ms
  body: string; // verbatim, as received (CRLF kept)
  result: ParseResult;
}
export interface StoredSubmission {
  id: number;
  sender: string;
  source: SubmissionSource;
  form: string | null;
  note: string | null;
  received_at: number;
  body: string;
  sha256: string; // lowercase hex of the UTF-8 body
  status: "accepted" | "rejected";
  errors: ParseError[];
}
export interface StoredBlock {
  id: number;
  submission_id: number;
  report_index: number; // 0-based within the submission
  block_index: number; // 0-based within its report
  line: number;
  type: BlockType;
  storm_id: string;
  rank: number | null; // PICK only
  resort: string;
  run_time_utc: string;
  received_at: number;
  fields: Record<string, string>;
}
export interface StoredHeartbeat {
  id: number;
  submission_id: number;
  at: number;
  received_at: number;
}
export type DeliverResult = "sent" | "already_sent" | "failed";
export interface InboxStore {
  recordSubmission(s: NewSubmission): {
    id: number;
    status: "accepted" | "rejected";
    blocks: number;
  };
  getSubmission(id: number): StoredSubmission | undefined;
  listSubmissions(): StoredSubmission[]; // id order
  listBlocks(filter?: { submission_id?: number; storm_id?: string }): StoredBlock[]; // id order
  listHeartbeats(): StoredHeartbeat[]; // id order
  currentPick(storm_id: string, rank: number): StoredBlock | undefined;
  lastSeen(): number | undefined; // received_at of the latest accepted submission
  linkMarket(storm_id: string, resort: string, market_id: bigint, now: number): void;
  marketFor(storm_id: string, resort: string): bigint | undefined;
  linkedBlocks(market_id: bigint): StoredBlock[]; // MARKET_READING + AFTER_STORM, id order
  deliverAlert(alert: InboxAlert, notifier: Notifier, now: number): Promise<DeliverResult>;
  markStarted(now: number): void; // records the first service start; later calls keep the first (R5)
  firstStartedAt(): number | undefined;
  close(): void;
}
export function openInboxStore(path: string): InboxStore; // creates the schema
```

- Tables as §14.4 (`submissions`, `blocks`, `heartbeats`, `market_links`, `alerts`) plus the nonce
  table and `counters(kind TEXT, key TEXT, win INTEGER, count INTEGER, PRIMARY KEY(kind, key, win))`
  for rate limits (kind `ip_hour` with `win = floor(now / 3_600_000)`, kind `sender_day`). WAL mode, `busy_timeout` 5 s. A rejected submission stores
  only its row (body, sha256, errors): no blocks, no heartbeats.
- `currentPick`: among accepted PICK blocks for `(storm_id, rank)`, the greatest `run_time_utc`;
  ties go to the later received (higher id). A late relay of an older run does not supersede.
- `linkMarket`: `market_id` must be in `0..2^64−1` (else throws); linking the same triple again is a
  no-op; another `market_id` for a linked `(storm_id, resort)` throws and keeps the first. Store the id
  as a decimal string (u64 does not fit SQLite's INTEGER).
- `deliverAlert`: dedup on `(alert.subject, alert.kind)` in `alerts` with the services.md §2.4
  columns; `notify` is called only when the pair has not been sent; a throwing `notify` → `"failed"`,
  not recorded as sent (the row stays `pending` with its payload), so a later retry sends it.

## `oracle/src/inbox/notify.ts`

```ts
export type InboxAlertKind = "pick_new" | "pick_cap_reached" | "inbox_rejected" | "powscout_silent";
export interface InboxAlert {
  kind: InboxAlertKind;
  subject: string; // dedup key together with kind
  text: string; // untrusted strings appear only JSON-quoted (JSON.stringify(value))
  submission_id?: number;
  // pick_new
  storm_id?: string;
  rank?: number;
  resort?: string;
  storm_window_utc?: string;
  settlement_source_url?: string;
  fair_line_cm?: string; // raw value, absent if the block has none
  // inbox_rejected: never the token, never any part of the body
  error_count?: number;
  errors?: ParseError[]; // the first 3, as returned by the parser
  // powscout_silent
  last_seen?: number; // ms
}
export interface Notifier {
  notify(alert: InboxAlert): Promise<void>; // throw = not sent
}
export class LogNotifier implements Notifier {
  constructor(logger: Logger); // one warn line, msg "ALERT", alert fields at top level
}
```

## `oracle/src/inbox/intake.ts` (one path for the form, JSON and the CLI)

```ts
export interface IntakeDeps {
  store: InboxStore;
  regions: readonly Region[];
  notifier: Notifier;
  now: () => number;
  logger?: Logger;
}
export interface SubmitResult {
  id: number;
  status: "accepted" | "rejected";
  blocks: number; // total blocks over all reports (0 if rejected)
  errors: ParseError[];
}
export function submit(
  deps: IntakeDeps,
  input: {
    sender: string;
    source: SubmissionSource;
    form: string | null;
    note?: string | null;
    body: string;
  },
): Promise<SubmitResult>;
export function checkSilence(deps: IntakeDeps): Promise<boolean>; // true = powscout_silent sent now
export function retryPending(deps: IntakeDeps): Promise<number>; // pending alerts sent now (R6)
```

- Parses with `ctx = { now: deps.now(), relayed: source === "relayed", regions }`, stores, then notifies.
- JSON dedupe (R13): for `source: "json"`, if a submission with the same sender and sha256 was
  received on the same UTC day, nothing is stored or notified and the earlier submission's result
  (same `id`) is returned.
- `pick_new`: one per accepted PICK block that is the current pick for its `(storm_id, rank)` after
  this submission (a late PICK with an older run time never notifies, R4), unless the current pick
  before this submission had the same `resort` and `storm_window_utc` (an identical resend is not
  notified either). At most 50 `pick_new` per UTC day; the first PICK over the cap sends one
  `pick_cap_reached` alert for that day (subject e.g. `pick_cap_reached:<YYYY-MM-DD>`), further ones
  nothing (R12). Delivered through `store.deliverAlert`.
- `inbox_rejected`: one per rejected submission, at most 10 per UTC day (by `now`); the cap counts
  `pending` as well as `sent` alerts (R6). More are stored but not notified.
- A failed `notify` is logged at level `error` (kind and subject only: never the body, a value from
  it, or a token) and stays pending; `retryPending` re-sends pending alerts from their payload (R6).
- `powscout_silent`: measured from `lastSeen()`, or, if nothing was ever accepted, from
  `firstStartedAt()` (R5); when `now − that ≥ 12 h`, at most once per UTC day (subject e.g.
  `powscout_silent:<YYYY-MM-DD>`). If neither exists, never sent. Rejected submissions do not count
  as seen; relayed ones do.

## `oracle/src/inbox/nonce.ts`, `oracle/src/inbox/ratelimit.ts`

Internal (not imported by tests). Nonce: HMAC-SHA256 with the nonce key over a random value and its
issue time; valid while `now − issued ≤ 2 h` (exactly 2 h accepted, +1 ms refused); used nonces
persisted in the store, so one use survives a restart; a nonce from another key is refused.
Rate limits: fixed windows, persisted in `counters`: per sender per UTC day, per client IP per UTC
hour (`floor(now / 3_600_000)`). For DoS resistance (R11): `ip_hour` rows are kept for the current and
the previous window only (older ones pruned, with an index so the cost per request does not grow
with the number of distinct IPs), and IPv6 clients are counted per /64 (normalised, so
`2001:db8:1:2::9` and `2001:0db8:0001:0002:0:0:0:9` are the same client).

## `oracle/src/inbox/server.ts`

```ts
export interface InboxLimits {
  perSenderPerDay?: number; // default 30
  perIpPerHour?: number; // default 60
  maxBodyBytes?: number; // default 65536 (R2); the 32 KiB report limit is the parser's
}
export interface InboxServerOptions {
  secret: string; // the path secret (base64url)
  tokens: ReadonlyMap<string, string>; // sender → lowercase sha256 hex of its token
  nonceKey: Uint8Array;
  origin: string; // INBOX_ORIGIN, e.g. "https://pow.markets"
  store: InboxStore;
  regions: readonly Region[];
  notifier: Notifier;
  now?: () => number; // default Date.now
  logger?: Logger;
  limits?: InboxLimits;
}
export interface InboxServer {
  readonly server: http.Server;
  listen(port: number, host?: string /* default "127.0.0.1" */): Promise<number>; // bound port
  close(): Promise<void>; // does not close the store
}
export function createInboxServer(opts: InboxServerOptions): InboxServer;
```

Pages: `/in/<secret>/report`, `/in/<secret>/pick`, `/in/<secret>/crosscheck` (same page; the
name is recorded as `form`). A query string is allowed; `?view=fields` is the individual-fields view.
Request handling, in this order:

1. **Per-IP limit**: every request counts, whatever its path or method; over the limit → `429`.
   Client IP = the socket address, except that when the socket address is `127.0.0.1` and an
   `X-Forwarded-For` header is present, it is the header's rightmost entry (trimmed).
2. **Path**: anything other than the three pages with the exact secret → `404` with one fixed body
   and the same headers for every miss (wrong, missing or partial secret, unknown page, extra segment).
3. **Method**: `GET` or `POST`, else `405`.
4. `GET` → `200` page, `Content-Type: text/html; charset=utf-8`, no `<script>`, a
   `<form method="post">` back to the same page, `<input … name="token">`,
   `<textarea … name="report">`, and `<input type="hidden" name="nonce" value="…">` with a fresh
   nonce. The fields view has one `input`/`select`/`textarea` named after each `POWSCOUT_KEYS` key
   (plus `token` and `nonce`; no `report`).
5. `POST`: `Origin`, when present, must equal `origin` exactly (`null` refused); `Referer`, when
   present, must be `origin` or start with `origin + "/"` → else `403`.
6. `Content-Type` (media type, parameters ignored) `application/x-www-form-urlencoded` or
   `application/json`, else `415`.
7. Body over `maxBodyBytes` (by `Content-Length` or while reading a chunked body) → `413`. A
   request stream that errors or ends early (client abort, short body) → `400`, never `413` (R10).
8. Body not decodable (bad JSON, not an object, `token`/`report` present but not a string), or a
   form carrying both `report` and any `POWSCOUT_KEYS` field → `400` (R10).
9. Form only: nonce missing, forged, expired or used → `403`. The nonce is consumed here.
10. Token: missing or no sender whose hash matches (constant-time compare of sha256 hex) → `403`.
11. Per-sender limit (counts submissions that reached this step, accepted or rejected) → `429`.
12. `submit()` with `source` `form`/`json`. Form text view: body = the `report` field as sent. Form
    fields view (POST without a `report` field): body = `POWSCOUT REPORT v2`, then `key: value` for
    every non-empty key field in `POWSCOUT_KEYS` order, then `END`, joined by `\n` (no trailing
    newline); a field value containing CR or LF → `400` (or a `422` rejection), never extra lines.
    Field values are trimmed of ASCII spaces only: a TAB, NBSP, U+2028 or any character the parser
    refuses inside a value is kept and so rejected (`400` or `422`), never trimmed away (R10).
    A report over 32 KiB after decoding reaches the parser, so it is stored `rejected`, answered
    `422` and notified (R2). The JSON dedupe of R13 applies (the duplicate answers with the first id).

Responses: accepted → `200`; rejected → `422`. Form: an HTML page containing
`received, id <id>, <blocks> blocks`, or one line per error `line <line>, <key or ->: <message>`
(HTML-escaped; no input text beyond line numbers and known keys, R9). JSON: `{"status":"accepted","id":N,"blocks":K}` or
`{"status":"rejected","id":N,"errors":[{line,key,message}]}` with `Content-Type: application/json`.
`403`/`404`/`405`/`413`/`415`/`429`/`400` store nothing and notify nothing. No response ever echoes
a token. Every response (including 404 and errors) carries `Cache-Control: no-store`,
`Referrer-Policy: same-origin` (R1), `X-Robots-Tag: noindex`, `X-Frame-Options: DENY` and a CSP with
`default-src 'none'`, `frame-ancestors 'none'`, `form-action 'self'`, no `unsafe-eval` and no script
source other than `'none'`.

## `oracle/src/inbox/cli.ts`

```ts
export interface CliIo {
  env: Record<string, string | undefined>; // INBOX_DB (required), INBOX_REGIONS, INBOX_NOTIFIER
  stdin?: string | Uint8Array; // bytes are decoded as strict UTF-8; default: read process.stdin
  now?: () => number;
  notifier?: Notifier; // default from INBOX_NOTIFIER (log)
  logger?: Logger;
  out?: (s: string) => void; // default stdout
  err?: (s: string) => void; // default stderr
}
export function runCli(argv: string[], io: CliIo): Promise<number>; // exit code
```

- `submit --relayed --note TEXT [--sender NAME]` (`--note`, the relaying session, is required, R7):
  stdin → `submit()` with `source: "relayed"`,
  `form: null`, default sender `powscout` (NAME `^[a-z0-9_-]{1,32}$`). Accepted → prints
  `received, id <id>, <blocks> blocks`, exit 0. Rejected → stored, prints one line per error
  `line <line>, <key or ->: <message>`, exit 1.
- stdin that is not valid UTF-8 → usage error, exit 2, nothing stored (R7).
- `link <storm_id> <resort> <market_id>`: storm id per A.3 with a known region code; resort non-empty,
  without leading or trailing whitespace, at most 64 code points (not UTF-16 units); `market_id` a
  decimal u64 → `linkMarket`, exit 0; a conflicting link → exit 1 with a message saying it is already
  linked; a database error (e.g. a read-only DB) → exit 2 reported as a database error, never as
  "already linked" (R7).
- A DB file the CLI creates gets mode `0600` (R14).
- `list`: one line per submission with at least id, status and source; exit 0.
- Usage errors (unknown command/option, `submit` without `--relayed`, bad arguments) and a missing
  `INBOX_DB` → exit 2, nothing stored. `INBOX_REGIONS` defaults to `<repo>/config/regions.yaml`.
- Run as a script (`node src/inbox/cli.ts …`) it reads stdin and exits with that code.

## `oracle/src/inbox/main.ts`

```ts
export function startInbox(
  env: Record<string, string | undefined>,
  overrides?: {
    logger?: Logger;
    notifier?: Notifier;
    now?: () => number;
    silenceCheckIntervalMs?: number; // default 600_000; 0 = no timer. Each tick runs
    // checkSilence and retryPending (R6).
  },
): Promise<InboxServer & { port: number }>; // close() also closes the store and the timer
```

Order: env → secrets → regions → DB (then `store.markStarted(now())`, R5) → listen. Refusals
(`RefusalError`):

- `env`: `INBOX_HOST` not exactly `127.0.0.1`; `INBOX_PORT` not an integer `0..65535` (default
  `8788`; `0` = ephemeral, for tests); missing `INBOX_ORIGIN`, `INBOX_DB`, `INBOX_SECRET_FILE`,
  `INBOX_TOKENS_FILE` or `INBOX_NONCE_KEY_FILE`; `INBOX_NOTIFIER` other than `log` (default `log`).
- `secret`: a secret file missing or unreadable, or with a mode other than `0600`/`0400`, except
  `0440` when its resolved path is inside `env.CREDENTIALS_DIRECTORY` (same rule as
  `services/common/src/keys.ts`). Path secret: trimmed base64url decoding to exactly 32 bytes.
  Nonce key: trimmed base64url decoding to at least 32 bytes. Tokens file: one
  `<sender> <64 lowercase hex>` per non-empty line, sender `^[a-z0-9_-]{1,32}$`, at least one line,
  no duplicate sender.
- `regions`: as `loadRegions`; `INBOX_REGIONS` defaults to `<repo>/config/regions.yaml`.

Run as a script (`node src/inbox/main.ts`) it calls `startInbox(process.env)`, exits 2 on a
`RefusalError` (message only, no secret), 1 on anything else.

## `services/systemd/system/pow-inbox.service` (R15)

Static test only (the unit stays uninstalled): `IPAddressDeny=any`, exactly one
`IPAddressAllow=127.0.0.1/32` (never `localhost`), `RestrictAddressFamilies=AF_INET`,
`SocketBindAllow=tcp:8788`, `SocketBindDeny=any`, and non-empty `MemoryMax=` and `TasksMax=`.

---

# Milestone v0.9 batch 2, part 1: modules shared with the web app

Imported by `test/unit/{rules,display,days,sources}.test.ts`. Source of truth: docs/oracle.md §3.1,
§3.4, §3.5, §3.9, §4.6, §4.7, §13.3, §15 (O18), §16 and SPEC.md §6.2. The names and signatures
below are fixed (the web app imports them). Fixtures: `test/fixtures/{display,sources}/`, goldens
`test/golden/rules/{g1-v2,g2-v3}.txt` with `.sha256` files written by `sha256sum`.

## `oracle/src/rules.ts` (pure; imports only `node:crypto`)

```ts
export type RulesInput = {
  marketId: bigint;
  resort: string;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  tz: string;
  sourceId: number;
  sourceName: string;
  sourceUrl: string;
  disputeWindowS: bigint;
  disputeBond: bigint;
  backup?: { sourceId: number; sourceName: string; sourceUrl: string };
};
export function buildRulesText(input: RulesInput): string; // v2 without backup, v3 with backup
export function rulesHash(text: string): Uint8Array; // SHA-256 of the UTF-8 bytes, 32 bytes, fresh array
export function d21Resort(resort: string, stationName: string): string; // §3.1 rule 5
```

Exactly §4.6 and SPEC §6.2. Resolutions:

- Every refusal throws an `Error` whose message starts with the field name: `marketId`,
  `resort`, `thresholdMm`, `windowStart`, `windowEnd` (either name for `windowEnd ≤ windowStart`),
  `tz`, `sourceId`, `sourceName`, `sourceUrl`, `disputeWindowS`, `disputeBond`, and for the backup
  `backup.sourceId`, `backup.sourceName`, `backup.sourceUrl` (`backup.sourceId == sourceId` may
  start with `sourceId` or `backup.sourceId`).
- `tz` must be an Area/City zone (`isAreaCityZone`, src/tz.ts): it matches
  `^[A-Z][A-Za-z_]+(/[A-Za-z0-9_+-]+)+$`, `new Intl.DateTimeFormat("en-US", { timeZone })` does not
  throw, and it is not `UTC`, `GMT` or `Etc/*`. Modern canonical names (Asia/Kolkata) and ICU's
  legacy names are both accepted; the string is used exactly as given (no canonicalisation), since
  `rules_hash` depends on it. So `UTC`, `CET`, `Etc/GMT+1` and `europe/zurich` throw.
- Strings: no Unicode Cc (incl. LF, CR, TAB, NEL), Cf (U+200B, U+FEFF, U+202E, U+00AD …), Zl,
  Zp; non-empty; no leading/trailing space. Lengths in characters. The URL scheme check is
  case-sensitive (`HTTPS://` throws).
- (v0.9 review) Every string (`resort`, names, URLs, `tz`) must already be NFC and contain no
  Unicode Cc, Cf, Co, Cn, Zl, Zp, no space other than U+0020, no U+115F, U+1160, U+3164, U+FFA0,
  U+2800, U+034F. URL hosts pass the sources.ts host rules (no IP literal in any form, no
  `localhost`, `*.local`, `*.internal`, `*.localhost`, no port but 443, no userinfo).
- (v0.9 review) `tz` is refused when it differs from Intl's resolved name only by case
  (`Europe/zurich`, `Europe/ZURICH`, `Asia/kolkata`); legacy names Intl resolves differently
  (`Asia/Calcutta`) still pass. A local time with a year above 9999 (e.g. `Asia/Tokyo` near 253402300799) throws with a message starting `tz`, `windowStart` or `windowEnd`.
- (v0.9 review) `backup: null` throws with a message starting `backup`.
- (v0.9 review) `d21Resort(resort, stationName)` returns exactly
  `` `${resort} (${stationName}, valley measurement)` ``; both arguments pass the string rules
  above (non-empty, no leading/trailing space); a result over 120 characters throws with a message
  starting `resort`. Used by the loader, the signers, the admin tools and the web app.
- Output does not depend on `process.env.TZ`. Static check: no import other than
  `node:crypto`, no `process`, `Date.now`, `new Date()`, `performance`, `fetch`, `Math.random`,
  `globalThis`.

## `oracle/src/display.ts`

```ts
export interface DisplayEntry {
  name: string;
  url: string;
  field_label: string;
  place: string;
  region: string;
  lat: number;
  lon: number;
  elevation_m: number;
  units_hint: "us" | "metric";
  logo?: string; // optional, display only
}
export function loadDisplay(
  path: string,
  opts: { sources: ReadonlySet<number>; regions: ReadonlySet<string> },
): Map<number, DisplayEntry>;
```

Exactly §13.3. Refusals throw an `Error`; for a per-source problem the message contains the
source_id and the key name. Resolutions: the top level has exactly `version` (the number `1`) and
`sources` (a mapping); any other top-level key throws. A source key must be canonical decimal
(`^(0|[1-9][0-9]*)$` after YAML parsing; `07`, `0x7`, `7.0`, `7.5`, `+7`, `-7`, `1e1`, ` 7`, `""`
throw); `7` and `"7"` in one file are a duplicate. `lat`/`lon`/`elevation_m` must be YAML numbers
(finite; a quoted number throws); `elevation_m` an integer. `null` for any key throws. Strings with
Unicode Cc (TAB, LF, NEL, BEL), Cf, Zl or Zp throw; other non-ASCII is fine. O18 (static): no file
under `oracle/src/signer/` imports a `…/display` module or names `display.yaml` or
`pow-oracle-feed`; `rules.ts` does not import display. (v0.9 review) The relative-import graph of
every module under `oracle/src` (static `import`/`export … from`, `import()`, `require()`) never
reaches `display.ts` from any module but `display.ts` itself.
Optional `logo`: a string matching `^resorts/[0-9]{1,5}\.(svg|png|webp)$` whose number is written exactly as the
entry's source_id (`resorts/04711.svg` for 4711 throws); never a URL, `..`, backslash or leading slash; absent → `undefined`;
any other value (incl. `""`, non-strings, `null`) throws naming the source_id and `logo`. Display only (O18 unchanged).

## `oracle/src/days.ts` (pure; type-only imports)

```ts
export interface MeasuringDay {
  tz: string; // any zone Intl accepts, including "UTC" (§3.4: MeteoSwiss, Météo-France use UTC)
  ends_at: string; // "HH:MM" local wall time in tz
  label: "end" | "start";
}
export function windowDays(
  day: MeasuringDay,
  windowStart: bigint, // unix seconds
  windowEnd: bigint,
): { date: string; start: bigint; end: bigint }[] | null;
```

`label: end`: day `D` = `[D−1 at ends_at, D at ends_at)`; `label: start`: `[D at ends_at, D+1 at
ends_at)`, wall times in `day.tz` (so local days are 23 h or 25 h across DST). Returns the days whose
span lies inside `[windowStart, windowEnd)`, in order, tiling it exactly; `date` is the label
`YYYY-MM-DD`. `null` when either end is not a day boundary, and (resolution) when
`windowEnd ≤ windowStart`. (v0.9 review, §3.4) At most **400** measuring days: a 400-day window
maps; a longer one **throws** an `Error` (callers treat it as unmappable). Independent of `process.env.TZ`. Static check: only `import type`, no
`process`, clock, `fetch` or `Math.random`.

## `oracle/src/sources.ts`

```ts
import type { MeasuringDay } from "./days.ts";
export type Engine =
  | "html-fields@1"
  | "json-path@1"
  | "csv-columns@1"
  | "text-regex@1"
  | "meteoswiss-nime@1"
  | "geosphere-klima@1"
  | "acis-snow@1"
  | "acis-stndata@1"
  | "eccc-climate-daily@1"
  | "jma-etrn@1"
  | "meteofrance-quot@1";
export type Network = "meteoswiss" | "geosphere" | "meteofrance" | "jma" | "noaa-acis" | "eccc";
export interface SourceEntry {
  id: number;
  key: string;
  status: "recording" | "enabled" | "retired";
  kind: "resort_report" | "station";
  resort: string;
  region: string;
  name: string;
  publisher: string;
  url: string;
  listing?: { url: string; quote: string; snapshot_sha256: string };
  metric: "HN_SUM";
  tz: string;
  day: MeasuringDay;
  report?: {
    field?: string;
    stamp?: string;
    tz?: string;
    stamp_window?: [string, string];
    stamp_kind?: "full" | "date-only";
  };
  units: "mm" | "cm" | "m" | "in";
  decimal_comma: boolean;
  encoding: string;
  markers: { zero: string[]; trace: string[]; missing: string[]; not_final: string[] };
  max_daily_mm: number;
  allowed_hosts: string[];
  endpoint: string;
  settlement: "manual" | "auto"; // D38, frozen
  parser?: { engine: Engine; extract: Record<string, unknown> }; // present iff settlement is auto
  fixtures?: string;
  notes?: string;
  fetch_at?: string[];
  publish_lag_min?: number;
  named_by_resort?: boolean;
  history?: boolean;
  backup_id?: number | null;
  resort_lat?: number;
  resort_lon?: number;
  resort_base_m?: number;
  resort_top_m?: number;
  station?: {
    name: string;
    network: Network;
    station_id: string;
    lat: number;
    lon: number;
    elevation_m: number;
    distance_km: number;
  };
}
export function loadSources(sourcesPath: string, lockPath: string): Map<number, SourceEntry>;
export function lockHash(entry: unknown): string; // sha256 hex of a raw YAML entry's frozen fields
```

Exactly §3.9 with §3.1 D21, §3.4, §3.5 and §4.7 (v0.9 review text). Resolutions of points the spec
leaves open:

- **Messages.** Every refusal throws an `Error` whose message is `config: <where>: <why>`.
  `<where>` is `sources.yaml` for document-level problems, `lock` (or `lock.…`) for the lock file,
  and otherwise `source <id>` followed by the dotted path of the field (`source 12.allowed_hosts`,
  `source 7.station.distance_km`, `source 12.report.tz`, `source 7.backup_id`). A missing key says
  `missing key <name>`, an unknown key names the key. `<why>` contains `forbidden host` for the
  forbidden-host list, `frozen` when an enabled/retired entry differs from its lock `sha256`,
  `parser_hash` when the parser block differs from the locked `parser_hash`, `duplicate id` /
  `duplicate key` for duplicates. Tests check these fragments, never the full text.
- **YAML.** Parsed with `parseDocument`; any error or warning refuses. Any explicit tag (`!!str`
  included), `!!binary`, `!!set`, `!!omap`, `!!timestamp`, custom tags, and any value that is not a
  plain string, number, boolean, null, sequence or mapping refuse. A `%YAML 1.3` directive (a
  warning) refuses. These messages contain `tag`, `warning`, `directive` or `YAML` (any case), so a
  later type check on the tagged value does not count as the reason.
- Top level exactly `version: 1` and `sources:` (a list). Unknown keys anywhere (entry, `day`,
  `report`, `listing`, `station`) are refused; `user_agent`, `snapshot_interval_min` and
  `burst_interval_min` are refused like any unknown key.
- Required in every entry: `id key status kind resort region name publisher url metric tz day units
markers allowed_hosts endpoint parser`. `listing` is required unless `named_by_resort: false`
  (then `station`, `resort_lat`, `resort_lon`, `resort_base_m`, `resort_top_m` are required and
  `listing` absent). Optional with defaults: `decimal_comma` (false), `encoding` (`utf8`),
  `max_daily_mm` (2000; integer 0…2000), `named_by_resort` (true), `history` (false),
  `report.stamp_kind` (`full`), `backup_id` (absent; `null` is accepted and also means no backup).
- `id` an integer 0…65535; `tz` and `report.tz`: Area/City zone (as in rules.ts), refused when
  they differ from Intl's resolved name only by case (`America/denver`); `day.tz` any zone Intl
  accepts, including `UTC`; `ends_at` `HH:MM` 00:00–23:59 that is neither in a gap nor in a fold of
  `day.tz` on any date from load time to 10 years later. `url`, `endpoint`, `listing.url` start
  with `https://`; `listing.snapshot_sha256` 64 lowercase hex.
- §3.4 item-2 keys: `publish_lag_min` integer 0…2160; `report.field` and `report.stamp` strings
  naming a key of `parser.extract`; `report.stamp_window` exactly two `HH:MM`.
- `parser.engine` one of `Engine`; `extract` a mapping, otherwise validated by the engine (parsers
  milestone), except the D21 `field` rule below.
- **Hosts** (`url`, `endpoint`, `listing.url`, `allowed_hosts`): one trailing dot stripped before
  every comparison; forbidden: `snow-forecast.com`, `snowly.eu`, `synopticdata.com`,
  `mesowest.utah.edu`, `open-meteo.com` (and subdomains); IP literals in every form the WHATWG URL
  parser accepts (`127.0.0.1`, `127.1`, `2130706433`, `0x7f000001`, `[::1]`), `localhost`,
  `*.local`, `*.internal`, `*.localhost`; any port but 443; any userinfo (`user@`, `user:pw@`, `@`).
  The `endpoint` host must be in `allowed_hosts`.
- **Text** (`resort`, `name`, `url`, `tz`, `station.name`): already NFC; no Cc, Cf, Co, Cn, Zl,
  Zp, no space other than U+0020, no U+115F, U+1160, U+3164, U+FFA0, U+2800, U+034F.
- `fetch_at`: a list of 1–2 distinct `"HH:MMZ"`; required when `kind: station` and
  `history: true`, forbidden otherwise.
- **D21** (`named_by_resort: false`): `kind: station`, `history: true`; `station.network` one of
  `Network`, with the `endpoint` host equal to the pinned host and `parser.extract.field` equal to
  the one field: `meteoswiss` data.geo.admin.ch `hns000d0`; `geosphere`
  dataset.api.hub.geosphere.at `shneu_manu`; `meteofrance` meteofrance.s3.sbg.io.cloud.ovh.net
  `HNEIGEF` plus `parser.extract.flag: QHNEIGEF` and `parser.extract.flag_ok: [0, 1]` exactly;
  `jma` www.data.jma.go.jp `降雪の深さの合計`; `noaa-acis` data.rcc-acis.org `snow`; `eccc`
  api.weather.gc.ca `TOTAL_SNOW` (so `SNOW_ON_GROUND` / "Snow on Grnd" is refused). (Re-check) The engine
  is pinned per network: `meteoswiss-nime@1`, `geosphere-klima@1`, `meteofrance-quot@1`,
  `jma-etrn@1`, `acis-stndata@1` (noaa-acis), `eccc-climate-daily@1` (eccc); any other engine
  (generic ones included) is refused with a message containing `engine`. `parser.extract` has
  exactly the keys `field` (all networks) plus `flag` and `flag_ok` (meteofrance only); any other
  key is refused with a message containing `extract`. The loader computes the great-circle distance (mean Earth radius
  6371.0088 km) from the top-level `resort_lat`/`resort_lon` to the station: ≤ 5.0 km, and
  `|declared distance_km − computed| ≤ 0.05`; resort coordinates equal to the station's with a
  declared distance > 0 are refused. `resort_base_m − 300 ≤ elevation_m ≤ resort_top_m`.
  `d21Resort(resort, station.name)` (rules.ts) must not throw (≤ 120 characters).
- **Backup**: `backup_id` (a number) needs an `enabled` primary; the target exists, differs from
  `id`, has no `backup_id` of its own, has the same `resort`, is `enabled` while its primary is
  `enabled` (either status once the primary is `retired`); both have `history: true`; both `day`
  values deep-equal.
- **Lock file** (`sources.lock.json`): exactly
  `{"version":1,"entries":{"<id>":{"sha256":"<lockHash>","parser_hash":"<hex>"}}}` (no other keys),
  one entry per `enabled` or `retired` source. `parser_hash` = sha256 hex of the canonical JSON of
  the `parser` block (object keys sorted by UTF-16 code units, no whitespace, `JSON.stringify` for
  strings and numbers, UTF-8). `lockHash` covers exactly the frozen fields of §3.9 (`id kind name
url publisher listing metric tz day report units decimal_comma encoding markers named_by_resort
station history publish_lag_min resort region resort_lat resort_lon resort_base_m resort_top_m
endpoint max_daily_mm backup_id` and the parser via `parser_hash`, defaults applied, absent
  `backup_id` = `null`), so only `allowed_hosts`, `fetch_at`, `notes`, `fixtures`, `key` and
  `status` may change. Refused: a missing or malformed lock while any entry is enabled or retired;
  an enabled/retired entry absent from the lock; a locked id absent from the YAML; a `sha256` or
  `parser_hash` mismatch; a recording entry in the lock.
- **`settlement: manual | auto`** (D38; required in every entry, frozen, part of `lockHash`).
  `auto`: `parser` required. `manual`: no `parser` and no `fetch_at` (even on a history station,
  where `auto` requires it), lock `parser_hash` is `null` (non-null refused; `null` for an auto
  entry refused, both with `parser_hash` in the message); every other rule still applies, including
  the D21 pinned host (the D21 engine and `extract` rules need a parser, so they apply to auto
  only). A `backup_id` must name an entry with the same `settlement` (message contains
  `backup_id`). Manual ↔ auto on a locked entry is a frozen-field change (new id needed). Test
  fixtures drop `report.field`/`report.stamp` on manual entries, since those name extract keys.

## `oracle/scripts/lock-sources.ts` (D38, §3.9 "Lock generation")

```ts
export function buildLock(
  sourcesYamlText: string,
  existingLockText: string | null,
): { lockText: string } | { refusal: string; exitCode: 2 };
```

- Validates the YAML with the loader's rules (any loader refusal → `{ refusal, exitCode: 2 }`) and
  locks every `enabled` and `retired` entry: `{ sha256: lockHash(entry), parser_hash }` with
  `parser_hash` = sha256 of the canonical JSON of `parser` (as in sources.ts) or `null` for manual.
- With an existing lock: unchanged entries are kept, new enabled/retired entries are added; a
  locked entry whose `sha256` or `parser_hash` would change, or that vanished from the YAML, gives a
  refusal naming it (`source <id>` for a changed entry, the id for a vanished one), and nothing
  else is written. A malformed existing lock is a refusal.
- Output: `JSON.stringify({version: 1, entries}, null, 2) + "\n"` with `entries` keyed by id in
  ascending numeric order, LF only; the same inputs give the same bytes whatever the YAML order,
  and an unchanged lock is reproduced byte for byte.
- As a script: `node scripts/lock-sources.ts [--dry-run] <sources.yaml> <sources.lock.json>`.
  Success writes the lock file and exits 0; a refusal prints the message (naming the entry) to
  stderr, writes and creates nothing, and exits 2; `--dry-run` prints the diff to stdout, writes
  nothing and exits 0.
- (Review) A lock path that is a directory or unreadable: exit 2, a message containing `cannot read`,
  nothing written (never a crash or exit 1).

- Not covered yet (no key in the spec records it): "`stamp_kind: date-only` on a source enabled by
  the fast path".

# Milestone v0.9 D38: admin CLIs (§18)

Imported by `test/unit/admin/*.test.ts` (`npm test`) and `test/integration/admin/*.test.ts`
(`npm run test:integration`, localnet only). Source of truth: docs/oracle.md §18.1–§18.9, D38,
O20–O22, SPEC §5.1, §5.2, §6.1–§6.3, §7.1, docs/services.md §1–§2.5. Tests live in
`test/{unit,integration}/admin/` (the spec's `oracle/test/admin/**`, split so `npm test` stays
chain-free). Fixtures: `test/fixtures/admin/{sources,regions}.yaml` (lock written at test time with
`lockHash`), goldens `test/golden/admin/` (`.sha256` files written by `sha256sum`). Tests never read
`keys/` or `.env`; every key is a throwaway written to a temp dir with mode 0600.

Types used below: `PowConfig` (`services/common/src/config.ts`), `PowCoder` (`…/idl.ts`),
`SourceEntry` (`oracle/src/sources.ts`, with D38 `settlement`; the admin fixture needs it),
`Region` (`oracle/src/inbox/regions.ts`). Chain values come from `services/common/src/types.ts` (`ConfigAccount`, `MarketAccount`); `PublicKey`,
`Keypair`, `TransactionInstruction` are `@solana/web3.js` 1.98 types. Times are unix seconds
(`bigint`) unless named `…Ms`. Importing any admin module has no side effect (the CLI entry runs only
when the file is `process.argv[1]`).

## `oracle/src/admin/shared.ts`

```ts
export type Unit = "mm" | "cm" | "m" | "in";
export type CreateCheck =
  | "flags"
  | "cluster"
  | "sources"
  | "source"
  | "region"
  | "window"
  | "params"
  | "admin-key"
  | "program"
  | "chain"
  | "market-id"
  | "rules"
  | "funds";
export type SettleCheck =
  | "flags"
  | "cluster"
  | "sources"
  | "program"
  | "market"
  | "status"
  | "deadline"
  | "rules"
  | "days"
  | "outcome"
  | "evidence"
  | "keys"
  | "recheck";
export class AdminRefusal extends Error {
  readonly check: CreateCheck | SettleCheck;
  readonly exitCode: 2;
  constructor(check: CreateCheck | SettleCheck, message: string); // message starts "refused: "
}
export interface Refusal {
  kind: "refused";
  check: CreateCheck | SettleCheck;
  message: string;
}

export interface CommonArgs {
  config: string;
  idl: string;
  sources: string; // default "oracle/sources.yaml"; lock beside it
  recordsDir: string;
  cuPrice: number; // 0..1_000_000, default 0
  dryRun: boolean;
  yes: boolean;
}
export interface CreateArgs extends CommonArgs {
  adminKey: string;
  source: number;
  backup: number | null;
  resort: string;
  windowStart: string;
  windowEnd: string; // "YYYY-MM-DD HH:MM", local in the entry's tz
  thresholdMm: number;
  marketId: bigint | "next";
  openingPBps: number;
  lowConfidence: boolean;
  seed: bigint;
  regions: string; // default "config/regions.yaml"
}
export interface DayArg {
  date: string;
  typed: string;
  value: string;
  unit: Unit;
  sourceId: number | null;
}
export interface SettleArgs extends CommonArgs {
  market: string;
  days: DayArg[];
  evidence: string[];
  oracleKeys: [string, string];
  feePayer: string;
}
export function parseCreateArgs(argv: string[], io: { isTTY: boolean }): CreateArgs; // throws AdminRefusal("flags")
export function parseSettleArgs(argv: string[], io: { isTTY: boolean }): SettleArgs; // throws AdminRefusal("flags")

export function toWholeMm(text: string, unit: Unit): number; // §3.7, throws Error on bad text
export function localToInstant(text: string, tz: string): bigint; // throws Error: format, DST gap or fold
export function seriesText(s: {
  format: "POWOBS/1" | "POWOBS/2";
  sourceId: number;
  rulesHash: Uint8Array;
  days: { day: string; mm: number; sourceId: number }[]; // ascending; sourceId printed only in /2
}): string;
export function rulesResort(entry: SourceEntry): string; // entry.resort, or d21Resort(...) for D21
export function writeJsonAtomic(path: string, value: unknown): void; // temp + fsync + rename
export function buildCreateMarketIxs(
  coder: PowCoder,
  a: {
    admin: PublicKey;
    usdcMint: PublicKey;
    marketId: bigint;
    resort: string;
    thresholdMm: number;
    windowStart: bigint;
    windowEnd: bigint;
    sourceId: number;
    rulesHash: Uint8Array;
    openingPBps: number;
    lowConfidence: boolean;
  },
): TransactionInstruction[]; // exactly [create_market], SPEC §7.1 account order
export function buildSeedIxs(
  coder: PowCoder,
  a: {
    admin: PublicKey;
    usdcMint: PublicKey;
    market: PublicKey;
    amount: bigint;
  },
): TransactionInstruction[]; // [ATA CreateIdempotent YES, NO, LP (payer admin)] [seed_liquidity]

export interface AdminChain {
  programExecutable(): Promise<boolean>;
  clock(): Promise<bigint>; // Clock sysvar unix_timestamp
  config(): Promise<ConfigAccount>;
  market(address: PublicKey): Promise<MarketAccount | null>; // null: no account / not a Market
  markets(): Promise<{ address: PublicKey; account: MarketAccount }[]>;
  tokenBalance(account: PublicKey): Promise<bigint | null>; // null: no token account
  lamports(account: PublicKey): Promise<bigint>;
  /** One attempt, confirmed; fee payer = signers[0]; failure → AdminTxError. */
  send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string>;
}
export class AdminTxError extends Error {
  readonly idlName: string | null; // IDL error name, printed on exit 1
  constructor(message: string, idlName: string | null);
}
/** A parsed settlements/<market_id>.json (§18.6); only these two fields are relied on by the planner. */
export type SettlementRecord = Record<string, unknown> & {
  state: "pending" | "landed";
  raw_data_hash: string;
};
export function createAdminChain(rpcUrl: string, coder: PowCoder): AdminChain;

export interface AdminIo {
  argv: string[]; // flags only
  env: { RPC_URL?: string }; // nothing else is read from the environment
  stdout(line: string): void;
  stderr(line: string): void;
  prompt: { isTTY: boolean; readLine(): Promise<string | null> }; // null = EOF
  fetch?: typeof globalThis.fetch; // cluster guard only (default global fetch)
  chain?: (rpcUrl: string, coder: PowCoder) => AdminChain; // default createAdminChain
  wallNowMs?: () => number; // `written_at` only
}
```

- **Flags** (`--name value` pairs, `--dry-run`/`--yes` bare): an unknown flag, a repeated single
  flag, a missing value, a missing required flag, a malformed value (`--threshold-mm`, `--seed`,
  `--opening-p-bps` not `^\d+$`; `--market-id` not `next`/`^\d+$`; `--low-confidence` not
  `true|false`; `--cu-price` outside 0…1_000_000; `--day` not `YYYY-MM-DD=<value><unit>[@id]` with a
  real date, value `^\d{1,6}(\.\d{1,3})?$`, unit `mm|cm|m|in`; `--oracle-key` not exactly twice; no
  `--evidence`; `--source`/`--backup`/`@id` not `^\d+$` ≤ 65535), `--yes` with `--dry-run`, and (not
  dry-run, no `--yes`) `isTTY` false → `AdminRefusal("flags")`. `--seed`/`--market-id` must fit
  u64, `--threshold-mm`/`--opening-p-bps` are parsed as safe integers (a well-formed
  `4294967296` reaches step 7). `DayArg.typed` is `<value><unit>` exactly as typed, without `@id`. Range checks of §18.4 step 7 are NOT
  flag errors (a well-formed `--seed 1000` parses, then fails `params`). The terminal rule does not
  apply to `--dry-run` (it never prompts).
- `toWholeMm`: §3.7 table and goldens; `localToInstant`: `YYYY-MM-DD HH:MM` wall time, refuses a
  non-existent (gap) or doubled (fold) local time. `seriesText` is exactly SPEC §6.3.
- `AdminIo` outputs: every line the tool prints goes through `stdout`/`stderr`. A refusal is one
  line starting `refused:` (either stream). `RPC_URL` is never printed beyond its hostname.

## `oracle/src/admin/create-market.ts`

```ts
export interface CreateInputs {
  args: CreateArgs;
  config: PowConfig;
  coder: PowCoder;
  sources: Map<number, SourceEntry>;
  regions: Region[]; // loadRegions (inbox/regions.ts)
  adminPubkey: PublicKey; // the loaded --admin-key
}
export interface CreateChainState {
  programExecutable: boolean;
  now: bigint;
  config: ConfigAccount;
  markets: { address: PublicKey; account: MarketAccount }[];
  adminPowusd: bigint | null;
  adminLamports: bigint; // null: admin powUSD ATA missing
}
export interface CreatePlan {
  kind: "plan";
  action: "create" | "resume-seed";
  marketId: bigint;
  market: PublicKey;
  windowStart: bigint;
  windowEnd: bigint;
  days: { date: string; start: bigint; end: bigint }[];
  settlement: "manual" | "auto";
  rulesVersion: "v2" | "v3";
  rulesText: string;
  rulesHash: Uint8Array;
  warnings: string[]; // e.g. the "> 72 h before window_start" line (§18.4 step 10)
}
export function checkCreateInputs(
  i: Omit<CreateInputs, "adminPubkey" | "coder">,
): { kind: "ok"; windowStart: bigint; windowEnd: bigint } | Refusal; // steps 4–7 only
export function planCreateMarket(i: CreateInputs, c: CreateChainState): CreatePlan | Refusal; // 4–13
export function runCreateMarket(io: AdminIo): Promise<0 | 1 | 2>;
```

Check ids by §18.4 step: 1 `flags`, 2 `cluster` (config load too), 3 `sources` (sources, lock,
regions), 4 `source`, 5 `region`, 6 `window`, 7 `params`, 8 `admin-key` (load or ≠ config.admin), 9
`program`, 10 `chain`, 11 `market-id` (overlap, wrong id, `already done (market <address>, status
<s>)`, `<s>` the IDL variant name, e.g. `Trading`), 12 `rules`, 13 `funds`. The first failing step
wins. Resolution: step 5 needs the converted `window_start`, so a local time that does not convert
(format, DST gap or fold) is refused as `window` even when step 5 would also fail. `runCreateMarket` runs the steps in that
order (no key file is opened before step 8, nor before the guard), prints the rules text, its SHA-256
hex and the summary (step 14), then dry-run → 0; prompt → exactly `yes` continues, anything else
prints `cancelled, nothing sent` → 1; sends `create_market` (skipped on resume), record
`state: created`; sends the seed transaction, record `state: seeded`; reads back (step 18, mismatch
→ 1). A failed send → 1 with the IDL error name printed.

## `oracle/src/admin/settle-manual.ts`

```ts
export interface SettleInputs {
  args: SettleArgs;
  config: PowConfig;
  sources: Map<number, SourceEntry>;
  localRecord: SettlementRecord | null; // <records-dir>/settlements/<market_id>.json if present
}
export interface SettleChainState {
  now: bigint;
  config: ConfigAccount;
  marketAddress: PublicKey;
  market: MarketAccount | null;
}
export interface SettlePlan {
  kind: "plan";
  marketId: bigint;
  market: PublicKey;
  sourceId: number;
  rulesVersion: "v2" | "v3";
  rulesText: string;
  rulesHash: Uint8Array;
  outcome: "YES" | "NO";
  valueMm: number;
  observedUntil: bigint;
  days: { day: string; typed: string; mm: number; sourceId: number }[]; // ascending
  seriesText: string;
  rawDataHash: Uint8Array;
}
export function planSettlement(i: SettleInputs, c: SettleChainState): SettlePlan | Refusal; // 5–11
export function settlementReport(plan: SettlePlan, programId: PublicKey, nonce: bigint): Uint8Array; // buildReport
export function runSettleManual(io: AdminIo): Promise<0 | 1 | 2>;
```

Check ids by §18.5 step: 1 `flags`, 2 `cluster`, 3 `sources`, 4 `program` (IDL, executable), 5
`market` (missing, not a Market, address ≠ PDA `["market", market_id]`), 6 `status` (`not seeded`,
`already settled`, `market already has another proposal`), 7 `deadline`, 8 `rules` (`rules
mismatch`, unknown or `recording` source), 9 `days`, 10 `outcome` (incl. `has not ended yet`), 12
`evidence`, 13 `keys` (load, distinct, in `config.oracleSigners` and `Config.oracle_signers[0..count]`,
`Config.threshold == 2`, fee payer = `config.keeper` or `config.admin`, not an oracle key, role
cross-check, ≥ 0.01 SOL), 17 `recheck`. Messages as §18.5 (`refused: YES is reached on <d_k>; give
exactly d_1..d_k`, `refused: NO needs every day; missing <dates>`, `refused: past the 72 h limit;
only void_market works (the keeper does it)`). Nonce = `reportNonce(clock at step 17,
last_report_nonce)`. The transaction is `[ComputeBudget setComputeUnitPrice if --cu-price > 0]
[ed25519 (2 entries, Config order)] [propose_resolution]`, signed by the fee payer only.

## Records (§18.6)

JSON, 2-space indent (`JSON.stringify(v, null, 2)`, optional final LF), written atomically.
u64/i64 as decimal strings (`market_id`, `window_start`, `window_end`, `seed`, `dispute_window`,
`dispute_bond`, `observed_until`, `nonce`, `dispute_deadline`); `threshold_mm`, `opening_p_bps`,
`value_mm`, `mm`, `source_id`, `bytes` are JSON numbers; hashes 64 lowercase hex; keys base58;
`tx`/`txs.*` a signature string or `null` until sent; `written_at` an ISO 8601 string.

- `markets/<market_id>.json`: `kind "pow.create-market/1"`, `cluster`, `program_id`, `market`,
  `market_id`, `state`, `inputs { source_id, backup_source_id, resort, tz, window_start_local,
window_end_local, window_start, window_end, threshold_mm, opening_p_bps, low_confidence, seed }`,
  `config { admin, dispute_window, dispute_bond }`, `rules_version`, `rules_text`, `rules_hash`,
  `txs { create_market, seed_liquidity }`, `written_at`.
- `settlements/<market_id>.json`: `kind "pow.settle-manual/1"`, `cluster`, `program_id`, `market`,
  `market_id`, `state`, `rules_version`, `rules_hash`, `outcome`, `threshold_mm`, `value_mm`,
  `observed_until`, `nonce`, `days [{ day, typed, mm, source_id }]`, `series_text`,
  `raw_data_hash`, `evidence [{ name (basename), sha256, bytes }]`, `signers [2 base58, Config
order]`, `fee_payer`, `tx`, `dispute_deadline` (`null` while pending), `written_at`.
- `evidence/<raw_data_hash>/`: `series.txt`, `rules.txt`, `files/<sha256>`, `manifest.json` =
  `{ "files": [{ "name", "sha256", "bytes" }] }`. Written before the send.

## Wrappers (`scripts/devnet-create-market.sh`, `scripts/devnet-settle-manual.sh`)

Tested in a temp copy of the repo layout with a stub `scripts/devnet/lib.sh` (or the real one with a
temp `.env`) and a `node` stub on `PATH`: `--yes` (anywhere in argv) → exit 2, `node` never
run; missing `oracle/dist` → exit 2 with `run: cd services && npm ci && cd ../oracle && npm ci &&
npm run build` (review 1, R13/R15); a
non-devnet `RPC_URL` (real `lib.sh`) → non-zero exit before `node`; otherwise `node
oracle/dist/oracle/src/admin/<tool>.js --config config/devnet.json --idl target/idl/pow_markets.json
--records-dir admin-records/devnet` (+ `--admin-key keys/dev-wallet.json` for create only) followed
by the operator's flags; the wrapper exits with the tool's exit code. (R14) The values of
`--evidence`, `--oracle-key`, `--fee-payer` and `--admin-key` that are relative are made absolute
from the caller's working directory before the wrapper changes to the repo root; absolute values and
every other flag pass unchanged.

## Review 1 of the admin CLIs (tested in `test/unit/admin/review1.test.ts`, `wrappers.test.ts`)

These change the contract above:

```ts
export interface AdminChain {
  // ... as above, plus:
  /** `hooks.onSigned` runs after the fee payer signed and before the transaction is transmitted. */
  send(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    hooks?: { onSigned?(p: { signature: string; lastValidBlockHeight: bigint }): void },
  ): Promise<string>;
  blockHeight(): Promise<bigint>; // confirmed block height
  signatureStatus(signature: string): Promise<"unknown" | "landed" | "failed">;
}
```

- **R1 double report.** settle-manual writes the pending record inside `onSigned`: `tx` = the
  signature and `last_valid_block_height` (decimal string). While a `pending` local record exists
  and (block height ≤ its `last_valid_block_height`, or `signatureStatus(tx)` is `unknown` or
  `landed`), every re-run, whatever its `--day` values, is refused (exit 2, check `status`) before
  any signature is made.
- **R2.** Both tools refuse `--yes` when `config.cluster` is `devnet` (exit 2, nothing sent).
- **R3.** Evidence is refused (check `evidence`, exit 2, nothing written or signed) when its
  realpath has a directory component named `keys`, equals the realpath of any `--oracle-key`,
  `--fee-payer` or `--admin-key`, or its content parses as a JSON array of 64 integers.
- **R4.** `--dry-run` writes nothing at all, including the `pending` → `landed` refresh.
- **R5.** `files/<sha>` is written atomically from the bytes that were hashed (never re-read from
  the source path); an existing `files/<sha>` whose SHA-256 differs is replaced.
- **R6.** `writeFileAtomic` opens its temp file `<dir>/.<name>.tmp-<pid>` with
  `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` (mode 0600) and throws if anything exists there (a planted
  symlink's target is never written). Every directory the tools create under `--records-dir`
  (itself, `markets`, `settlements`, `evidence`, `evidence/<hash>`, `files`) has mode 0700.
- **R7.** "Same creation" (resume) additionally requires the on-chain `resort`, `low_confidence`,
  `opening_p_bps`, `source_id`, `threshold_mm` and window to equal the inputs; otherwise
  `market-id` refusal before any send.
- **R8.** On resume the rules text, record `config.dispute_window`/`dispute_bond` and the summary
  use the market's own `dispute_window`/`dispute_bond`, not the current Config.
- **R9.** On resume and on "already done" the market record is refreshed from chain (`state`
  `created` for status `Created`, else `seeded`; known `txs` kept), except in `--dry-run`.
- **R10.** A local record that exists but cannot be read or parsed: `refused: local record
unreadable (<path>)`, exit 2, no stack trace (both tools; check `status` / `market-id`).
- **R11.** YES with a missing day among `d_1..d_k` names the missing dates in the refusal.
- **R12.** `--dry-run` prints each instruction's name (`create_market`, `seed_liquidity`,
  `ed25519`, `propose_resolution`, ATA) and its account addresses; never keys or signatures.

# Milestone R1: readers core + MeteoSwiss

Imported by `test/unit/readers/*.test.ts`. Source of truth: docs/oracle.md §3.3, §3.4, §3.5 (fetch
and archive; not the scheduler, retention or coverage), §3.6, §3.7, §11.2 (`meteoswiss-nime@1`),
§12, §15 (O3, O4, O5, O6, O11, O12, O23), §16 and D20–D24, D27. Same conventions as above (ESM
TypeScript, `.ts` import extensions, clocks injected as `now: () => number` in **milliseconds**).
Fixtures: `test/fixtures/sources/meteoswiss/` (real files, see its README). All tests are offline:
`globalThis.fetch` is replaced by a throwing stub and the tests assert it was never called.

## `oracle/src/adapter.ts` (types + engine registry)

```ts
import type { Engine, SourceEntry } from "./sources.ts";
export interface FetchRequest {
  url: string;
  accept?: string;
} // GET only, HTTPS only
export interface RawResponse {
  url: string;
  final_url: string;
  status: number;
  headers: Record<string, string>; // lower-cased; only content-type, content-length, date, last-modified, etag
  body: Uint8Array;
  body_sha256: string;
  fetched_at_ms: number;
}
export type DayValue =
  | { day: string; mm: number; final: boolean; stamp?: string }
  | { day: string; missing: true; reason: "blank" | "not_measured" | "absent" | "flagged" };
export type ParseErrorKind = "schema" | "units" | "range" | "format" | "date" | "empty" | "http";
export type ParseResult =
  | { ok: true; days: DayValue[]; undated?: true }
  | { ok: false; error: ParseErrorKind; detail: string };
export interface Parser {
  readonly id: string; // "<engine>#<first 12 hex of sha256(canonical JSON of extract)>"
  requests(src: SourceEntry, from: string, to: string): FetchRequest[]; // deterministic
  parse(src: SourceEntry, responses: RawResponse[]): ParseResult; // PURE
}
export interface EngineDef {
  readonly engine: Engine; // e.g. "meteoswiss-nime@1"
  create(extract: Record<string, unknown>): Parser; // throws Error (message contains "extract") on a bad spec
}
export const ENGINES: ReadonlyMap<string, EngineDef>; // R1: exactly "meteoswiss-nime@1"
export function parserId(engine: string, extract: Record<string, unknown>): string;
export function parserFor(src: SourceEntry): Parser | null;
export function isParserDrift(r: ParseResult): boolean;
```

- `parserId`: `engine + "#" + sha256hex(canonical JSON of extract).slice(0, 12)`; canonical JSON as
  `parser_hash` in sources.ts (keys sorted by UTF-16 code units at every level, no whitespace,
  `JSON.stringify` for strings and numbers). Engine ids already carry the version (`…@1`).
- `parserFor`: `null` for `settlement: manual` (O23: no reader for manual entries, so no fetch, pin or
  alert follows); for `auto`, `ENGINES.get(src.parser.engine).create(src.parser.extract)`; an engine
  not in `ENGINES` throws an `Error` whose message contains `engine`.
- `isParserDrift(r)` (O4, §9 `parser_drift`): `true` iff `r.ok === false` and `r.error !== "http"`.
- A failed parse never carries values: an `ok: false` result has no `days` key.

## `oracle/src/units.ts` (§3.7; pure, integer only)

```ts
export type Unit = "mm" | "cm" | "m" | "in";
export interface Decimal {
  digits: bigint;
  scale: number;
} // value = digits / 10^scale
export type UnitResult<T> =
  { ok: true; value: T } | { ok: false; error: "format" | "range"; detail: string };
export function parseDecimal(text: string, opts?: { decimalComma?: boolean }): UnitResult<Decimal>;
export function toMm(d: Decimal, unit: Unit): number; // floor, exact (bigint inside), a safe integer
export function textToMm(
  text: string,
  unit: Unit,
  opts?: { decimalComma?: boolean; maxDailyMm?: number },
): UnitResult<number>;
```

- `parseDecimal`: trims only ASCII whitespace (TAB, LF, CR, SPACE), then
  `^\d{1,6}(\.\d{1,3})?$` (ASCII digits). With `decimalComma: true` the separator is `,` **only**
  (`12.5` is then `format`, since `.` may be a thousands mark); without it `,` is `format`. A leading
  `-` followed by an otherwise valid number is `range`; everything else (`""`, `-`, `+5`, `.5`, `5.`,
  `1e3`, `1 000`, `10-15`, `5+`, NBSP, full-width digits, 7 integer digits, 4 decimals) is `format`.
  `digits`/`scale` keep the text exactly (`"012.50"` → `{ digits: 1250n, scale: 2 }`).
- `toMm` rounds down **once** (§3.7 table): mm `floor(d/10^k)`, cm `floor(d·10/10^k)`, m
  `floor(d·1000/10^k)`, in `floor(d·254/(10·10^k))`. Goldens: 12.5 cm → 125, 0.3 cm → 3, 3.5 in →
  88, 0.1 in → 2, 1 in → 25, 0.04 in → 1.
- `textToMm`: `parseDecimal` + `toMm`; `maxDailyMm` given and `mm > maxDailyMm` → `range`
  (`mm == maxDailyMm` is fine).

## `oracle/src/fetch.ts` (§3.5 fetch rules, D27, O12)

```ts
import type { FetchRequest, RawResponse } from "./adapter.ts";
export const USER_AGENT: "PowMarketsOracle/1.0 (+https://pow.markets)";
export const FETCH_TIMEOUT_MS: 30000;
export const MAX_BODY_BYTES: 5242880; // 5 MiB
export const MAX_REDIRECTS: 3;
export const ROBOTS_TTL_MS: 86400000; // robots.txt re-checked daily
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export interface RobotsEntry {
  fetched_at_ms: number;
  status: number; // 0 = unreachable (network error, timeout)
  body: string;
}
export interface RobotsCache {
  get(host: string): RobotsEntry | undefined;
  set(host: string, e: RobotsEntry): void;
}
export function memoryRobotsCache(): RobotsCache;
export type FetchErrorKind =
  "scheme" | "host" | "robots" | "redirect" | "timeout" | "too_large" | "network";
export type FetchOutcome =
  | { ok: true; response: RawResponse }
  | { ok: false; error: FetchErrorKind; detail: string; url: string };
export interface Fetcher {
  get(req: FetchRequest, allowedHosts: readonly string[]): Promise<FetchOutcome>;
}
export function createFetcher(opts: {
  fetch: FetchFn;
  now: () => number;
  robots: RobotsCache;
  timeoutMs?: number;
  maxBytes?: number;
}): Fetcher;
export function robotsAllowed(robotsTxt: string, pathAndQuery: string, userAgent?: string): boolean;
export function assertTlsEnv(env: Record<string, string | undefined>): void;
```

- Every request (robots.txt included) goes through `opts.fetch` (never `globalThis.fetch`) with
  `method: "GET"`, `redirect: "manual"`, a `signal`, header `user-agent` exactly `USER_AGENT`,
  `accept` only when `req.accept` is given, and never `cookie` or `authorization`.
- `req.url` not `https:` → `scheme`. Its host (lower-cased, one trailing dot stripped) not in
  `allowedHosts` (same normalisation), a port other than 443, or userinfo → `host`. Nothing is
  requested in either case. Subdomains of an allowed host are not allowed.
- **robots.txt** per host at `https://<host>/robots.txt`, kept in `opts.robots`; re-fetched when
  absent or `now() − fetched_at_ms ≥ ROBOTS_TTL_MS`. Status 200 → `robotsAllowed(body, path+query)`;
  400–499 → everything allowed; any other status, a network error or a timeout (stored as status
  `0`) → everything disallowed. Disallowed → `robots`, the target is never requested. Checked for
  every hop (redirect targets included).
- `robotsAllowed` (RFC 9309): groups by `User-agent` lines; the group(s) whose token equals
  `PowMarketsOracle` (case-insensitive; the product token of `userAgent`, default `USER_AGENT`) win,
  else the `*` group(s), else everything is allowed. `Allow`/`Disallow` (keys case-insensitive,
  `#` comments, CRLF or LF); an empty `Disallow` is no rule; `*` matches any run, a final `$` anchors
  the end; the longest matching pattern wins, `Allow` wins a tie.
- **Redirects**: 301, 302, 303, 307, 308 with a `location` (resolved against the current URL) are
  followed at most `MAX_REDIRECTS` times, each target `https:` and in `allowedHosts`; a refused or
  missing `location`, or a 4th redirect → `redirect`, and the refused target is never requested.
- Any other status (404, 500, 200 …) is returned as `ok: true` (the caller archives it; the parser
  returns `http` for ≠ 200).
- **Timeout** `timeoutMs` (default `FETCH_TIMEOUT_MS`) covers each request including reading its
  body → `timeout`. **Size**: a `content-length` above `maxBytes` (default `MAX_BODY_BYTES`) or a
  streamed body that exceeds it → `too_large`; exactly `maxBytes` is fine. A thrown fetch → `network`.
- `RawResponse`: `url` = `req.url`, `final_url` = the last URL requested, `status`, `headers` =
  only `content-type, content-length, date, last-modified, etag` present on the final response (keys
  lower-case), `body` = all bytes, `body_sha256` = lowercase hex SHA-256 of `body`,
  `fetched_at_ms` = `now()` read when the final request is sent.
- `assertTlsEnv(env)` throws an `Error` when `NODE_TLS_REJECT_UNAUTHORIZED` is defined and not
  `"1"`, or `NODE_EXTRA_CA_CERTS` is defined (any value); otherwise returns.

## `oracle/src/archive.ts` (§3.5 archive before parse, gaps; O11; `node:sqlite`)

```ts
import type { ParseResult, RawResponse } from "./adapter.ts";
export function bodyPath(stateDir: string, sha256: string): string; // <state>/archive/<sha[0:2]>/<sha>.bin
export interface FetchRow {
  id: number;
  source_id: number;
  url: string;
  final_url: string;
  status: number;
  headers: Record<string, string>;
  body_sha256: string;
  fetched_at_ms: number;
  slot_ms: number | null;
  stamp: string | null;
  parse: ParseResult | null;
}
export interface Gap {
  source_id: number;
  from_ms: number;
  to_ms: number;
  reason: "fetch_failed" | "skipped" | "process_down";
}
export interface Archive {
  putBody(body: Uint8Array): { sha256: string; path: string; created: boolean };
  readBody(sha256: string): Uint8Array | null; // null if absent; throws if the bytes do not hash to sha256
  recordFetch(input: { source_id: number; response: RawResponse; slot_ms?: number | null }): number;
  setParse(fetchId: number, result: ParseResult, stamp?: string | null): void;
  getFetch(id: number): FetchRow | undefined;
  listFetches(sourceId: number): FetchRow[]; // ascending id
  markGap(g: Gap): void;
  gaps(sourceId: number): Gap[]; // ascending from_ms
  afterGap(sourceId: number, atMs: number): boolean;
  close(): void;
}
export function openArchive(stateDir: string): Archive; // metadata in <state>/archive.sqlite
```

- Content-addressed: the body file is the exact uncompressed bytes (no gzip in R1), written to a temp
  name in the same directory, `fsync`ed and renamed; no temp file is left behind. Identical bodies
  are stored once (`created: false` the second time; the file is not rewritten: same inode and
  mtime). **Never overwrite**: if the file exists with bytes that do not hash to its name, `putBody`
  throws and leaves the file untouched.
- `recordFetch` checks `response.body_sha256 == sha256(response.body)` (else throws), stores the
  body **before** the row (if the body cannot be stored it throws and no row exists), then inserts the
  row and returns its id; ids ascend from 1. Rows survive `close()` + `openArchive()`.
- `setParse` stores the result once (round-trips with `deepEqual`); a second call for the same id, or
  an unknown id, throws. `stamp` defaults to `null`.
- **Gaps**: `markGap` throws when `to_ms ≤ from_ms`. `afterGap(s, t)` is `true` iff some gap of
  source `s` has `from_ms < t` and `to_ms > p`, where `p` is the largest `fetched_at_ms < t` among
  source `s`'s fetch rows with status 200 (or −∞ when there is none). Gaps never create values.

## `oracle/src/engines/meteoswiss-nime/v1.ts` (`meteoswiss-nime@1`, §11.2)

```ts
import type { EngineDef, ParseResult, RawResponse } from "../../adapter.ts";
import type { SourceEntry } from "../../sources.ts";
export const ENGINE: "meteoswiss-nime@1";
export const HEADER: "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0";
export const engine: EngineDef; // ENGINES.get("meteoswiss-nime@1") === engine
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult;
// = engine.create({ field: "hns000d0" }).parse(entry, [raw])
```

- `create(extract)`: `extract` must be exactly `{ field: "hns000d0" }` (else throws, message
  contains `extract`). `requests(src, from, to)` = `[{ url: src.endpoint }]` whatever `from`/`to`.
- `parse(src, responses)`, checked in this order; the first failure decides, and any failure is the
  result for the **whole** response (no values):
  1. `responses.length !== 1` → `format`; `src.units !== "cm"` → `units`; no `src.station` →
     `schema`. The station abbreviation is `src.station.station_id` (exact, case-sensitive).
  2. `status !== 200` → `http`. `content-type` absent or its media type (before `;`,
     case-insensitive, trimmed) not `text/csv` → `schema`.
  3. Empty body → `empty`. Bytes are decoded as Latin-1 (never a UTF-8 decoder that can throw); one
     leading UTF-8 BOM (`EF BB BF`) is dropped. Lines end in CRLF or LF.
  4. The first line must equal `HEADER` exactly (missing, extra, renamed, re-cased or reordered
     columns, a UTF-16 file, an HTML page → `schema`). Then the body must end with a line end, else
     `format` (truncated). No data line → `empty`.
  5. Each data line: exactly 5 `;`-separated cells, and an empty line anywhere → `format`;
     `station_abbr` ≠ the station → `schema`; `reference_timestamp` exactly `DD.MM.YYYY 00:00`
     with a real Gregorian date, else `date`; dates strictly ascending (a duplicate or a step back
     → `date`). The day label is `YYYY-MM-DD` of that date (the measuring day 06 UTC D → 06 UTC
     D+1, `day: {tz: UTC, ends_at: "06:00", label: start}`; always the printed date, never the
     fetch time, O6).
  6. `hns000d0`: `""` → `{ day, missing: true, reason: "blank" }` (never 0, O3); otherwise
     `textToMm(cell, "cm", { maxDailyMm: src.max_daily_mm })` (`format` / `range` fail the whole
     response) → `{ day, mm, final: true }` (no `stamp` key; MeteoSwiss provisional values count,
     §4.1). The other cells are not read.
  7. A calendar date between two data rows that has no row → `{ day, missing: true, reason:
"absent" }`.
     `days` is in ascending day order; `undated` is absent. The result depends only on the body, the
     status, the content type and `src.station.station_id`, `src.units`, `src.max_daily_mm` (not on
     `fetched_at_ms`, `src.settlement` or the clock), is identical across calls and processes, and the
     input is not mutated.
- Static (§16): no file under `oracle/src/engines/`, and not `oracle/src/units.ts`, contains
  `parseFloat`, `parseInt`, `Number(`, `Number.parse`, `Math.`, `Intl`, `toFixed`, `toPrecision`,
  `toLocale`, `Date.now`, `new Date`, `performance`, `fetch(`, `process.`, `globalThis`, `eval(`,
  `new Function`, or imports a `node:` module, a bare package, or `fetch.ts`/`archive.ts`. Exception:
  `units.ts` may use `Number(` only to turn its final bigint into the returned number (never on text).
  `fetch.ts` never names `globalThis.fetch` or `rejectUnauthorized: false`; `adapter.ts`,
  `archive.ts`, `units.ts` never call `fetch(`; no R1 module names a forbidden forecast host.

Resolutions: the brief's `parse(raw, entry)` is the module-level helper; the §3.3 `Parser.parse(src,
responses)` is the engine interface. Fixtures live in `test/fixtures/sources/meteoswiss/` (the §12.1
`oracle/fixtures/<key>/` layout arrives with the scheduler and pin milestone).

## Review 1 of R1 (tested in `test/unit/readers/review1.test.ts`)

Source: docs/oracle.md "R1 review additions" (before §3.6). These change the R1 contract above;
where they conflict, this section wins.

```ts
// fetch.ts additions
export const ROBOTS_FAIL_TTL_MS: 600000; // an unreachable robots.txt blocks the host for this long at most
export const ROBOTS_MAX_REDIRECTS: 5;
export const GET_DEADLINE_MS: 60000; // one deadline per get(), all hops and robots lookups together
export type LookupFn = (hostname: string) => Promise<string[]>; // resolved IP addresses
export interface RobotsEntry {
  fetched_at_ms: number;
  status: number; // 0 = unreachable (network error, timeout, redirect refused)
  body: string;
  error?: "timeout" | "network"; // set on failed entries
}
export type FetchErrorKind =
  "scheme" | "host" | "robots" | "redirect" | "timeout" | "too_large" | "network" | "address";
export function createFetcher(opts: {
  fetch: FetchFn;
  now: () => number;
  robots: RobotsCache;
  lookup: LookupFn; // required (tests inject it; production passes a DNS lookup)
  timeoutMs?: number; // per request, default FETCH_TIMEOUT_MS
  deadlineMs?: number; // per get(), default GET_DEADLINE_MS
  maxBytes?: number;
}): Fetcher;
export function isPublicAddress(ip: string): boolean;
// archive.ts
export function openArchive(stateDir: string, opts?: { fsyncDir?: (dir: string) => void }): Archive;
```

- **robots.txt.** A 200 is cached `ROBOTS_TTL_MS`; a 4xx allows everything (also cached 24 h). On a
  refresh that fails (timeout, thrown fetch, 5xx, refused redirect) while the cache holds a 200, that
  200 copy stays in the cache unchanged and is used (allow or `robots`). Without a 200 copy, the
  failure is cached as `{status: 0 or the 5xx, error}` for `ROBOTS_FAIL_TTL_MS` and the get returns
  `timeout` (robots request timed out) or `network` (anything else), never `robots`; at
  `fetched_at_ms + ROBOTS_FAIL_TTL_MS` robots.txt is requested again. A cached failed entry without
  `error` reports `network`. `robots` is returned only for a real disallow. Robots redirects
  (301/302/303/307/308) are followed up to `ROBOTS_MAX_REDIRECTS` hops, each `https:` and in
  `allowedHosts`; a 6th hop or a refused hop is never requested and makes robots.txt unreachable.
- **robotsAllowed.** Lines split on CRLF, LF or a lone CR. A `User-agent` value matches when its
  text up to the first `/` or space equals `PowMarketsOracle` case-insensitively
  (`PowMarketsOracle/1.0`, `powmarketsoracle (+x)`; not `PowMarketsOracleX` or `PowMarkets`);
  matching groups win over `*`.
- **Deadline.** `deadlineMs` bounds the whole `get()` (lookups, robots requests, every hop and body
  reads); exceeding it → `timeout`, even when each step is under `timeoutMs`.
- **Addresses.** Before every request (robots.txt and each hop) the fetcher calls
  `lookup(hostname)`; a rejection or an empty list → `network`; any address for which
  `isPublicAddress` is false → `address`, and that request is not sent. `isPublicAddress` is false
  for anything that is not an IPv4/IPv6 literal, 0.0.0.0/8, 10/8, 127/8, 169.254/16, 172.16/12,
  192.168/16, `::`, `::1`, fe80::/10, fc00::/7 and IPv4-mapped forms (`::ffff:a.b.c.d`) of the IPv4
  ranges. Production connects only to the addresses it checked (connect-time guard; not unit-tested).
- **Startup assertion** `assertTlsEnv(env)` also throws when `NODE_OPTIONS` contains
  `--use-openssl-ca`, `--use-system-ca` or `--use-bundled-ca`, or when any of `NODE_USE_SYSTEM_CA`,
  `NODE_USE_ENV_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (either case) is defined, whatever
  its value (empty included). `NO_PROXY` is allowed.
- **Archive.** `openArchive` creates a missing state dir with mode 0700; every directory it creates
  (`archive/`, fan-out dirs) is 0700; body files and `archive.sqlite*` files are 0600. After creating
  a directory it calls `fsyncDir(parent)`, and after each rename `fsyncDir(fan-out dir)` (default:
  open, fsync, close). On open, every file under `<state>/archive/` whose name contains `.tmp-` is
  deleted. `afterGap`'s `p` counts only rows with status 200 **and** a stored `parse` with
  `ok: true` (an unparsed or failed parse does not close a gap).
- **Engine strictness** (meteoswiss-nime@1): the `hns000d0` cell is not trimmed (any whitespace →
  `format`); no leading zeros (`0`, `0.5` allowed; `00`, `05`, `01.5` → `format`); a CR anywhere in a
  line other than the single CR of a CRLF ending → `format`; years outside 1900–2100 → `date`; more
  than 400 days between consecutive rows → `date`; more than 40,000 days (first to last date
  inclusive) → `date`.
- **Entry checks:** `encoding` exactly `latin1`, `markers.missing` exactly `[""]`, `decimal_comma`
  false, else `schema` (in `Parser.parse` and the helper). Test entries use `encoding: latin1`.
- **O23:** the module helper `parse(raw, entry)` returns `{ok: false, error: "schema"}` with
  `manual` in `detail` for `settlement: manual`; `Parser.parse` itself still ignores `settlement`.
- Changed earlier tests (spec change): robots 5xx/network now `network`, robots timeout `timeout`, a
  cached status-0 entry `network`; afterGap tests mark the closing fetch as parsed ok; `007` is no
  longer a valid cell; the purity test uses `Parser.parse` for the manual entry.

## Review 2 of R1 (tested in `test/unit/readers/review2.test.ts`)

```ts
// fetch.ts
export function createPinnedFetch(
  lookup?: LookupFn, // default systemLookup
  opts?: {
    ca?: string | Buffer; // tests only: trust this CA instead of the defaults
    port?: number; // tests only: default 443
    isAllowed?: (ip: string) => boolean; // tests only: default isPublicAddress
  },
): FetchFn;
export function assertTlsEnv(
  env: Record<string, string | undefined>,
  execArgv?: readonly string[], // default process.execArgv
): void;
// archive.ts: the SQLite DB runs in WAL mode
```

- **HIGH (crash).** A response whose status is outside 200–599 (e.g. `HTTP/1.1 999`, `600`) never
  throws inside the node:https callback: the returned promise rejects, so `get()` returns `network`
  and the process survives. The same for robots.txt (treated as unreachable → `network`). Tested in
  a child process against a local TLS server with the test-only cert in `test/fixtures/tls/`.
  Production code never passes `ca`, `port` or `isAllowed`.
- `isPublicAddress` is also false for 64:ff9b::/96 (NAT64), `::ffff:0:a.b.c.d` (SIIT) and 2002::/16
  (6to4) when the embedded IPv4 is not public, and for fec0::/10. Ordinary global IPv6 stays public.
- `assertTlsEnv` also throws when `execArgv` (or `NODE_OPTIONS`) contains `--use-openssl-ca`,
  `--use-system-ca`, `--use-bundled-ca`, `--tls-min-v1.0`, `--tls-min-v1.1`, `--tls-cipher-list…`
  or `--tls-keylog…`. `--tls-min-v1.3` and unrelated flags are fine.
- `openArchive` chmods an existing state dir to 0700; the DB uses `journal_mode=WAL`, and
  `archive.sqlite`, `-wal` and `-shm` are 0600 whatever the umask.

# Milestone R2a: national-station readers (GeoSphere, Météo-France, JMA, NOAA ACIS)

Imported by `test/unit/readers/{geosphere-klima,meteofrance-quot,jma-etrn,acis-stndata}*.test.ts`,
`r2a-registry.test.ts` and the shared battery `test/helpers/r2a-conformance.ts`. Source of truth:
docs/oracle.md §3.1/§3.2 (D21 pins: network → host, field, engine), §3.3, §3.4, "R1 review additions"
(strictness, date bounds), §3.6, §3.7, §4.1 (Météo-France day and lag), §11.2 (station-feed table), §12,
§15 (O3–O6, O12, O23). Same conventions and module shape as `meteoswiss-nime@1` (Milestone R1 and its
reviews). Fixtures: `test/fixtures/sources/{geosphere,meteofrance,jma,acis}/` (real recordings, see each
README; sha256 pinned in the backtests). Test entries are built in `test/helpers/readers-r2a.ts`
(automatic copies of the manual D21 entries of sources.yaml, corrected where the recording showed
otherwise); the real sources.yaml is not read.

## Common rules (all four engines)

Each engine lives in `oracle/src/engines/<name>/v1.ts` and exports at least:

```ts
export const ENGINE: "<name>@1";
export const engine: EngineDef; // ENGINES.get(ENGINE) === engine
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult;
// = engine.create(<the one valid extract>).parse(entry, [raw]); `settlement: manual` → schema, detail
// contains "manual" (O23); Parser.parse itself ignores `settlement`.
```

- `adapter.ts`: `ENGINES` holds exactly `meteoswiss-nime@1`, `geosphere-klima@1`, `meteofrance-quot@1`,
  `jma-etrn@1`, `acis-stndata@1` (any order). `parserFor` works for each.
- `create(extract)`: exactly the extract below (same keys, same values; deep equality) else throws an
  `Error` whose message contains `extract`. `id = parserId(ENGINE, extract)`.
- `requests(src, from, to)`: deterministic, depends only on `src` and the two `YYYY-MM-DD` dates; throws an
  `Error` when a date is not a real `YYYY-MM-DD` date or `from > to`, or when the entry's endpoint does not
  have the pinned form below.
- **Entry checks** in `Parser.parse` (and therefore the helper), before reading any response: response
  count wrong → `format` (first); `src.units` not the engine's unit → `units`; then each of these →
  `schema`: no `src.station`; `station.network` not the engine's network (§3.1 rule 1); `src.endpoint`
  host or path not the pinned one; `encoding`, `markers`, `decimal_comma` or `day` not exactly as listed.
- **Response checks**, per response, in this order: `status !== 200` → `http`; content type absent or its
  media type (before `;`, trimmed, case-insensitive) not the one listed → `schema`; empty body → `empty`.
- **Strictness** (R1 review additions): value cells are never trimmed (any whitespace → `format`); numbers
  follow §3.7 (`^\d{1,6}(\.\d{1,3})?$`) with no leading zeros (`0`, `0.5` allowed; `00`, `05`, `01.5` →
  `format`); a leading `-` on an otherwise valid number that is not a listed zero marker → `range`; a CR
  other than the single CR of a CRLF ending → `format`; dates are real Gregorian dates with years
  1900–2100 else `date`; dates strictly ascending (duplicate or step back → `date`); at most 400 days between
  consecutive rows and at most 40,000 days (first to last, inclusive) per response, else `date`.
- **Values**: `textToMm(cell, unit, { maxDailyMm: src.max_daily_mm })` (exact, floor once); over the bound →
  `range` for the whole response. Results: `{ day, mm, final }` (no `stamp` key) or
  `{ day, missing: true, reason }`; `days` ascending; a calendar date between two rows that has no row →
  `{ day, missing: true, reason: "absent" }`; `undated` absent. Any failure fails the whole response (for
  JMA: all responses) with no `days` key (O4). Same purity rules as R1 (no clock, no `fetched_at_ms`, URL
  or `settlement` dependence, no mutation, independent of `process.env.TZ`, identical in a fresh process).
- **Static**: the R1 static rules apply to every file under `oracle/src/engines/`, with one exception:
  files under `engines/meteofrance-quot/` may import `node:zlib` (gunzip only); no other `node:` import.

## `geosphere-klima@1` (`engines/geosphere-klima/v1.ts`)

```ts
export const HEADERS: readonly [
  "time,station,shneu_manu,shneu_manu_flag,substation",
  "time,station,shneu_manu,substation",
];
export const FLAG_CODES: readonly ["0", "10", "11", "12", "20", "21", "22"]; // GeoSphere code list q21
```

- extract `{ field: "shneu_manu" }`; network `geosphere`; unit `cm`; endpoint host
  `dataset.api.hub.geosphere.at`, path `/v1/station/historical/klima-v2-1d`; `encoding: utf8`;
  `markers: { zero: ["-1", "-1.0"], trace: [], missing: [""], not_final: [] }`; `decimal_comma: false`;
  `day: { tz: "UTC", ends_at: "06:00", label: "end" }`; content type `text/csv`.
- `requests` = `[{ url: "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag&station_ids=<station_id>&start=<from>&end=<to>&output_format=csv" }]`
  (the row dated D is the 24 h sum observed at 06 UTC D, so `from`/`to` are the day labels themselves).
- Body: decoded byte-wise (Latin-1, cannot throw); one leading UTF-8 BOM dropped; LF or CRLF; first line
  exactly one of `HEADERS` (else `schema`); must end with a line end (else `format`); no data line →
  `empty`; an empty line → `format`; cell count ≠ the header's → `format`; `station` ≠ `station_id` →
  `schema`; `time` exactly `YYYY-MM-DDT00:00+00:00` (else `date`); the day label is that date (**end**
  label: 06 UTC D−1 → 06 UTC D).
- `shneu_manu`: `""` → missing `blank`; `-1` or `-1.0` (documented "kein Schnee") → `{ mm: 0, final: true }`;
  otherwise a §3.7 number in cm. `shneu_manu_flag` (when present): `""` or one of `FLAG_CODES`, else
  `format`; the flag never changes the value (provisional values count, §4.1). `substation` is not read.

## `meteofrance-quot@1` (`engines/meteofrance-quot/v1.ts`)

```ts
export const HEADER: string; // the 88 column names of Q_*_autres-parametres, `;`-separated, as in the fixtures
export const MAX_INFLATED_BYTES: 33554432; // 32 MiB after gunzip
```

- extract `{ field: "HNEIGEF", flag: "QHNEIGEF", flag_ok: [0, 1] }`; network `meteofrance`; unit `cm`;
  endpoint `https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/Q_<dept>_latest-<Y-1>-<Y>_autres-parametres.csv.gz`
  (`<dept>` is `[0-9]{2}`, `2A`, `2B` or `97[0-9]`; consecutive years); `encoding: utf8`;
  `markers: { zero: [], trace: [], missing: [""], not_final: [] }`; `decimal_comma: false`;
  `day: { tz: "UTC", ends_at: "06:00", label: "start" }` (§4.1: 06 UTC D → 06 UTC D+1); content type
  `application/gzip`; `station_id` exactly 8 digits (else `schema`).
- `requests` = one URL: the endpoint's `Q_<dept>_` with `latest-<Y-1>-<Y>` where `Y` is the year of `to` + 2 days
  (never a `previous-…` or `avant-…` file).
- Body: must start with the gzip magic `1f 8b` (else `schema`: an HTML or XML error page); gunzip in `parse`
  (deterministic); a corrupt, truncated or CRC-failing stream → `format`; more than `MAX_INFLATED_BYTES`
  inflated → `format` (exactly the cap is fine); inflated empty → `empty`. Then decoded byte-wise; LF or
  CRLF; first line exactly `HEADER` (else `schema`); final line end required (`format`); no data line →
  `empty`; every data line (all stations) exactly 88 cells, no empty line (`format`).
- Only rows whose `NUM_POSTE` equals `station_id` are read; no such row → `schema`. Their `AAAAMMJJ` is
  `YYYYMMDD` (else `date`) and is the day label (**start** label).
- `HNEIGEF` `""` → missing `blank` whatever the flag. Otherwise a §3.7 number in cm and `QHNEIGEF`: `0` or
  `1` → `final: true`; `2`, `9` or `""` → `final: false` (§11.2 `not_final`: never pins; a later daily
  fetch may pin it once the flag is 0/1); any other flag text → `format`.

## `jma-etrn@1` (`engines/jma-etrn/v1.ts`)

```ts
export const FIELD: "降雪の深さの合計";
export const TABLE_HEAD: { readonly a1: string; readonly s1: string };
// exact text from `<table id=…tablefix1…>` up to (not including) the first data row, as in
// jma/daily_a1_48_0393_2026_11.html (a1) and jma/daily_s1_48_47610_2026_01.html (s1)
export const COLUMN: { readonly a1: 16; readonly s1: 17 }; // index of the snowfall-total <td> (0 = day)
export const CELLS: { readonly a1: 18; readonly s1: 21 }; // <td> per data row
```

- extract `{ field: "降雪の深さの合計" }`; network `jma`; unit `cm`; endpoint
  `https://www.data.jma.go.jp/stats/etrn/view/daily_a1.php?prec_no=<2 digits>&block_no=<4 digits>&…` or
  `…/daily_s1.php?prec_no=<2 digits>&block_no=<5 digits>&…` (the layout comes from the path);
  `encoding: utf8`; `markers: { zero: ["--"], trace: [], missing: ["///"], not_final: ["]"] }`;
  `decimal_comma: false`; `day: { tz: "Asia/Tokyo", ends_at: "00:00", label: "start" }` (JMA's 日界 is
  24時: the JST calendar day); content type `text/html`.
- `requests`: one per calendar month from `from`'s month to `to`'s month, ascending:
  `https://www.data.jma.go.jp/stats/etrn/view/daily_<a1|s1>.php?prec_no=<p>&block_no=<b>&year=<YYYY>&month=<MM>&day=&view=`
  (`M` without a leading zero, exactly as the fixtures were recorded; README agrees).
- `parse(src, responses)`: one or more responses, one month each, months strictly consecutive and
  ascending (else `date`); `[]` → `format`; `days` are all days of all months in order. Per page:
  UTF-8 (invalid → `schema`); exactly one `<h3…>` whose text matches
  `^[^<]+　(YYYY)年(M)月（日ごとの値）　主な要素$` (U+3000 spaces; else `schema`); `TABLE_HEAD[layout]`
  occurs exactly once (else `schema`) and is followed by data rows up to the next `</table>` (missing →
  `format`); every line there is one `<tr class="mtx" style="text-align:right;">…</tr>` with exactly
  `CELLS[layout]` `<td>` (else `format`); one row per day of the title's month, in order (else `date`).
  The day cell is `D` or
  `<div class="a_print"><a href="hourly_<layout>.php?prec_no=…&block_no=…&year=…&month=…&day=D&view=p1">D</a></div>`;
  `D` must equal the row number and a link's year/month the title's (else `date`); any other day cell
  (e.g. an `hourly_s1` link in an a1 page) → `format`. Every
  `prec_no=<p>&block_no=<b>` in the page must equal the endpoint's, and there must be at least one (else
  `schema`; the station anchor).
- The snowfall cell (`COLUMN[layout]`), per JMA's legend (`jma/remark.html`): `<n>` or `--` optionally
  followed by one space and `)` or `]`. `<n>` is a §3.7 number in cm; `--` (no phenomenon) is `0`. No
  suffix → `final: true`; ` )` (準正常値, up to 20% of the source data missing) and ` ]` (資料不足値) →
  `final: false` (never pin). `///` (欠測 or not
  observed) and `×` (欠測) → missing `not_measured`; `""` (空白) → missing `blank`; `#` (value withheld as
  doubtful) → missing `flagged`. Anything else → `format` (`12)`, `12  ]`, `*`, `@`, full-width digits …).

## `acis-stndata@1` (`engines/acis-stndata/v1.ts`)

- extract `{ field: "snow" }`; network `noaa-acis`; unit `in`; endpoint host `data.rcc-acis.org`, path
  `/StnData`; `encoding: utf8`; `markers: { zero: [], trace: ["T"], missing: ["M"], not_final: [] }`;
  `decimal_comma: false`; `day.label: "end"`, `day.ends_at` a whole hour `HH:00` (the COOP observation
  hour) and `day.tz` a fixed-offset `Etc/GMT+N` zone (the station's standard time); content type `application/json`.
- `requests` = one GET (§3.3 is GET-only; ACIS accepts `params=` on GET):
  `https://data.rcc-acis.org/StnData?params=` +
  `encodeURIComponent(JSON.stringify({ sid: station_id, sdate: from, edate: to, elems: [{ name: "snow", add: "t" }], meta: ["name", "sids"] }))`
  (key order as written).
- Body: UTF-8 (invalid → `schema`); not valid JSON (e.g. truncated) → `format`; the top level must be an
  object with exactly the keys `meta` and `data` (an `{"error": …}` reply → `schema`); `meta.sids` an array
  of strings, one of which has the id part (before the space) equal to `station_id` (else `schema`);
  `data` an array (empty → `empty`) of `[date, [value, obs]]` items (any other shape → `format`): `date`
  `YYYY-MM-DD` (else `date`), `value` a string, `obs` an integer 0–24 (else `format`).
- `value`: `T` → `{ mm: 0, final: true }`; `M` → missing `not_measured`; the accumulated/flagged forms `S`
  and `<x>A` with `<x>` = `T`, `M`, `S` or digits `\d+(\.\d+)?` → missing `flagged` (never range-checked,
  never fatal: `90.0A` is flagged, not `range`); a §3.7 number in inches → `{ mm, final: true }` (e.g.
  `11.5` → 292); anything else → `format`.
- `obs` (ACIS "time of observation", local standard time): the day ends at the observation hour, so a
  value counts only when `obs` equals the hour of `day.ends_at` (`24` matches `00:00`); `obs` `0` (ACIS: hour
  not recorded, e.g. GHCN-D history) or another hour → missing `flagged`.
- `export function parseBacktest(raw, entry): ParseResult` — the backtest-only parser version (§12.1): the
  same as `parse` except that `obs` `0` counts as the entry's hour (history without an hour). Never
  registered in `ENGINES`, never named in sources.yaml, never used by signers; only the backtests use it.

Resolutions (R2a): Météo-France flags other than 0/1 are `final: false` (§11.2 says `not_final`; the
brief's "missing" means the same for pinning, O3). JMA `)` is not final (R2a review).
`×`, blank and `#` are JMA-documented missing forms handled inside the engine (the frozen `markers` keep
the sources.yaml spelling). ACIS is fetched with GET (`params=`), not POST. The ACIS observation hour comes
from StnData `add: "t"` (StnMeta has no observation-time field); the recording shows Brighton 427846 at
10 and Alyeska 500243 at 6 (sources.yaml assumes 08:00 for both). Changed earlier tests (spec change):
`adapter.test.ts` registry now lists the five engines; `static.test.ts` allows `node:zlib` under
`engines/meteofrance-quot/` only.

## Review 1 of R2a (tested in the R2a test files, "R2a review" tests)

Source: docs/oracle.md "R2a review additions" (before §3.6). Where this conflicts with the R2a sections
above, this section wins (they have been updated to match).

- **Météo-France:** file year = year of `to + 2 days` (`to` 2026-12-30 or 12-31 → `latest-2026-2027`;
  12-29 → `latest-2025-2026`). The body must be exactly one gzip member: a second member (even an empty
  one) or any byte after the first member's trailer (zeros, garbage) → `schema`; a trailer whose CRC32 or
  ISIZE does not match stays `format`. Department `[0-9]{2}|2A|2B|97[0-9]` (else `schema`, and `requests`
  throws).
- **ACIS:** `day.tz` must be `Etc/GMT+N` (`America/Denver`, `America/Anchorage`, … → `schema`); test entries:
  Brighton `{ tz: "Etc/GMT+7", ends_at: "10:00", label: "end" }`, Alyeska `{ tz: "Etc/GMT+9", ends_at:
"06:00", label: "end" }`; across the March DST change every measuring day stays 24 h. `obs` `0` →
  missing `flagged` in `parse`; the recorded history (all `obs` 0) is backtested with `parseBacktest`.
  Accumulated/flagged forms as above (`TA`, `MA`, `SA`, `01.0A` → `flagged`; `A`, `1.2 A`, `1.2AA` →
  `format`).
- **JMA:** ` )` not final; ` ]` not final; `///`, `×`, blank missing; `#` flagged; `--` 0. The title's
  year and month must equal the `year` and `month` query parameters of `raw.url` (the month requested;
  missing or different → `schema`) — so `parse` reads `raw.url` for JMA only. The station anchor matches
  `prec_no=<p>&block_no=<b>` and `prec_no=<p>&amp;block_no=<b>`. Requests use `month=<M>` without a
  leading zero, as recorded. At most 40,000 days per parse across all responses (else `date`).
- **GeoSphere:** a flag of `0` or blank (unchecked) is final (guard test).
- Changed earlier tests (spec change): MF request-year test renamed; JMA `)` cases and goldens (Yuzawa
  recomputed), request URLs without leading zero, the harness purity test varies only `final_url` for JMA;
  ACIS obs-0 cases, `TA`/`MA`/`SA` no longer `format`, the old `-1.0A` → `range` case removed, backtests
  use `parseBacktest`, test entries on `Etc/GMT+N`.

# Milestone R2b: resort-page readers (json-path, html-fields, text-regex)

Imported by `test/unit/readers/{r2b-stamp,json-path,html-fields,text-regex,resort-snapshots,r2b-registry}.test.ts`
and the shared battery `test/helpers/r2b-conformance.ts`. Source of truth: docs/oracle.md §3.2 (item 4a), §3.3
(engines, `json_after`, fail closed, missing is not zero), §3.4 (items 2–5, D20), §3.5–§3.7 (R1 and R2a review
additions: strictness), §3.9 (`report.field`, `report.stamp`, `report.tz`, `publish_lag_min`), §11.1, §12, O3–O6,
O23. Same conventions as R1/R2a. Fixtures: `test/fixtures/sources/resorts/` (real pages recorded once on
2026-11-30, README with sha256; `sources.r2b.yaml` holds the test-only automatic entries, loaded with
`parseSourcesText`; the live sources.yaml stays manual). `csv-columns@1` is not part of R2b (no verified resort
publishes CSV).

## `oracle/src/adapter.ts` (changed)

```ts
export type ParseResult =
  | { ok: true; days: DayValue[]; undated?: true; intraday?: true; stamp?: string }
  | { ok: false; error: ParseErrorKind; detail: string };
```

- `ENGINES` holds exactly the five R2a engines plus `json-path@1`, `html-fields@1`, `text-regex@1`.
- A **rolling report** result (an entry with a `stamp` field) always carries the top-level `stamp` (the stamp text
  as printed, see below) and exactly one of: `days` = one value for the measuring day; `days: []` +
  `intraday: true` (§3.4 item 2: outside the stamp window, never pinned); `days: []` + `undated: true` (§3.4
  item 5: no year puts a year-less stamp within 48 h). A value carries `stamp` too (`{ day, mm, final: true,
stamp }`); a missing value is `{ day, missing: true, reason }` (no `stamp` key).
- A **series** result (json-path `rows`) has no `stamp`, `intraday` or `undated` key anywhere.

## Stamps (`oracle/src/engines/common.ts`, pure, no `Intl`/`Date` in engine files)

```ts
export const STAMP_FUTURE_MS: 600000; // 10 min (§3.4 item 4)
export const STAMP_MAX_AGE_MS: 172800000; // 48 h (§3.4 items 4, 5)
export const ZONE_ABBREVIATIONS: Readonly<Record<string, readonly (readonly [number, boolean])[]>>;
// abbreviation → allowed [UTC offset in minutes east, on daylight time]
export function checkStampFormat(format: string, opts?: { dateOnly?: boolean }): void; // throws Error /format/
export type StampOutcome =
  | { kind: "day"; day: string } // the measuring-day label L, YYYY-MM-DD
  | { kind: "intraday" }
  | { kind: "undated" }
  | { kind: "fail"; error: "date" | "schema"; detail: string };
export function stampDay(
  src: SourceEntry,
  format: string,
  text: string,
  fetchedAtMs: number,
): StampOutcome;
```

**Format language.** Tokens, read greedily longest-first: `YYYY` (4 digits), `MM` `DD` `HH` `hh` `mm` `ss`
(exactly 2 digits), `M` `D` (1–2 digits, no leading zero), `H` (0–23, no leading zero), `h` (1–12, no leading zero),
`SSS` (3 digits, fraction ignored), `MMMM`/`MMM` (English month name / its first 3 letters, exact case), `dddd`/`ddd`
(English weekday / first 3 letters; must agree with the date, else `date`), `A` (`AM`/`PM`), `a` (`am`/`pm`), `Z`
(a zone abbreviation, `[A-Z]{1,5}`), `ZZ` (`±HH:MM`). `[…]` is literal text (no nesting); every other non-letter
character, including any non-ASCII text such as `更新`, is literal and must match exactly (one space matches one
space). An ASCII letter outside `[…]` that does not start a token, an unclosed `[`, a stray `]`, a repeated token,
two month or two hour tokens, `h`/`hh` without `A`/`a`, `H`/`HH` with `A`/`a`, `ss` without `mm`, `SSS` without `ss`,
or an empty format → `checkStampFormat` throws. A **full** format (the default) needs a month, a day, an hour and
`mm`; a **date-only** format (`dateOnly: true`, D20) has a month, a day and `YYYY` and no time or zone token. So a
time-only format is refused either way (D20). The year may be omitted in a full format (§3.4 item 5).

**`stampDay`** (entry: `report.tz` or else `src.tz`; `report.stamp_kind` default `full`; `report.stamp_window`):

1. `schema`: no `src.report`; `src.day.label` not `end`; the format invalid for the entry's kind (a date-only
   format on a `full` entry or the reverse); `full` with no `stamp_window`, or its start not before its end.
2. The whole text must match the format, else `date`. Out-of-range parts (month 13, `25:00`, `:60`, day 32,
   30 February, a year outside 1900–2100) → `date`; a weekday that disagrees with the date → `date`.
3. A missing year is the unique year (of the fetch's local year −1, 0, +1) that puts the stamp in
   `[fetched − 48 h, fetched + 10 min]` (date-only: on the local fetch date or the day before); none → `undated`.
   The day and month always come from the text.
4. The local time is in `report.tz`. `ZZ` must equal the zone's UTC offset at that instant (else `schema`). `Z`
   must be a key of `ZONE_ABBREVIATIONS` with a pair `[offset, dst]` equal to the zone's offset at that instant
   and whether the zone is then on daylight time (its offset is above the smaller of its offsets on 1 January
   and 1 July of that year); otherwise `schema`. Pairs: `PST` [−480, false], `PDT` [−420, true], `PT` both;
   `MST` [−420, false], `MDT` [−360, true], `MT` both; `CST`/`CDT`/`CT` (−360/−300), `EST`/`EDT`/`ET`
   (−300/−240), `AKST`/`AKDT` (−540/−480), `HST` [−600, false], `JST` [540, false], `UTC`/`GMT` [0, false]. So `PT`
   or `PDT` in Denver in winter (−420 but standard time) and `PDT` in Phoenix are `schema`; an unknown
   abbreviation is `schema`. A zone-less local time in a DST gap → `date`; in a fold → the earlier instant (an
   abbreviation picks the instant it names).
5. Full: instant more than `STAMP_FUTURE_MS` after `fetched_at_ms` → `date` (detail contains `future`); more than
   `STAMP_MAX_AGE_MS` before it → `date` (detail starts `stale_stamp:`); exactly 10 min ahead or 48 h old is
   fine. Then the printed local time `t` with `from ≤ t < to` (seconds count; `from` inclusive, `to` exclusive) →
   `{ kind: "day", day: <printed local date> }`, else `intraday`.
6. Date-only: printed date `L` after the local fetch date → `date` (`future`); more than 1 day before it → `date`
   (`stale_stamp:`); else `{ kind: "day", day: L }` (the learned-window pin rule of D20 is the signer's).

## Common rules (the three engines)

Each lives in `oracle/src/engines/<name>/v1.ts` and exports `ENGINE`, `engine: EngineDef` and
`parse(raw, entry)` = `engine.create(entry.parser.extract).parse(entry, [raw])`; the helper returns `schema` for
`settlement: manual` (detail contains `manual`), for an entry whose `parser.engine` is another engine, and for an
extract `create` refuses (detail contains `extract`). `create(extract)` throws an `Error` whose message contains
`extract` on any unknown or missing key, wrong type, bad path, bad selector, bad pattern or bad stamp format;
`id = parserId(ENGINE, extract)`; `requests(src, from, to)` = `[{ url: src.endpoint }]`.

`Parser.parse(src, responses)`, first failure wins, any failure fails the whole response with no values:

1. `responses.length !== 1` → `format`.
2. Entry (`schema`): `encoding` not `utf8`. Rolling: no `report`, `report.field` not `"value"`,
   `report.stamp` not `"stamp"`, `day.label` not `end`, a `full` entry without a valid `stamp_window`. Series:
   a `report` block present.
3. `status !== 200` → `http`; media type (before `;`, trimmed, case-insensitive) not the engine's → `schema`
   (json-path `application/json`, or `text/html` with `json_after`; html-fields `text/html`; text-regex
   `text/plain`); a `charset` parameter other than `utf-8` (case-insensitive) → `schema`; empty body → `empty`.
4. Strict UTF-8 (one leading BOM dropped); invalid → `schema`.
5. Structure and anchors → `schema`; json-path `unit` → `units`; value; stamp; mapping (`stampDay`).

**Value text** (an HTML text/attribute, a JSON string, a regex capture): the optional `match` (anchored `^…$`,
exactly one capturing group, compiled with the `u` flag) is applied first — no match → `format`; then the
entry's markers on the result exactly: `markers.missing` → missing (`""` → `blank`, any other text →
`not_measured`), `markers.not_final` → missing `flagged`, `markers.zero`/`markers.trace` → `{ mm: 0 }`; then the
strict §3.7 number (no trimming, no leading zeros, `decimal_comma` honoured, negative → `range`, over
`max_daily_mm` → `range`, anything else → `format`) in the entry's `units`. A value is never 0 by default (O3).

**Stamp text**: the field located as for values, `match` (no match → `date`), then `stampDay`. A stamp that
cannot be found (no match, no such sibling or attribute, absent JSON key, no line) → `date`; found more than once
or of the wrong JSON type → `schema`. The `stamp` reported is the text handed to `stampDay`.

## `json-path@1`

```ts
export const MAX_EMBEDDED_JSON: 1048576; // UTF-16 code units from `{` to its `}` inclusive
export const MAX_JSON_DEPTH: 64;
```

- Rolling extract: `{ value: { path, type: "string"|"number", match? }, stamp: { path, format, match? }, unit?:
{ path, equals }, anchors?: { "<path>": "<string>", … }, json_after? }`. Series extract: `{ rows, day: { path,
format }, value: { path, type }, anchors?, json_after? }` (`day.format` date-only with a year; no `unit`;
  `match` only with `type: "string"`).
- **Paths** (JSONPath-lite): `$` (document) or `@` (the current row; only inside `rows`) followed by ≥ 1 segments:
  `.name` (`[A-Za-z_][A-Za-z0-9_]*`), `["…"]` (a JSON string literal) or `[n]` (`0` or no leading zero). Nothing
  else (no `*`, `..`, filters, slices, negative indexes, single quotes). `rows` and anchor paths start with `$`.
- **JSON**: strict RFC 8259 (no comments, trailing commas, NaN, single quotes, raw control characters, leading
  zeros, `+`); one value with only whitespace around it; a duplicate key in any object, nesting deeper than
  `MAX_JSON_DEPTH`, or a key `isModeled` with value `true` anywhere (§3.2 item 4a) → `schema`. Numbers are kept as
  their text (no float): a `number` value goes to §3.7 as written (`1e2` → `format`, `-1` → `range`, `4.0` fine).
- **`json_after`**: the decoded body must contain the literal exactly once (a second occurrence anywhere →
  `schema`), immediately followed by `{`; the object ends at its matching `}` (counting `{`/`}` outside strings;
  a `"` inside a string only ends it when not escaped by `\`); no end, or more than `MAX_EMBEDDED_JSON` code units
  → `schema`; that substring must be strict JSON (else `schema`). Bytes after it are not read.
- Value: path absent, or a JSON type other than the declared one → `schema`; JSON `null` → missing
  (`not_measured`) when `markers.missing` holds `"null"`, else `format`. Anchors: each path must hold a JSON string
  equal to the given text (else `schema`). `unit.path` absent or not a string → `schema`; ≠ `equals` → `units`.
  Stamp: absent → `date`; not a string → `schema`.
- Series: `rows` must be an array (else `schema`; `[]` → `empty`) of objects (else `schema`); each row's `day`
  is a string in `day.format` (absent/not a string → `schema`; no match or not a real date → `date`) and is the day
  label; the R1 date rules (ascending, duplicate, 400-day gap, 40,000 days, 1900–2100 → `date`; calendar gaps →
  `absent`). Values `{ day, mm, final: true }` (no `stamp`).

## `html-fields@1`

```ts
export const VOID_ELEMENTS: readonly string[]; // area base br col embed hr img input link meta source track wbr
export const RAW_TEXT_ELEMENTS: readonly string[]; // script style
```

- Extract: `{ value: Field, stamp: Field & { format }, anchors?: Step[][] }` with `Field = { path: Step[] (1–8),
sibling?: Step & { dir: "next"|"prev" }, attr?: string, match? }` and `Step = { tag, attrs?: { name: value },
text?, has?: Step }` (`has` one level only; `tag` and attribute names lower case).
- **Reader** (deterministic, no scripts, never fails on markup): tag and attribute names are ASCII
  case-insensitive; attribute values `"…"`, `'…'`, unquoted or absent (`""`); a duplicate attribute keeps the
  first. Comments, `<!…>` and `<?…>` are skipped; the content of `script`/`style` is raw text that is neither
  parsed nor part of any text; void elements have no children (`/>` on any other element is ignored, Review 1); an end tag closes the nearest
  open element of that name and everything inside it, and is ignored when none is open; no other implied end
  tags. Entities in text and attribute values: `&#N;`, `&#xH;` (0, surrogates, > U+10FFFF → U+FFFD) and `&amp;
&lt; &gt; &quot; &apos; &nbsp; &ndash; &mdash; &lsquo; &rsquo; &ldquo; &rdquo; &hellip; &deg; &times;
&middot;`; anything else, or without `;`, stays literal.
- **Text** of an element: its decoded descendant text in order, `<br>` counting as one space, runs of ASCII
  whitespace (TAB LF FF CR SPACE) collapsed to one space and trimmed (NBSP is not whitespace).
- **Matching**: a step matches an element with that tag, every listed attribute present with exactly that value
  (whole-string, case-sensitive; `class` is not split), text exactly `text` when given, and at least one
  descendant matching `has` when given. Step 1 is searched among all elements, step k among the strict
  descendants of step k−1's element; every step must match **exactly one** element (nested matches count). Then
  `sibling`: the one element sibling in `dir` that matches it (two or more → `schema`, Review 1). `attr` reads that
  attribute (exact decoded value), else the element's text (a value element must hold no child element, Review 1).
- Value not located (0 or ≥ 2 at a step, no sibling, no attribute) → `schema`; anchors: each path must locate
  exactly one element, else `schema`.

## `text-regex@1`

- Extract: `{ value: { pattern }, stamp: { pattern, format }, anchors?: string[] }` (non-empty list of
  non-empty lines).
- Lines: the text split on LF; one CR before an LF is dropped; any other CR → `format`. No final line end is
  required. Each anchor must equal exactly one line (else `schema`). The value pattern must match exactly one
  line (0 or ≥ 2 → `schema`); the stamp pattern: 0 lines → `date`, ≥ 2 → `schema`. The capture group is the text.

## Resolutions (R2b)

Extract key names are fixed (`value`, `stamp`), so `report.field: value` and `report.stamp: stamp`. Window edges:
`from` inclusive, `to` exclusive. Stamps without a zone are local in `report.tz`; an abbreviation must name both the offset and the
standard/daylight state in effect (generic `MT`/`PT`/… name either state of their family); an unknown one is `schema`. Year completion uses the 10-minute
future tolerance too. JSON `null` needs a `"null"` missing marker. A missing stamp is `date`, an ambiguous one
`schema`. html `sibling` skips non-matching siblings (an inch cell may sit between); since Review 1 exactly one may match.
`has` was added for Lake Louise (Upper and Mid blocks share their markup). Changed earlier tests (spec change):
`adapter.test.ts` and `r2a-registry.test.ts` list the eight engines, and the
"engine that is not registered" case in `adapter.test.ts` now uses `csv-columns@1` (json-path@1 is registered).

## Review 1 of R2b (tested in `test/unit/readers/r2b-review1.test.ts`)

Source: docs/oracle.md "R2b review additions" (before §3.6). Where this conflicts with the R2b sections above,
this section wins.

- **HTML work budget.** Every element visit (text extraction, `has` scans, step searches) is charged to one budget
  per parse and each element's text is computed at most once; over budget → `schema`. Regression: the Lake Louise
  fixture extract on 580 chains of 255 nested `<div data-snowfall>` around 255 nested `<b>` (≈ 4.7 MB) and a
  `{ tag: "div", has: { tag: "div", text } }` step on 300 × 500 nested divs (150,000 elements) both return
  `schema` in under 1 s; the real Lake Louise page still parses. (The budget value is not exported.)
- **Patterns** (`text-regex` patterns and every `match`): `^…$`, exactly one capture group, no top-level `|`
  (alternation inside a group is fine), no back-references (``, `\k<n>`), no look-around, no nested quantifiers
  (`?`, `*`, `+`, `{m,n}` all count), and no two adjacent unbounded quantifiers whose sets can overlap, where
  "adjacent" skips anything that can match empty (`(.*)\s*`, `(\S*)\S*`, `(\d*) *\d*`, `(\S{0,9})\S*`,
  `(a?)a*` are refused); else `create` throws (`extract`). An escaped backslash before the final `$` (`\$`) is
  the anchor; an escaped `$` (`\$`) is not. A group that did not take part in the match is "no match"
  (text-regex: that line does not count, so usually `schema`; `match` → `format`).
- **4,096 characters:** any text-regex line, or any text a `match` is applied to, longer than 4,096 characters →
  `schema` for the whole response (exactly 4,096 is fine).
- **Stamp window vs ends_at (loader, `parseSourcesText`):** an entry with `report.stamp_window` needs
  `from ≥ ends_at − 60 min` and `to ≤ ends_at + 8 h` (local times; the error names `stamp_window`). Tested on
  automatic entries. Fixture changes: windows tightened, Teine `ends_at: "08:00"` with window 07:00–11:00,
  Tomamu moved to `test/fixtures/sources/resorts/sources.refused.yaml` (its first draft is refused), parser ids of
  Snowbasin, Wolf Creek, Sun Valley and Lake Louise re-pinned (see the fixtures README).
- **Year-less stamp in a DST gap** → `date` (not `undated`).
- **Modelled data (§3.2 item 4a):** any key matching `is_?modeled` case-insensitively with a truthy JSON value
  (`true`, a non-empty string, a non-zero number, an object or array), or a `provider` string naming a forecast
  service (`snow-forecast`, `open-meteo`, …, case-insensitive), anywhere in the document → `schema`. `false`, `0`,
  `null` are not the flag. (Earlier test changed: `"isModeled":"true"` is now `schema`.)
- **HTML parity:** comments end as in WHATWG (`<!-->`, `<!--->` are whole comments; `--!>` ends a comment); `/>` on
  a non-void element is ignored (`<td class="value"/>5</td>` holds 5); the content of `title`, `textarea`, `xmp`,
  `noscript`, `template` is text, never markup (a stamp or block inside them is not matched); named entities are
  own keys of the table only (`&toString;`, `&valueOf;`, `&constructor;`, `&__proto__;`, `&hasOwnProperty;` stay
  literal); a value element read as text must hold no child element (`5<sup>1</sup>`, `<b>5</b>`, a `<script>`, a
  `<br>` → `schema`; an empty element is still missing `blank`; `attr` reads ignore the content); a `sibling` with
  two or more matching candidates in its direction → `schema`. `RAW_TEXT_ELEMENTS` stays `script`, `style`.
- Changed earlier tests (spec change): html-fields "text joins descendants", the script-inside-value case, the
  `<i/>` case, the nested-match guard and the inch-cell case use single text nodes or now expect `schema`; the
  Tomamu block moved to the review file; the Wolf Creek unit case became value-span cases; resort-snapshots marks
  Tomamu `refused` and re-pins four parser ids; json-path `"isModeled":"true"` → `schema`.

# Milestone C: checker core (schedule, pins, settlement, prune, display feed)

Imported by `test/unit/checker/*.test.ts` (helpers in `test/helpers/checker.ts`). Source of truth: docs/oracle.md
§2, §3.4 (dated values, measuring days, D20), §3.5 (D24 cadence, archive, D23 retention, gaps), the R1/R2a/R2b
review additions before §3.6, §3.8, §4.1–§4.5, §4.7 (D22), §5, §9 (alert subjects), §13.3 (feed), §15 (O2, O3,
O6, O11, O16–O19, O23), §16, §17 and SPEC.md §6.3. Out of scope (milestone S): the signer process, IPC, signing,
chain reads, the keeper, systemd. Conventions as before: ESM TypeScript, `.ts` import extensions, wall clocks
injected as `now: () => number` in **milliseconds**, chain times (`window_start`, `window_end`,
`observed_until`, `dispute_deadline`, chain now) as `bigint` **seconds**. Every test is offline (throwing
`globalThis.fetch`). Snapshot sequences replay the real recordings of `test/fixtures/sources/**` (MeteoSwiss
`ogd-nime_zer_d_recent.csv` cut at a date, the Snowbird, Whistler and Alta pages with their stamp/value text
edited in memory), archived with `archive.ts` and parsed with the released engines (`parserFor`). Alert subjects
use the signer index `0`, `1` or `2` as `<i>`.

## `oracle/src/schedule.ts` (pure: no clock, I/O, `Math.random` or env; D24, §3.5)

```ts
import type { MeasuringDay } from "./days.ts";
import type { SourceEntry } from "./sources.ts";
export const QUARTER_MS: 900000;
export const HOUR_MS: 3600000;
export const LEARN_SPAN_MS: 1209600000; // 14 days of stamps
export const LEARN_MIN_OBSERVATIONS: 3;
export const WINDOW_HALF_MIN: 60;
export const WINDOW_MOVED_MIN: 30;
export const NO_DATA_TIMEOUT_MS: 259200000; // 72 h
export interface UpdateWindow {
  median_min: number; // local minute of day 0…1439
  from_min: number; // (median − 60) mod 1440, inclusive
  to_min: number; // (median + 60) mod 1440, exclusive
}
export function learnUpdateWindow(
  src: SourceEntry,
  observedMs: readonly number[], // page-stamp instants (full) or page-change instants (date-only, D20)
  nowMs: number,
): UpdateWindow | null;
export function windowMoved(prev: UpdateWindow | null, next: UpdateWindow | null): boolean;
export function dayEndMs(day: MeasuringDay, label: string): number; // end instant of the labelled day
export function expectedDay(src: SourceEntry, atMs: number): string;
export type SlotKind = "recording" | "fetch_at" | "retry" | "hourly" | "window";
export interface Slot {
  at_ms: number;
  kind: SlotKind;
  day?: string; // fetch_at and retry only: the expected day of the fetch_at slot that started the chain
}
export interface ScheduleCtx {
  learned: UpdateWindow | null; // resort sources (enabled)
  markets: readonly { window_end: bigint; final: boolean }[]; // markets naming the source (primary or backup)
  hasDay: (day: string) => boolean; // this signer holds a pin for (source, day)
}
export function nextSlot(src: SourceEntry, ctx: ScheduleCtx, afterMs: number): Slot | null;
```

- **Learned window.** Local zone `src.report?.tz ?? src.tz`. Only instants with `nowMs − LEARN_SPAN_MS ≤ t ≤
nowMs` count; fewer than `LEARN_MIN_OBSERVATIONS` → `null`. Each instant becomes its local minute of day
  (seconds dropped, DST-aware); the median is the **lower median** of the sorted minutes (index `⌊(n−1)/2⌋`); the
  window is `[median − 60, median + 60)` in local minutes, modulo 1440 (a minute `m` is inside iff
  `(m − from_min) mod 1440 < 120`). `windowMoved` is true iff both are non-null and `|Δ median_min| > 30`
  (exactly 30 is not a move); the caller raises `update_window_moved`.
- `dayEndMs`: `label: end` → the label date at `ends_at` in `day.tz`; `label: start` → the next date at
  `ends_at` (same instants as `windowDays`). `expectedDay`: the latest label `d` with `dayEndMs(d) +
publish_lag_min·60000 ≤ atMs` (`publish_lag_min` default 0).
- **`nextSlot`** returns the first slot with `at_ms > afterMs`, or `null`. Slots are exact instants (the 0–30 s
  per-signer jitter is added by the runner, milestone S).
  - `settlement: manual` → always `null` (O23). `retired` → scheduled like `enabled`, but only slots with
    `at_ms <` the latest `window_end·1000 + NO_DATA_TIMEOUT_MS` of its markets with `final: false`; none → `null`.
  - `recording` (any kind): every instant that is a multiple of `QUARTER_MS`, kind `recording`.
  - `enabled` station with `fetch_at`: each `"HH:MMZ"` every UTC day, kind `fetch_at`, `day = expectedDay(src,
slot)`. A fetch_at slot `s` whose day `d` has `hasDay(d) === false` starts a **retry chain** `s + k·HOUR_MS`
    (k ≥ 1, kind `retry`, `day = d`) that runs while `hasDay(d)` is false and `r < max(next fetch_at slot after
s, max over markets with final: false of window_end·1000 + NO_DATA_TIMEOUT_MS)`. `hasDay` is read at call
    time, so a chain ends as soon as the day is pinned. Several chains or a fetch_at slot at the same instant
    give one slot; `fetch_at` wins over `retry`, an earlier-started chain's `day` wins between retries.
  - `enabled` without `fetch_at`: every whole UTC hour (kind `hourly`), plus, when `ctx.learned` is not null,
    every `QUARTER_MS` instant whose local minute of day is inside the learned window (kind `window`; an
    on-the-hour instant inside the window is one slot of kind `window`). DST: the window is local, so its UTC
    slots move with the offset; in a fold both local passes are inside.

## `oracle/src/pins.ts` (§4.1, §3.4 item 3a, §3.5 gaps; `node:sqlite`)

```ts
import type { Archive } from "./archive.ts";
import type { UpdateWindow } from "./schedule.ts";
import type { SourceEntry } from "./sources.ts";
export interface Pin {
  source_id: number;
  day: string;
  mm: number;
  fetch_id: number;
  body_sha256: string;
  parser_id: string;
  pinned_at_ms: number;
  after_gap: boolean;
}
export interface Revision {
  source_id: number;
  day: string;
  mm: number;
  stamp: string | null;
  fetch_id: number;
}
export type PinAlert =
  | { kind: "source_revision"; subject: string; source_id: number; day: string; mm: number }
  | { kind: "stale_value"; subject: string; source_id: number; day: string };
export type HoldReason = "not_final" | "lag" | "before_window" | "no_window" | "stale";
export interface IngestResult {
  skipped: null | "duplicate" | "manual" | "clock_skew" | "parse_failed";
  pinned: Pin[];
  revisions: Revision[]; // rows added by this call
  held: { day: string; reason: HoldReason }[]; // unpinned days with a value that did not qualify
  alerts: PinAlert[]; // alerts first raised by this call
}
export interface SeriesRow {
  raw_data_hash: string;
  market: string;
  series_text: string;
  fetch_ids: number[];
}
export interface PinStore {
  ingest(
    src: SourceEntry,
    archive: Archive,
    fetchId: number,
    ctx: { clockOk: boolean; learned?: UpdateWindow | null },
  ): IngestResult;
  get(sourceId: number, day: string): Pin | undefined;
  list(sourceId: number): Pin[]; // ascending day
  revisions(sourceId: number): Revision[]; // ascending day, then first-seen order
  alerts(): PinAlert[]; // every alert ever raised, in order
  putSeries(row: SeriesRow): void;
  getSeries(rawDataHash: string): SeriesRow[];
  close(): void;
}
export function openPinStore(
  stateDir: string,
  opts: { signerIndex: number; now: () => number },
): PinStore;
```

- Storage `<state>/pins.sqlite` (0600, WAL), surviving `close()` + reopen. Tables (at least) `pins` (PRIMARY KEY
  `(source_id, day)`), `revisions`, `alerts` (unique subject), `ingested` (fetch ids), `series`, and the date-only
  sightings. Everything one `ingest` writes is one transaction.
- `ingest` reads the fetch row with `archive.getFetch(fetchId)`: unknown id, `source_id ≠ src.id`, a row whose
  `parse` is `null`, or a body that `archive.readBody` cannot return (O11) → throws, writes nothing. Then in
  order: `settlement: manual` → `skipped: "manual"`, nothing written (O23); id already ingested →
  `"duplicate"` (restarts never re-pin); `clockOk: false` → `"clock_skew"`, nothing written and the id not
  marked; `parse.ok === false` → `"parse_failed"` (no values, O4). Otherwise the id is marked ingested and each
  `DayValue` is examined (undated and intraday results carry no days, so they never pin, O3):
  - `missing` → ignored. A day already pinned: a value whose `mm` differs from the pin → one `revisions` row per
    `(source, day, mm)` (stamp = the value's `stamp`, else the result's `stamp`, else `null`) and one
    `source_revision` alert, subject `source_revision:<i>:<source_id>:<day>:<mm>`; the pin never changes (O2).
  - Unpinned day: `final: false` → held `not_final`. **Series** entries (no `report.stamp`): pinnable iff
    `fetched_at_ms ≥ dayEndMs(day) + publish_lag_min·60000`, else held `lag`. **Rolling full-stamp** entries:
    the engine only dates a value whose stamp is in the stamp window, so the value is pinnable (no lag rule).
    **Date-only** entries (`report.stamp_kind: date-only`, D20): no `ctx.learned` → held `no_window`;
    `fetched_at_ms` before the instant of local date `day` at `learned.from_min` (zone `report.tz ?? tz`) →
    held `before_window`; the **stale guard**: `mm ≠ 0` and `mm` equals the value of the most recent (by
    `fetched_at_ms`) ingested ok snapshot of this source whose printed day is earlier than `day` → held
    `stale` and one `stale_value` alert per (source, day), subject `stale_value:<i>:<source_id>:<day>`; else
    pinnable. Every ok date-only snapshot is remembered as a sighting (pinned or not).
  - A pinnable value becomes `Pin { mm, fetch_id, body_sha256, parser_id: parserFor(src).id, pinned_at_ms:
now(), after_gap: archive.afterGap(src.id, fetched_at_ms) }`.
- `putSeries` is idempotent for an identical row; the same `(raw_data_hash, market)` with other text or ids
  throws. Rows are never deleted.

## `oracle/src/settle.ts` (pure: no clock, I/O or env; §4.2–§4.5, §4.7, §5, SPEC §6.3)

```ts
import type { Pin } from "./pins.ts";
import type { SourceEntry } from "./sources.ts";
export const NO_DATA_TIMEOUT_MS: 259200000;
export const BACKUP_GRACE_MS: 43200000; // 12 h
export interface PinLookup {
  get(sourceId: number, day: string): Pin | undefined;
}
export interface MarketSpec {
  market: string; // base58 address (series storage)
  primary: SourceEntry;
  backup: SourceEntry | null; // non-null iff the rules text is v3 (§4.6)
  rulesHash: Uint8Array; // 32 bytes
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
}
export interface ObservedDay {
  day: string;
  mm: number;
  source_id: number;
  fetch_id: number;
}
export interface Observation {
  outcome: 0 | 1; // 0 = YES, 1 = NO (SPEC §5 report byte)
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: string; // 64 lowercase hex = sha256(series_text)
  series_text: string;
  days: ObservedDay[]; // the series days, ascending
  fetch_ids: number[]; // ascending, unique
}
export type ObserveResult =
  | { observation: Observation; reason: null }
  | { observation: null; reason: "incomplete" | "unmappable" | "too_late" | "unknown_source" };
export function lockTimeMs(primary: SourceEntry, day: string): number; // dayEndMs + publish_lag_min (§4.7)
export function dayValue(
  m: MarketSpec,
  pins: PinLookup,
  day: string,
  nowMs: number,
): ObservedDay | null;
export function observe(m: MarketSpec, pins: PinLookup, nowMs: number): ObserveResult;
export function sameObservation(a: Observation, b: Observation): boolean; // §4.4
```

- `observe`, in order: a `manual` primary or backup → `unknown_source` (O23); `nowMs ≥ windowEnd·1000 +
NO_DATA_TIMEOUT_MS` → `too_late` (signers refuse from that instant, §5); `windowDays(primary.day, …)` null or
  throwing → `unmappable` (O7).
- `dayValue`: no backup → the primary's pin. With a backup: the primary's pin if its `pinned_at_ms ≤
lockTimeMs(day) + BACKUP_GRACE_MS` (the deadline, inclusive); otherwise, only when `nowMs >` the deadline,
  the backup's pin; otherwise `null`. A primary pin after the deadline is ignored; never an average or a choice
  by value (O16).
- Only days with `day_end ≤ nowMs` count (so `observed_until ≤` now, as the program requires). With `S(t)` over
  those day values: **YES** at the first window day `d_i` with `S(day_end(d_i)) ≥ thresholdMm` →
  `outcome 0`, `observed_until = day_end(d_i)` (s), series = the counted days with `day_end ≤ t*`; **NO** when
  every window day has a value → `outcome 1`, `observed_until = windowEnd`; else `incomplete`. A missing day is
  never 0 (O3).
- `series_text` is SPEC §6.3 byte for byte: `POWOBS/1` (no backup) or `POWOBS/2` (backup, even when every day
  is the primary's), `source_id=<primary id>`, `rules_hash=<64 lowercase hex>`, then `YYYY-MM-DD,<mm>` (or
  `YYYY-MM-DD,<mm>,<source_id of that day>` in `/2`), LF, one final LF. Equal to `admin/shared.ts`
  `seriesText` for the same days. `sameObservation` compares exactly `outcome`, `value_mm`, `observed_until`,
  `raw_data_hash` (fetch ids may differ between signers).

## `oracle/src/prune.ts` (D23 retention plus the archive quota; §3.5, O17)

```ts
import type { Archive } from "./archive.ts";
export const UNLINKED_KEEP_MS: 1209600000; // 14 d
export const FINAL_KEEP_MS: 2592000000; // 30 d
export const LINK_MARGIN_S: 345600n; // 96 h
export const NO_DATA_TIMEOUT_S: 259200n;
export type MarketStatus = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
export interface MarketInfo {
  market: string;
  source_id: number;
  backup_id: number | null;
  window_start: bigint;
  window_end: bigint;
}
export type StatusRead =
  { ok: true; status: string; chain_now: bigint; dispute_deadline: bigint | null } | { ok: false };
export interface PruneDeps {
  archive: Archive;
  stateDir: string;
  signerIndex: number;
  sourceIds: readonly number[]; // the sources whose fetch rows are scanned
  now: () => number;
  scanMarkets: () => Promise<MarketInfo[] | null>; // null = the full market scan failed
  readStatus: (market: string) => Promise<StatusRead>; // a fresh chain read
  quotaBytes?: number; // per-signer cap on stored body bytes; absent = no cap
}
export interface PruneReport {
  aborted: null | "scan_failed" | "chain_read_failed" | "status_unknown";
  deleted: string[]; // sha256, in deletion order
  bytes_before: number; // stored body bytes before the run
  bytes_after: number;
  alerts: { kind: "archive_quota"; subject: string }[];
}
export function runPrune(deps: PruneDeps): Promise<PruneReport>;
export function finalSeenAt(stateDir: string, market: string): number | null;
export function bodyDeletedAt(stateDir: string, sha256: string): number | null;
```

- State in `<state>/prune.sqlite`. A run scans, then reads **every** scanned market. Any `ok: false` →
  `chain_read_failed`; a status that is not a `MarketStatus` → `status_unknown`; scan `null` →
  `scan_failed`: an aborted run deletes nothing (unknown means keep).
- **Final** (this run's read): `Finalized`; `Proposed` with `chain_now ≥ dispute_deadline`; `Created`/`Trading`
  with `chain_now ≥ window_end + NO_DATA_TIMEOUT_S`. `Disputed` never. `final_seen_at` = `now()` of the first run
  that saw it final, stored and never moved.
- A fetch row is **linked** to M if its `source_id` is M's `source_id` or `backup_id` and `window_start −
LINK_MARGIN_S ≤ fetched_at (s, exact ms compare) ≤ window_end + LINK_MARGIN_S`. A row **allows** deletion
  when it is unlinked with `fetched_at_ms + UNLINKED_KEEP_MS ≤ now`, or every market it is linked to is final
  in this run with `final_seen_at + FINAL_KEEP_MS ≤ now`. A body (sha256) is deleted only when **every** row
  naming it allows it (D23 pass), ascending sha256.
- **Quota** (after the D23 pass, if `quotaBytes` is set and the stored bytes, the file sizes of the distinct
  present bodies, exceed it): one `archive_quota` alert, subject `archive_quota:<i>:<UTC date of now>`; then
  bodies whose rows are all unlinked are deleted oldest first (by their newest row's `fetched_at_ms`, then
  sha256) until the total ≤ quota; then bodies whose linked markets are all final in this run (any age),
  oldest first; a body linked to a non-final market is never deleted.
- Deleting removes `bodyPath(stateDir, sha)` (afterwards `archive.readBody` → `null`) and records
  `bodyDeletedAt`. Fetch rows, pins, revisions, series and alerts are never touched.

## `oracle/src/feed.ts` (§13.3; display only, O18)

```ts
import type { ParseErrorKind } from "./adapter.ts";
import type { FetchErrorKind } from "./fetch.ts";
import type { SourceEntry } from "./sources.ts";
export const FEED_MAX_BYTES: 262144;
export const FEED_TEXT_MAX: 40;
export const FEED_NOTE_MAX: 200;
export const FEED_NOTES_PER_MARKET: 10;
export const FEED_FINAL_KEEP_MS: 1209600000; // 14 d
export const FEED_MISSING_AFTER_MS: 129600000; // 36 h
export type FeedErrorKind = "http" | "schema" | "date" | "stale_stamp" | "robots" | "bot_wall";
export interface FailedCheck {
  at_ms: number;
  fetch_error?: FetchErrorKind;
  status?: number;
  parse?: { error: ParseErrorKind; detail: string };
}
export function errorKind(f: FailedCheck): FeedErrorKind;
export interface SignerLatest {
  day: string;
  mm: number;
  unit: "mm" | "cm" | "m" | "in";
  digits_text: string;
  period: string;
  stamp_as_printed: string | null;
  stamp_utc_ms: number | null;
  fetched_at_ms: number;
  parse_ok: boolean;
}
export interface SignerView {
  index: number;
  latest: SignerLatest | null;
  last_success_at_ms: number | null;
  last_failure: FailedCheck | null;
  last_checked_at_ms: number | null;
  pins: ReadonlyMap<string, ReadonlyMap<string, number>>; // market → day → mm (the `pins` op)
}
export interface FeedMarket {
  market: string;
  market_id: bigint;
  status: string;
  window_start: bigint;
  window_end: bigint;
  final_seen_at_ms: number | null; // non-null = final (§3.5)
  notes: readonly string[]; // fixed templates, oldest first
}
export interface FeedSourceInput {
  source: SourceEntry;
  display: { name: string; place: string; region: string };
  learned: { median_min: number } | null;
  signers: readonly SignerView[];
  markets: readonly FeedMarket[];
  powscout: { value_mm: number; value_text: string; at_ms: number } | null;
}
export function sourceFeedText(input: FeedSourceInput, nowMs: number): string;
export function indexText(inputs: readonly FeedSourceInput[], nowMs: number): string;
export function writeFeed(
  dir: string,
  inputs: readonly FeedSourceInput[],
  nowMs: number,
  opts?: { beforeRename?: (tmpPath: string, finalPath: string) => void },
): void;
```

- Text = `JSON.stringify` of the §13.3 object, keys in the §13.3 order, no whitespace, no final newline; at most
  `FEED_MAX_BYTES` UTF-8 bytes. Times are `YYYY-MM-DDTHH:MM:SSZ` (UTC, seconds truncated). Exactly the keys
  `v, display_only, source_id, generated_at, latest, last_error_kind, last_checked_at, typical_update_local, tz,
pins_by_market, powscout`; `latest` exactly `day, mm, value_text, period, stamp_as_printed, stamp_utc,
fetched_at, parse_ok, checkers_agreeing`; a market exactly `market_id` (decimal string), `days`,
  `total_mm_agreed`, `notes`; a day exactly `day, mm, agreeing_checkers, status`; `powscout` exactly `value_mm,
value_text, at`.
- `latest`: the `(day, mm)` held by most signers, tie → the lowest signer index; its fields from the lowest
  index holding it; `checkers_agreeing` = how many hold it; `null` when none. `value_text` = `⌊mm/10⌋ + " cm"`,
  plus `" (" + digits_text + " in)"` when `unit` is `in`. `stamp_as_printed`/`stamp_utc` are `null` for series
  values. `last_error_kind`: the newest `last_failure` across signers if strictly newer than every
  `last_success_at_ms`, mapped by `errorKind`, else `null`. `errorKind`: `fetch_error: "robots"` → `robots`; any
  other `fetch_error`, a `status` ≠ 200, or parse error `http` → `http`; parse detail starting `bot_wall:` →
  `bot_wall`, `stale_stamp:` → `stale_stamp`; other parse `date` → `date`; else `schema`.
  `last_checked_at`: the newest across signers, `null` if none. `typical_update_local`: `HH:MM` of
  `learned.median_min`, else `null`. `tz` = `source.tz`.
- `pins_by_market`, keyed by market address ascending: of `markets` (the caller passes the markets whose
  `source_id` is this source), those whose `final_seen_at_ms` is null and status is `Created`/`Trading`/`Proposed`/`Disputed`, or final with `nowMs ≤
final_seen_at_ms + FEED_FINAL_KEEP_MS`. Days = `windowDays(source.day, …)`. Per day: equal-value groups of the
  signers' pins; `locked` = a group of ≥ 2 (`mm` its value); `disagree` = ≥ 2 pinned, no group ≥ 2; `missing` =
  fewer than 2 pinned and `nowMs ≥ day_end + FEED_MISSING_AFTER_MS`; else `pending`; `mm` null unless locked;
  `agreeing_checkers` = the largest group's size (0 when none pinned). `total_mm_agreed` = sum of locked days.
- `powscout`: `null` when absent or `nowMs − at_ms > FEED_FINAL_KEEP_MS`.
- Limits: `value_text` (both) and `stamp_as_printed` cut to 40 code points, each note to 200; only the newest 10
  notes per market are kept. Over `FEED_MAX_BYTES`: final markets are dropped oldest `final_seen_at_ms` first,
  then notes one at a time, round-robin over the markets in key order taking each market's oldest note, until the
  text fits; if it still does not fit, `sourceFeedText` throws and nothing is written.
- `writeFeed` handles only inputs whose source is `settlement: auto` and `recording`/`enabled` (O23); writes
  `<source_id>.json` for each, then `index.json` (`sources` ascending `source_id`, `file` `"<id>.json"`, `name`,
  `place`, `region` from `display`). Each file: temp file in the same directory, fsync, `beforeRename` hook,
  rename; a throw before the rename leaves the old file byte-identical. Directory 0755, files 0644.
- **Isolation (O18):** no module under `oracle/src` imports `feed.ts` or `display.ts` (other than themselves);
  `schedule.ts`, `pins.ts`, `settle.ts`, `prune.ts` never import (even transitively) `feed.ts`, `display.ts` or
  `inbox/`, and never name `display.yaml` or `pow-oracle-feed`.

## Resolutions (milestone C)

- A day counts for settlement only once `day_end ≤ now` (a rolling stamp may pin up to 60 min before `ends_at`;
  the program needs `observed_until ≤ now`). `publish_lag_min` applies to series feeds only; rolling reports pin
  by the stamp window. Backup deadline inclusive for the primary; the backup is used only when now is strictly
  past it. `too_late` from exactly `window_end + 72 h`. Revisions: one row and one alert per distinct value.
  The stale guard compares with the latest earlier-dated sighting, pinned or not. Learned window: lower median,
  ≥ 3 stamps, half-open. Retries keep their originating day and run to the next `fetch_at` or the last open
  market's `window_end + 72 h`, whichever is later. Prune: one undecodable status aborts the run; the quota may
  delete young unlinked bodies, then final-linked bodies of any age, never a body linked to a non-final market.
  Feed: manual sources excluded (O23); series `latest` stamps null; times truncated to seconds.

## C: display recorder (D39)

Imported by `test/unit/display-recorder/*.test.ts` (helpers in `test/helpers/display-recorder.ts`). Source of
truth: docs/oracle.md §13.3a (D39), §13.3, §3.5 (D23, D24), §3.9, O23, O24. Same conventions as milestone C. Test
sources are the R2b fixture entries (Snowbird 101, Whistler 117, Alta 100) and ZER 200 turned **manual** the way
the live `oracle/sources.yaml` holds them (`settlement: manual`, `status: enabled`, no `parser`, no `fetch_at`,
`report` without `field`/`stamp`); their former extracts become `display-parsers.yaml` entries.

### `oracle/src/display-parsers.ts`

```ts
import type { Engine, SourceEntry } from "./sources.ts";
export interface DisplayParserEntry {
  source_id: number;
  endpoint: string; // the entry's `endpoint`, else the source's
  parser: { engine: Engine; extract: Record<string, unknown> };
  report?: { field: string; stamp: string }; // rolling reports only
  fetch_at?: string[]; // station feeds with history (as for auto)
}
export function loadDisplayParsers(
  path: string,
  opts: { sources: ReadonlyMap<number, SourceEntry> },
): Map<number, DisplayParserEntry>;
export function effectiveEntry(src: SourceEntry, p: DisplayParserEntry): SourceEntry;
```

- File: `version: 1` and `sources:` a mapping keyed by decimal source id; each value has only `parser` (required),
  `report` (only `field`, `stamp`), `fetch_at`, `endpoint`. YAML strictness as `sources.ts` (no tags, warnings
  refuse). Not in `sources.lock.json`; `loadDisplayParsers` never reads or writes the lock or `sources.yaml`.
- `effectiveEntry` = a copy of the source with `settlement: "auto"`, `parser`, `endpoint`, `fetch_at` from `p`,
  and `report` = the source's `report` with `field`/`stamp` added (`tz`, `stamp_window`, `stamp_kind` stay the
  frozen ones). The loader refuses (throws `Error`, message `config: display-parsers <id>…: <why>`) when: the id
  is not decimal, not in `sources`, not `settlement: manual` (`<why>` contains `manual`) or not `status: enabled`
  (`enabled`); the endpoint is not `https://` or its host is not in the source's `allowed_hosts`
  (`allowed_hosts`); an unknown key at any level (names the key); and anything `parseSourcesText` would refuse on
  `effectiveEntry` as an `auto` entry: unknown engine (`engine`), an extract the engine refuses (`extract`),
  `report.field`/`report.stamp` not naming an extract key, the stamp window rule, `fetch_at` missing on a history
  station or present on a resort page (`fetch_at`), the D21 pinned engine/field (`engine` / `extract`).

### `oracle/src/feed.ts` (addition, existing behaviour unchanged)

`FeedSourceInput` gains `reported?: ReadonlyMap<string, number>` (day → mm). When present ("reported mode",
manual sources only): each market's days are `{day, mm, agreeing_checkers: 0, status}` with `status: "reported"`
and `mm` when the day has a reported value, else `pending`/`missing` by the §13.3 36 h rule with `mm: null`; the
market object is exactly `market_id, days, total_mm_reported, notes` (`total_mm_reported` = sum of reported days);
`notes[0]` is always `"display only; this market settles by hand"`, counts toward the 10 notes (so at most the 9
newest market notes follow it) and is never dropped by the size limit; `latest.checkers_agreeing` is 0; `signers[*].pins` is ignored. `writeFeed` writes an input in reported mode
only when its source is `settlement: manual` and `enabled` (and, as before, checker-mode inputs only for `auto`).

### `oracle/src/display-recorder.ts` (keyless loop library)

```ts
import type { Fetcher } from "./fetch.ts";
import type { FeedMarket } from "./feed.ts";
import type { PruneReport } from "./prune.ts";
import type { DisplayParserEntry } from "./display-parsers.ts";
import type { SourceEntry } from "./sources.ts";
export const DISPLAY_NOTE: "display only; this market settles by hand";
export type RecorderMarket = FeedMarket & { source_id: number };
export interface RecorderDeps {
  stateDir: string; // own archive (openArchive(stateDir)), never a signer's
  feedDir: string; // own feed directory (its own index.json)
  sources: ReadonlyMap<number, SourceEntry>;
  parsers: ReadonlyMap<number, DisplayParserEntry>;
  display: ReadonlyMap<number, { name: string; place: string; region: string }>;
  markets: () => readonly RecorderMarket[]; // manual markets (from the §18.6 records; no chain access)
  fetcher: Fetcher;
  now: () => number;
  quotaBytes?: number;
}
export interface TickReport {
  fetched: { source_id: number; fetch_id: number | null; ok: boolean }[]; // fetch_id null = fetch error
  feeds: number[]; // source ids whose feed file was written, ascending
}
export interface Recorder {
  tick(): Promise<TickReport>;
  prune(): Promise<PruneReport>;
  close(): void;
}
export function createRecorder(deps: RecorderDeps): Recorder;
```

- `createRecorder` throws when a `parsers` key is not a manual, enabled source in `sources` (O23 both ways).
- `tick()`: for each parser (ascending id), with `e = effectiveEntry(...)`: fetch when never fetched, or when
  `nextSlot(e, {learned, markets: [], hasDay}, last_fetch_ms).at_ms ≤ now()` (`schedule.ts`; `learned` from its
  own stamps with `learnUpdateWindow`, `hasDay(d)` = a reported value for `d` exists). Each request of
  `parserFor(e).requests(...)` goes through `fetcher.get(req, src.allowed_hosts)`; an `ok` response is archived
  (`recordFetch`) and parsed (`parserFor(e)`, `setParse`); a failed fetch archives nothing. Then the feed of every
  parser source is rewritten (`writeFeed` in reported mode, with that source's markets).
- Reported values: per (source, day) the value of the **most recent** ok parse that shows a final dated value
  (rolling: only days the engine dated, so intraday/undated show nothing; series: every dated final row; missing
  and not_final never). `latest`: one `SignerView` (index 0) whose `latest` is the newest day of the most recent ok
  parse that has a value: `unit: "mm"`, `digits_text: String(mm)` (a parse carries no printed digits), `period`
  `"24h"` (rolling) or `"day"` (series), `stamp_as_printed` = the parse's `stamp` or null, `stamp_utc_ms: null`;
  `last_failure` from a failed fetch (`fetch_error`) or a failed parse (`parse`), `last_success_at_ms` from the last
  ok parse.
- `prune()` = `runPrune` on its own archive with no markets (every body unlinked: the 14-day rule) and
  `quotaBytes`.
- **O24:** `display-recorder.ts` and `display-parsers.ts` never import (even transitively, type imports included)
  `pins.ts`, `settle.ts`, `oracle/src/signer/**` or `services/keeper/**`; none of those import them; the recorder
  never creates `pins.sqlite` and never loads `pins.ts`/`settle.ts` at run time. This supersedes the milestone C
  static check "no module imports feed.ts": `display-recorder.ts` (only) may import `feed.ts` to write.

### `services/systemd/system/pow-display-recorder.service`

`DynamicUser=yes`; no `LoadCredential*`/`SetCredential*`; `IPAddressDeny=localhost` and no `IPAddressDeny=any`
(outbound HTTPS allowed; `IPAddressAllow` only `127.0.0.53 127.0.0.54` for DNS); `RestrictAddressFamilies=AF_INET
AF_INET6` exactly (no `AF_UNIX`: no oracle socket); a `StateDirectory=`; and every line of the keeper unit's
hardening block (from `NoNewPrivileges=` to `UMask=` in `pow-keeper.service`, except its `RestrictAddressFamilies`
and `IPAddress*` lines) verbatim. It names no `/run/pow-oracle`, `credstore` or `KEYPAIR`.

## C: display recorder, part 2

Imported by `test/unit/display-recorder/{display-window,display-recorder-main}.test.ts`. Source of truth:
docs/oracle.md §13.3a, §3.5 (R1 review: TLS/proxy refusal; R2b review: stamp window rule), §3.9, §18.6, D23,
D39. Amends part 1 where they differ.

### Display-only stamp window (`display-parsers.ts`)

- A display entry's `report` may hold `field`, `stamp` and an optional `stamp_window: ["HH:MM", "HH:MM"]`
  (display-only: not in the lock, never written to `sources.yaml`).
- `effectiveEntry`: `report.stamp_window` = the display entry's window when present, else the source's frozen one.
- The loader applies the auto rule to the window the recorder will use, against the source's `day.ends_at`:
  `from ≥ ends_at − 60 min`, `to ≤ ends_at + 8 h`, `from < to` (local minutes; both edges inclusive).
  - An override that fails is refused.
  - With no override, a frozen window that fails is refused, so the entry needs an override.
  - The message contains `stamp_window`.
- `loadDisplayParsers` never mutates the `sources` map it is given. `loadSources` output and the bytes of
  `sources.yaml` and `sources.lock.json` are identical before and after.

### `oracle/src/display-recorder-main.ts` (entry point)

```ts
import type { FetchFn, LookupFn } from "./fetch.ts";
import type { TickReport } from "./display-recorder.ts";
import type { PruneReport } from "./prune.ts";
export interface RecorderMainDeps {
  fetchFn?: FetchFn; // default createPinnedFetch(systemLookup)
  lookup?: LookupFn; // default systemLookup
  now?: () => number; // default Date.now
  execArgv?: readonly string[]; // default process.execArgv
  setInterval?: (fn: () => void, ms: number) => unknown; // default globalThis.setInterval
  clearInterval?: (h: unknown) => void;
  onSignal?: (sig: "SIGTERM" | "SIGINT", fn: () => void) => void; // default process.once
  log?: (line: string) => void; // default stdout, one line each
}
export interface RunningRecorder {
  tickOnce(): Promise<TickReport>; // what the timer runs (tick, then the daily prune check)
  lastPruneAt(): number | null;
  stop(): Promise<void>; // clear the timer, await an in-flight tick, close the recorder
  done: Promise<number>; // resolves 0 after SIGTERM/SIGINT and a clean stop
}
export function startDisplayRecorder(
  env: Record<string, string | undefined>,
  deps?: RecorderMainDeps,
): Promise<RunningRecorder>;
export function runMain(
  env: Record<string, string | undefined>,
  deps?: RecorderMainDeps,
): Promise<number>;
```

**Startup order.** Each step can refuse; a refusal rejects with an `Error` whose message starts
`refused: <where>: `.

1. `assertTlsEnv(env, deps.execArgv ?? process.execArgv)`, before anything is read or created (`refused: tls:`).
2. Env (`refused: env:`):
   - Required: `RECORDER_STATE_DIR`, `RECORDER_FEED_DIR`, `RECORDER_SOURCES`, `RECORDER_SOURCES_LOCK`,
     `RECORDER_DISPLAY_PARSERS`, `RECORDER_RECORDS_DIR`. Each must be an absolute path.
   - Optional: `RECORDER_TICK_MS`, an integer 1000…3600000 (default 60000).
   - Optional: `RECORDER_QUOTA_BYTES`, a positive safe integer.
3. Config (`refused: config:`): `loadSources(RECORDER_SOURCES, RECORDER_SOURCES_LOCK)`, then
   `loadDisplayParsers`, then the market records.
   - Every `<records>/markets/*.json` must parse as `kind: "pow.create-market/1"`.
   - Records whose `inputs.source_id` has no display parser are ignored.
4. `createRecorder` with:
   - `createFetcher({ fetch: deps.fetchFn ?? createPinnedFetch(systemLookup), lookup: deps.lookup ?? systemLookup,
robots: memoryRobotsCache(), now })`;
   - display names from `sources.yaml` (`name` = `place` = the entry's `resort`, `region`), because O18 forbids
     importing `display.ts`;
   - `markets` re-read from the records on each tick.
5. One `setInterval(tickOnce, RECORDER_TICK_MS)`, with no tick at start. Then log the line
   `display-recorder: started`.

**Market from records.**

- Fields: `market`, `market_id` (BigInt), `source_id` = `inputs.source_id`, `window_start`/`window_end` (BigInt),
  `notes: []`.
- Status `Trading`, unless `<records>/settlements/<market_id>.json` has `state: "landed"`; then `Proposed`, and
  `final_seen_at_ms = dispute_deadline·1000` once `now ≥` it.
- There are no chain reads.

**Ticks and prune.**

- `tickOnce` runs `recorder.tick()`.
- It then runs `recorder.prune()` when `now`'s UTC hour is ≥ 3 and no prune ran yet on that UTC date (daily
  03:00 UTC, D23).
- A tick that throws is logged and the loop goes on.

**Shutdown.** SIGTERM or SIGINT → `stop()` → `done` resolves 0.

**`runMain`** logs a refusal as one `log` line `refused: …` (no secret) and returns 2; it returns 1 on any other
error and 0 after a signal.

**Script mode** (`import.meta.main`). `node …/display-recorder-main.js` runs `runMain(process.env)`:

- exit 2 on a refusal (one line `refused: …`, no secret);
- exit 1 on anything else;
- exit 0 after a signal.

**Isolation.**

- It never reads, stats or opens anything under a `keys/` directory or `/etc/credstore`.
- It never imports `services/common/src/keys.ts`, and never names `LoadCredential`, `KEYPAIR` or `CREDENTIALS_DIRECTORY`.
- O24 applies to it as to `display-recorder.ts`.

**Build and unit.**

- `npm run build` emits `oracle/dist/oracle/src/display-recorder-main.js` (the admin layout).
- `pow-display-recorder.service` `ExecStart` runs exactly that file under `/opt/pow-markets/`:
  `/opt/pow-markets/oracle/dist/oracle/src/display-recorder-main.js` as the last argument.
- The built file with an empty env exits 2 with a `refused:` line.

## C: review additions (§4.8)

Tested in `test/unit/checker/review-c.test.ts`, `test/unit/display-recorder/review-c.test.ts` and the updated
milestone C / D39 files. Source of truth: docs/oracle.md §4.8. Where this section conflicts with "Milestone C" or
the D39 sections above, this section wins.

### `archive.ts` (amended)

```ts
recordFetch(input: {
  source_id: number;
  response: RawResponse;
  slot_ms?: number | null;
  clock_ok?: boolean | null;
}): number;
// FetchRow gains:
clock_ok: boolean | null; // the clock check at fetch time (null = not recorded)
body_deleted_at_ms: number | null; // set on every row of a body when prune deletes it; kept forever
// Archive gains:
deleteBody(sha256: string, atMs: number, allow: (rows: FetchRow[]) => boolean): boolean;
```

- `deleteBody` works inside one write transaction (`BEGIN IMMEDIATE`). It reads every row of **any** source naming
  the body and calls `allow(rows)`.
- Only if `allow` returns true does it remove the file and set `body_deleted_at_ms = atMs` on all those rows, then
  return true. `recordFetch` takes the same write lock before it stores the body, so a fetch cannot re-reference a
  body between the check and the delete.

### `pins.ts` (amended)

- `Pin` gains:
  - `slot_ms: number`: the scheduled slot of the pinning fetch row, or its `fetched_at_ms` when the row has no slot;
  - `bodies: string[]`: the sha256 of every contributing row (`fetchId` and `ctx.with`), in ascending fetch id
    order, without duplicates. `body_sha256` stays the first of them.
- `ingest(..., ctx: { clockOk?: boolean; learned?: UpdateWindow | null; with?: number[] })`:
  - `with` names the other fetch rows of a multi-response parse whose result is stored on `fetchId`. Every one must
    exist, belong to the source and have its body, else it throws.
- **Clock.** If `row.clock_ok === false` or `ctx.clockOk === false`, the result is `skipped: "clock_skew"` and the
  fetch id **is** marked ingested, so a later re-ingest is `duplicate` and never pins.
- An ok parse with `undated` or `intraday` set pins nothing and records no revision, whatever `days` holds.
- **Confirmation (rolling entries, i.e. with `report.stamp`; series feeds unchanged).**
  - A value that qualifies under the existing rules is pinned only once the same `(stamp, mm)` for that day has been
    seen in an unbroken run of consecutive ingested ok snapshots of the source in which the value qualifies (a
    snapshot held as before_window, stale or no_window does not start or extend a run) spanning ≥ 10 minutes of slot time
    (`last.slot − first.slot ≥ 600000`).
  - Until then it is held with reason `unconfirmed` (a new `HoldReason`).
  - Snapshots with a different stamp or value for that day, or with no value for that day, break the run.
  - The pin takes the run's **first** snapshot: its `fetch_id`, `body_sha256`, `slot_ms` and `after_gap`.
    `pinned_at_ms` = `now()` at confirmation.
  - So "0 then 25 under one stamp" pins 25 from the first 25 snapshot, never the placeholder 0.
- **Date-only window opening.** The window for printed date `L` opens at local `from_min` on `L` when
  `from_min ≤ median_min`, else at `from_min` on `L − 1` (the window starts before midnight).
- `PinStore.seriesMarkets(): string[]`: the distinct markets of the `series` rows, ascending.

### `settle.ts` / `schedule.ts` (amended)

- `NO_DATA_TIMEOUT_MS` is exported **only** by `schedule.ts`. `settle.ts` and `prune.ts` import it and export no
  copy; `NO_DATA_TIMEOUT_S` is removed.
- `dayValue` compares the primary pin's `slot_ms` (not `pinned_at_ms`) with `lockTimeMs + BACKUP_GRACE_MS`.
- **Circular median.** `learnUpdateWindow` takes the observed minute `m` that minimises the sum of circular
  distances `min(|a − m|, 1440 − |a − m|)` over all observations; a tie goes to the smallest minute value.
- `ScheduleCtx` becomes:

  ```ts
  {
    learned;
    markets: readonly { window_start: bigint; window_end: bigint; final: boolean }[];
    first_fetch_ms: number | null;
    hasDay;
  }
  ```

  A fetch_at slot starts a retry chain only when:
  - its expected day is a measuring day inside the window (`windowDays(src.day, …)`) of a market with
    `final: false`;
  - the slot is ≥ `first_fetch_ms` (non-null).

  Its retries run while `r < that market's window_end + NO_DATA_TIMEOUT_MS` (the latest such bound), and the day
  stays missing. Without an open market there are no retries.

### `prune.ts` (amended)

```ts
PruneDeps gains: readClock: () => Promise<bigint>; // a fresh chain Clock read (unix s)
                 pinMarkets?: () => readonly string[]; // e.g. PinStore.seriesMarkets
PruneReport.aborted adds "market_missing" | "unscanned_market";
PruneReport.alerts: { kind: "archive_quota" | "prune_market_missing"; subject: string }[];
```

- **Run time.** `t` = the minimum of `readClock()` and every status read's `chain_now`, in ms. A failing
  `readClock` gives `chain_read_failed`.
  - Every retention age, `final_seen_at` (stored as `t`), the 14-day rule, `final + 30 d` and `bodyDeletedAt` /
    `body_deleted_at_ms` use `t`.
  - `deps.now()` is used only for alert dates.
- **Seen markets.** Prune remembers every market it has ever scanned (`prune.sqlite`).
  - A remembered market missing from the scan aborts with `market_missing` and one `prune_market_missing` alert,
    subject `prune_market_missing:<i>:<market>`.
  - The exception: a market that was final with `final_seen_at + 30 d ≤ t` in an earlier run may be missing.
  - A market named by `pinMarkets()` but not in the scan aborts with `unscanned_market`.
- **Deletes.** Each delete goes through `archive.deleteBody`, whose `allow` re-applies the D23 rule to the rows
  passed in. Those rows come from every source, including sources outside `sourceIds`.
- **Quota.** Deletes only bodies all of whose rows are unlinked, oldest first, even before 14 days. It never deletes
  a body linked to a market before that market's `final_seen_at + 30 d`. If the cap still cannot be met, it raises
  the alert and stops.
- The milestone C step "then final-linked bodies of any age" is **removed**.

### Display recorder (amended)

- **Records** (`display-recorder-main.ts`) are validated file by file, on every read:
  - a file that cannot be read or parsed, has the wrong `kind`, or has `market_id` not matching `^[0-9]+$` is
    skipped with one `log` line naming the file;
  - a missing `markets/` directory is logged (`records`) and gives no markets.
  - Neither ever refuses startup. The part 2 rule "malformed record → `refused: config`" is **removed**.
- **Per source.** `tick()` handles each source in its own try/catch: a fetcher or parser that throws for one source
  still lets every other source be fetched and its feed written. The failing source reports
  `{ ok: false, fetch_id: null }` and keeps its previous feed.
- The recorder's `prune()` passes `readClock` = its own `now()` (it has no chain access).
- **Unit.** `User=pow-display`, and no `DynamicUser=`.
  - `IPAddressDeny=` covers `10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10` (any
    line split).
  - `MemoryMax=512M` and `TasksMax=64`.
  - The feed directory is `/var/lib/pow-oracle-feed-display` (named in the unit). The checkers'
    `/var/lib/pow-oracle-feed/` is never named.

## C: review additions, round 2 (§4.8 re-check)

Tested at the end of `test/unit/checker/pins.test.ts` and `prune.test.ts`. Amends "C: review additions (§4.8)".

- **Confirmation run, stricter.**
  - Two snapshots are consecutive only if no other fetch row of the source lies between them. A row whose response
    was not `200`, or whose parse is `ok: false`, breaks the run.
  - No archive gap (`markGap`, any reason) may overlap the interval between their slots
    (`gap.from_ms < later.slot` and `gap.to_ms > earlier.slot`). The signer runner marks a gap for a slot whose fetch
    produced no response.
  - When `ctx.learned` is given (resort pages: the learned update window, including date-only), every snapshot of
    the run must have its slot's local minute of day (`report.tz ?? tz`) inside the window. Otherwise it does not
    start or extend a run, and is held `unconfirmed` (date-only: after `before_window`/`stale`).
  - Without a learned window the old rule stands (≥ 10 min of slot time).
- **`PruneDeps.pinMarkets` is required:** `pinMarkets: () => readonly string[]`.
  - Type level: an object without it is not a `PruneDeps`.
  - At run time, `runPrune` given deps without a `pinMarkets` function rejects with an `Error` whose message
    contains `pinMarkets`, before any read or delete.
  - A `pinMarkets()` that throws aborts the run with `aborted: "pin_markets_failed"` (new reason) and zero deletes.
  - The display recorder passes `pinMarkets: () => []`.
- **`deleteBody` order.**
  - The rows are marked and the transaction committed first; the file is unlinked only **after** `COMMIT`.
  - Test hook: `openArchive(stateDir, { beforeDeleteCommit?: (sha256: string) => void })` is called inside the
    transaction just before `COMMIT`. If it throws, the transaction rolls back, `deleteBody` rethrows, and the file
    and every row (`body_deleted_at_ms` null) are unchanged.
