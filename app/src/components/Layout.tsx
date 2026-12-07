"use client";
// App shell: sticky top bar, phone bottom tabs, sign-in / nickname / account dialogs, toast, faucet button.
import { Wordmark } from "./Wordmark.tsx";
import { X_URL } from "../lib/brand.ts";
import Link from "next/link";
import { useRouter } from "next/router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { config } from "../generated/config.ts";
import { AppContext, useApp, type AppCtx } from "../client/app.tsx";
import { ApiFail, apiPost } from "../client/api.ts";
import { useAllMarketsWhen, useBalances, useCluster, useNickname } from "../client/data.ts";
import { useSession } from "../client/session.tsx";
import { useWalletLoader } from "../client/LazyWallets.tsx";
import { holdingsOf, namesOf, setHoldingsOwner } from "../client/market.ts";
import { collectHasNew, collectItem, collectKey } from "../lib/collect.ts";
import { CollectBanner, type ReadyToCollect } from "./CollectBanner.tsx";
import { markUserConnect, setWalletErrorListener } from "../client/wallet-errors.ts";
import { faucetBody } from "../lib/connected.ts";
import { NO_SIGN_MESSAGE_TEXT, nicknamePath } from "../lib/wallets.ts";
import { WALLET_LOGOS } from "../lib/wallet-logos.ts";
import { devnetTip, signInRows } from "../lib/signin.ts";
import { walletErrorText } from "../lib/wallet-errors.ts";
import {
  loadCollectClosed,
  loadFaucetAt,
  loadSlippageBps,
  markNickAsked,
  nickAsked,
  saveCollectClosed,
  saveFaucetAt,
  saveSlippageBps,
} from "../client/storage.ts";
import { fmtLeft } from "../client/time.ts";
import { loadUnits, saveUnits, setViewerUnits } from "../client/units.ts";
import type { UnitsHint } from "../lib/units.ts";
import { base58, formatUsd, shortAddr } from "../client/fmt.ts";
import { NICKNAME_RE, nicknameMessage } from "../lib/nickname.ts";
import { usdcMint } from "../client/chain.ts";
import { IconBets, IconMap, IconMarkets, IconSeason, IconX } from "./Icons.tsx";
import { BetsDot, MAP_URL, TopBar } from "./TopBar.tsx";
import { isHouseWallet } from "../client/house.ts";
import { Modal } from "./Modal.tsx";
import { PictureEdit } from "./PictureEdit.tsx";

const NAV = [
  { href: "/", key: "markets", label: "Markets", Icon: IconMarkets },
  { href: "/bets/", key: "bets", label: "My bets", Icon: IconBets },
  { href: "/season/", key: "season", label: "Leaderboard", Icon: IconSeason },
] as const;

const nowS = () => Math.floor(Date.now() / 1000);

type ModalKind = "signin" | "blocked" | "nick" | null;

