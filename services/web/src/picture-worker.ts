// Profile picture re-encoder, run as a short-lived child process (one image per process; picture.ts starts
// it with a memory cap and a hard timeout). Reads at most PICTURE_MAX_BYTES from stdin, decodes PNG / JPEG /
// WebP only, and writes a 256x256 WebP with no metadata to stdout. The original bytes never leave this process.
// Exit codes: 0 ok, 2 refused (bad or unsupported image), 3 internal error.
import { writeFileSync } from "node:fs";
import sharp from "sharp";

const MAX_IN = 2 * 1024 * 1024;
const MAX_SIDE = 2048; // a 256 px avatar never needs more; keeps libvips far inside pow-web's memory cap
const MAX_PIXELS = MAX_SIDE * MAX_SIDE;
const MAX_ASPECT = 4; // very wide or tall images defeat shrink-on-load: refuse them

// If memory runs short, the kernel should kill this worker, never pow-web (security review B1).
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  /* not Linux or not allowed: the size limits below still apply */
}

sharp.cache(false);
sharp.concurrency(1);

function kind(b: Buffer): "png" | "jpeg" | "webp" | null {
  if (
    b.length >= 8 &&
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "webp";
  return null;
}

async function main(): Promise<number> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > MAX_IN) return 2;
    chunks.push(c);
  }
  const input = Buffer.concat(chunks);
  const k = kind(input);
  if (k === null) return 2;
  try {
    const img = sharp(input, {
      limitInputPixels: MAX_PIXELS,
      failOn: "warning",
      sequentialRead: true,
      animated: false,
    });
    // Header only (no pixels decoded yet): format, size, pages.
    const meta = await img.metadata();
    // The declared format must match the bytes we sniffed (no polyglots), and nothing animated or multi-page.
    if (meta.format !== k || (meta.pages ?? 1) > 1) return 2;
    const w = meta.width;
    const h = meta.height;
    if (w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE) return 2;
    if (Math.max(w, h) / Math.min(w, h) > MAX_ASPECT) return 2;
    const out = await img
      .rotate() // apply EXIF orientation, then drop all metadata (sharp keeps none unless asked)
      .resize(256, 256, { fit: "cover", position: "centre" })
      .webp({ quality: 82, effort: 4 })
      .toBuffer();
    process.stdout.write(out);
    return 0;
  } catch {
    return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 3;
  },
);
