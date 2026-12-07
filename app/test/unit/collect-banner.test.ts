// "Collect your winnings" banner and the My bets dot.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { collectHasNew, collectItem, collectKey, collectLine, collectToast, powUsd, type CollectItem } from "../../src/lib/collect.ts";
import { displayResort } from "../../src/lib/station.ts";

const read = (p: string) => readFileSync(join(import.meta.dirname, "../..", p), "utf8");

// Market 0 (Alta) as the API lists it after settling YES, read 2026-12-07.
const ALTA = {
  market_id: "0",
  resort: "Alta",
  phase: "settled_yes",
  outcome: "Yes" as const,
  y: "583463755",
  n: "452814458",
  total_shares: "509576623",
};
// Deano (HNtb…qXu6), read-only: the YES shares he held on Alta before collecting (the indexer's
// received_usdc for market 0 is 90476795; a winning share pays 1 powUSD).
const DEANO_ALTA = { yes: 90_476_795n, no: 0n, lp: 0n };

const item = (name: string, kind: CollectItem["kind"], payout: bigint, id = name): CollectItem => ({
  market_id: id,
  name,
  kind,
  payout,
});

describe("the Collect banner", () => {
  it("Deano's Alta win (90.476795 floors to 90.47, as My bets shows it): You won 90.47 powUSD on Alta.", () => {
    const it0 = collectItem(ALTA, DEANO_ALTA, displayResort(ALTA.resort));
    assert.ok(it0);
    assert.equal(it0.kind, "win");
    assert.equal(it0.payout, 90_476_795n);
    assert.equal(collectLine([it0]), "You won 90.47 powUSD on Alta.");
    assert.equal(collectToast([{ payout: it0.payout, landed: true }]), "Collected 90.47 powUSD.");
  });
  it("nothing to collect: no banner (losing side, still open, already collected)", () => {
    assert.equal(collectItem(ALTA, { yes: 0n, no: 5_000_000n, lp: 0n }, "Alta"), null);
    assert.equal(collectItem({ ...ALTA, phase: "open", outcome: null }, DEANO_ALTA, "Alta"), null);
    assert.equal(collectItem({ ...ALTA, phase: "result_in" }, DEANO_ALTA, "Alta"), null);
    assert.equal(collectItem(ALTA, { yes: 0n, no: 0n, lp: 0n }, "Alta"), null);
    assert.equal(collectLine([]), null);
  });
  it("several wins add up", () => {
    const line = collectLine([item("Alta", "win", 90_476_795n), item("Alyeska", "win", 30_000_000n), item("Lech", "win", 11_630_000n)]);
    assert.equal(line, "You won 132.10 powUSD on 3 markets.");
  });
  it("a market that resolved 50/50: each share pays 50¢", () => {
    const half = collectItem({ ...ALTA, phase: "called_off", outcome: "Void" }, DEANO_ALTA, "Alta");
    assert.ok(half);
    assert.equal(half.kind, "half");
    assert.equal(half.payout, 45_238_397n);
    assert.equal(collectLine([half]), "Alta resolved 50/50: 45.23 powUSD to collect.");
    assert.equal(
      collectLine([item("Alta", "half", 45_240_000n), item("Alyeska", "half", 1_000_000n)]),
      "2 markets resolved 50/50: 46.24 powUSD to collect.",
    );
  });
  it("a mix, or pool shares only, never says won", () => {
    assert.equal(collectLine([item("Alta", "win", 90_000_000n), item("Alyeska", "half", 2_000_000n)]), "92.00 powUSD to collect from 2 markets.");
    assert.equal(collectLine([item("Alta", "other", 3_210_000n)]), "3.21 powUSD to collect on Alta.");
  });
  it("amounts floor to the cent and group thousands; no dollar sign, never the word money", () => {
    assert.equal(powUsd(1_234_567_899n), "1,234.56 powUSD");
    const all = [
      collectLine([item("Alta", "win", 1n)]),
      collectLine([item("Alta", "half", 1n)]),
      collectToast([{ payout: 1n, landed: true }, { payout: 1n, landed: false }]),
      collectToast([{ payout: 1n, landed: false }]),
    ].join(" ");
    assert.doesNotMatch(all, /\$|money|refund/i);
  });
  it("a partial batch says so", () => {
    assert.equal(
      collectToast([{ payout: 90_476_795n, landed: true }, { payout: 5n, landed: false }]),
      "Collected 90.47 powUSD. The rest didn't go through. Try again.",
    );
    assert.equal(collectToast([{ payout: 5n, landed: false }]), "Nothing was collected. Try again.");
  });
  it("the key ignores order, so a closed banner returns only when another market is ready", () => {
    assert.equal(collectKey(["10", "2", "0"]), "0,2,10");
    assert.equal(collectKey(["0", "2"]), collectKey(["2", "0"]));
    assert.notEqual(collectKey(["0"]), collectKey(["0", "2"]));
    // closed on Alta + Alyeska: Alyeska collected elsewhere keeps it closed; a new market opens it again
    assert.equal(collectHasNew("0,1", "0,1"), false);
    assert.equal(collectHasNew("0", "0,1"), false);
    assert.equal(collectHasNew("0,2", "0,1"), true);
    assert.equal(collectHasNew("0", null), true);
    assert.equal(collectHasNew("", null), false);
  });
  it("under a cent: no banner", () => {
    assert.equal(collectItem(ALTA, { yes: 9_999n, no: 0n, lp: 0n }, "Alta"), null);
    assert.ok(collectItem(ALTA, { yes: 10_000n, no: 0n, lp: 0n }, "Alta"));
  });
});

describe("where it shows", () => {
  const layout = read("src/components/Layout.tsx");
  it("signed in, never the site's role wallets, and not on My bets (its own bar is there)", () => {
    assert.match(layout, /const collectOn = session\.mode === "signed_in" && !!address && !isHouseWallet\(address\);/);
    assert.match(layout, /const showCollect = anyReady && collectHasNew\(readyKey, closedKey\) && on !== "bets";/);
    assert.match(layout, /betsDot=\{anyReady\}/);
    assert.match(layout, /\{n\.key === "bets" && anyReady && <BetsDot \/>\}/);
  });
  it("closed for this visit only (sessionStorage), per wallet", () => {
    const st = read("src/client/storage.ts");
    assert.match(st, /window\.sessionStorage\.getItem\(`pow\.collect_closed\.\$\{wallet\}`\)/);
    assert.match(layout, /saveCollectClosed\(address, readyKey\)/);
  });
  it("Collect uses the same packed claim path as My bets", () => {
    const banner = read("src/components/CollectBanner.tsx");
    const claim = read("src/components/Claim.tsx");
    assert.match(banner, /await claimAll\(app, ready\)/);
    assert.match(claim, /const summary = claimAllSummary\(await claimAll\(app, infos\)\);/);
    assert.match(claim, /const results = await runBatch\(/);
    // one claim at a time on the page (banner and My bets)
    assert.match(claim, /if \(claiming\) throw new PreSignRefused\("A claim is already on its way\. Wait for it to finish\."\);/);
  });
  it("no new data source: the market list the app already reads, plus the wallet's balances", () => {
    assert.match(read("src/client/data.ts"), /usePoll\(on \? allMarkets : null, "markets-all-collect", 30_000\)/);
    assert.match(layout, /const h = holdingsOf\(m, balances\.data\);/);
  });
});
