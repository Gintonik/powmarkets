// The POW Markets documentation (rewrite 2026-12-03): eight pages, dense and precise, facts from the repo (SPEC.md,
// docs/oracle.md, docs/pricing.md, docs/webapp.md, the program constants). Content is data, built statically: groups of
// pages, each page a list of sections (the "On this page" list and the search index come from these). The old small
// pages redirect to their section here (DOC_ALIASES). Wording: a called-off market "resolves 50/50: each YES and each
// NO share pays 50¢" (the wording rules in docs/webapp.md). The devnet / no-real-value fact lives in Overview and the
// Terms only.
import Link from "next/link";
import type { ReactNode } from "react";
import { CONTACT_EMAIL } from "../components/DocPage.tsx";
import { MAP_URL } from "../components/ProfileCard.tsx";
import { StateDot } from "../components/StateChip.tsx";
import { REGION_ORDER, shownDataSources, type DataSource } from "../lib/data-sources.ts";
import { dataStats } from "../generated/data-stats.ts";
import type { DocIndexEntry } from "../lib/docs-search.ts";

export interface DocSection {
  id: string;
  title: string;
  body: ReactNode;
}
export interface DocPageData {
  slug: string;
  title: string;
  /** One line under the title, and on the docs index card. */
  lead?: string;
  sections: DocSection[];
}
export interface DocGroup {
  title: string;
  pages: DocPageData[];
}

const Mail = () => <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
const D = (href: string, text: string) => <Link href={`/docs/${href}`}>{text}</Link>;
const PROGRAM_ID = "2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb";

