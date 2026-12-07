import { Html, Head, Main, NextScript } from "next/document";
import { TAGLINE } from "../lib/brand.ts";

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="theme-color" content="#0E2A47" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <meta name="description" content={`POW Markets. ${TAGLINE}. Snowfall prediction markets on Solana's devnet.`} />
        <meta property="og:site_name" content="POW Markets" />
        <meta property="og:title" content={`POW Markets · ${TAGLINE}`} />
        <meta property="og:description" content="Snowfall prediction markets on Solana's devnet." />
        <meta property="og:type" content="website" />
        <meta property="og:url" content="https://pow.markets/" />
        <meta property="og:image" content="https://pow.markets/brand/pow-og.jpg" />
        <meta property="og:image:width" content="1200" />
        <meta property="og:image:height" content="630" />
        <meta property="og:image:alt" content="POW. Trade the storm. Snowfall prediction markets on Solana" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:image" content="https://pow.markets/brand/pow-og.jpg" />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
