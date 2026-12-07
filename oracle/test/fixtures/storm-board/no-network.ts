// Preload for the storm-board tests (docs/oracle.md §20.13: "makes no network calls").
// Any outbound network attempt prints NETWORK-ATTEMPT <what> on stderr and exits 97.
// Local IPC over a filesystem path (the tsx pipe) is allowed.
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import http2 from "node:http2";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

function deny(what: string): never {
  process.stderr.write(`NETWORK-ATTEMPT ${what}\n`);
  process.exit(97);
}

type Mutable = Record<string, unknown>;
const patch = (obj: object, key: string, what: string): void => {
  (obj as Mutable)[key] = () => deny(what);
};

patch(globalThis, "fetch", "fetch");
patch(globalThis, "WebSocket", "WebSocket");
patch(http, "request", "http");
patch(http, "get", "http");
patch(https, "request", "https");
patch(https, "get", "https");
patch(http2, "connect", "http2");
patch(tls, "connect", "tls");
patch(dgram, "createSocket", "dgram");
for (const k of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny"]) {
  patch(dns, k, `dns.${k}`);
  patch(dns.promises, k, `dns.promises.${k}`);
}

function isPathTarget(a: unknown[]): boolean {
  const o = a[0];
  if (Array.isArray(o)) return isPathTarget(o);
  if (typeof o === "string") return !/^\d+$/.test(o);
  return o !== null && typeof o === "object" && typeof (o as { path?: unknown }).path === "string";
}
const proto = net.Socket.prototype as unknown as Mutable;
const origConnect = proto["connect"] as (this: net.Socket, ...a: unknown[]) => net.Socket;
proto["connect"] = function (this: net.Socket, ...a: unknown[]): net.Socket {
  if (!isPathTarget(a)) deny("net.connect");
  return origConnect.apply(this, a);
};
syncBuiltinESMExports();
