// Project lead notifications (docs/oracle.md §14.4): a Notifier hook, `log` now, Telegram later.
import type { Logger } from "./log.ts";
import type { ParseError } from "./powscout.ts";

export type InboxAlertKind =
  "pick_new" | "pick_cap_reached" | "inbox_rejected" | "powscout_silent" | "powscout_alert";

export interface InboxAlert {
  kind: InboxAlertKind;
  subject: string; // dedup key together with kind
  text: string; // untrusted strings appear only JSON-quoted
  submission_id?: number;
  // pick_new
  storm_id?: string;
  rank?: number;
  resort?: string;
  storm_window_utc?: string;
  settlement_source_url?: string;
  fair_line_cm?: string;
  // powscout_alert (storm_id and resort above; station_id only for a v3 reading)
  station_id?: string;
  // inbox_rejected: never the token, never any part of the body
  error_count?: number;
  errors?: ParseError[];
  // powscout_silent
  last_seen?: number;
}

export interface Notifier {
  /** A throw means "not sent". */
  notify(alert: InboxAlert): Promise<void>;
}

export class LogNotifier implements Notifier {
  readonly #logger: Logger;
  constructor(logger: Logger) {
    this.#logger = logger;
  }
  notify(alert: InboxAlert): Promise<void> {
    this.#logger.warn("ALERT", { ...alert });
    return Promise.resolve();
  }
}
