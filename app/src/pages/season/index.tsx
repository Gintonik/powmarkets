import Head from "next/head";
import Link from "next/link";
import { useState } from "react";
import { useApp } from "../../client/app.tsx";
import { useLeaderboard } from "../../client/data.ts";
import { ApiFail } from "../../client/api.ts";
import { plural, usdSigned } from "../../client/fmt.ts";
import { toCent } from "../../lib/pnl.ts";
import { viewerUnits } from "../../client/units.ts";
import { snowLabel } from "../../lib/units.ts";

export default function SeasonPage() {
  const app = useApp();
  const [board, setBoard] = useState<"profit" | "powder">("profit");
  const [season, setSeason] = useState<string | null>(null);
  const lb = useLeaderboard(board, season);
  const d = lb.data;
  const off = lb.error instanceof ApiFail && lb.error.body?.error === "indexer_disabled";
  // the Powder board in the viewer's units (powder_cm may have a decimal)
  const powder = (cm: number) => snowLabel(Math.round(cm * 10), viewerUnits());

  return (
    <>
      <Head>
        <title>Season · POW Markets</title>
      </Head>
      <div className="lb-head">
        <div>
          <h1>{d ? d.label : "Season"}</h1>
          {d && d.seasons.length > 1 && (
            <label className="muted" style={{ fontSize: 13, display: "inline-flex", gap: 8, alignItems: "center" }}>
              Season
              <select className="season-pick" value={d.season} onChange={(e) => setSeason(e.target.value)}>
                {d.seasons.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="seg lb-tabs">
          <button className={board === "profit" ? "on" : ""} onClick={() => setBoard("profit")}>
            Profit
          </button>
          <button className={board === "powder" ? "on" : ""} onClick={() => setBoard("powder")}>
            Powder called
          </button>
        </div>
      </div>
      {off ? (
        <div className="empty">
          <b>The leaderboard is taking a break.</b>It will be back soon.
        </div>
      ) : lb.error && !d ? (
        <div className="empty">
          <b>Can&apos;t load the board right now.</b>
          <button className="btn btn-ghost" onClick={lb.reload}>
            Try again
          </button>
        </div>
      ) : !d ? (
        <div className="empty">
          <b>Loading…</b>
        </div>
      ) : d.rows.length === 0 ? (
        <div className="empty">
          <b>Nobody on the board yet.</b>Settled bets show up here.
        </div>
      ) : (
        <div className="lb">
          {d.rows.map((r) => {
            const me = app.address !== null && r.wallet === app.address;
            const profit = BigInt(r.profit_usdc);
            return (
              <Link
                className={`lbr ${me ? "me" : ""}`}
                key={r.wallet}
                href={`/u/?w=${r.wallet}`}
                aria-label={`${r.display_name}, rank ${r.rank}, ${board === "profit" ? usdSigned(profit) : powder(r.powder_cm)}: open profile`}
              >
                <div className="rk">{r.rank}</div>
                {r.picture ? (
                  <img className="lb-av" src={r.picture} alt="" />
                ) : (
                  <span className="lb-av" aria-hidden="true">
                    {r.display_name.slice(0, 1).toUpperCase()}
                  </span>
                )}
                <div className="nm">
                  {r.display_name}
                  {me ? " (you)" : ""}
                  <small>
                    {r.nickname ? `${r.wallet_tag} · ` : ""}
                    {plural(r.bets, "bet", "bets")} · {r.right} right
                  </small>
                </div>
                {board === "profit" ? (
                  <div className={`val ${toCent(profit) >= 0n ? "up" : "dn"}`}>{usdSigned(profit)}</div>
                ) : (
                  <div className="val">{powder(r.powder_cm)}</div>
                )}
              </Link>
            );
          })}
        </div>
      )}
      <p className="lb-note">
        {board === "profit"
          ? "Profit counts finished bets: settled markets and fully sold positions."
          : "Powder called adds up the snow from every settled storm where you held YES and it hit. Call a 37 cm storm right and that's 37 cm on your board."}
        {app.session.mode !== "signed_in" && (
          <>
            {" "}
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault();
                app.openSignIn();
              }}
            >
              Sign in
            </a>{" "}
            to get on the board.
          </>
        )}
      </p>
    </>
  );
}
