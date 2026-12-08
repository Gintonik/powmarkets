// /approve-update/?program=…&buffer=… (security finding H1): the program's upgrade authority is a
// wallet, not a key on the server. scripts/prepare-upgrade.sh writes the new program into a buffer and prints this
// link; the page shows what would be installed (size and SHA-256 read from the chain) and has the authority's wallet
// sign and send the loader's Upgrade. Unlisted: not in the nav, the docs or the sitemap, and noindex.
import Head from "next/head";
import { useRouter } from "next/router";
import { useCallback, useEffect, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { rpc } from "../../client/api.ts";
import { useApp } from "../../client/app.tsx";
import { TxFailed, UncertainSend, waitConfirmed } from "../../client/chain.ts";
import { useSession } from "../../client/session.tsx";
import { readRest, readSlice, sha256Hex } from "../../client/upgrade.ts";
import { config } from "../../generated/config.ts";
import {
  BUFFER_HEADER,
  PROGRAM_LEN,
  PROGRAMDATA_HEADER,
  parseAddress,
  programDataAddress,
  readProgramData,
  short,
  upgradeTransaction,
  upgradeVerdict,
  type UpgradeFacts,
} from "../../lib/upgrade.ts";
import { SIGN_CANCELLED_TEXT, walletErrorText } from "../../lib/wallet-errors.ts";

type Chain = Omit<UpgradeFacts, "wallet"> & { size: number | null; sha: string | null; slot: bigint | null };

type Load = { s: "loading"; progress: number } | { s: "error"; text: string } | { s: "ok"; chain: Chain };

type Send =
  | { s: "idle" }
  | { s: "signing" }
  | { s: "confirming"; sig: string }
  | { s: "done"; sig: string; size: number | null; sha: string | null }
  | { s: "error"; text: string; sig?: string };

const cluster = config.cluster === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(config.cluster)}`;
const txUrl = (sig: string): string => `https://explorer.solana.com/tx/${encodeURIComponent(sig)}${cluster}`;
const addrUrl = (a: string): string => `https://explorer.solana.com/address/${encodeURIComponent(a)}${cluster}`;

/** Reads the program, its code account and the buffer; the buffer's header is read before its code (see verdict). */
async function readChain(program: PublicKey, buffer: PublicKey, onProgress: (p: number) => void): Promise<Chain> {
  const p = program.toBase58();
  const [prog, pd, buf] = await Promise.all([
    readSlice(p, 0, PROGRAM_LEN),
    readSlice(programDataAddress(program).toBase58(), 0, PROGRAMDATA_HEADER),
    readSlice(buffer.toBase58(), 0, BUFFER_HEADER),
  ]);
  let code: Uint8Array | null = null;
  if (buf && buf.space > BUFFER_HEADER) code = await readRest(buffer.toBase58(), BUFFER_HEADER, buf.space, onProgress);
  return {
    program: p,
    programAcc: prog?.data ?? null,
    programDataAcc: pd ? { header: pd.data, space: pd.space } : null,
    bufferAcc: buf ? { header: buf.data, space: buf.space } : null,
    size: code ? code.length : null,
    sha: code ? await sha256Hex(code) : null,
    slot: pd ? (readProgramData(pd.data)?.slot ?? null) : null,
  };
}

function sendErrorText(e: unknown, walletName: string | null): string {
  if (e instanceof TxFailed) return `The update failed on chain: ${JSON.stringify(e.err)}. Nothing changed.`;
  if (e instanceof UncertainSend) return "The wallet sent it, but it wasn't confirmed in time. Reload in a minute to see if the program changed.";
  const msg = e instanceof Error ? e.message : String(e);
  const name = e instanceof Error ? e.name : "";
  // a send error: the wallet's own words (a failed simulation says why, and may say "closed"), unless the user said no
  if (name === "WalletSendTransactionError")
    return /user (rejected|denied|cancel)|rejected the request|request was (rejected|cancelled)/i.test(msg) ? SIGN_CANCELLED_TEXT : `The wallet didn't send it: ${msg}`;
  if (/reject|denied|declin|cancel|closed|dismiss/i.test(msg)) return SIGN_CANCELLED_TEXT;
  return walletErrorText(e, walletName);
}

