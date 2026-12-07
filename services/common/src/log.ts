import { RefusalError } from "./refusal.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** D12: an unset LOG_LEVEL is info; any other value that is not a level refuses start. */
export function checkLogLevel(v: string | undefined): LogLevel {
  if (v === undefined || v === "") return "info";
  if (v === "debug" || v === "info" || v === "warn" || v === "error") return v;
  throw new RefusalError("env", "LOG_LEVEL must be one of debug, info, warn, error");
}

export function parseLogLevel(v: string | undefined): LogLevel {
  return v === "debug" || v === "info" || v === "warn" || v === "error" ? v : "info";
}

/** JSON lines (one object per line). JSON.stringify escapes newlines, so a line is always one line. */
export function createLogger(
  opts: { level?: LogLevel; write?: (line: string) => void } = {},
): Logger {
  const min = ORDER[opts.level ?? "info"];
  const write = opts.write ?? ((line: string) => process.stdout.write(line + "\n"));
  const emit = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (ORDER[level] < min) return;
    const rec = { ...fields, level, msg, ts: new Date().toISOString() };
    write(JSON.stringify(rec, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
  };
  return {
    debug: (m, f) => {
      emit("debug", m, f);
    },
    info: (m, f) => {
      emit("info", m, f);
    },
    warn: (m, f) => {
      emit("warn", m, f);
    },
    error: (m, f) => {
      emit("error", m, f);
    },
  };
}

export const silentLogger: Logger = createLogger({ write: () => undefined });

/** "scheme://host[:port]" only: path, query, credentials never leave this function. */
export function redactRpcUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "<invalid url>";
  }
}
