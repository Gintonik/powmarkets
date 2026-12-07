import { useEffect } from "react";
import type { AppProps } from "next/app";
import Head from "next/head";
import { JetBrains_Mono, Rubik } from "next/font/google";
import { LazyWallets } from "../client/LazyWallets.tsx";
import { ClusterGate } from "../components/ClusterGate.tsx";
import { Layout } from "../components/Layout.tsx";
import "../styles/mockup.css";
import "../styles/app.css";
import "../styles/wallet-adapter.css";
import "../styles/night.css";
import "../styles/tokens.css";
import "../styles/pow.css";

// POW brand kit (2026-12-02): Rubik for everything, JetBrains Mono 500 for numbers only.
const rubik = Rubik({ subsets: ["latin"], weight: ["400", "500", "700", "900"], variable: "--font-rubik", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], weight: ["500"], variable: "--font-mono", display: "swap" });

export default function App({ Component, pageProps }: AppProps) {
  useEffect(() => {
    // Privy and the wallet modal render outside .app, so they need the font variables on the page itself.
    document.documentElement.classList.add(rubik.variable, mono.variable);
  }, []);
  // The wallet adapters and Privy load on intent (client/LazyWallets.tsx, 2026-12-04), next to the page.
  const page = (
    <ClusterGate>
      <Layout>
        <Component {...pageProps} />
      </Layout>
    </ClusterGate>
  );
  // Pages that moved (the old /about/, /faq/, ... into /docs/): the redirect is written into the static HTML here,
  // outside ClusterGate, so it works before (and without) JavaScript.
  const redirectTo = (Component as { redirectTo?: string }).redirectTo ?? (pageProps as { redirectTo?: string }).redirectTo;
  return (
    <div className={`app ${rubik.variable} ${mono.variable}`}>
      {redirectTo && (
        <Head>
          <meta httpEquiv="refresh" content={`0; url=${redirectTo}`} />
          <link rel="canonical" href={`https://pow.markets${redirectTo}`} />
        </Head>
      )}
      <LazyWallets>{page}</LazyWallets>
    </div>
  );
}
