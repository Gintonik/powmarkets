// The POW brand kit's colours and downloads (2026-12-02), for the /branding page. The values match
// src/styles/tokens.css (a unit test checks they agree).

export const KIT_COLORS = [
  { name: "Navy", hex: "#0E2A47", use: "Logo, headings, text" },
  { name: "Glacier", hex: "#3FA9F5", use: "Flake, the one accent" },
  { name: "Ice", hex: "#EAF2F8", use: "Panels, hero, fills" },
  { name: "White", hex: "#FFFFFF", use: "Background" },
  { name: "Slate", hex: "#4A5B70", use: "Body and secondary text" },
  { name: "Line", hex: "#D6E2EC", use: "Borders and dividers" },
  { name: "Yes", hex: "#1FA67A", use: "YES / long, price up" },
  { name: "No", hex: "#E5484D", use: "NO / short, price down" },
] as const;

/** The dark site's tokens, derived from the kit (no new hues). */
export const DARK_COLORS = [
  { name: "Background", hex: "#0E2A47", use: "Page (Navy)" },
  { name: "Surface", hex: "#1A3550", use: "Cards and panels" },
  { name: "Surface 2", hex: "#263F59", use: "Raised, hover, chips" },
  { name: "Sunk", hex: "#0B2137", use: "Inputs and wells" },
  { name: "Border", hex: "#2E4761", use: "Thin lines" },
  { name: "Text 2", hex: "#A4B4C3", use: "Secondary text" },
  { name: "Yes text", hex: "#79CAAF", use: "YES on dark" },
  { name: "No text", hex: "#EF9194", use: "NO on dark" },
] as const;

export const LOGOS = [
  { file: "pow-logo-primary", label: "Primary · navy on ice", bg: "#EAF2F8", text: "#0E2A47", flake: "#3FA9F5" },
  { file: "pow-logo-reversed", label: "Reversed · white on navy", bg: "#0E2A47", text: "#FFFFFF", flake: "#3FA9F5" },
  { file: "pow-logo-mono-navy", label: "Mono · navy", bg: "#FFFFFF", text: "#0E2A47", flake: "#0E2A47" },
  { file: "pow-logo-mono-white", label: "Mono · white on glacier", bg: "#3FA9F5", text: "#FFFFFF", flake: "#FFFFFF" },
] as const;

export const ICONS = [
  { file: "pow-icon-navy", label: "Icon · navy" },
  { file: "pow-icon-ice", label: "Icon · ice" },
  { file: "pow-app-icon", label: "App icon" },
] as const;

export const KIT_ZIP = "/brand/pow-brand-kit.zip";
export const X_URL = "https://x.com/pow_markets";

/** The home headline and the site's tagline in titles and link previews (2026-12-02). Swap it here. */
export const TAGLINE = "Trade the storm";
