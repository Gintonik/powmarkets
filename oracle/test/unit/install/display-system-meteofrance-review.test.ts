// docs/oracle.md §20.22 ruling 14 for scripts/devnet-display-system.sh: the station validator and every probe unit run
// with /run/credentials hidden (the recorder's own unit keeps its credential), and the installed recorder unit has
// LimitCORE=0. Run inside the fake repo and fake system root of ../../helpers/display-install.ts. Written from the spec.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { removeTmpDirs } from "../../helpers/tmp.ts";
import { buildDisplayRepo, type RunResult } from "../../helpers/display-install.ts";
import { throwawayKey } from "../../helpers/meteofrance-obs.ts";

after(removeTmpDirs);

const show = (r: RunResult) => `exit ${String(r.status)}\n${r.output}`;
const HIDE = "TemporaryFileSystem=/run/credentials:ro";

describe("display install: /run/credentials is hidden from the probe units; LimitCORE=0 on the recorder", () => {
  for (const withKey of [false, true])
    it(`install ${withKey ? "with" : "without"} the key`, () => {
      const repo = buildDisplayRepo();
      if (withKey) repo.writeSys("/etc/credstore/meteofrance-apikey", `${throwawayKey()}\n`, 0o400);
      const r = repo.run(["install"]);
      assert.equal(r.status, 0, show(r));
      const runs = r.calls.filter((c) => c.cmd.endsWith("systemd-run") || c.cmd === "systemd-run");
      assert.ok(runs.length > 5, `only ${String(runs.length)} systemd-run calls`);
      for (const c of runs) {
        assert.ok(c.args.includes(HIDE) || c.args.join(" ").includes(HIDE), c.args.join(" "));
        // round 9: the station validator probe too leaves no failed transient unit behind
        if (c.args.includes("--wait"))
          assert.ok(c.args.includes("--collect"), `no --collect: ${c.args.join(" ")}`);
      }
      const unit = readFileSync(repo.sys.unit, "utf8");
      assert.match(unit, /^LimitCORE=0$/m);
    });
});
