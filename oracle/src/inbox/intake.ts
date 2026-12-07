// One path for the form, JSON and the CLI: parse, store, notify (docs/oracle.md §13, §14.4).
import { createHash } from "node:crypto";
import type { Logger } from "./log.ts";
import type { InboxAlert, Notifier } from "./notify.ts";
import { parsePowscout, type ParseError } from "./powscout.ts";
import type { Region } from "./regions.ts";
import type { InboxStore, SubmissionSource } from "./store.ts";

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
  blocks: number;
  errors: ParseError[];
  /** §20.12: present only when non-empty (an out-of-season PICK is accepted with a warning). */
  warnings?: ParseError[];
}

const DAY = 86_400_000;
const SILENT_AFTER_MS = 12 * 3_600_000;
const REJECTED_PER_DAY = 10;
const PICKS_PER_DAY = 50;
const ALERTS_PER_DAY = 20;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Untrusted text only ever appears JSON-quoted. */
const q = (v: string): string => JSON.stringify(v);

/** Delivers one alert; a failure is logged (kind and subject only) and stays pending (R6). */
async function deliver(deps: IntakeDeps, alert: InboxAlert, now: number): Promise<boolean> {
  const res = await deps.store.deliverAlert(alert, deps.notifier, now);
  if (res === "failed") {
    deps.logger?.error("notification failed, will retry", {
      kind: alert.kind,
      subject: alert.subject,
    });
  }
  return res === "sent";
}

