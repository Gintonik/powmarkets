// Intercepting JSON-RPC proxy in front of a local validator, implementation-agnostic: whatever
// web3.js call a service uses, it ends up as an HTTP JSON-RPC request (and a WebSocket on
// port + 1, piped through at TCP level). The proxy records every call and every transaction sent,
// and can fail, hold or rewrite chosen methods.
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import {
  createServer as createTcpServer,
  connect,
  type Server as TcpServer,
  type Socket,
} from "node:net";
import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { freePortPair } from "./ports.ts";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method: string;
  params?: unknown[];
}

export type HookResult =
  | { action: "forward" }
  | { action: "respond"; result: unknown }
  | { action: "error"; code: number; message: string; data?: unknown }
  | { action: "http_error"; status: number }
  /** sendTransaction only: answer with the transaction's signature but do not forward it yet. */
  | { action: "hold" }
  /** Forward to the validator (the transaction really executes), then answer the client with an error. */
  | { action: "forward_then_error"; code: number; message: string }
  | { action: "forward_then_http_error"; status: number }
  /** Destroy the client connection without an answer (fetch failed / ECONNRESET). */
  | { action: "reset" };

export type Hook = (req: JsonRpcRequest) => HookResult | Promise<HookResult>;

export interface SentTransaction {
  signature: string;
  raw: Buffer;
  tx: VersionedTransaction;
  forwarded: boolean;
}

export interface RpcProxy {
  url: string;
  port: number;
  calls: JsonRpcRequest[];
  sent: SentTransaction[];
  /** Install a hook for one method; returns a remover. */
  on(method: string, hook: Hook): () => void;
  /** Hook that fires once for `method`, then removes itself. */
  once(method: string, hook: Hook): void;
  clearHooks(): void;
  /** Forward every held transaction to the validator now. */
  releaseHeld(): Promise<void>;
  /** Drop held transactions for good (they never reach the validator). */
  discardHeld(): void;
  countCalls(method: string): number;
  close(): Promise<void>;
}

