// Token images for wallets (SPEC v0.10 §7.6): renders public/brand/tokens/<name>.svg made by tokens.py to 512x512
// PNGs, with the sharp pinned in services/web. Run from app/:
//   python3 scripts/brand/tokens.py <Rubik-900.ttf> public/brand/tokens && node scripts/brand/token-png.mjs
import { createRequire } from "node:module";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const require = createRequire(new URL("../../../services/web/package.json", import.meta.url));
const sharp = require("sharp");
const DIR = new URL("../../public/brand/tokens/", import.meta.url).pathname;
for (const n of ["yes", "no", "lp", "powusd"]) {
  const svg = readFileSync(`${DIR}${n}.svg`);
  writeFileSync(`${DIR}${n}.png`, await sharp(svg, { density: 144 }).resize(512).png({ compressionLevel: 9 }).toBuffer());
  // wallets read the PNG named in the label JSON; the SVG is only the source
  rmSync(`${DIR}${n}.svg`);
}
console.log("token png ok");