export default function ApproveUpdatePage() {
  const router = useRouter();
  const session = useSession();
  const app = useApp();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const ready = mounted && router.isReady;
  const program = ready ? parseAddress(router.query.program) : null;
  const buffer = ready ? parseAddress(router.query.buffer) : null;

  const [load, setLoad] = useState<Load>({ s: "loading", progress: 0 });
  const [send, setSend] = useState<Send>({ s: "idle" });
  const [round, setRound] = useState(0);

  const pk = program?.toBase58() ?? null;
  const bk = buffer?.toBase58() ?? null;
  useEffect(() => {
    if (!pk || !bk) return;
    let live = true;
    setLoad({ s: "loading", progress: 0 });
    readChain(new PublicKey(pk), new PublicKey(bk), (progress) => live && setLoad({ s: "loading", progress })).then(
      (chain) => live && setLoad({ s: "ok", chain }),
      (e: unknown) => live && setLoad({ s: "error", text: e instanceof Error ? e.message : "The test network did not answer." }),
    );
    return () => {
      live = false;
    };
  }, [pk, bk, round]);

  const wallet = session.mode === "signed_in" ? session.address : null;
  const verdict = load.s === "ok" ? upgradeVerdict({ ...load.chain, wallet }) : null;

  const approve = useCallback(async () => {
    if (!program || !buffer || !wallet || !session.signAndSend) return;
    // only what is on screen: the reading must be of this link's program (audit, 2026-12-07)
    if (load.s !== "ok" || load.chain.program !== program.toBase58()) return;
    setSend({ s: "signing" });
    let sig: string | undefined;
    try {
      const { value } = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [
        { commitment: "confirmed" },
      ]);
      const tx = upgradeTransaction({ program, buffer, authority: new PublicKey(wallet), blockhash: value.blockhash });
      sig = await session.signAndSend(tx);
      setSend({ s: "confirming", sig });
      await waitConfirmed(sig, value.lastValidBlockHeight);
      // what was installed stays on screen (review, 2026-12-07): the reload finds the buffer gone
      setSend({ s: "done", sig, size: load.chain.size, sha: load.chain.sha });
      setRound((r) => r + 1); // read again: the buffer is gone and the slot moved
    } catch (e) {
      setSend({ s: "error", text: sendErrorText(e, session.walletName), sig });
    }
  }, [program, buffer, wallet, session, load]);

  const head = (
    <Head>
      <title>Approve program update · POW Markets</title>
      <meta name="robots" content="noindex, nofollow" />
    </Head>
  );
  if (!ready) return head;
  if (!program || !buffer)
    return (
      <>
        {head}
        <div className="empty">
          <b>This link is missing the program or buffer address.</b>
        </div>
      </>
    );

  const busy = send.s === "signing" || send.s === "confirming";
  const c = load.s === "ok" ? load.chain : null;
  return (
    <>
      {head}
      <div className="approve">
        <h1>Approve program update</h1>
        <dl className="approve-facts">
          <dt>Program</dt>
          <dd className="mono">
            <a href={addrUrl(program.toBase58())} target="_blank" rel="noopener noreferrer">
              {program.toBase58()}
            </a>
          </dd>
          <dt>Buffer</dt>
          <dd className="mono">
            <a href={addrUrl(buffer.toBase58())} target="_blank" rel="noopener noreferrer">
              {buffer.toBase58()}
            </a>
          </dd>
          <dt>New program size</dt>
          <dd className="mono">{c?.size != null ? `${c.size.toLocaleString("en-US")} bytes` : load.s === "loading" ? "…" : "–"}</dd>
          <dt>SHA-256</dt>
          <dd className="mono approve-sha">
            {c?.sha ?? (load.s === "loading" ? `Reading the buffer… ${Math.round(load.progress * 100)}%` : "–")}
          </dd>
          <dt>Last updated in slot</dt>
          <dd className="mono">{c?.slot != null ? c.slot.toString() : load.s === "loading" ? "…" : "–"}</dd>
          <dt>Network</dt>
          <dd>{config.cluster === "mainnet-beta" ? "Mainnet" : `Solana ${config.cluster}`}</dd>
        </dl>
        {program.toBase58() !== config.programId && (
          <p className="approve-msg approve-bad" role="alert">
            This is not the POW Markets program (<span className="mono">{short(config.programId)}</span>). Approve only if you
            meant to update this one.
          </p>
        )}
        {/* anyone can hand a buffer to the authority: the SHA-256 is the check (audit, 2026-12-07) */}
        {c?.sha && send.s !== "done" && (
          <p className="approve-msg approve-check">
            Before you approve: check the SHA-256 matches the one prepare-upgrade printed, and the buffer on the explorer.
          </p>
        )}

        {load.s === "error" && (
          <p className="approve-msg approve-bad" role="alert">
            {load.text}{" "}
            <button type="button" className="btn btn-line" onClick={() => setRound((r) => r + 1)}>
              Try again
            </button>
          </p>
        )}

        {send.s === "done" ? (
          <p className="approve-msg approve-ok" role="status">
            Program updated{send.sha ? <> with SHA-256 <span className="mono">{send.sha}</span></> : null}.{" "}
            <a href={txUrl(send.sig)} target="_blank" rel="noopener noreferrer">
              See the transaction
            </a>
          </p>
        ) : (
          verdict && (
            <div className="approve-act">
              {verdict.kind === "blocked" && (
                <p className="approve-msg approve-bad" role="alert">
                  {verdict.text}
                </p>
              )}
              {verdict.kind === "connect" && (
                <>
                  <p className="muted">
                    Connect the upgrade authority&apos;s wallet, <span className="mono">{short(verdict.authority)}</span>, to approve.
                  </p>
                  <button type="button" className="btn btn-snow" onClick={() => app.openSignIn()} disabled={session.mode === "loading"}>
                    Connect wallet
                  </button>
                </>
              )}
              {verdict.kind === "wrong_wallet" && (
                <>
                  <p className="approve-msg approve-bad" role="alert">
                    This wallet (<span className="mono">{short(verdict.wallet)}</span>) can&apos;t approve. Connect <span className="mono">{short(verdict.authority)}</span>, the
                    program&apos;s upgrade authority.
                  </p>
                  <button type="button" className="btn btn-line" onClick={() => void session.switchWallet()}>
                    Switch wallet
                  </button>
                </>
              )}
              {verdict.kind === "ready" &&
                (session.signAndSend ? (
                  <button type="button" className="btn btn-snow" onClick={() => void approve()} disabled={busy}>
                    {send.s === "signing" ? "Waiting for the wallet…" : send.s === "confirming" ? "Confirming…" : "Approve"}
                  </button>
                ) : (
                  <p className="approve-msg approve-bad" role="alert">
                    This wallet can&apos;t send the update itself. Connect with Solflare or Phantom.
                  </p>
                ))}
              {send.s === "error" && (
                <p className="approve-msg approve-bad" role="alert">
                  {send.text}
                  {send.sig && (
                    <>
                      {" "}
                      <a href={txUrl(send.sig)} target="_blank" rel="noopener noreferrer">
                        See the transaction
                      </a>
                    </>
                  )}
                </p>
              )}
            </div>
          )
        )}
      </div>
    </>
  );
}
