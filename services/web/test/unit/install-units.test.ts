// services/systemd/system/pow-web.service and pow-relay.service (docs/webapp.md §1.2, docs/relay.md §1,
// §7; the project lead's install decisions): the same `# --- hardening` block as pow-faucet (which
// scripts/devnet-web-system.sh check replays), no /home path, the right env file, credentials and
// state per unit, and nothing that lets one service reach the other's secrets.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import { hardeningBlock } from "../../../common/test/helpers/fake-repo.ts";

const DIR = join(SERVICES_ROOT, "systemd/system");
const text = (name: string) => readFileSync(join(DIR, name), "utf8");

interface Unit {
  text: string;
  all(key: string): string[];
  one(key: string): string | undefined;
  /** key=value lines before the hardening marker. */
  head: string[];
}

function parseUnit(name: string): Unit {
  const t = text(name);
  const entries: { key: string; value: string; inHead: boolean }[] = [];
  let inHead = true;
  for (const raw of t.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("# --- hardening")) inHead = false;
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("["))
      continue;
    const i = line.indexOf("=");
    if (i > 0)
      entries.push({ key: line.slice(0, i).trim(), value: line.slice(i + 1).trim(), inHead });
  }
  const all = (key: string) => entries.filter((e) => e.key === key).map((e) => e.value);
  return {
    text: t,
    all,
    one: (key) => all(key).at(-1),
    head: entries.filter((e) => e.inHead).map((e) => `${e.key}=${e.value}`),
  };
}

