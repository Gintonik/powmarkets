// The Meteo-France key shape table, shared by the TS reader (meteofrance-key.test.ts) and the bash `creds
// --meteofrance-key` check (test/slow/oracle-system-meteofrance.test.ts). docs/oracle.md section 20.22: the key is
// accepted ONLY when it matches the strict allowlist
//   ^eyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}$   (100-4096 characters)
// after one trailing newline is stripped. Every value here is SYNTHETIC (made from fixed filler, never a real key).

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
// the first part of a real token is the base64url of a JSON header: letters and digits (no `-` or `_`) are the common case
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const filler = (n: number, alphabet: string, seed: number): string => {
  let s = "";
  for (let i = 0; i < n; i++)
    s += alphabet.charAt((i * 7 + seed * 13 + ((i * i) % 11)) % alphabet.length);
  return s;
};

/** A synthetic JWT-shaped token of exactly `len` characters; `pad` is the `=` padding of its three parts. */
export function syntheticJwt(
  len: number,
  pad: readonly [string, string, string] = ["", "", ""],
): string {
  const fixed = 2 + pad[0].length + pad[1].length + pad[2].length; // two dots, the padding
  const body = len - fixed - 3; // "eyJ" counts
  const a = Math.floor(body / 3);
  const b = Math.floor(body / 3);
  const c = body - a - b;
  return `eyJ${filler(a, ALNUM, 1)}${pad[0]}.${filler(b, B64URL, 2)}${pad[1]}.${filler(c, B64URL, 3)}${pad[2]}`;
}

export type KeyCase = { label: string; value: string };

/** What the real key looks like in shape: 1530 characters, 2 dots, `eyJ` first, 4 `=` as padding. */
export const KEY_ACCEPTED: readonly KeyCase[] = [
  {
    label: "a synthetic 1530-character eyJ token with = padding in parts (2+1+1)",
    value: syntheticJwt(1530, ["==", "=", "="]),
  },
  {
    label: "a synthetic 1530-character eyJ token with = padding in two parts (2+2)",
    value: syntheticJwt(1530, ["==", "", "=="]),
  },
  { label: "a 900-character eyJ token without padding", value: syntheticJwt(900) },
  { label: "a 100-character token (the minimum)", value: syntheticJwt(100) },
  {
    label: "`-` and `_` inside the FIRST part (the whole base64url alphabet is allowed there)",
    value: `eyJhb-c_d${"x-y_z".repeat(20)}.${filler(40, B64URL, 2)}.${filler(40, B64URL, 3)}`,
  },
  {
    label:
      "1530 characters, the first AND second part `=` padded, no `-` or `_` in the first part (the shape that a NAME=value check would wrongly refuse)",
    value: syntheticJwt(1530, ["==", "=", ""]),
  },
  {
    label:
      "a short (100-character) token with the first part `==` padded and only letters and digits in it",
    value: syntheticJwt(100, ["==", "", ""]),
  },
  {
    label:
      "a token shaped like the portal's header: eyJ4NXQiOiJ...fQ== . eyJzdWIiOiJ4In0= . c2lnbmF0dXJl, lengthened",
    value: `eyJ4NXQiOiJ0aHJvd2F3YXkifQ${"A".repeat(700)}==.eyJzdWIiOiJ4In0${"B".repeat(600)}=.c2lnbmF0dXJl${"c".repeat(150)}`,
  },
  { label: "a 4096-character token (the maximum)", value: syntheticJwt(4096, ["", "", "=="]) },
];

const keypair = (n: number): string =>
  `[${Array.from({ length: n }, (_, i) => String((i * 37 + 11) % 256)).join(",")}]`;
const hex = (n: number): string => filler(n, "0123456789abcdef", 5);
const UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const SEED58 = filler(44, BASE58, 4);

/** Each of these is refused (as a whole file, one trailing newline added by the test where it is a single line). */
export const KEY_REFUSED: readonly KeyCase[] = [
  { label: "a minified Solana keypair JSON (64 byte values)", value: keypair(64) },
  { label: "a keypair JSON of 32 byte values", value: keypair(32) },
  {
    label: "a 64-byte secret as base64 (88 characters, == padding)",
    value: `${filler(86, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", 6)}==`,
  },
  { label: "a 64-byte secret as hex (128 characters)", value: hex(128) },
  { label: "a 44-character base58 seed", value: SEED58 },
  { label: "solana:<base58>", value: `solana:${filler(64, BASE58, 7)}` },
  { label: "a quoted base58 string", value: `"${filler(64, BASE58, 8)}"` },
  { label: "helius-api-key=<uuid>", value: `helius-api-key=${UUID}` },
  { label: "rpc.url=https://...", value: `rpc.url=https://rpc.example.invalid/?api-key=${UUID}` },
  { label: "a scheme-less RPC URL with an api-key", value: `rpc.example.invalid/?api-key=${UUID}` },
  {
    label: "a bare base64 key with == (44 characters)",
    value: `${filler(42, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", 9)}==`,
  },
  {
    label: "a PEM block",
    value: `-----BEGIN ${"PRIVATE KEY"}-----\n${filler(64, B64URL, 10)}\n${filler(64, B64URL, 11)}\n-----END ${"PRIVATE KEY"}-----`,
  },
  {
    label: "a multi-line .env",
    value: `FOO=bar\nMETEOFRANCE_APIKEY=${syntheticJwt(300)}\nBAZ=qux`,
  },
  { label: "a NAME=value line holding a JWT", value: `METEOFRANCE_APIKEY=${syntheticJwt(300)}` },
  { label: "a JWT of 99 characters", value: syntheticJwt(99) },
  { label: "a JWT of 4097 characters", value: syntheticJwt(4097) },
  { label: "a token that does not start with eyJ", value: `abc${syntheticJwt(400).slice(3)}` },
  { label: "a token with only one dot", value: syntheticJwt(400).replace(".", "-") },
  { label: "a token with four parts", value: `${syntheticJwt(400)}.${filler(20, B64URL, 12)}` },
  { label: "padding of three = in one part", value: syntheticJwt(400, ["===", "", ""]) },
  { label: "padding in the middle of a part", value: syntheticJwt(400).replace("A", "=A") },
  {
    label: "a token with a plus sign (base64, not base64url)",
    value: syntheticJwt(400).replace("A", "+"),
  },
  { label: "a token with a space inside", value: syntheticJwt(400).replace("A", " ") },
  { label: "a token with a leading space", value: ` ${syntheticJwt(400)}` },
  {
    label: "a token with an empty part",
    value: `eyJ${filler(150, B64URL, 1)}..${filler(150, B64URL, 2)}`,
  },
  { label: "a 16-character plain string", value: "0123456789abcdef" },
];