export function Layout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const session = useSession();
  const { api } = useCluster();
  const address = session.address;
  setHoldingsOwner(address); // a different wallet never sees another wallet's just-landed trades
  const balances = useBalances(address);
  const nick = useNickname(address);
  const [modal, setModal] = useState<ModalKind>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [faucetAt, setFaucetAt] = useState(0);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [, setTick] = useState(0);
  const [slippageBps, setSlip] = useState(100);
  const askedNick = useRef(false);
  const [units, setUnitsState] = useState<UnitsHint>("metric");
  useEffect(() => {
    const u = loadUnits();
    setViewerUnits(u);
    setUnitsState(u);
  }, []);
  const setUnits = (u: UnitsHint) => {
    saveUnits(u);
    setViewerUnits(u);
    setUnitsState(u);
  };

  useEffect(() => setSlip(loadSlippageBps()), []);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => setFaucetAt(address ? loadFaucetAt(address) : 0), [address]);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 4200);
  }, []);

  useEffect(() => {
    setWalletErrorListener(toast);
    return () => setWalletErrorListener(null);
  }, [toast]);

  // The wallet modal is the main "Sign in". With Privy configured, our sheet adds email / Google first.
  // The wallet stack loads on this click (LazyWallets): the sign-in continues once it is up and settled.
  const loader = useWalletLoader();
  const [signInWanted, setSignInWanted] = useState(false);
  const openChooser = useCallback(() => {
    if (session.privyBlocked) setModal("blocked");
    else setModal("signin");
  }, [session]);
  const startSignIn = useCallback(() => {
    markUserConnect();
    if (loader.state !== "ready" || session.mode === "loading") {
      setSignInWanted(true);
      loader.request();
      return;
    }
    openChooser();
  }, [loader, session.mode, openChooser]);
  useEffect(() => {
    if (!signInWanted) return;
    if (session.mode === "signed_in") setSignInWanted(false);
    else if (loader.state === "failed") {
      setSignInWanted(false);
      toast("Sign-in didn't load. Check your connection and try again.");
    } else if (loader.state === "ready" && session.mode === "signed_out") {
      setSignInWanted(false);
      openChooser();
    }
  }, [signInWanted, session.mode, loader.state, openChooser, toast]);

  // After sign-in: close the dialog, and ask for a nickname once per wallet (in this browser) if it has none.
  useEffect(() => {
    if (session.mode !== "signed_in") {
      askedNick.current = false;
      return;
    }
    setModal((m) => (m === "signin" ? null : m));
    if (nick.data && nick.data.nickname === null && !askedNick.current && address && !nickAsked(address) && nicknamePath(session.canSignMessages) === "sign") {
      askedNick.current = true;
      markNickAsked(address);
      setModal("nick");
    }
  }, [session.mode, session.canSignMessages, nick.data, address]);

  const faucetLeft = (() => {
    const left = faucetAt + 86_400 - nowS();
    return faucetAt > 0 && left > 0 ? left : null;
  })();

  const claimFaucet = useCallback(async () => {
    if (!address) return;
    // W4: nothing that leads to money moving before the network check passed (it runs in the background now)
    if (!api) {
      toast("Still checking the test network. Try again in a moment.");
      return;
    }
    setFaucetBusy(true);
    try {
      await apiPost("/api/faucet", faucetBody({ address }));
      saveFaucetAt(address, nowS());
      setFaucetAt(nowS());
      toast("$100 added. Go find a storm.");
      setTimeout(() => balances.reload(), 2500);
    } catch (e) {
      if (e instanceof ApiFail && e.body?.error === "wallet_cooldown") {
        const wait = e.body.retry_after_s ?? 86_400;
        const at = nowS() - (86_400 - wait);
        saveFaucetAt(address, at);
        setFaucetAt(at);
        toast("Refills once a day.");
      } else if (e instanceof ApiFail && e.body?.message) {
        toast(e.body.message);
      } else {
        toast("Get $100 isn't working right now. Try again in a minute.");
      }
    } finally {
      setFaucetBusy(false);
    }
  }, [address, api, balances, toast]);

  const setSlippageBps = useCallback((bps: number) => {
    saveSlippageBps(bps);
    setSlip(bps);
  }, []);

  const usdc = balances.data ? (balances.data.byMint.get(usdcMint.toBase58()) ?? 0n) : null;
  // First sign-in (email, Google or a wallet): the $100 arrives by itself, once per wallet in this browser. Only at a
  // $0 balance with no claim on record here; the faucet service still enforces its own once-a-day rule.
  const autoClaimed = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (session.mode === "signed_in" && api && address && usdc === 0n && faucetAt === 0 && !faucetBusy && !autoClaimed.current.has(address)) {
      autoClaimed.current.add(address);
      void claimFaucet();
    }
  }, [session.mode, api, address, usdc, faucetAt, faucetBusy, claimFaucet]);

  const ctx: AppCtx = useMemo(
    () => ({
      session,
      address,
      balances,
      usdc,
      sol: balances.data ? balances.data.sol : null,
      reloadBalances: balances.reload,
      nickname: nick.data?.nickname ?? null,
      openSignIn: startSignIn,
      toast,
      claimFaucet,
      faucetLeft,
      faucetBusy,
      faucetClaimed: faucetAt > 0,
      api,
      slippageBps,
      setSlippageBps,
    }),
    [session, address, balances, usdc, nick.data, toast, startSignIn, claimFaucet, faucetLeft, faucetBusy, faucetAt, api, slippageBps, setSlippageBps],
  );

  // Ready to collect: the market list plus this wallet's shares, nothing new. Never for the
  // site's own role wallets.
  const collectOn = session.mode === "signed_in" && !!address && !isHouseWallet(address);
  const all = useAllMarketsWhen(collectOn);
  const ready = useMemo(() => {
    const out: ReadyToCollect[] = [];
    if (!collectOn || !all.data || !balances.data) return out;
    for (const m of all.data.markets) {
      const h = holdingsOf(m, balances.data);
      const item = collectItem(m, h, namesOf(m).name);
      if (item) out.push({ m, h, item });
    }
    return out;
  }, [collectOn, all.data, balances.data]);
  const readyKey = collectKey(ready.map((r) => r.m.market_id));
  // closed: for this visit, until another market is ready; collected: until the balances show what is left
  const [closedKey, setClosedKey] = useState<string | null>(null);
  const [collectedKey, setCollectedKey] = useState<string | null>(null);
  useEffect(() => {
    setClosedKey(address ? loadCollectClosed(address) : null);
    setCollectedKey(null);
  }, [address]);
  const anyReady = ready.length > 0 && readyKey !== collectedKey;

  // A Google / email sign-in that did not finish says why (it used to fail silently).
  useEffect(() => {
    if (session.signInError) toast(session.signInError);
  }, [session.signInError, toast]);

  const path = router.pathname;
  const on = path.startsWith("/m") ? "markets" : path.startsWith("/bets") ? "bets" : path.startsWith("/season") ? "season" : path.startsWith("/docs") ? "docs" : path === "/" ? "markets" : "";
  const signedIn = session.mode === "signed_in";
  const initials = (ctx.nickname ?? (address ? address : "?")).slice(0, 2).toUpperCase();
  // My bets has its own "Ready to claim" bar right there; the dot still shows
  const showCollect = anyReady && collectHasNew(readyKey, closedKey) && on !== "bets";

  return (
    <AppContext.Provider value={ctx}>
      <TopBar
        on={on}
        signedIn={signedIn}
        loading={session.mode === "loading" || signInWanted}
        address={address}
        picture={nick.data?.picture ?? null}
        balanceText={usdc === null ? "$…" : formatUsd(usdc, "floor")}
        faucetLeftText={faucetLeft !== null ? fmtLeft(faucetLeft) : null}
        faucetBusy={faucetBusy}
        initials={initials}
        name={ctx.nickname ?? "anon"}
        units={units}
        onUnits={setUnits}
        onSignIn={startSignIn}
        onClaim={() => void claimFaucet()}
        onAccount={() => setModal("nick")}
        onSignOut={() => void session.logout()}
        onSwitchWallet={() => void session.switchWallet()}
        account={{ kind: session.source === "wallet" ? "wallet" : "privy", label: session.signInLabel }}
        profileHref={address && !isHouseWallet(address) ? `/u/?w=${address}` : null}
        onHint={toast}
        betsDot={anyReady}
      />
      {/* outside main: the full width, right under the top bar */}
      {showCollect && (
        <CollectBanner
          ready={ready}
          onClose={() => {
            setClosedKey(readyKey);
            if (address) saveCollectClosed(address, readyKey);
          }}
          onCollected={() => setCollectedKey(readyKey)}
        />
      )}
      <main>
        {/* keyed by the units so every label is drawn again in the chosen unit */}
        <div className="wrap" key={units}>
          {children}
        </div>
        <footer className="foot wrap">
          <div className="foot-brand">
            <Wordmark height={16} />
            <span>Snowfall prediction markets · Built on Solana</span>
          </div>
          <span className="foot-note">Devnet beta · © 2026 POW Markets</span>
          <nav aria-label="Site" className="foot-nav">
            <Link className="foot-link" href="/docs/">
              Documentation
            </Link>
            <Link className="foot-link" href="/docs/data-sources/">
              Data sources
            </Link>
            <Link className="foot-link" href="/branding/">
              Branding
            </Link>
            <a className="foot-x" href={X_URL} target="_blank" rel="noopener noreferrer" aria-label="POW Markets on X">
              <IconX />
            </a>
          </nav>
        </footer>
      </main>
      <nav className="tabs" aria-label="Main">
        {NAV.map((n) => (
          <Link key={n.key} href={n.href} className={on === n.key ? "on" : ""}>
            <n.Icon />
            <span>{n.label}</span>
            {n.key === "bets" && anyReady && <BetsDot />}
          </Link>
        ))}
        <a href={MAP_URL} target="_blank" rel="noopener noreferrer">
          <IconMap />
          <span>POW Map</span>
        </a>
      </nav>
      {modal === "signin" && <SignInModal onClose={() => setModal(null)} />}
      {modal === "blocked" && <BlockedModal onClose={() => setModal(null)} onWallets={() => setModal("signin")} />}
      {modal === "nick" && <NicknameModal onClose={() => setModal(null)} onSaved={() => nick.reload()} picture={nick.data?.picture ?? null} />}
      {toastMsg && (
        <div className="toast" role="status">
          {toastMsg}
        </div>
      )}
    </AppContext.Provider>
  );
}

