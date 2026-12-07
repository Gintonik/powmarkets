// Regression tests for the R1 re-check: (1) HIGH, createPinnedFetch crashed the process on an HTTP
// status outside 200–599 (`new Response` RangeError inside the node:https callback); (2) IPv6 forms
// wrapping private/loopback IPv4; (3) TLS-weakening flags in process.execArgv; (4) archive state dir
// and SQLite WAL/SHM modes. docs/oracle.md "R1 review additions", O12.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertTlsEnv, isPublicAddress } from "../../../src/fetch.ts";
import { openArchive } from "../../../src/archive.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { rawResponse } from "../../helpers/readers.ts";

const FETCH_TS = new URL("../../../src/fetch.ts", import.meta.url).href;
const TLS_DIR = fileURLToPath(new URL("../../fixtures/tls/", import.meta.url));

/**
 * Runs one get() in a child process against a local TLS server (test-only self-signed cert) that
 * answers `robotsStatus` for /robots.txt and `targetStatus` for everything else. Prints the outcome.
 * A crash (uncaught RangeError) shows as a non-zero exit.
 */
function runPinned(robotsStatus: number, targetStatus: number) {
  const script = `
    import tls from "node:tls";
    import { readFileSync } from "node:fs";
    const { createFetcher, createPinnedFetch, memoryRobotsCache } = await import(${JSON.stringify(FETCH_TS)});
    const key = readFileSync(${JSON.stringify(join(TLS_DIR, "key.pem"))});
    const cert = readFileSync(${JSON.stringify(join(TLS_DIR, "cert.pem"))}, "utf8");
    const served = [];
    const server = tls.createServer({ key, cert }, (s) => {
      let buf = "";
      s.on("error", () => {});
      s.on("data", (d) => {
        buf += d.toString("latin1");
        if (!buf.includes("\\r\\n\\r\\n")) return;
        const path = buf.split(" ")[1];
        served.push(path);
        const st = path === "/robots.txt" ? ${robotsStatus} : ${targetStatus};
        s.end("HTTP/1.1 " + st + " Odd\\r\\nContent-Type: text/csv\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nok");
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const pinned = createPinnedFetch(() => Promise.resolve(["127.0.0.1"]), {
      ca: cert,
      port,
      isAllowed: () => true,
    });
    const f = createFetcher({
      fetch: pinned,
      now: () => Date.now(),
      robots: memoryRobotsCache(),
      lookup: () => Promise.resolve(["8.8.8.8"]),
      timeoutMs: 5000,
    });
    const r = await f.get({ url: "https://oracle-test.example/x.csv" }, ["oracle-test.example"]);
    await new Promise((res) => setTimeout(res, 300)); // a late callback would throw here
    server.close();
    process.stdout.write(JSON.stringify({ served, out: r.ok ? { ok: true, status: r.response.status } : { ok: false, error: r.error } }));
  `;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/proxy|^NODE_(TLS|EXTRA|USE|OPTIONS)/i.test(k)) env[k] = v;
  const p = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  return { status: p.status, stdout: p.stdout, stderr: p.stderr };
}

describe("R1 re-check (HIGH): createPinnedFetch survives an out-of-range HTTP status", () => {
  it("control: a 200 through the local TLS server is ok (the harness works)", () => {
    const r = runPinned(404, 200);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      served: ["/robots.txt", "/x.csv"],
      out: { ok: true, status: 200 },
    });
  });

  for (const st of [999, 600, 700])
    it(`the target answers HTTP/1.1 ${st} → network, the process survives`, () => {
      const r = runPinned(404, st);
      assert.equal(r.status, 0, `the process crashed:\n${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), {
        served: ["/robots.txt", "/x.csv"],
        out: { ok: false, error: "network" },
      });
    });

  for (const st of [600, 999])
    it(`robots.txt answers HTTP/1.1 ${st} → network (unreachable), the process survives`, () => {
      const r = runPinned(st, 200);
      assert.equal(r.status, 0, `the process crashed:\n${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), {
        served: ["/robots.txt"],
        out: { ok: false, error: "network" },
      });
    });
});

