import type { Logger } from "../../common/src/log.ts";
import type { AlertKind } from "./decide.ts";

export interface Alert {
  kind: AlertKind;
  market?: string;
  market_id?: bigint;
  resort?: string;
  disputed_at?: bigint;
  ruling_deadline?: bigint;
  text: string;
}

export interface Notifier {
  /** A throw means "not sent". */
  notify(alert: Alert): Promise<void>;
}

export class LogNotifier implements Notifier {
  readonly #logger: Logger;
  constructor(logger: Logger) {
    this.#logger = logger;
  }
  notify(alert: Alert): Promise<void> {
    this.#logger.warn("ALERT", { ...alert });
    return Promise.resolve();
  }
}