export async function submit(
  deps: IntakeDeps,
  input: {
    sender: string;
    source: SubmissionSource;
    form: string | null;
    note?: string | null;
    body: string;
  },
): Promise<SubmitResult> {
  const now = deps.now();
  const day = Math.floor(now / DAY) * DAY;

  if (input.source === "json") {
    // R13: the same JSON body from the same sender on the same UTC day is stored once
    const sha = createHash("sha256").update(input.body, "utf8").digest("hex");
    const dup = deps.store.findSubmission(input.sender, sha, day, day + DAY);
    if (dup !== undefined) {
      return {
        id: dup.id,
        status: dup.status,
        blocks: deps.store.listBlocks({ submission_id: dup.id }).length,
        errors: dup.errors,
      };
    }
  }

  const result = parsePowscout(input.body, {
    now,
    relayed: input.source === "relayed",
    regions: deps.regions,
  });

  // the current picks as they were before this submission (an identical resend is not news)
  const before = new Map<string, { resort: string; window: string | undefined }>();
  for (const rep of result.reports) {
    for (const b of rep.blocks) {
      if (b.type !== "PICK") continue;
      const storm = b.fields["storm_id"] ?? "";
      const rank = Number(b.fields["rank"]);
      const cur = deps.store.currentPick(storm, rank);
      if (cur) {
        before.set(`${storm}|${String(rank)}`, {
          resort: cur.resort,
          window: cur.fields["storm_window_utc"],
        });
      }
    }
  }

  const rec = deps.store.recordSubmission({
    sender: input.sender,
    source: input.source,
    form: input.form,
    note: input.note ?? null,
    received_at: now,
    body: input.body,
    result,
  });
  deps.logger?.info("submission", {
    id: rec.id,
    sender: input.sender,
    source: input.source,
    status: rec.status,
    blocks: rec.blocks,
    errors: result.errors.length,
  });

  for (const w of result.warnings ?? [])
    deps.logger?.warn("submission_warning", { id: rec.id, line: w.line, message: w.message });

  if (rec.status === "rejected") {
    // pending alerts count toward the cap as well as sent ones (R6)
    if (deps.store.countAlerts("inbox_rejected", day, day + DAY) < REJECTED_PER_DAY) {
      const first = result.errors.slice(0, 3);
      const alert: InboxAlert = {
        kind: "inbox_rejected",
        subject: `inbox_rejected:${String(rec.id)}`,
        text:
          `submission ${String(rec.id)} rejected with ${String(result.errors.length)} errors; first: ` +
          first
            .map((e) => `line ${String(e.line)} key ${q(e.key ?? "-")} ${q(e.message)}`)
            .join("; "),
        submission_id: rec.id,
        error_count: result.errors.length,
        errors: first,
      };
      await deliver(deps, alert, now);
    }
    return { id: rec.id, status: "rejected", blocks: 0, errors: result.errors };
  }

  for (const [ri, rep] of result.reports.entries()) {
    for (const [bi, b] of rep.blocks.entries()) {
      if (b.type !== "PICK") continue;
      const f = b.fields;
      const storm = f["storm_id"] ?? "";
      const rank = Number(f["rank"]);
      const resort = f["resort"] ?? "";
      const window = f["storm_window_utc"];
      // R4: only the pick that is current after this submission is news (not a late older run)
      const cur = deps.store.currentPick(storm, rank);
      if (cur?.submission_id !== rec.id) continue;
      const old = before.get(`${storm}|${String(rank)}`);
      if (old !== undefined && old.resort === resort && old.window === window) continue;
      // R12: at most 50 pick_new per UTC day, then one pick_cap_reached
      if (deps.store.countAlerts("pick_new", day, day + DAY) >= PICKS_PER_DAY) {
        await deliver(
          deps,
          {
            kind: "pick_cap_reached",
            subject: `pick_cap_reached:${utcDay(now)}`,
            text: `${String(PICKS_PER_DAY)} new picks were announced today; further picks are stored but not announced`,
            submission_id: rec.id,
          },
          now,
        );
        continue;
      }
      const source = f["settlement_source_url"];
      const fair = f["fair_line_cm"];
      const alert: InboxAlert = {
        kind: "pick_new",
        subject: `pick_new:${String(rec.id)}:${String(ri)}:${String(bi)}`,
        text:
          `new pick ${q(storm)} rank ${String(rank)} resort ${q(resort)} window ${q(window ?? "")} ` +
          `source ${q(source ?? "")}` +
          (fair === undefined ? "" : ` fair line ${q(fair)}`),
        submission_id: rec.id,
        storm_id: storm,
        rank,
        resort,
        ...(window === undefined ? {} : { storm_window_utc: window }),
        ...(source === undefined ? {} : { settlement_source_url: source }),
        ...(fair === undefined ? {} : { fair_line_cm: fair }),
      };
      await deliver(deps, alert, now);
    }
  }

  // powscout_alert (§14.4): an accepted MARKET_READING whose notes start with `ALERT:`; display only
  const seenAlerts = new Set<string>();
  for (const rep of result.reports) {
    for (const b of rep.blocks) {
      if (b.type !== "MARKET_READING") continue;
      const f = b.fields;
      const notes = f["notes"];
      if (notes === undefined || !notes.startsWith("ALERT:")) continue;
      const storm = f["storm_id"] ?? "";
      const resort = f["resort"] ?? "";
      const hash = createHash("sha256").update(notes, "utf8").digest("hex").slice(0, 16);
      const subject = `powscout_alert:${storm}:${resort}:${hash}`;
      if (seenAlerts.has(subject)) continue;
      seenAlerts.add(subject);
      if (deps.store.countAlerts("powscout_alert", day, day + DAY) >= ALERTS_PER_DAY) {
        deps.logger?.warn("powscout_alert_capped", { subject, storm_id: storm, resort });
        continue;
      }
      const station = f["station_id"];
      await deliver(
        deps,
        {
          kind: "powscout_alert",
          subject,
          text:
            `powscout alert for ${q(storm)} resort ${q(resort)}` +
            (station === undefined ? "" : ` station ${q(station)}`) +
            `: ${q(notes)}`,
          submission_id: rec.id,
          storm_id: storm,
          resort,
          ...(station === undefined ? {} : { station_id: station }),
        },
        now,
      );
    }
  }
  return {
    id: rec.id,
    status: "accepted",
    blocks: rec.blocks,
    errors: [],
    ...((result.warnings ?? []).length > 0 ? { warnings: result.warnings } : {}),
  };
}

/** Re-sends alerts whose notify failed; returns how many went out now (R6). */
export async function retryPending(deps: IntakeDeps): Promise<number> {
  const now = deps.now();
  let sent = 0;
  for (const alert of deps.store.pendingAlerts()) {
    if (await deliver(deps, alert, now)) sent++;
  }
  return sent;
}

/**
 * True when `powscout_silent` was sent now (A.6): 12 h without an accepted report or heartbeat,
 * measured from the first service start if nothing was ever accepted (R5).
 */
export async function checkSilence(deps: IntakeDeps): Promise<boolean> {
  const now = deps.now();
  const last = deps.store.lastSeen();
  const base = last ?? deps.store.firstStartedAt();
  if (base === undefined || now - base < SILENT_AFTER_MS) return false;
  const alert: InboxAlert = {
    kind: "powscout_silent",
    subject: `powscout_silent:${utcDay(now)}`,
    text:
      last === undefined
        ? `PowScout has sent no report or heartbeat since the inbox first started at ${new Date(base).toISOString()}`
        : `PowScout has sent no report or heartbeat since ${new Date(last).toISOString()}`,
    ...(last === undefined ? {} : { last_seen: last }),
  };
  return deliver(deps, alert, now);
}