const T = ({ head, rows }: { head: string[]; rows: ReactNode[][] }) => (
  <div className="doc-table-wrap">
    <table className="doc-table">
      <thead>
        <tr>
          {head.map((h) => (
            <th key={h}>{h}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            {r.map((c, j) => (
              <td key={j} data-h={head[j]}>
                {c}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);
const M = ({ children }: { children: string }) => <pre className="doc-math">{children}</pre>;

const OVERVIEW: DocPageData = {
  slug: "overview",
  title: "Overview",
  lead: "Binary markets on fresh snowfall at ski resorts, traded against an on-chain pool on Solana.",
  sections: [
    {
      id: "what",
      title: "What POW Markets is",
      body: (
        <>
          <p>
            Each market asks one question: will a resort get at least a given amount of snow within a fixed window, as measured
            by one automatic station near the resort? You buy YES or NO shares from the market&apos;s pool. A winning share pays $1; a losing share
            pays nothing. Prices move with every trade and read as the market&apos;s probability.
          </p>
          <p>
            The program, the pool and every position are on Solana. Results come from the station in the market&apos;s rules,
            which are fixed when the market opens and locked on-chain by their hash.
          </p>
        </>
      ),
    },
    {
      id: "devnet",
      title: "Devnet beta",
      body: (
        <p>
          POW Markets runs on Solana devnet as a closed beta. Markets are collateralised in <b>powUSD</b>, a test token with 6
          decimals and no value; it can&apos;t be bought, sold or redeemed for anything. Signing in for the first time adds 100
          powUSD to an empty wallet; after that, a refill of 100 powUSD is available once every 24 hours (not when the wallet
          already holds more than 500).
        </p>
      ),
    },
    {
      id: "anatomy",
      title: "Anatomy of a market",
      body: (
        <T
          head={["Field", "Meaning"]}
          rows={[
            ["Resort", "The place the question is about. Shown with its region and country."],
            ["Line", "The amount of snow needed for YES, in whole cm (shown in your unit)."],
            ["Window", "Measuring days, each ending at the station's day boundary (for example 08:00 local). Trading closes at the end of the window."],
            ["Station", "The automatic snow-depth station that settles the market. Named on the market page once the market is final."],
            ["Rules", "The full rules text, hashed with SHA-256 into the market account. The page shows the hash while the market is open and the full text once it settles."],
          ]}
        />
      ),
    },
    {
      id: "quick-start",
      title: "Quick start",
      body: (
        <ol>
          <li>Sign in with email, Google or a Solana wallet. A new wallet receives 100 powUSD.</li>
          <li>Open a market and pick YES or NO. The panel shows the payout, the new price and the fee before you confirm.</li>
          <li>Sell at the current price any time while the market trades, or hold until it settles.</li>
          <li>After settlement, a banner at the top of the site says what you won; Collect pays out every finished market in one go. Winning shares pay $1 each; a called-off market resolves 50/50, each share pays 50¢.</li>
        </ol>
      ),
    },
    {
      id: "lifecycle",
      title: "Market lifecycle",
      body: (
        <>
          <T
            head={["State", "What happens", "What you can do"]}
            rows={[
              [<><StateDot k="open" />Open</>, "The pool trades; the window has not started yet.", "Buy, sell, add or remove liquidity"],
              [<><StateDot k="counting" />Counting</>, "The window is running and the station's readings are added up. Trading goes on until the window ends, or until a result is proposed.", "Buy, sell, add or remove liquidity"],
              [<><StateDot k="paused" />Trading paused</>, "Trading is paused. Removing liquidity, results and payouts can never be paused.", "Remove liquidity"],
              [<><StateDot k="closed" />Closed</>, "The window has ended; the result is not posted yet.", "Remove liquidity"],
              [<><StateDot k="result" />Result posted</>, "A result is posted with its evidence hash. A 2-hour challenge window starts.", "Challenge (bond $50)"],
              [<><StateDot k="challenged" />Challenged</>, "The challenge is reviewed against the station data and ruled YES, NO or called off within 7 days. With no ruling by then, the posted result stands.", "Wait"],
              [<><StateDot k="settled_yes" /><StateDot k="settled_no" />Settled YES / Settled NO</>, "Final. Each winning share pays $1.", "Claim"],
              [<><StateDot k="called_off" />Called off (resolves 50/50)</>, "Final. Each YES and each NO share pays 50¢.", "Claim"],
            ]}
          />
          <p>
            A market is called off when the station has not published every day of the window 72 hours after it ends (and the
            line wasn&apos;t already reached), or when a challenge is ruled that way. Details in {D("settlement/#called-off", "Settlement")}.
          </p>
        </>
      ),
    },
    {
      id: "pow-map",
      title: "Forecasts and the POW Map",
      body: (
        <p>
          Forecast charts (four weather models via Open-Meteo, refreshed about hourly) and the{" "}
          <a href={MAP_URL} target="_blank" rel="noopener noreferrer">
            POW Map
          </a>{" "}
          are for display. They never touch prices, guards or settlement.
        </p>
      ),
    },
  ],
};

const TRADING: DocPageData = {
  slug: "trading",
  title: "Trading",
  lead: "Outcome shares, the pool that prices them, the fee and the guards on every trade.",
  sections: [
    {
      id: "shares",
      title: "YES and NO shares",
      body: (
        <>
          <p>
            Each market has a YES and a NO token (SPL, 6 decimals). One YES plus one NO is always worth exactly $1: $1 of powUSD
            mints one of each, and one of each burns back into $1. At settlement the winning side pays $1 per share and the other
            side pays nothing; a called-off market pays 50¢ for each YES and each NO share.
          </p>
          <p>
            You never handle pairs yourself: whenever a transaction would leave you holding both sides in a running market, the app
            adds a merge that turns the pairs back into powUSD.
          </p>
        </>
      ),
    },
    {
      id: "price",
      title: "Price and probability",
      body: (
        <>
          <p>
            The pool holds <i>y</i> YES and <i>n</i> NO shares. The price of YES is the share of NO in the pool, and the two prices
            always add up to $1:
          </p>
          <M>{"p(YES) = n / (y + n)        p(NO) = y / (y + n) = 1 − p(YES)"}</M>
          <p>
            A YES price of 56¢ reads as a 56% chance. Prices are shown in whole cents, rounded to the nearest cent (a half cent
            to the even cent), so YES and NO always add up to 100¢, and the chance is the YES price. While the market is open
            they stay between 1¢ and 99¢.
          </p>
        </>
      ),
    },
    {
      id: "pool",
      title: "The pool",
      body: (
        <>
          <p>
            The pool is a constant-product market maker on the two outcome tokens (the FPMM design). Trades never lower the
            product of the reserves; fees and new liquidity raise it; only removing liquidity lowers it.
          </p>
          <M>{"k = y · n"}</M>
          <p>
            <b>Buying YES with a dollars.</b> The fee comes off first: 0.5% goes to the protocol and 1.5% is added to both
            reserves. The rest mints a′ YES and a′ NO; the NO goes into the pool and YES comes out until the product is back to
            k:
          </p>
          <M>{"fee = ⌈a · 2%⌉ = 1.5% to the pool + 0.5% to the protocol     a′ = a − fee\ny′ = y + pool part   n′ = n + pool part   k = y′ · n′\ny₁ = y′ + a′   n₁ = n′ + a′\nYES out = y₁ − ⌈k / n₁⌉"}</M>
          <p>
            Selling works the other way round: you choose the dollars to receive, and the pool takes the shares that keep the
            pre-trade product k; then 1.5% is added to both reserves and 0.5% goes to the protocol. The app finds the largest
            amount your shares cover.
          </p>
        </>
      ),
    },
    {
      id: "example",
      title: "Worked example",
      body: (
        <>
          <p>A pool of 100 YES and 100 NO (YES at 50¢). You buy YES for $10.</p>
          <T
            head={["Step", "Value"]}
            rows={[
              ["Fee (2%)", "$0.20: $0.05 to the protocol, $0.15 added to both reserves"],
              ["Reserves after the fee", "100.15 YES · 100.15 NO, k = 10,030.02"],
              ["$9.80 minted into pairs", "109.95 YES · 109.95 NO"],
              ["YES left in the pool", "⌈10,030.02 / 109.95⌉ = 91.22"],
              ["You receive", "18.73 YES (average 53.4¢ a share)"],
              ["Price after", "109.95 / (91.22 + 109.95) = 54.7¢ (shown as 55¢)"],
              ["If YES wins", "18.73 × $1 = $18.73"],
            ]}
          />
          <p>
            You paid 52.3¢ a share before the fee, 4.7% above the 50¢ starting price: that is the price impact the panel shows on
            every bet. It warns above 5% and refuses a buy above 15% (a sale above 15% needs a second confirmation). The pool price
            itself moved from 50¢ to 54.7¢.
          </p>
        </>
      ),
    },
    {
      id: "fee",
      title: "The fee",
      body: (
        <>
          <p>
            Buys and sells pay 2% (200 bps, fixed per market when it is created). Minting, merging, adding or removing liquidity
            and claiming are free.
          </p>
          <T
            head={["Part", "Share of the fee", "Share of the trade", "Goes to"]}
            rows={[
              ["Liquidity providers", "75%", "1.5%", "Added to both reserves; collected when liquidity is removed"],
              ["Protocol", "25%", "0.5%", "The protocol treasury account"],
            ]}
          />
        </>
      ),
    },
    {
      id: "slippage",
      title: "Price protection",
      body: (
        <>
          <p>
            Every trade carries an on-chain guard built from the quote: a buy sets a minimum number of shares out, a sale a maximum
            number of shares in. If the pool moves more than the tolerance before the transaction lands, it fails and nothing
            changes.
          </p>
          <M>{"buy:  min out = ⌊out · (1 − tolerance)⌋\nsell: max in  = min(your balance, ⌈shares · (1 + tolerance)⌉)   (selling everything: your whole balance)"}</M>
          <p>The tolerance is 1% by default and can be set from 0.1% to 5% under Price protection. The minimum bet is $1.</p>
        </>
      ),
    },
    {
      id: "selling",
      title: "Selling",
      body: (
        <p>
          You can sell any part of a position while the market is open, at the pool price minus the fee. Trading stops at the end
          of the window, or earlier as soon as a result is proposed; after that the position waits for settlement.
        </p>
      ),
    },
    {
      id: "claim",
      title: "Claiming",
      body: (
        <>
          <p>
            Once a market is final, Claim burns your shares for powUSD: each winning share pays $1, losing shares pay nothing. If
            you still provide liquidity in that market, Claim removes it first. Claim all in My bets, or Collect on the banner that shows at
            the top of the site when a win is ready, does this for every finished market at once.
          </p>
          <p>
            Called off: resolves 50/50: each YES and each NO share pays 50¢. Depending on your entry price this is more or less
            than you paid.
          </p>
        </>
      ),
    },
  ],
};

const LIQUIDITY: DocPageData = {
  slug: "liquidity",
  title: "Liquidity",
  lead: "Adding powUSD to a market's pool: what you hold afterwards, what you earn and what can go wrong.",
  sections: [
    {
      id: "adding",
      title: "What adding does",
      body: (
        <>
          <p>
            Adding L dollars mints L YES and L NO. The pool keeps its price, so it takes all L of the side it holds more of and
            only part of the other; the rest of that side comes straight back to you as outcome shares. You also receive pool
            shares for your part of the pool.
          </p>
          <M>{"larger reserve side takes L     smaller side takes c = ⌈L · min / max⌉\nreturned to you: L − c shares of the smaller side\npool shares = ⌊L · total / max⌋"}</M>
          <p>
            Nothing is lost: your pool share plus the returned shares is worth what you put in. The returned shares are ordinary
            YES or NO shares; they show in My bets.
          </p>
        </>
      ),
    },
    {
      id: "example",
      title: "Example",
      body: (
        <>
          <p>A pool of 110 YES and 90 NO (YES at 45¢, NO at 55¢), 100 pool shares. You add $10.</p>
          <T
            head={["", "Amount", "Worth now"]}
            rows={[
              ["YES into the pool", "10", ""],
              ["NO into the pool", "⌈10 · 90 / 110⌉ = 8.18", ""],
              ["Pool shares", "⌊10 · 100 / 110⌋ = 9.09 of 109.09", "$9.00"],
              ["NO shares returned", "10 − 8.18 = 1.82", "$1.00"],
              ["Total", "", "$10.00"],
            ]}
          />
        </>
      ),
    },
    {
      id: "fees",
      title: "Fees earned",
      body: (
        <p>
          Liquidity providers receive 1.5% of every buy and sell (75% of the 2% fee). The fee is minted into pairs and added to both
          reserves, so it stays in the pool and raises the value of every pool share; you collect it when you remove liquidity.
        </p>
      ),
    },
    {
      id: "value",
      title: "What a pool share is worth",
      body: (
        <>
          <p>Removing s of the T pool shares pays your part of each reserve, valued at today&apos;s price:</p>
          <M>{"YES out = ⌊s · y / T⌋     NO out = ⌊s · n / T⌋\nvalue = YES out · p(YES) + NO out · p(NO)"}</M>
          <p>
            The app merges the pairs back into powUSD in the same transaction; what is left of the side you hold more of stays as
            shares in My bets.
          </p>
        </>
      ),
    },
    {
      id: "removing",
      title: "Removing liquidity",
      body: (
        <p>
          New liquidity can be added only while a market is open and not paused. Removing works in every phase after the market has
          opened, including while it is paused or waiting for a result; in a finished market Claim removes it for you.
        </p>
      ),
    },
    {
      id: "risks",
      title: "Risks",
      body: (
        <ul>
          <li>
            <b>One-sided outcomes.</b> As a result becomes likely, traders buy the winning side from the pool. The pool, and your
            share of it, ends up holding mostly the losing side, which pays nothing.
          </li>
          <li>
            <b>Late information.</b> While it snows, people watching the station can trade before the price catches up.
          </li>
          <li>Fees don&apos;t always make up for either. A pool share can be worth less at the end than what you put in.</li>
        </ul>
      ),
    },
  ],
};

const MARKETS: DocPageData = {
  slug: "markets",
  title: "Markets & lines",
  lead: "How storms are picked, the limits on what can be open, and how the line and opening odds are set.",
  sections: [
    {
      id: "selection",
      title: "How a storm becomes a market",
      body: (
        <ol>
          <li>
            <b>Scan.</b> PowScout, our storm scout, reports storms 5 to 7 days out with ranked resorts, the models&apos; totals and
            candidate stations. It only scouts: nothing it outputs settles a market.
          </li>
          <li>
            <b>Station check.</b> Candidate stations are verified: live data, the placement rules in{" "}
            {D("settlement/#sources", "Settlement")}, a reader for the source, and an opening-odds quote.
          </li>
          <li>
            <b>Approval.</b> Resort, window, line, opening price and seed liquidity are approved; the market is then
            created and seeded on-chain.
          </li>
        </ol>
      ),
    },
    {
      id: "limits",
      title: "Selection limits",
      body: (
        <>
          <T
            head={["Limit", "Value"]}
            rows={[
              ["Open markets overall", "at most 12"],
              ["Open markets per storm", "at most 2"],
              ["Open markets within 150 km of a resort", "at most 2"],
              ["Spacing between open markets", "at least 15 km, never the same station"],
              ["Trading time", "about 5 days from opening to the end of the window (a guideline; longer when a storm is spotted early)"],
              ["Window length", "at most 7 days"],
            ]}
          />
          <p>A limit can be overridden for a single market; every override is recorded.</p>
        </>
      ),
    },
    {
      id: "lines",
      title: "Lines",
      body: (
        <>
          <p>
            The forecast F is the equal-weight average of four models (ECMWF IFS, GFS, ICON, GEM) at the station&apos;s location
            and elevation. The line is about that forecast times a calibration factor, in whole cm (at least 1 cm):
          </p>
          <M>{"line ≈ f × F"}</M>
          <p>
            The factor comes from how stations in the same region and temperature band have compared with the models in past
            storms, blended with the station&apos;s own history. Over 422 past storms the median measured gain was 1.13 times the
            four-model forecast (90% interval 1.03–1.18); it differs a lot by region and by window length. The factors for a
            3-day window:
          </p>
          <T
            head={["Region", "Cold (below −1.5 °C)", "Mild (−1.5 to +0.5 °C)"]}
            rows={[
              ["Alaska coast", "0.86", "0.58"],
              ["Alaska interior", "1.10", "0.74"],
              ["Pacific Northwest", "1.05", "0.71"],
              ["Utah", "1.44", "0.97"],
              ["Colorado", "1.31", "0.88"],
              ["Wyoming", "1.25", "0.85"],
              ["Sierra Nevada", "1.29", "0.87"],
              ["Hokkaido", "1.27", "0.86"],
              ["Other", "1.23", "0.83"],
            ]}
          />
          <p>A storm is not opened when:</p>
          <ul>
            <li>it is warm at the station (+0.5 °C or more);</li>
            <li>the four-model mean is under 10 cm;</li>
            <li>the station missed an anchor reading in the last 3 mornings;</li>
            <li>the snow depth is within 30 cm of the sensor&apos;s maximum.</li>
          </ul>
          <p>After each settlement the measured ratio joins the history; the tables are refit monthly.</p>
        </>
      ),
    },
    {
      id: "odds",
      title: "Opening odds",
      body: (
        <p>
          The opening price is the share of combinations of ensemble member (four ensembles, weighted equally) and past-storm ratio
          that reach the line, clamped to 30–70%. The pool is seeded at that price; after that, trades move it.
        </p>
      ),
    },
  ],
};

const METHODOLOGY: DocPageData = {
  slug: "methodology",
  title: "Methodology",
  lead: "How snow is measured for a market: depth gain at an automatic station, day by day, and what happens when data is missing.",
  sections: [
    {
      id: "what",
      title: "What is measured",
      body: (
        <p>
          A depth-gain market measures the rise in snow depth at an automatic snow station near the resort, added up over the
          window. The line is a depth gain: it is compared with the station&apos;s own numbers, never with a resort&apos;s
          reported new snow.
        </p>
      ),
    },
    {
      id: "days",
      title: "Measuring days",
      body: (
        <p>
          The window is split into measuring days that end at the station&apos;s day boundary, for example 08:00 local time. The
          window starts and ends on boundaries; trading closes at the end of the window, or earlier when a result is proposed.
        </p>
      ),
    },
    {
      id: "anchors",
      title: "Morning anchors",
      body: (
        <ul>
          <li>The depth at each boundary is the lower median of the station&apos;s valid readings from 120 minutes before to 120 minutes after it (06:00–10:00 for an 08:00 boundary).</li>
          <li>An anchor needs at least 3 readings, at least half of them within 10 cm of the median.</li>
          <li>Readings from −5 to 0 cm count as 0. The first saved readings count; later corrections are ignored.</li>
        </ul>
      ),
    },
    {
      id: "daily",
      title: "Daily gain",
      body: (
        <ul>
          <li>A day&apos;s gain is the end anchor minus the start anchor.</li>
          <li>A fall counts as 0 (depth never takes snow away), and a rise under the market&apos;s daily floor (1 cm) counts as 0 (sensor noise).</li>
          <li>A rise over 100 cm is broken data: that day has no value (never zero).</li>
        </ul>
      ),
    },
    {
      id: "total",
      title: "Window total and early YES",
      body: (
        <>
          <p>
            The window total is the sum of the daily gains. The market is YES as soon as the running total reaches the line at a
            day end, even before the window closes; it is NO when every day has a value and the total is below the line.
          </p>
          <T
            head={["Boundary", "Anchor depth", "Day gain"]}
            rows={[
              ["Start", "82.0 cm", ""],
              ["Day 1", "118.0 cm", "+36.0 cm"],
              ["Day 2", "112.0 cm", "0 (a fall)"],
              ["Day 3", "131.0 cm", "+19.0 cm"],
              ["Window total", "", "55.0 cm"],
            ]}
          />
          <p>A 50 cm market is YES at day 3; a 60 cm market is NO.</p>
        </>
      ),
    },
    {
      id: "missing",
      title: "Missing data",
      body: (
        <ul>
          <li>A day without a valid anchor at either end has no value; it is never counted as zero.</li>
          <li>If some day still has no value 72 hours after the window ends and the line was not already reached, the market is called off: it resolves 50/50, each YES and each NO share pays 50¢.</li>
        </ul>
      ),
    },
  ],
};

const SETTLEMENT: DocPageData = {
  slug: "settlement",
  title: "Settlement",
  lead: "How a market settles, the station, and what happens when a result is wrong or never comes.",
  sections: [
    {
      id: "how-it-settles",
      title: "How it settles",
      body: (
        <>
          <ol>
            <li>An automatic snow station near the resort measures snow depth every hour.</li>
            <li>Three independent checkers read the station data, and at least 2 of 3 must agree on the result.</li>
            <li>The result is posted on Solana under rules that were locked when the market opened.</li>
            <li>Anyone has 2 hours to challenge it.</li>
            <li>Then winning shares pay out.</li>
          </ol>
          <p>
            If a station fails and a day has no value, the market resolves 50/50: each YES and each NO share pays 50¢. Details
            in {D("settlement/#called-off", "Called off")}.
          </p>
        </>
      ),
    },
    {
      id: "hidden-station",
      title: "Why the station is hidden",
      body: (
        <p>
          While a market is open, its station isn&apos;t named, so nobody can interfere with the sensor while funds are riding on
          it. The station is shown once the market is final, and the rules hash lets anyone check that the rules didn&apos;t
          change. Before that, the station and the full rules are shared privately on request, for example in a challenge.
        </p>
      ),
    },
    {
      id: "sources",
      title: "The station",
      body: (
        <>
          <p>
            Every market names one automatic snow-depth station when it is created, and measures the <b>depth gain</b> there.
          </p>
          <T
            head={["Placement rule", "Value"]}
            rows={[
              ["Distance from the resort", "at most 25 km"],
              ["Elevation", "from resort base − 300 m to top + 300 m"],
              ["Exceptions", "a recorded waiver naming the check it covers (distance, elevation or both); never beyond 100 km, or base − 1,000 m to top + 1,000 m"],
            ]}
          />
        </>
      ),
    },
    {
      id: "method",
      title: "How the number is computed",
      body: (
        <p>
          Depth gain, the morning anchors, the daily floor, missing days and early YES are in{" "}
          {D("methodology/", "Methodology")}.
        </p>
      ),
    },
    {
      id: "rules-hash",
      title: "Rules locked on Solana",
      body: (
        <p>
          The full rules text (resort, line, window, time zone, source and method) is hashed with SHA-256 and stored in the market
          account when it is created. pow-web rebuilds the text from the on-chain fields and checks it against the hash; if they
          don&apos;t match, the market is taken off the site: it can&apos;t be found or bet on, and anyone already holding it can
          still sell or claim from My bets. The text itself is published once the market settles. Each proposed result also stores a SHA-256 fingerprint of the exact data series it was computed from.
        </p>
      ),
    },
    {
      id: "challenge",
      title: "Proposal and challenge",
      body: (
        <>
          <p>
            A result is posted with its evidence hash, which opens a 2-hour challenge window. Anyone can challenge within it by posting a $50 bond; a challenge needs about 0.0021 SOL for the bond account, the
            one action that does. One challenge per market; the challenger gets the full rules and data on request, and the challenge
            is reviewed against the market's source data and ruled YES, NO or called off.
          </p>
          <T
            head={["Outcome", "Bond"]}
            rows={[
              ["The ruling differs from the proposal", "returned to the challenger"],
              ["The ruling confirms the proposal", "kept by the protocol treasury"],
              ["No ruling within 7 days", "the posted result stands (the keeper makes it final); the bond is kept by the protocol treasury"],
            ]}
          />
          <p>Unchallenged, the result becomes final when the challenge window ends.</p>
        </>
      ),
    },
    {
      id: "called-off",
      title: "Called off",
      body: (
        <>
          <p>A market is called off when:</p>
          <ul>
            <li>some day of the window still has no value 72 hours after the window ends, and the line wasn&apos;t already reached; or</li>
            <li>a challenge is ruled that way.</li>
          </ul>
          <p>It resolves 50/50: each YES and each NO share pays 50¢. Outside these cases a market can&apos;t be called off.</p>
        </>
      ),
    },
  ],
};

const ARCHITECTURE: DocPageData = {
  slug: "architecture",
  title: "Architecture",
  lead: "The Solana program, its accounts, the oracle pipeline and the services around them.",
  sections: [
    {
      id: "program",
      title: "The program",
      body: (
        <>
          <p>
            One Anchor program holds every market, pool and payout. Devnet program id: <code>{PROGRAM_ID}</code>. It uses the classic
            SPL Token program; the collateral mint (powUSD) has 6 decimals and no freeze authority.
          </p>
          <T
            head={["Account", "Seeds"]}
            rows={[
              ["Config", <code key="c">[&quot;config&quot;]</code>],
              ["Market", <code key="m">[&quot;market&quot;, market_id]</code>],
              ["YES / NO / LP mints", <code key="t">[&quot;yes&quot; | &quot;no&quot; | &quot;lp&quot;, market]</code>],
              ["Collateral vault", <code key="v">[&quot;vault&quot;, market]</code>],
              ["Pool token accounts", <code key="p">[&quot;pool_yes&quot; | &quot;pool_no&quot;, market]</code>],
              ["Locked minimum liquidity", <code key="l">[&quot;lp_locked&quot;, market]</code>],
              ["Protocol treasury", <code key="f">[&quot;fees&quot;]</code>],
              ["Challenge bond escrow", <code key="b">[&quot;bond&quot;, market]</code>],
            ]}
          />
          <p>
            Pool reserves are stored numbers in the market account, so tokens sent to the pool directly can&apos;t move the price.
            The first 1,000 pool shares of every pool are locked forever.
          </p>
        </>
      ),
    },
    {
      id: "oracle",
      title: "Oracle pipeline",
      body: (
        <>
          <ol>
            <li><b>Readers</b> fetch the market&apos;s source and archive every raw response with its SHA-256.</li>
            <li><b>Anchors</b> pin the first value for each day (for depth stations, the anchor depths at each day boundary).</li>
            <li><b>Report</b>: three independent checkers each compute the result and the fingerprint of its data series; it is submitted once at least 2 of 3 have signed the same result, with a 2-hour challenge window.</li>
          </ol>
        </>
      ),
    },
    {
      id: "services",
      title: "Services",
      body: (
        <T
          head={["Service", "Role"]}
          rows={[
            ["Fee relay", "Pays network fees and token-account rent, so trading needs no SOL. Your wallet still signs every transaction; the relay only accepts this program's, associated-token-account and compute-budget instructions for your own accounts, and refuses guards looser than 5%."],
            ["Keeper", "Checks every market every 2 minutes; finalizes results and calls off markets when their deadlines pass."],
            ["Faucet", "Mints 100 powUSD per claim: one claim per wallet per 24 h, not above a 500 powUSD balance."],
            ["Web API", "Serves markets, forecasts, nicknames, pictures and the leaderboard, rebuilt from the chain. It holds no signing keys."],
          ]}
        />
      ),
    },
    {
      id: "wallets",
      title: "Wallets",
      body: (
        <p>
          Email and Google sign-in create an embedded Solana wallet through Privy. Phantom, Solflare,
          Backpack, Jupiter and Ledger connect directly. POW Markets never holds your keys or your tokens: the app builds each
          transaction, your wallet signs it, and the app sends it.
        </p>
      ),
    },
  ],
};

const ACCOUNT: DocPageData = {
  slug: "account",
  title: "Account",
  lead: "Signing in, how profit and loss are counted, the leaderboard and your profile.",
  sections: [
    {
      id: "sign-in",
      title: "Sign-in and wallets",
      body: (
        <p>
          Sign in with email or Google (an embedded wallet is created for you) or connect Phantom, Solflare, Backpack, Jupiter or
          Ledger. Wallet apps may need their testnet mode switched on for devnet. Sign out from the profile card; a connected wallet
          can be switched there too.
        </p>
      ),
    },
    {
      id: "pnl",
      title: "Profit and loss",
      body: (
        <T
          head={["Position", "Shown as", "P&L"]}
          rows={[
            ["Open", "Net in $X → now $Y", "value at today's price − (put in − taken out)"],
            ["Sold in full", "Put in $X → got back $Y", "received − paid"],
            ["Settled", "Result and payout", "received + remaining value − paid"],
          ]}
        />
      ),
    },
    {
      id: "leaderboard",
      title: "Leaderboard",
      body: (
        <>
          <p>
            The leaderboard counts finished bets only: settled markets and positions sold in full. Two boards: <b>Profit</b> and{" "}
            <b>Powder called</b> (the snow of every settled YES market where you held at least one full YES share). A lost
            challenge bond counts as a loss.
          </p>
          <p>Seasons follow the end of the window, in UTC: Winter runs 1 Nov to 30 Apr, Winter South 1 May to 31 Oct.</p>
        </>
      ),
    },
    {
      id: "nickname",
      title: "Nickname and picture",
      body: (
        <p>
          A nickname is 3 to 20 letters, digits or underscores, unique (look-alikes count as taken) and can change once a day. For a
          picture, any photo your browser can open works: it is cropped square, shrunk on your device and stored as 256 × 256,
          and it saves as soon as you pick it. Both are set by signing a message, which costs nothing.
          Wallets that can&apos;t sign messages (often Ledger) can&apos;t set them.
        </p>
      ),
    },
    {
      id: "units",
      title: "Units",
      body: (
        <p>
          Snow shows in cm or inches; the switch is in the profile card and in the header on wide screens. The default follows your
          browser&apos;s language. Settlement always uses the station&apos;s own numbers in mm.
        </p>
      ),
    },
  ],
};

// The legal texts, unchanged from the earlier pages (drafts dated Dec 2, 2026).
const TERMS_SECTIONS: DocSection[] = [
          {
            id: "no-real-value",
            title: "powUSD has no real value",
            body: (
              <p>
                POW Markets runs on Solana&apos;s test network (devnet). powUSD, the token used here, is test USD. It has no value,
                can&apos;t be bought or sold, and can&apos;t be redeemed for anything.
              </p>
            ),
          },
          {
            id: "as-is",
            title: "As-is",
            body: (
              <p>
                The service is provided as-is and as available, without warranties of any kind. We don&apos;t guarantee that it will be
                available, fast, free of errors, or that any number shown is correct.
              </p>
            ),
          },
          { id: "not-advice", title: "Not advice", body: <p>Nothing on POW Markets is financial, investment or safety advice.</p> },
          {
            id: "forecasts-and-data",
            title: "Forecasts and data",
            body: (
              <p>
                Forecasts, charts and the POW Map are for display only. Weather data comes from public sources and can be wrong or
                late. Each market settles only from the source named in its rules.
              </p>
            ),
          },
          {
            id: "markets-follow-their-rules",
            title: "Markets follow their rules",
            body: (
              <p>
                Every market settles under its own rules, which are locked when it opens. Under those rules we may pause a market,
                decide a challenged result, or call a market off; a called-off market resolves 50/50, with each YES and each NO share
                paying 50¢.
              </p>
            ),
          },
          {
            id: "acceptable-use",
            title: "Acceptable use",
            body: (
              <>
                <ul>
                  <li>Don&apos;t attack, overload or try to break the service, the program or other people&apos;s accounts.</li>
                  <li>Don&apos;t use nicknames or pictures that are illegal, hateful, impersonate someone, or infringe others&apos; rights.</li>
                  <li>Don&apos;t automate abuse of the powUSD faucet.</li>
                </ul>
                <p>We may remove nicknames or pictures and limit access for anyone who breaks these terms.</p>
              </>
            ),
          },
          {
            id: "the-blockchain-is-public",
            title: "The blockchain is public",
            body: <p>Trades and wallet addresses on Solana are public and permanent. We can&apos;t delete them.</p>,
          },
          { id: "changes", title: "Changes", body: <p>We may change these terms. The date at the top shows the current version.</p> },
          { id: "contact", title: "Contact", body: <p><Mail /></p> },
        ];
const PRIVACY_SECTIONS: DocSection[] = [
          {
            id: "what-we-store",
            title: "What we store",
            body: (
              <ul>
                <li>Your wallet address.</li>
                <li>Your nickname and profile picture, if you set them. Both are public.</li>
                <li>Your bets, which live on a public blockchain (Solana devnet) and can be seen by anyone.</li>
                <li>Basic server logs needed to keep the service running and stop abuse.</li>
              </ul>
            ),
          },
          {
            id: "signing-in",
            title: "Signing in",
            body: (
              <p>
                You can sign in with a wallet, or with email or Google through Privy, which creates a wallet for you. Privy handles that
                sign-in under its own privacy policy; we receive your wallet address, not your password.
              </p>
            ),
          },
          {
            id: "in-your-browser",
            title: "In your browser",
            body: (
              <p>
                We keep a few preferences in your browser&apos;s storage, such as cm or inches and your price-protection setting. They
                never leave your device.
              </p>
            ),
          },
          { id: "no-ads-no-tracking", title: "No ads, no tracking", body: <p>We don&apos;t show ads, and we don&apos;t use analytics or third-party tracking scripts.</p> },
          {
            id: "removing-your-nickname-or-picture",
            title: "Removing your nickname or picture",
            body: (
              <p>
                You can change your nickname or picture from your profile card. To have them removed, contact us below. Bets on the
                blockchain can&apos;t be removed by anyone.
              </p>
            ),
          },
          { id: "contact", title: "Contact", body: <p><Mail /></p> },
        ];
const DISCLAIMER_SECTIONS: DocSection[] = [
          { id: "no-real-value", title: "powUSD has no real value", body: <p>powUSD is test USD on Solana&apos;s devnet. It has no value.</p> },
          { id: "not-advice", title: "Not advice", body: <p>Nothing on POW Markets is financial, investment or safety advice.</p> },
          {
            id: "forecasts",
            title: "Forecasts are for display",
            body: <p>Forecasts, charts and the POW Map can be wrong or late. Markets settle only from the source named in their rules.</p>,
          },
          {
            id: "as-is",
            title: "As-is",
            body: <p>The service is provided as-is, without warranties. The full text is in the {D("legal/#terms", "Terms of use")}.</p>,
          },
        ];
// /docs/data-sources/. The networks come from
// lib/data-sources.ts; every number is counted from oracle/sources.yaml at build time (generated/data-stats.ts).
const num = (m: number) => m.toLocaleString("en-US");
// "1,974–2,752 m", kept on one line
const heights = (r: [number, number] | null) => (!r ? "" : r[0] === r[1] ? `${num(r[0])} m` : `${num(r[0])}–${num(r[1])} m`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const stationsCell = (s: DataSource) => {
  const st = dataStats.byNetwork[s.id];
  if (!st) return "Reader ready, stations coming";
  return (
    <>
      {plural(st.stations, "station", "stations")}
      {st.elevationM && (
        <>
          <br />
          <span className="nw">{heights(st.elevationM)}</span>
        </>
      )}
    </>
  );
};
const sourceLink = (s: DataSource) => (
  <a key={s.id} href={s.url} target="_blank" rel="noopener noreferrer">
    {s.name}
  </a>
);
// stations first, then readers that are ready
const byStations = (a: DataSource, b: DataSource) => (dataStats.byNetwork[b.id] ? 1 : 0) - (dataStats.byNetwork[a.id] ? 1 : 0);

const DATA_SOURCES_PAGE: DocPageData = {
  slug: "data-sources",
  title: "Data sources",
  lead: "The measuring stations behind every market, and the credit each one asks for.",
  sections: [
    {
      id: "what-we-track",
      title: "What we track",
      body: (
        <>
          <p className="doc-intro">
            Markets settle from real measuring stations: snow-depth sensors run by national weather services and
            avalanche warning services, from the Alps to Alaska and Japan.
          </p>
          <div className="doc-stats">
            <div className="doc-stat">
              <b>{dataStats.stations}</b>
              <span>stations that can settle a market</span>
            </div>
            <div className="doc-stat">
              <b>{dataStats.autoStations}</b>
              <span>read automatically</span>
            </div>
            <div className="doc-stat">
              <b>{dataStats.providers}</b>
              <span>data providers</span>
            </div>
            <div className="doc-stat">
              <b>{dataStats.resorts}</b>
              <span>resorts</span>
            </div>
            <div className="doc-stat">
              <b>{dataStats.countries}</b>
              <span>countries</span>
            </div>
            {dataStats.elevationM && (
              <div className="doc-stat">
                <b>{heights(dataStats.elevationM)}</b>
                <span>station heights</span>
              </div>
            )}
          </div>
          <p>
            Regions: {dataStats.regions.join(" · ")}. See the resorts and live markets on the{" "}
            <a href={MAP_URL} target="_blank" rel="noopener noreferrer">
              POW Map
            </a>
            . Every number here is counted from our station list each time the site is built.
          </p>
        </>
      ),
    },
    {
      id: "how-we-use-it",
      title: "How we use it",
      body: (
        <ul>
          <li>Three independent checkers read the same station, and at least 2 of 3 must agree before a result is posted.</li>
          <li>The market&apos;s rules, station included, are locked on Solana when it opens.</li>
          <li>Depth-gain markets settle from the station&apos;s own sensor, never from a resort&apos;s snow report.</li>
        </ul>
      ),
    },
    {
      id: "networks",
      title: "Networks",
      body: (
        <>
          {REGION_ORDER.map((region) => {
            const rows = shownDataSources()
              .filter((s) => s.region === region)
              .sort(byStations);
            if (rows.length === 0) return null;
            return (
              <div key={region} className="doc-sub">
                <h3>{region}</h3>
                <T head={["Network", "What it measures", "Stations"]} rows={rows.map((s) => [sourceLink(s), s.measures, stationsCell(s)])} />
              </div>
            );
          })}
        </>
      ),
    },
    {
      id: "credits",
      title: "Credits",
      body: (
        <>
          <p>The data belongs to these providers. We credit each one as its licence or its consent asks.</p>
          <T head={["Network", "Credit"]} rows={shownDataSources().map((s) => [sourceLink(s), s.credit])} />
        </>
      ),
    },
    {
      id: "forecasts",
      title: "Forecasts",
      body: (
        <p>
          Forecast charts use{" "}
          <a href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">
            weather data by Open-Meteo.com
          </a>{" "}
          (CC BY 4.0). They are for display only; no market settles from a forecast.
        </p>
      ),
    },
  ],
};

const LEGAL_DRAFT = "Dec 2, 2026";

const Sub = ({ prefix, sections }: { prefix: string; sections: DocSection[] }) => (
  <>
    <p className="doc-draft">Draft · effective {LEGAL_DRAFT}</p>
    {sections.map((s) => (
      <div key={s.id} id={`${prefix}-${s.id}`} className="doc-sub">
        <h3>{s.title}</h3>
        {s.body}
      </div>
    ))}
  </>
);

const LEGAL: DocPageData = {
  slug: "legal",
  title: "Legal and contact",
  lead: "Terms of use, privacy, disclaimers, the brand kit and how to reach us.",
  sections: [
    { id: "terms", title: "Terms of use", body: <Sub prefix="terms" sections={TERMS_SECTIONS} /> },
    { id: "privacy", title: "Privacy", body: <Sub prefix="privacy" sections={PRIVACY_SECTIONS} /> },
    { id: "disclaimers", title: "Disclaimers", body: <Sub prefix="disclaimers" sections={DISCLAIMER_SECTIONS} /> },
    {
      id: "branding",
      title: "Branding",
      body: (
        <p>
          Logos, icons, colours, type and banners, with a download of the full kit: <Link href="/branding/">Branding</Link>.
        </p>
      ),
    },
    {
      id: "contact",
      title: "Contact",
      body: (
        <p>
          Questions, bugs, or a nickname or picture to remove: <Mail />
        </p>
      ),
    },
  ],
};

export const DOC_GROUPS: DocGroup[] = [
  { title: "Guide", pages: [OVERVIEW, TRADING, LIQUIDITY] },
  { title: "Protocol", pages: [MARKETS, METHODOLOGY, SETTLEMENT, ARCHITECTURE] },
  { title: "More", pages: [ACCOUNT, DATA_SOURCES_PAGE, LEGAL] },
];

/** Every page in reading order (sidebar order); Previous / Next follow it. */
export const DOC_PAGES: DocPageData[] = DOC_GROUPS.flatMap((g) => g.pages);

export function docBySlug(slug: string): DocPageData | null {
  return DOC_PAGES.find((p) => p.slug === slug) ?? null;
}

/** The search index: every page title and section heading. */
export const DOC_INDEX: DocIndexEntry[] = DOC_PAGES.flatMap((p) => [
  { title: p.title, page: p.title, href: `/docs/${p.slug}/` },
  ...p.sections.map((s) => ({ title: s.title, page: p.title, href: `/docs/${p.slug}/#${s.id}` })),
]);

/** The earlier small pages (2026-12-02), each now a section of one of the eight: old slug -> "page/#section". */
export const DOC_ALIASES: Record<string, string> = {
  "what-is-pow-markets": "overview/",
  "quick-start": "overview/#quick-start",
  "test-money": "overview/#devnet",
  shares: "trading/#shares",
  "prices-are-odds": "trading/#price",
  "buying-and-selling": "trading/#pool",
  "lines-and-odds": "markets/#lines",
  "where-results-come-from": "settlement/#sources",
  "challenge-window": "settlement/#challenge",
  "called-off": "settlement/#called-off",
  "locked-on-solana": "settlement/#rules-hash",
  "profile-and-pnl": "account/#pnl",
  "profile-picture": "account/#nickname",
  "wallets-and-sign-out": "account/#sign-in",
  units: "account/#units",
  "backing-the-pool": "liquidity/",
  "pow-map": "overview/#pow-map",
  "brand-kit": "legal/#branding",
  faq: "overview/",
  terms: "legal/#terms",
  privacy: "legal/#privacy",
  disclaimers: "legal/#disclaimers",
  contact: "legal/#contact",
};
