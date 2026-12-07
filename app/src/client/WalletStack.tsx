"use client";
// The wallet stack, loaded on intent by LazyWallets (2026-12-04): the wallet adapters (WalletRoot) and, for a real
// App ID, Privy inside them, exactly as _app mounted them before. It renders no page: it builds the Session and
// hands it up (onSession), so the page is not remounted when the stack arrives. Its modals (the wallet chooser,
// Privy's) render through portals as before.
import { memo, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { config } from "../generated/config.ts";
import { privyMount } from "../lib/wallets.ts";
import { SessionComposer, WalletRoot } from "./WalletRoot.tsx";
import { useSession, type Session } from "./session.tsx";

type RootProps = { appId: string; children: ReactNode };

function Report({ onSession }: { onSession: (s: Session) => void }) {
  const s = useSession();
  useEffect(() => onSession(s), [s, onSession]);
  return null;
}

// memo: LazyWallets re-renders on every session the stack reports; without memo that re-rendered the stack (and
// Privy), which reported a fresh session again: an endless loop (React #185, caught in the 2026-12-04 build check).
export const WalletStack = memo(function WalletStack({ onSession }: { onSession: (s: Session) => void }) {
  // Wallets always work. Privy (email / Google) is mounted only for a real App ID, inside the wallet provider.
  const appId = privyMount(config.privyAppId);
  const [Root, setRoot] = useState<ComponentType<RootProps> | "failed" | null>(null);
  useEffect(() => {
    if (!appId) return;
    let live = true;
    import("./PrivyRoot.tsx").then(
      (m) => live && setRoot(() => m.default),
      () => live && setRoot("failed"),
    );
    return () => {
      live = false;
    };
  }, [appId]);

  const report = <Report onSession={onSession} />;
  let body: ReactNode;
  if (!appId || Root === "failed") body = <SessionComposer privy="none">{report}</SessionComposer>;
  else if (!Root) body = <SessionComposer privy="pending">{report}</SessionComposer>;
  else
    body = (
      <Root appId={appId}>
        <SessionComposer privy="ready">{report}</SessionComposer>
      </Root>
    );
  return <WalletRoot>{body}</WalletRoot>;
});
