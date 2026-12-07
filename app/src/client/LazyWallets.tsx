"use client";
// First-load speed: the wallet adapters and Privy (most of the site's JavaScript) load only on
// intent: Sign in / Buy / the faucet (app.openSignIn), My bets, a remembered wallet or Privy session, or the return
// from a Google sign-in. Browsing markets and docs never loads them.
//
// The page is never remounted when they arrive: the wallet stack (WalletStack.tsx) mounts NEXT TO the page and
// reports its session up; until then the page sees a light session (signed out, or "loading" for a remembered
// sign-in). Nothing here can sign: signTransaction / signMessage need the stack.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { idleSession, SessionContext, type Session } from "./session.tsx";
import { hasSignInToResume } from "./resume.ts";

type StackProps = { onSession: (s: Session) => void };

/** Asks for the wallet stack; resolves once it is mounted (or failed to load). */
export interface WalletLoader {
  /** "idle": not asked yet; "loading": downloading; "ready": mounted; "failed": the download failed. */
  state: "idle" | "loading" | "ready" | "failed";
  request(): void;
}

const LoaderContext = createContext<WalletLoader>({ state: "idle", request: () => undefined });
export const useWalletLoader = (): WalletLoader => useContext(LoaderContext);

export function LazyWallets({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WalletLoader["state"]>("idle");
  const [resume, setResume] = useState(false);
  const [Stack, setStack] = useState<ComponentType<StackProps> | null>(null);
  const [stackSession, setStackSession] = useState<Session | null>(null);
  const asked = useRef(false);

  const request = useCallback(() => {
    if (asked.current) return;
    asked.current = true;
    setState("loading");
    import("./WalletStack.tsx").then(
      (m) => setStack(() => m.WalletStack), // "ready" once it has reported its first session (onSession)
      () => {
        asked.current = false; // a later click may try again
        setState("failed");
      },
    );
  }, []);

  // Someone signed in last time (or is coming back from Google): load at once so they stay signed in.
  useEffect(() => {
    let store: Storage | null = null;
    try {
      store = window.localStorage;
    } catch {
      store = null;
    }
    if (hasSignInToResume(store, window.location.search)) {
      setResume(true);
      request();
    }
  }, [request]);

  // Before the stack reports: "loading" while resuming a sign-in (no "Sign in" flash), else signed out. The light
  // session's openWallets asks for the stack; the stack opens the wallet chooser once it is up.
  const light = useMemo<Session>(() => {
    const s = idleSession(resume && state !== "failed" ? "loading" : "signed_out");
    return { ...s, openWallets: request };
  }, [resume, state, request]);

  const onSession = useCallback((s: Session) => {
    setStackSession(s);
    setState("ready");
  }, []);
  const loader = useMemo<WalletLoader>(() => ({ state, request }), [state, request]);
  const session = stackSession ?? light;
  return (
    <LoaderContext.Provider value={loader}>
      <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
      {Stack && <Stack onSession={onSession} />}
    </LoaderContext.Provider>
  );
}
