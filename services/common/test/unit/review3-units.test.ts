// Review round 3 (services/REVIEW-3-DECISIONS.md F12, F13, F14, F16): the system units
// services/systemd/system/pow-{keeper,faucet}.service — the `# --- hardening` block the F4 probe
// replays, the F12 additions, credstore credentials, and the removal of the old user units.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SERVICES_ROOT } from "../helpers/env.ts";
import { hardeningBlock, walk } from "../helpers/fake-repo.ts";

interface Unit {
  text: string;
  all(key: string): string[];
  one(key: string): string | undefined;
  active: string;
}

function parseUnit(path: string): Unit {
  const text = readFileSync(path, "utf8");
  const entries: { key: string; value: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("["))
      continue;
    const i = line.indexOf("=");
    if (i > 0) entries.push({ key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() });
  }
  const all = (key: string) => entries.filter((e) => e.key === key).map((e) => e.value);
  return {
    text,
    all,
    one: (key) => all(key).at(-1),
    active: entries.map((e) => `${e.key}=${e.value}`).join("\n"),
  };
}

const words = (vs: string[]) => vs.flatMap((v) => v.split(/\s+/)).filter((w) => w !== "");
const SYSTEMD = join(SERVICES_ROOT, "systemd");

/** Directives the hardening block must hold (the probe replays exactly this block, F4/F12). */
const HARDENING_BOTH = [
  "NoNewPrivileges=yes",
  "ProtectSystem=strict",
  "ProtectHome=yes",
  "PrivateTmp=yes",
  "PrivateDevices=yes",
  "PrivateUsers=yes",
  "PrivateIPC=yes",
  "ProtectKernelTunables=yes",
  "ProtectKernelModules=yes",
  "ProtectControlGroups=yes",
  "RestrictSUIDSGID=yes",
  "RestrictRealtime=yes",
  "LockPersonality=yes",
  "ProtectProc=invisible",
  "ProcSubset=pid",
  "ProtectClock=yes",
  "ProtectHostname=yes",
  "ProtectKernelLogs=yes",
  "RestrictNamespaces=yes",
  "SystemCallFilter=@system-service",
  "SystemCallFilter=~@privileged",
  "SystemCallArchitectures=native",
  "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
  "CapabilityBoundingSet=",
];

const NAMES = ["keeper", "faucet"] as const;

describe("F14: the old user units are gone", () => {
  for (const name of NAMES) {
    it(`F14: services/systemd/pow-${name}.service no longer exists`, () => {
      assert.ok(!existsSync(join(SYSTEMD, `pow-${name}.service`)));
    });
  }

  it("F11/F14: no file under services/systemd contains /home", () => {
    const hits = walk(SYSTEMD)
      .filter((e) => e.kind === "file" && readFileSync(e.abs, "utf8").includes("/home"))
      .map((e) => e.rel);
    assert.deepEqual(hits, []);
  });
});

