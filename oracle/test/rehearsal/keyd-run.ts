// Rehearsal-only entry for the REAL key holder code (oracle/src/keyd/main.ts `startKeyd`, with its lock, key and
// state checks unchanged). The production entry (`runKeyd`) insists on systemd: the socket on fd 3 and a credentials
// directory named /run/credentials/<unit> owned by root. A test has neither, so this wrapper passes the two
// documented test seams of `startKeyd` (a credentials-directory pattern and owner) and listens on a temp socket
// path. It refuses to run unless KEYD_CLUSTER is localnet. Nothing under oracle/src/keyd/ is changed.
import { startKeyd } from "../../src/keyd/main.ts";
import { KeydRefusal } from "../../src/keyd/errors.ts";

const env = process.env;
const say = (o: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify(o) + "\n");
};

async function main(): Promise<number> {
  if (env["KEYD_CLUSTER"] !== "localnet") {
    say({
      msg: "keyd_refused",
      code: "env",
      why: "the rehearsal key holder runs on localnet only",
    });
    return 2;
  }
  const socket = env["REHEARSE_KEYD_SOCKET"];
  const stateDir = env["REHEARSE_KEYD_STATE"];
  const hwmDir = env["REHEARSE_KEYD_HWM"];
  if (!socket || !stateDir || !hwmDir) {
    say({
      msg: "keyd_refused",
      code: "env",
      why: "REHEARSE_KEYD_SOCKET, _STATE and _HWM are required",
    });
    return 2;
  }
  try {
    await startKeyd({
      env,
      stateDir,
      hwmDir,
      listen: { path: socket },
      credentialsDirPattern: /^\/.+$/,
      credentialsDirOwner: process.getuid?.() ?? 0,
    });
  } catch (e) {
    if (e instanceof KeydRefusal) {
      say({ msg: "keyd_refused", code: e.code, why: e.message });
      return 2;
    }
    say({ msg: "keyd_failed" });
    return 1;
  }
  return -1;
}

void main().then((code) => {
  if (code >= 0) process.exit(code);
  const stop = (): void => process.exit(0);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
});