describe("R1 re-check: isPublicAddress refuses IPv6 forms wrapping private or loopback IPv4", () => {
  const refused = [
    // NAT64 well-known prefix 64:ff9b::/96
    "64:ff9b::10.0.0.1",
    "64:ff9b::a00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b::192.168.1.1",
    "64:ff9b::169.254.169.254",
    // SIIT ::ffff:0:a.b.c.d
    "::ffff:0:10.0.0.1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:a00:1",
    "::ffff:0:c0a8:101",
    // 6to4 2002::/16 with a private or loopback v4 in bits 16–47
    "2002:a00:1::",
    "2002:a00:1::1",
    "2002:7f00:1::1",
    "2002:c0a8:101::1",
    "2002:ac10:1::1",
    "2002:a9fe:a9fe::1",
    // deprecated site-local fec0::/10
    "fec0::1",
    "fed0::1",
    "feff::1",
  ];
  for (const ip of refused)
    it(`${ip} is not public`, () => {
      assert.equal(isPublicAddress(ip), false);
    });
  it("ordinary global IPv6 stays public", () => {
    for (const ip of ["2001:4860:4860::8888", "2a00:1450:4001::1"])
      assert.equal(isPublicAddress(ip), true, ip);
  });
});

describe("R1 re-check: assertTlsEnv also checks the process's execArgv", () => {
  const bad = [
    ["--use-openssl-ca"],
    ["--use-system-ca"],
    ["--use-bundled-ca"],
    ["--max-old-space-size=64", "--use-openssl-ca"],
    ["--tls-min-v1.0"],
    ["--tls-min-v1.1"],
    ["--tls-cipher-list=NULL"],
    ["--tls-keylog=/tmp/keys.log"],
  ];
  for (const argv of bad)
    it(`refuses execArgv ${JSON.stringify(argv)}`, () => {
      assert.throws(() => {
        assertTlsEnv({}, argv);
      }, Error);
    });
  it("refuses the same --tls-* flags in NODE_OPTIONS", () => {
    for (const o of ["--tls-min-v1.0", "--tls-keylog=/tmp/k", "--tls-cipher-list=ALL"])
      assert.throws(() => {
        assertTlsEnv({ NODE_OPTIONS: o }, []);
      }, Error);
  });
  it("accepts harmless execArgv", () => {
    assertTlsEnv({}, []);
    assertTlsEnv({}, ["--max-old-space-size=64", "--enable-source-maps", "--tls-min-v1.3"]);
  });
  it("defaults to process.execArgv (this test process is clean)", () => {
    assertTlsEnv({});
  });
});

describe("R1 re-check: archive modes on an existing dir and for WAL files", () => {
  const mode = (p: string) => statSync(p).mode & 0o777;

  it("an existing state dir with looser permissions is chmodded to 0700 on open", () => {
    const dir = join(makeTmpDir("pow-archive"), "state");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const a = openArchive(dir);
    try {
      assert.equal(mode(dir), 0o700);
    } finally {
      a.close();
    }
  });

  it("the DB uses WAL; archive.sqlite, -wal and -shm are 0600 even under umask 022", () => {
    const dir = makeTmpDir("pow-archive");
    const old = process.umask(0o022);
    try {
      const a = openArchive(dir);
      try {
        a.recordFetch({ source_id: 1, response: rawResponse("wal check") });
        const files = readdirSync(dir).filter((n) => n.startsWith("archive.sqlite"));
        for (const want of ["archive.sqlite", "archive.sqlite-wal", "archive.sqlite-shm"])
          assert.ok(files.includes(want), `${want} exists: ${JSON.stringify(files)}`);
        for (const f of files) assert.equal(mode(join(dir, f)), 0o600, f);
      } finally {
        a.close();
      }
    } finally {
      process.umask(old);
    }
  });
});