/** Shown only when Privy is configured: email / Google, plus the wallet modal for everyone else. */
/** Privy never loaded in this browser: say why, and still offer a wallet. */
function BlockedModal({ onClose, onWallets }: { onClose: () => void; onWallets: () => void }) {
  return (
    <Modal onClose={onClose} label="Sign-in is blocked">
      <h2>Email and Google sign-in didn&apos;t load</h2>
      <p>
        Something in this browser is blocking our sign-in service, usually an ad blocker, Brave Shields or a privacy extension.
        Please allow this site in it, then reload the page.
      </p>
      <button
        className="btn btn-block btn-snow"
        onClick={onWallets}
      >
        Connect a wallet
      </button>
      <button className="btn btn-block btn-ghost" onClick={() => window.location.reload()}>
        Reload the page
      </button>
      <button className="btn btn-block btn-line" onClick={onClose}>
        Close
      </button>
    </Modal>
  );
}

/** Google's own "G" (Sign in with Google branding guidelines: unaltered, on white). */
function GoogleG() {
  return (
    <svg viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/**
 * The sign-in card. Wallets as rows with
 * their own icons (Phantom and Solflare first, "Detected" when installed), the devnet tip only once a wallet is picked
 * or detected, then one divider and email / Google (Privy) for people without a wallet.
 */
function SignInModal({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"choose" | "code">("choose");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const rows = signInRows(session.wallets, WALLET_LOGOS);
  const tipFor = picked ?? rows.find((r) => r.detected)?.name ?? null;
  const tip = tipFor ? devnetTip(tipFor) : null;
  const emailOk = /^\S+@\S+\.\S+$/.test(email.trim());

  const wrap = async (f: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
    } catch {
      setErr("That didn't work. Check the details and try again.");
    } finally {
      setBusy(false);
    }
  };
  const icon = (src: string | null, name: string) =>
    src ? <img src={src} alt="" width={28} height={28} /> : <span className="signin-wallet-dot" aria-hidden="true">{name.slice(0, 1)}</span>;

  return (
    <Modal onClose={onClose} label="Sign in">
      <div className="signin">
        <Wordmark height={20} />
        <div>
          <h2>Sign in to play</h2>
          <p className="signin-sub">100 free powUSD to start</p>
        </div>
        {step === "choose" ? (
          <>
            <ul className="signin-wallets" aria-label="Wallets">
              {rows.map((r) => (
                <li key={r.name}>
                  {r.installUrl ? (
                    <a className="signin-wallet" href={r.installUrl} target="_blank" rel="noopener noreferrer">
                      {icon(r.icon, r.name)}
                      <span className="signin-wallet-name">{r.name}</span>
                      <span className="signin-wallet-tag">Get ↗</span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      className={`signin-wallet${picked === r.name ? " is-picked" : ""}`}
                      disabled={busy}
                      onClick={() => {
                        setPicked(r.name);
                        session.connectWallet(r.name);
                      }}
                    >
                      {icon(r.icon, r.name)}
                      <span className="signin-wallet-name">{r.name}</span>
                      {r.detected && <span className="signin-wallet-tag is-detected">Detected</span>}
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {tip && (
              <p className="signin-tip" role="status">
                {tip}
              </p>
            )}
            {session.hasPrivy ? (
              <>
                <div className="signin-or">
                  <span>or without a wallet</span>
                </div>
                <form
                  className="signin-email"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!emailOk || busy) return;
                    void wrap(async () => {
                      await session.emailSendCode(email.trim());
                      setStep("code");
                    });
                  }}
                >
                  <input
                    type="email"
                    aria-label="Email"
                    placeholder="Email address"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  <button type="submit" className="signin-send" aria-label="Email me a sign-in code" disabled={busy || !emailOk}>
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                      <path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                </form>
                <button type="button" className="signin-google" disabled={busy} onClick={() => void wrap(() => session.loginGoogle())}>
                  <span className="signin-g">
                    <GoogleG />
                  </span>
                  <span>Continue with Google</span>
                </button>
              </>
            ) : session.privyBlocked ? (
              <p className="fine">Email and Google sign-in didn&apos;t load in this browser (often an ad blocker). Wallets still work.</p>
            ) : null}
          </>
        ) : (
          <>
            <p className="signin-tip">
              We emailed a sign-in code to <strong>{email.trim()}</strong>. Type it below. Not there in a minute? Check spam.
            </p>
            <label className="field">
              Code from your email
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))}
              />
            </label>
            <button
              className="btn btn-block btn-snow"
              disabled={busy || code.length < 4}
              onClick={() => void wrap(() => session.emailVerify(code))}
            >
              Sign in
            </button>
            <button className="btn btn-block btn-line" onClick={() => setStep("choose")}>
              Back
            </button>
          </>
        )}
        {err && <p role="alert">{err}</p>}
        <p className="signin-foot">
          {session.hasPrivy ? "Email and Google sign-in by Privy · " : ""}powUSD has no real value
        </p>
      </div>
    </Modal>
  );
}

const NICK_ERRORS: Record<string, string> = {
  invalid_nickname: "Use 3 to 20 letters, numbers or underscores.",
  nickname_taken: "Someone already has that name.",
  reserved_name: "That name isn't available.",
  blocked_name: "That name isn't available.",
  hidden_wallet: "This wallet can't set a nickname.",
  stale_message: "That took too long. Try again.",
  bad_signature: "Your wallet's signature didn't check out. Try again.",
  change_cooldown: "You can change your nickname once a day.",
};

function NicknameModal({ onClose, onSaved, picture }: { onClose: () => void; onSaved: () => void; picture: string | null }) {
  const session = useSession();
  const { toast, address } = useApp();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const valid = NICKNAME_RE.test(value);
  const unsupported = nicknamePath(session.canSignMessages) === "unsupported";

  const save = async () => {
    if (!address) return;
    setBusy(true);
    setErr(null);
    try {
      const issuedAt = nowS();
      const msg = nicknameMessage({
        domain: new URL(config.siteOrigin).host,
        cluster: config.cluster,
        wallet: address,
        nickname: value,
        issuedAt,
      });
      let sig: Uint8Array;
      try {
        sig = await session.signMessage(msg);
      } catch (e) {
        setErr(
          unsupported
            ? NO_SIGN_MESSAGE_TEXT
            : e instanceof Error && /^Wallet\w*Error$/.test(e.name)
              ? walletErrorText(e, session.walletName, "message")
              : "This wallet can't sign messages, so it can't set a nickname. You'll show as " + shortAddr(address) + ".",
        );
        return;
      }
      await apiPost("/api/nickname", { wallet: address, nickname: value, issued_at: issuedAt, signature: base58(sig) });
      toast(`Nickname set: ${value}`);
      onSaved();
      onClose();
    } catch (e) {
      const code = e instanceof ApiFail ? e.body?.error : undefined;
      setErr((code && NICK_ERRORS[code]) || "Couldn't save that nickname. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} label="Edit profile">
      <h2>Edit profile</h2>
      <p>Your picture and nickname show on the leaderboard and your profile. It&apos;s free: your wallet just signs a short note.</p>
      <PictureEdit current={picture} onSaved={onSaved} />
      {unsupported && <p role="alert">{NO_SIGN_MESSAGE_TEXT}</p>}
      <label className="field">
        Nickname
        <input type="text" maxLength={20} value={value} autoComplete="nickname" onChange={(e) => setValue(e.target.value)} />
      </label>
      {value !== "" && !valid && <p className="fine">3 to 20 letters, numbers or underscores. No spaces.</p>}
      <button className="btn btn-block btn-snow" disabled={busy || !valid || unsupported} onClick={() => void save()}>
        Save nickname
      </button>
      <button className="btn btn-block btn-line" onClick={onClose}>
        Done
      </button>
      {err && <p role="alert">{err}</p>}
    </Modal>
  );
}
