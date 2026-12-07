// POW brand kit PNGs from the generated SVGs (scripts/brand/gen.py svg first). Run from app/:
//   node scripts/brand/png.mjs
// Uses the sharp pinned in services/web (libvips + librsvg). Logos 2000 px wide on transparent; icons 1024;
// wallpapers and the X header at their native size; favicons for the site root.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(new URL("../../../services/web/package.json", import.meta.url));
const sharp = require("sharp");
const OUT = new URL("../../public/brand/", import.meta.url).pathname;
const PUB = new URL("../../public/", import.meta.url).pathname;

const jobs = [
  ...["primary", "reversed", "mono-navy", "mono-white"].map((v) => [`pow-logo-${v}.svg`, `pow-logo-${v}.png`, { width: 2000 }]),
  ["pow-icon-navy.svg", "pow-icon-navy.png", { width: 1024 }],
  ["pow-icon-ice.svg", "pow-icon-ice.png", { width: 1024 }],
  ["pow-app-icon.svg", "pow-app-icon.png", { width: 1024 }],
  ["pow-wallpaper-navy.svg", "pow-wallpaper-navy.png", { width: 1290 }],
  ["pow-wallpaper-flake.svg", "pow-wallpaper-flake.png", { width: 1290 }],
  ["pow-x-header.svg", "pow-x-header.png", { width: 1500 }],
];
for (const [src, dst, size] of jobs) {
  const svg = readFileSync(join(OUT, src));
  const png = await sharp(svg, { density: 300 }).resize(size).png({ compressionLevel: 9 }).toBuffer();
  writeFileSync(join(OUT, dst), png);
}
const icon = readFileSync(join(OUT, "pow-app-icon.svg"));
for (const [name, px] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512], ["favicon-32.png", 32]])
  writeFileSync(join(PUB, name), await sharp(icon, { density: 300 }).resize(px).png({ compressionLevel: 9 }).toBuffer());
console.log("png ok", jobs.length + 4);
