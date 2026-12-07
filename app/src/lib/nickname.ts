// Nickname signing message, v1 (docs/webapp.md §4.6). Byte-identical to services/web.

export const NICKNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

export function nicknameMessage(a: {
  domain: string;
  cluster: string;
  wallet: string;
  nickname: string;
  issuedAt: number;
}): Uint8Array {
  const text =
    "pow.markets nickname v1\n" +
    `domain: ${a.domain}\n` +
    `cluster: ${a.cluster}\n` +
    `wallet: ${a.wallet}\n` +
    `nickname: ${a.nickname}\n` +
    `issued_at: ${a.issuedAt}\n`;
  return new TextEncoder().encode(text);
}