for (const name of NAMES) {
  describe(`F12/F13/F16: pow-${name}.service (system unit)`, () => {
    const path = join(SYSTEMD, "system", `pow-${name}.service`);
    const u = parseUnit(path);
    const block = hardeningBlock(u.text);

    it(`F12: ${name}: has a '# --- hardening' marker line in [Service], before [Install]`, () => {
      const lines = u.text.split("\n").map((l) => l.trim());
      const marker = lines.findIndex((l) => l.startsWith("# --- hardening"));
      const service = lines.indexOf("[Service]");
      const install = lines.indexOf("[Install]");
      assert.ok(marker >= 0, "no '# --- hardening' marker");
      assert.ok(service >= 0 && service < marker, "marker not inside [Service]");
      assert.ok(install > marker, "marker not before [Install]");
      assert.equal(lines.filter((l) => l.startsWith("# --- hardening")).length, 1, "two markers");
    });

    it(`F12: ${name}: the hardening block holds every existing directive plus ~@privileged and PrivateIPC`, () => {
      assert.ok(block, "no hardening block");
      for (const d of HARDENING_BOTH) assert.ok(block.includes(d), `hardening block lacks ${d}`);
      // Every line is a Key=Value directive the probe can pass as -p.
      for (const l of block) assert.match(l, /^[A-Za-z]+=/, `not a directive: ${l}`);
    });

    it(`F12: ${name}: the hardening block holds no start, env-file, credential or identity directive (the probe must not read keys or the env files)`, () => {
      assert.ok(block, "no hardening block");
      for (const l of block) {
        assert.ok(
          !/^(ExecStart|ExecStartPre|EnvironmentFile|Environment|LoadCredential|SetCredential|User|Group|WorkingDirectory)=/.test(
            l,
          ),
          `not a hardening directive: ${l}`,
        );
      }
    });

    it(`F12: ${name}: MemoryDenyWriteExecute is not set (it breaks V8)`, () => {
      assert.ok(!/MemoryDenyWriteExecute\s*=\s*(yes|true|1)/i.test(u.active));
    });

    // G1: systemd-run -p rejects a keyword mixed with other entries in one value, so each keyword
    // has its own line (the F12 sets of words are unchanged).
    const ipLines = (block ?? []).filter((l) => /^IPAddress(Allow|Deny)=/.test(l));
    if (name === "keeper") {
      it("F12/G1: keeper: IPAddressDeny=localhost, =link-local, =multicast (one keyword per line), then IPAddressAllow=127.0.0.53 127.0.0.54 (in the block)", () => {
        assert.ok(block, "no hardening block");
        assert.deepEqual(words(u.all("IPAddressDeny")).sort(), [
          "link-local",
          "localhost",
          "multicast",
        ]);
        assert.deepEqual(words(u.all("IPAddressAllow")).sort(), ["127.0.0.53", "127.0.0.54"]);
        assert.deepEqual(
          ipLines,
          [
            "IPAddressDeny=localhost",
            "IPAddressDeny=link-local",
            "IPAddressDeny=multicast",
            "IPAddressAllow=127.0.0.53 127.0.0.54",
          ],
          block.join("\n"),
        );
      });
    } else {
      it("F12/G1: faucet: IPAddressDeny=link-local, IPAddressDeny=multicast (one keyword per line; keeps loopback for the proxy and DNS), in the block", () => {
        assert.ok(block, "no hardening block");
        assert.deepEqual(words(u.all("IPAddressDeny")).sort(), ["link-local", "multicast"]);
        assert.deepEqual(u.all("IPAddressAllow"), [], "faucet has an IPAddressAllow");
        assert.deepEqual(
          ipLines,
          ["IPAddressDeny=link-local", "IPAddressDeny=multicast"],
          block.join("\n"),
        );
      });
    }

    it(`G1: ${name}: no IPAddressAllow=/IPAddressDeny= line mixes a keyword (any, localhost, link-local, multicast) with any other word, and none is empty (an empty value resets the list)`, () => {
      const keywords = new Set(["any", "localhost", "link-local", "multicast"]);
      const all = u.text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^IPAddress(Allow|Deny)\s*=/.test(l));
      assert.ok(all.length > 0, "no IPAddress lines");
      for (const l of all) {
        const ws = l
          .slice(l.indexOf("=") + 1)
          .trim()
          .split(/\s+/)
          .filter((w) => w !== "");
        assert.ok(ws.length > 0, `empty value: ${l}`);
        if (ws.some((w) => keywords.has(w)))
          assert.equal(ws.length, 1, `keyword mixed with other entries: ${l}`);
      }
    });

    it(`F16: ${name}: DynamicUser=yes and ExecStart under /opt/pow-markets/node/bin/node`, () => {
      assert.equal(u.one("DynamicUser"), "yes");
      const exec = (u.one("ExecStart") ?? "").split(/\s+/);
      assert.equal(exec[0], "/opt/pow-markets/node/bin/node");
      assert.equal(exec[1], `/opt/pow-markets/services/${name}/dist/${name}/src/main.js`);
    });

    it(`F16: ${name}: EnvironmentFile=/etc/pow-markets/${name}.env (and not the other unit's)`, () => {
      assert.deepEqual(u.all("EnvironmentFile"), [`/etc/pow-markets/${name}.env`]);
      const other = name === "keeper" ? "faucet" : "keeper";
      assert.ok(!u.text.includes(`${other}.env`), `${name} names ${other}.env`);
    });

    it(`F16: ${name}: StateDirectory=pow-${name}`, () => {
      assert.equal(u.one("StateDirectory"), `pow-${name}`);
    });

    it(`F13/F16: ${name}: every LoadCredential is a credstore name without a path; no dev-wallet or oracle`, () => {
      const creds = u.all("LoadCredential");
      assert.ok(creds.length > 0, "no LoadCredential");
      for (const c of creds) assert.match(c, /^[a-z-]+$/, `LoadCredential=${c} has a path`);
      assert.ok(!/dev-wallet/i.test(u.active), "dev-wallet named");
      assert.ok(!/oracle/i.test(u.active), "oracle named");
      assert.ok(!/LoadCredentialEncrypted|SetCredential|ImportCredential/.test(u.active));
    });

    it(`F11: ${name}: no /home and no %h anywhere`, () => {
      assert.ok(!u.text.includes("/home"));
      assert.ok(!u.text.includes("%h"));
    });
  });
}