function forwardHttp(targetPort: number, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: "POST",
        path: "/",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      },
      (res) => {
        let out = "";
        res.on("data", (d: Buffer) => (out += d.toString()));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 500, body: out });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export async function startRpcProxy(validatorRpcPort: number): Promise<RpcProxy> {
  const port = await freePortPair();
  const calls: JsonRpcRequest[] = [];
  const sent: SentTransaction[] = [];
  const hooks = new Map<string, Hook[]>();
  const held: { req: JsonRpcRequest; entry: SentTransaction }[] = [];

  const recordTx = (req: JsonRpcRequest, forwarded: boolean): SentTransaction | null => {
    if (req.method !== "sendTransaction") return null;
    const p = req.params ?? [];
    const encoded = typeof p[0] === "string" ? p[0] : "";
    const opts = (p[1] ?? {}) as { encoding?: string };
    const raw =
      opts.encoding === "base64"
        ? Buffer.from(encoded, "base64")
        : Buffer.from(bs58.decode(encoded));
    const tx = VersionedTransaction.deserialize(raw);
    const sig = tx.signatures[0];
    const entry: SentTransaction = {
      signature: sig ? bs58.encode(sig) : "",
      raw,
      tx,
      forwarded,
    };
    sent.push(entry);
    return entry;
  };

  const handleOne = async (req: JsonRpcRequest): Promise<{ status: number; json: unknown }> => {
    calls.push(req);
    const list = hooks.get(req.method) ?? [];
    let result: HookResult = { action: "forward" };
    for (const h of list) {
      result = await h(req);
      if (result.action !== "forward") break;
    }
    switch (result.action) {
      case "respond":
        recordTx(req, false);
        return { status: 200, json: { jsonrpc: "2.0", id: req.id, result: result.result } };
      case "error":
        recordTx(req, false);
        return {
          status: 200,
          json: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: result.code, message: result.message, data: result.data },
          },
        };
      case "http_error":
        return { status: result.status, json: null };
      case "reset":
        recordTx(req, false);
        return { status: -1, json: null };
      case "forward_then_error": {
        recordTx(req, true);
        await forwardHttp(validatorRpcPort, JSON.stringify(req));
        return {
          status: 200,
          json: {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: result.code, message: result.message },
          },
        };
      }
      case "forward_then_http_error": {
        recordTx(req, true);
        await forwardHttp(validatorRpcPort, JSON.stringify(req));
        return { status: result.status, json: null };
      }
      case "hold": {
        const entry = recordTx(req, false);
        if (!entry) throw new Error("hold is only valid for sendTransaction");
        held.push({ req, entry });
        return { status: 200, json: { jsonrpc: "2.0", id: req.id, result: entry.signature } };
      }
      case "forward": {
        recordTx(req, true);
        const r = await forwardHttp(validatorRpcPort, JSON.stringify(req));
        return { status: r.status, json: r.body ? (JSON.parse(r.body) as unknown) : null };
      }
    }
  };

  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      void (async () => {
        try {
          const parsed = JSON.parse(body) as JsonRpcRequest | JsonRpcRequest[];
          if (Array.isArray(parsed)) {
            const outs = await Promise.all(parsed.map(handleOne));
            if (outs.some((o) => o.status === -1)) {
              req.socket.destroy();
              return;
            }
            const bad = outs.find((o) => o.status !== 200);
            if (bad) {
              res.writeHead(bad.status).end();
              return;
            }
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(outs.map((o) => o.json)));
            return;
          }
          const out = await handleOne(parsed);
          if (out.status === -1) {
            req.socket.destroy();
            return;
          }
          if (out.status !== 200) {
            res.writeHead(out.status, { "content-type": "text/plain" }).end("proxy failure");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out.json));
        } catch (e) {
          res.writeHead(502, { "content-type": "text/plain" }).end(String(e));
        }
      })();
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));

  // WebSocket (port + 1): raw TCP pipe to the validator's pubsub port.
  const sockets = new Set<Socket>();
  const ws: TcpServer = createTcpServer((client) => {
    const upstream = connect(validatorRpcPort + 1, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream).pipe(client);
    const end = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("error", end);
    upstream.on("error", end);
    client.on("close", end);
    upstream.on("close", end);
  });
  await new Promise<void>((r) => ws.listen(port + 1, "127.0.0.1", r));

  const proxy: RpcProxy = {
    url: `http://127.0.0.1:${port}`,
    port,
    calls,
    sent,
    on(method, hook) {
      const list = hooks.get(method) ?? [];
      list.push(hook);
      hooks.set(method, list);
      return () => {
        const l = hooks.get(method) ?? [];
        hooks.set(
          method,
          l.filter((h) => h !== hook),
        );
      };
    },
    once(method, hook) {
      let fired = false;
      const remove = proxy.on(method, async (req) => {
        if (fired) return { action: "forward" };
        fired = true;
        remove();
        return hook(req);
      });
    },
    clearHooks() {
      hooks.clear();
    },
    async releaseHeld() {
      for (const h of held.splice(0)) {
        h.entry.forwarded = true;
        await forwardHttp(validatorRpcPort, JSON.stringify(h.req));
      }
    },
    discardHeld() {
      held.splice(0);
    },
    countCalls(method) {
      return calls.filter((c) => c.method === method).length;
    },
    async close() {
      server.closeAllConnections();
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      );
      await new Promise<void>((r) =>
        ws.close(() => {
          r();
        }),
      );
    },
  };
  return proxy;
}

/** A JSON-RPC error that looks like a preflight (simulation) failure. */
export function preflightFailure(message = "custom program error: 0x1"): HookResult {
  return {
    action: "error",
    code: -32002,
    message: `Transaction simulation failed: Error processing Instruction 1: ${message}`,
    data: {
      err: { InstructionError: [1, { Custom: 1 }] },
      logs: ["Program log: Error: insufficient funds"],
      accounts: null,
      unitsConsumed: 0,
      returnData: null,
    },
  };
}

/** True when the JSON-RPC sendTransaction request carries a transaction that touches `account`. */
export function sendTouches(req: JsonRpcRequest, account: string): boolean {
  if (req.method !== "sendTransaction") return false;
  const p = req.params ?? [];
  const encoded = typeof p[0] === "string" ? p[0] : "";
  const opts = (p[1] ?? {}) as { encoding?: string };
  const raw =
    opts.encoding === "base64" ? Buffer.from(encoded, "base64") : Buffer.from(bs58.decode(encoded));
  const tx = VersionedTransaction.deserialize(raw);
  return tx.message.staticAccountKeys.some((k) => k.toBase58() === account);
}
