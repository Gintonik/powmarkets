// Minimal JSON-RPC stub on 127.0.0.1 (cluster-guard tests): every method is answered by a handler.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const HANG = Symbol("hang");
export class RpcFailure {
  readonly code: number;
  readonly message: string;
  constructor(code: number, message: string) {
    this.code = code;
    this.message = message;
  }
}
export class HttpFailure {
  readonly status: number;
  constructor(status: number) {
    this.status = status;
  }
}

export type StubHandler = (method: string, params: unknown[]) => unknown;

export interface StubRpc {
  url: string;
  port: number;
  calls: { method: string; params: unknown[]; path: string }[];
  close(): Promise<void>;
}

interface RpcReq {
  id?: unknown;
  method?: string;
  params?: unknown[];
}

export async function startStubRpc(handler: StubHandler): Promise<StubRpc> {
  const calls: StubRpc["calls"] = [];
  const hanging: ServerResponse[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      void (async () => {
        let parsed: RpcReq | RpcReq[];
        try {
          parsed = JSON.parse(body) as RpcReq | RpcReq[];
        } catch {
          res.writeHead(400).end();
          return;
        }
        const one = async (r: RpcReq): Promise<unknown> => {
          const method = r.method ?? "";
          const params = r.params ?? [];
          calls.push({ method, params, path: req.url ?? "" });
          const out = await handler(method, params);
          if (out === HANG) return HANG;
          if (out instanceof HttpFailure) return out;
          if (out instanceof RpcFailure)
            return { jsonrpc: "2.0", id: r.id, error: { code: out.code, message: out.message } };
          return { jsonrpc: "2.0", id: r.id, result: out };
        };
        const results = Array.isArray(parsed)
          ? await Promise.all(parsed.map(one))
          : [await one(parsed)];
        if (results.some((x) => x === HANG)) {
          hanging.push(res);
          return;
        }
        const http = results.find((x) => x instanceof HttpFailure);
        if (http instanceof HttpFailure) {
          res.writeHead(http.status, { "content-type": "text/plain" }).end("stub failure");
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(Array.isArray(parsed) ? results : results[0]));
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    calls,
    close: async () => {
      for (const h of hanging) h.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      );
    },
  };
}

/** A handler that answers only getGenesisHash (and getVersion/getHealth for good measure). */
export function genesisOnly(genesis: unknown): StubHandler {
  return (method) => {
    if (method === "getGenesisHash") return genesis;
    if (method === "getVersion") return { "solana-core": "3.1.10", "feature-set": 0 };
    if (method === "getHealth") return "ok";
    return new RpcFailure(-32601, `stub: method ${method} not implemented`);
  };
}

/**
 * A fetch that sends every request to `target` (the stub on 127.0.0.1) whatever hostname the URL
 * names, so the guard can be exercised with a non-local hostname without DNS. The path and query
 * are kept.
 */
export function redirectingFetch(target: string): typeof globalThis.fetch {
  return (input: string | URL | Request, init?: RequestInit) => {
    const original =
      typeof input === "string"
        ? new URL(input)
        : input instanceof URL
          ? input
          : new URL(input.url);
    const t = new URL(target);
    const rewritten = new URL(original.pathname + original.search, t);
    if (input instanceof Request) return globalThis.fetch(new Request(rewritten, input), init);
    return globalThis.fetch(rewritten, init);
  };
}