/** The unit without its comment lines. */
const code = (u: Unit) => u.text.replace(/^\s*#.*$/gm, "");

const env = (u: Unit) =>
  Object.fromEntries(
    u.all("Environment").map((v) => {
      const i = v.indexOf("=");
      return [v.slice(0, i), v.slice(i + 1)];
    }),
  );

const FAUCET_BLOCK = hardeningBlock(text("pow-faucet.service"))!;
const NAMES = ["pow-web.service", "pow-relay.service"] as const;

describe("pow-web / pow-relay units: hardening", () => {
  it("the faucet's block is the reference and is non-trivial", () => {
    assert.ok(FAUCET_BLOCK.length >= 25, FAUCET_BLOCK.join("\n"));
  });

  for (const name of NAMES) {
    it(`${name}: the hardening block is exactly pow-faucet's (loopback stays open)`, () => {
      assert.deepEqual(hardeningBlock(text(name)), FAUCET_BLOCK);
      for (const need of [
        "ProtectSystem=strict",
        "ProtectHome=yes",
        "PrivateUsers=yes",
        "NoNewPrivileges=yes",
        "CapabilityBoundingSet=",
        "SystemCallFilter=~@privileged",
        "IPAddressDeny=link-local",
        "IPAddressDeny=multicast",
      ]) {
        assert.ok(hardeningBlock(text(name))!.includes(need), `${name}: ${need}`);
      }
      assert.ok(!/IPAddressDeny=(any|localhost)/.test(text(name)), "loopback must stay open");
    });

    it(`${name}: no hardening directive is set again (weakened) outside the block`, () => {
      const keys = new Set(hardeningBlock(text(name))!.map((l) => l.slice(0, l.indexOf("="))));
      const dup = parseUnit(name).head.filter((l) => keys.has(l.slice(0, l.indexOf("="))));
      assert.deepEqual(dup, []);
    });

    it(`${name}: DynamicUser, no /home path anywhere, no /opt/pow-markets path, runs from /opt/pow-web`, () => {
      const u = parseUnit(name);
      assert.equal(u.one("DynamicUser"), "yes");
      assert.ok(!u.text.includes("/home"), `${name} names /home`);
      assert.ok(!code(u).includes("/opt/pow-markets"), `${name} names /opt/pow-markets`);
      assert.equal(u.one("WorkingDirectory"), "/opt/pow-web");
      assert.match(
        u.one("ExecStart") ?? "",
        /^\/opt\/pow-web\/node\/bin\/node \/opt\/pow-web\/services\//,
      );
      assert.equal(u.one("RestartPreventExitStatus"), "2");
      assert.ok(
        !u.all("User").length && !u.all("Group").length,
        "a fixed User/Group defeats DynamicUser",
      );
      assert.equal(u.one("StateDirectoryMode"), "0700");
    });

    it(`${name}: no IPAddress line mixes a keyword with other entries (G1)`, () => {
      for (const v of [
        ...parseUnit(name).all("IPAddressDeny"),
        ...parseUnit(name).all("IPAddressAllow"),
      ]) {
        const ws = v.split(/\s+/);
        if (ws.length > 1)
          assert.ok(
            !ws.some((w) => ["any", "localhost", "link-local", "multicast"].includes(w)),
            v,
          );
      }
    });
  }
});

describe("pow-web.service", () => {
  const u = parseUnit("pow-web.service");
  const e = env(u);

  it("holds no key at all (no LoadCredential, no keypair variable)", () => {
    assert.deepEqual(u.all("LoadCredential"), []);
    assert.deepEqual(u.all("SetCredential"), []);
    assert.ok(!/KEYPAIR|credstore|%d\//.test(code(u)));
  });

  it("reads web.env, listens on 127.0.0.1:8789, runs the web entry point", () => {
    assert.deepEqual(u.all("EnvironmentFile"), ["/etc/pow-markets/web.env"]);
    assert.equal(e.WEB_HOST, "127.0.0.1");
    assert.equal(e.WEB_PORT, "8789");
    assert.equal(
      u.one("ExecStart"),
      "/opt/pow-web/node/bin/node /opt/pow-web/services/web/dist/services/web/src/main.js",
    );
  });

  it("state in /var/lib/pow-web; the oracle feed read-only; MemoryMax=512M", () => {
    assert.equal(u.one("StateDirectory"), "pow-web");
    assert.equal(e.WEB_DB_DIR, "/var/lib/pow-web");
    assert.deepEqual(u.all("ReadOnlyPaths"), [
      "/var/lib/pow-oracle-feed",
      "/var/lib/pow-oracle-feed-display",
    ]);
    assert.equal(e.WEB_FEED_DIR, "/var/lib/pow-oracle-feed");
    assert.equal(e.WEB_FEED_DISPLAY_DIR, "/var/lib/pow-oracle-feed-display");
    assert.equal(u.one("MemoryMax"), "512M");
    assert.deepEqual(u.all("ReadWritePaths"), []);
    assert.deepEqual(u.all("SupplementaryGroups"), []);
  });

  it("every data path is inside the release", () => {
    for (const k of [
      "POW_CONFIG",
      "POW_IDL",
      "WEB_SOURCES",
      "WEB_DISPLAY",
      "WEB_REGIONS",
      "WEB_BLOCKED_WORDS",
    ]) {
      assert.match(e[k] ?? "", /^\/opt\/pow-web\//, k);
    }
  });

  it("names no RPC URL itself (it comes from root-only web.env)", () => {
    assert.ok(!/helius|RPC_URL=/i.test(code(u)));
  });
});

describe("pow-relay.service", () => {
  const u = parseUnit("pow-relay.service");
  const e = env(u);

  it("loads exactly its own credential by name (no path), as %d/relay-key", () => {
    assert.deepEqual(u.all("LoadCredential"), ["relay-key"]);
    assert.equal(e.RELAY_KEYPAIR, "%d/relay-key");
    assert.ok(!/dev-wallet|oracle|keeper-key|mint-authority|faucet-wallet/.test(code(u)));
  });

  it("reads relay.env, listens on 127.0.0.1:8790, runs the relay entry point, never Helius", () => {
    assert.deepEqual(u.all("EnvironmentFile"), ["/etc/pow-markets/relay.env"]);
    assert.equal(e.RELAY_HOST, "127.0.0.1");
    assert.equal(e.RELAY_PORT, "8790");
    assert.equal(
      u.one("ExecStart"),
      "/opt/pow-web/node/bin/node /opt/pow-web/services/relay/dist/relay/src/main.js",
    );
    assert.ok(!/helius/i.test(code(u)));
  });

  it("state in /var/lib/pow-relay; no access to pow-web's state or the feed", () => {
    assert.equal(u.one("StateDirectory"), "pow-relay");
    assert.equal(e.RELAY_DB, "/var/lib/pow-relay/relay.sqlite");
    assert.deepEqual(u.all("ReadOnlyPaths"), []);
    assert.deepEqual(u.all("ReadWritePaths"), []);
    assert.ok(!code(u).includes("pow-web.service") && !code(u).includes("/var/lib/pow-web"));
  });
});

describe("the script and the units agree", () => {
  const script = readFileSync(join(SERVICES_ROOT, "../scripts/devnet-web-system.sh"), "utf8");
  it("the script's import check starts from each unit's ExecStart entry point", () => {
    for (const name of NAMES) {
      const entry = parseUnit(name).one("ExecStart")!.split(" ")[1]!.replace("/opt/pow-web/", "");
      assert.ok(script.includes(entry), `${entry} not checked by the script`);
    }
  });
  it("the script writes the env files the units read", () => {
    assert.match(script, /write_env web\.env /);
    assert.match(script, /write_env relay\.env /);
    assert.match(script, /copy_key "\$RELAY_KEY_SRC" "\$RELAY_KEY_NAME"/);
    assert.match(script, /^RELAY_KEY_NAME="relay-key"$/m);
  });
});
