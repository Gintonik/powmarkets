import Head from "next/head";
import { useState, type ReactNode } from "react";
import { DARK_COLORS, ICONS, KIT_COLORS, KIT_ZIP, LOGOS } from "../../lib/brand.ts";
import { Flake } from "../../components/Wordmark.tsx";

// The POW brand kit (brand sheet "Glacier Navy", 2026-12-02), in the dark site's chrome. The asset cards
// keep their own backgrounds, as in the kit. Every file is static (public/brand, made by scripts/brand); the zip
// is built the same way, never at runtime.

function Dl({ file, svg = true }: { file: string; svg?: boolean }) {
  return (
    <span className="br-dl">
      {svg && (
        <a href={`/brand/${file}.svg`} download>
          SVG
        </a>
      )}
      <a href={`/brand/${file}.png`} download>
        PNG
      </a>
    </span>
  );
}

function Sec({ n, title, lead, children }: { n: string; title: string; lead: string; children: ReactNode }) {
  return (
    <section className="br-sec" aria-labelledby={`br-${n}`}>
      <div className="br-h">
        <span>{n}</span>
        <h2 id={`br-${n}`}>{title}</h2>
      </div>
      <p>{lead}</p>
      {children}
    </section>
  );
}

export default function BrandingPage() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (hex: string) => {
    try {
      await navigator.clipboard.writeText(hex);
      setCopied(`Copied ${hex}`);
    } catch {
      setCopied(`Couldn't copy. The hex is ${hex}`);
    }
  };
  const swatches = (list: readonly { name: string; hex: string; use: string }[]) => (
    <div className="br-sw">
      {list.map((c) => (
        <button key={c.name} type="button" onClick={() => void copy(c.hex)} aria-label={`Copy ${c.name} ${c.hex}`}>
          <div className="chipc" style={{ background: c.hex }} />
          <div className="t">
            <b>{c.name}</b>
            <code>{c.hex}</code>
            <span>{c.use}</span>
          </div>
        </button>
      ))}
    </div>
  );
  return (
    <div className="br">
      <Head>
        <title>Branding · POW Markets</title>
      </Head>
      <section className="br-hero">
        <div>
          <div className="br-kick">Brand guidelines · Season 26/27</div>
          <h1>
            The POW
            <br />
            identity.
          </h1>
          <p>
            Snowfall, priced. Everything you need to put POW on a board, a banner or a bet slip. Click any colour to copy its
            hex, or grab assets from the cards.
          </p>
          <a className="btn btn-cta" href={KIT_ZIP} download>
            Download full kit
          </a>
        </div>
        <div>
          <Flake size={220} />
        </div>
      </section>

      <Sec n="01" title="Logo" lead="POW in Rubik Black with a snowflake for a full stop. Navy letters, Glacier flake. Always on a flat background, never stretched, never outlined.">
        <div className="br-grid logos">
          {LOGOS.map((l) => (
            <figure className="br-fig" key={l.file}>
              <div className="br-art" style={{ background: l.bg }}>
                <img className="wm" src={`/brand/${l.file}.svg`} alt={`POW logo, ${l.label}`} />
              </div>
              <figcaption>
                <span>{l.label}</span>
                <Dl file={l.file} />
              </figcaption>
            </figure>
          ))}
        </div>
      </Sec>

      <Sec n="02" title="Stand-alone logo" lead="The simple flake is the stand-alone logo. Use it whenever there isn't room for the full POW: app icon, favicon, avatar, watermark, merch tags, small screens.">
        <div className="br-grid sm">
          {ICONS.map((i) => (
            <figure className="br-fig" key={i.file}>
              <div className="br-art icon" style={{ background: i.file === "pow-app-icon" ? "#FFFFFF" : i.file === "pow-icon-ice" ? "#EAF2F8" : "#0E2A47" }}>
                <img src={`/brand/${i.file}.svg`} alt={i.label} width={i.file === "pow-app-icon" ? 120 : 168} height={i.file === "pow-app-icon" ? 120 : 168} />
              </div>
              <figcaption>
                <span>{i.label}</span>
                <Dl file={i.file} />
              </figcaption>
            </figure>
          ))}
        </div>
      </Sec>

      <Sec n="03" title="Typography" lead="One family does almost everything. Mono only for numbers.">
        <div className="br-grid">
          <div className="br-type">
            <div className="k">DISPLAY</div>
            <div className="s" style={{ fontFamily: "var(--display)", fontWeight: 900, fontSize: 64, letterSpacing: "-.04em" }}>
              Aa Pow
            </div>
            <b>Rubik Black 900</b>
            <p>Logo, headlines, big numbers. Tracking −3 to −4%.</p>
          </div>
          <div className="br-type">
            <div className="k">TEXT</div>
            <div className="s" style={{ fontWeight: 500, fontSize: 52, letterSpacing: "-.02em", lineHeight: 1.1 }}>
              Aa Shred
            </div>
            <b>Rubik 400 / 500 / 700</b>
            <p>Body, buttons, market questions, labels.</p>
          </div>
          <div className="br-type">
            <div className="k">NUMBERS</div>
            <div className="s" style={{ fontFamily: "var(--mono)", fontWeight: 500, fontSize: 46, lineHeight: 1.2 }}>
              +30 cm
            </div>
            <b>JetBrains Mono 500</b>
            <p>Prices, odds, snow depth, countdowns.</p>
          </div>
        </div>
      </Sec>

      <Sec n="04" title="Colour · Glacier Navy" lead="Navy and Ice carry the brand, Glacier is the one accent, YES and NO only on markets.">
        <div className="br-copied" role="status" aria-live="polite">
          {copied ?? "Click a swatch to copy its hex"}
        </div>
        {swatches(KIT_COLORS)}
        <div className="br-sw-h">On the dark site</div>
        {swatches(DARK_COLORS)}
        <p className="fine" style={{ marginTop: 12 }}>
          All tokens in one file: <a href="/brand/pow-tokens.css">pow-tokens.css</a>
        </p>
      </Sec>

      <Sec n="05" title="System" lead="Simple and soft, like fresh snow.">
        <div className="br-grid">
          {[
            ["Round & soft", "Cards 20 px radius, buttons fully rounded. No sharp corners anywhere."],
            ["One blue", "Glacier is the only accent. Navy does the talking, Glacier does the snowing."],
            ["Ice, not grey", "Ice for panels and fills, thin lines for borders. No heavy shadows."],
            ["YES / NO only", "Green and red appear only on market actions and price moves. Never decoration."],
            ["Lots of snow", "Generous white space. One idea per card."],
          ].map(([t, d]) => (
            <div className="br-rule" key={t}>
              <b>{t}</b>
              <p>{d}</p>
            </div>
          ))}
        </div>
        <div className="br-ex" aria-label="Example market">
          <div className="br-ex-top">
            <span>EXAMPLE MARKET</span>
            <span>Ends [time]</span>
          </div>
          <div className="br-ex-q">Will [resort] get 30 cm fresh by [date]?</div>
          <div className="pills">
            <span className="pill yes">
              YES <b>[¢]</b>
            </span>
            <span className="pill no">
              NO <b>[¢]</b>
            </span>
          </div>
        </div>
      </Sec>

      <Sec n="06" title="Wallpapers" lead="Phone wallpapers at 1290 × 2796, top third clear for the clock.">
        <div className="br-grid sm">
          {[
            ["pow-wallpaper-navy", "Wallpaper · navy"],
            ["pow-wallpaper-flake", "Wallpaper · flake"],
          ].map(([f, l]) => (
            <figure className="br-fig" key={f}>
              <div className="br-art tall" style={{ background: "#0B2137" }}>
                <img src={`/brand/${f}.svg`} alt={l} height={268} />
              </div>
              <figcaption>
                <span>{l}</span>
                <Dl file={f!} />
              </figcaption>
            </figure>
          ))}
        </div>
      </Sec>

      <Sec n="07" title="Banners" lead="X headers at 1500 × 500, bottom left clear for the avatar.">
        <div className="br-grid">
          <figure className="br-fig">
            <div className="br-art" style={{ height: "auto", padding: 0 }}>
              <img src="/brand/pow-x-header.svg" alt="X header · navy" style={{ width: "100%", height: "auto" }} />
            </div>
            <figcaption>
              <span>X header · navy</span>
              <Dl file="pow-x-header" />
            </figcaption>
          </figure>
        </div>
      </Sec>
    </div>
  );
}
