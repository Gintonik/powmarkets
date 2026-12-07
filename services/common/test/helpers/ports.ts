// Free local ports on 127.0.0.1.
import { createServer } from "node:net";
import { createSocket } from "node:dgram";

function tcpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => {
      resolve(false);
    });
    s.listen(port, "127.0.0.1", () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

function udpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createSocket("udp4");
    s.once("error", () => {
      s.close();
      resolve(false);
    });
    s.bind(port, "127.0.0.1", () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

/** First port of `count` consecutive ports that are free for both TCP and UDP. */
export async function freePortRun(count: number): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    let ok = true;
    for (let p = base; p < base + count && ok; p++) {
      ok = (await tcpFree(p)) && (await udpFree(p));
    }
    if (ok) return base;
  }
  throw new Error(`no run of ${count} free ports found`);
}

/** Two consecutive free TCP ports: HTTP JSON-RPC on `p`, its WebSocket on `p + 1` (as web3.js expects). */
export async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    if ((await tcpFree(base)) && (await tcpFree(base + 1))) return base;
  }
  throw new Error("no free port pair found");
}
