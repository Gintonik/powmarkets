// Inbox start-up (docs/oracle.md §14.4): env, secrets, regions, DB, listen. A refusal exits 2.
// Nothing here logs or prints the content of a secret file, a token hash or the path secret.
import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSilence, retryPending, type IntakeDeps } from "./intake.ts";
import { createLogger, parseLogLevel, type Logger } from "./log.ts";
import { LogNotifier, type Notifier } from "./notify.ts";
import { loadRegions } from "./regions.ts";
import { RefusalError } from "./refusal.ts";
import { createInboxServer, type InboxServer } from "./server.ts";
import { openInboxStore } from "./store.ts";

const DEFAULT_REGIONS = fileURLToPath(new URL("../../../config/regions.yaml", import.meta.url));
const MAX_SECRET_FILE_BYTES = 64 * 1024;

interface Overrides {
  logger?: Logger;
  notifier?: Notifier;
  now?: () => number;
  silenceCheckIntervalMs?: number; // default 600_000; 0 = no timer
}

function need(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") throw new RefusalError("env", `${name} is required`);
  return v;
}

/** Reads one secret file: a regular file, mode 0600 or 0400 (0440 only inside CREDENTIALS_DIRECTORY). */
function readSecretFile(
  path: string,
  name: string,
  env: Record<string, string | undefined>,
): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new RefusalError("secret", `${name} is not a regular file`);
    if (st.size > MAX_SECRET_FILE_BYTES) throw new RefusalError("secret", `${name} is too large`);
    const mode = st.mode & 0o777;
    let inCreds = false;
    const credDir = env["CREDENTIALS_DIRECTORY"];
    if (credDir !== undefined && credDir !== "") {
      const rel = relative(realpathSync(credDir), realpathSync(path));
      inCreds = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    }
    if (mode !== 0o600 && mode !== 0o400 && !(mode === 0o440 && inCreds)) {
      throw new RefusalError("secret", `${name} has mode ${mode.toString(8)}; refused`);
    }
    return readFileSync(fd, "utf8");
  } catch (e) {
    if (e instanceof RefusalError) throw e;
    throw new RefusalError("secret", `${name} is missing or unreadable`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Trimmed base64url text that decodes to bytes and re-encodes to the same text. */
function decodeBase64url(text: string): Buffer | undefined {
  const t = text.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(t)) return undefined;
  const raw = Buffer.from(t, "base64url");
  return raw.toString("base64url") === t ? raw : undefined;
}

function parseTokens(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim() === "") continue;
    const m = /^([a-z0-9_-]{1,32}) ([0-9a-f]{64})$/.exec(line);
    if (!m || out.has(m[1] ?? "")) {
      throw new RefusalError(
        "secret",
        "INBOX_TOKENS_FILE: each line must be '<sender> <64 lowercase hex>', senders unique",
      );
    }
    out.set(m[1] ?? "", m[2] ?? "");
  }
  if (out.size === 0) throw new RefusalError("secret", "INBOX_TOKENS_FILE has no sender");
  return out;
}

export async function startInbox(
  env: Record<string, string | undefined>,
  overrides: Overrides = {},
): Promise<InboxServer & { port: number }> {
  // 1. env
  const host = env["INBOX_HOST"] ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new RefusalError("env", "INBOX_HOST must be exactly 127.0.0.1");
  const portText = env["INBOX_PORT"] ?? "8788";
  if (!/^\d{1,5}$/.test(portText) || Number(portText) > 65535) {
    throw new RefusalError("env", "INBOX_PORT must be an integer 0-65535");
  }
  const port = Number(portText);
  const origin = need(env, "INBOX_ORIGIN");
  if (!/^https?:\/\/[^\s/?#]+$/.test(origin)) {
    throw new RefusalError("env", "INBOX_ORIGIN must look like https://host");
  }
  const dbPath = need(env, "INBOX_DB");
  const secretFile = need(env, "INBOX_SECRET_FILE");
  const tokensFile = need(env, "INBOX_TOKENS_FILE");
  const nonceFile = need(env, "INBOX_NONCE_KEY_FILE");
  if ((env["INBOX_NOTIFIER"] ?? "log") !== "log") {
    throw new RefusalError("env", "INBOX_NOTIFIER must be log");
  }

  // 2. secrets
  const secretText = readSecretFile(secretFile, "INBOX_SECRET_FILE", env);
  const tokensText = readSecretFile(tokensFile, "INBOX_TOKENS_FILE", env);
  const nonceText = readSecretFile(nonceFile, "INBOX_NONCE_KEY_FILE", env);
  const secret = secretText.trim();
  const secretBytes = decodeBase64url(secret);
  if (secretBytes?.length !== 32) {
    throw new RefusalError("secret", "INBOX_SECRET_FILE must hold 32 random bytes as base64url");
  }
  const tokens = parseTokens(tokensText);
  const nonceKey = decodeBase64url(nonceText);
  if (nonceKey === undefined || nonceKey.length < 32) {
    throw new RefusalError(
      "secret",
      "INBOX_NONCE_KEY_FILE must hold at least 32 bytes as base64url",
    );
  }

  // 3. regions
  const regionsPath = env["INBOX_REGIONS"];
  const regions = loadRegions(
    regionsPath === undefined || regionsPath === "" ? DEFAULT_REGIONS : regionsPath,
  );

  // 4. DB
  let store;
  try {
    store = openInboxStore(dbPath);
    store.markStarted((overrides.now ?? Date.now)()); // R5: the first start, kept across restarts
  } catch {
    throw new RefusalError("db", "INBOX_DB cannot be opened");
  }

  // 5. listen
  const logger = overrides.logger ?? createLogger({ level: parseLogLevel(env["LOG_LEVEL"]) });
  const notifier = overrides.notifier ?? new LogNotifier(logger);
  const now = overrides.now ?? Date.now;
  const srv = createInboxServer({
    secret,
    tokens,
    nonceKey,
    origin,
    store,
    regions,
    notifier,
    now,
    logger,
  });
  let boundPort: number;
  try {
    boundPort = await srv.listen(port, host);
  } catch (e) {
    store.close();
    throw e;
  }

  const deps: IntakeDeps = { store, regions, notifier, now, logger };
  const every = overrides.silenceCheckIntervalMs ?? 600_000;
  let timer: NodeJS.Timeout | undefined;
  if (every > 0) {
    timer = setInterval(() => {
      checkSilence(deps)
        .then(() => retryPending(deps))
        .catch((e: unknown) => {
          logger.error("periodic check failed", { error: e instanceof Error ? e.name : "unknown" });
        });
    }, every);
    timer.unref();
  }
  logger.info("inbox listening", { host, port: boundPort });

  const open = store;
  return {
    server: srv.server,
    listen: (p, h) => srv.listen(p, h),
    close: async () => {
      if (timer !== undefined) clearInterval(timer);
      await srv.close();
      open.close();
    },
    port: boundPort,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startInbox(process.env).then(
    (inbox) => {
      const stop = (): void => {
        inbox.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    },
    (e: unknown) => {
      if (e instanceof RefusalError) {
        process.stderr.write(`inbox refused to start (${e.code}): ${e.message}\n`);
        process.exit(e.exitCode);
      }
      process.stderr.write(
        `inbox failed to start: ${e instanceof Error ? e.name : "unknown error"}\n`,
      );
      process.exit(1);
    },
  );
}
