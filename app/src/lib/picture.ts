// Profile picture signing message, v1. Byte-identical to services/web/src/picture.ts.

export const PICTURE_MAX_BYTES = 2 * 1024 * 1024;
export const PICTURE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

export function pictureMessage(a: { domain: string; cluster: string; wallet: string; sha256: string; issuedAt: number }): Uint8Array {
  return new TextEncoder().encode(
    "pow.markets picture v1\n" +
      `domain: ${a.domain}\n` +
      `cluster: ${a.cluster}\n` +
      `wallet: ${a.wallet}\n` +
      `sha256: ${a.sha256}\n` +
      `issued_at: ${a.issuedAt}\n`,
  );
}
