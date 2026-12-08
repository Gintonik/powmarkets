// Reading the loader accounts for /approve-update/ through /api/rpc (lib/upgrade.ts has the layouts). The proxy
// returns at most 4096 bytes of an account per call (and replies of at most 1 MB), so the buffer's code is read in
// 4096-byte slices, a few at a time, to show its size and SHA-256.
import { rpc } from "./api.ts";
import { hex, UPGRADEABLE_LOADER } from "../lib/upgrade.ts";

const SLICE = 4096;
const AT_ONCE = 3; // pow-web allows 6 calls in flight per visitor

interface AccountSlice {
  data: Uint8Array;
  space: number;
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** `length` bytes of an account from `offset`, with its size; null when it is missing or the loader doesn't own it. */
export async function readSlice(address: string, offset: number, length: number): Promise<AccountSlice | null> {
  const res = await rpc<{ value: { data: [string, string]; owner: string; space?: number } | null }>("getAccountInfo", [
    address,
    { encoding: "base64", commitment: "confirmed", dataSlice: { offset, length } },
  ]);
  const v = res.value;
  if (!v || v.owner !== UPGRADEABLE_LOADER.toBase58()) return null;
  const data = fromBase64(v.data[0]);
  // every RPC we use reports `space`; without it the size is unknown and nothing is approved
  if (typeof v.space !== "number") throw new Error("The network didn't say how big the account is.");
  return { data, space: v.space };
}

/** The bytes of an account from `start` to its end, read slice by slice; onProgress gets the share done (0..1). */
export async function readRest(address: string, start: number, space: number, onProgress?: (done: number) => void): Promise<Uint8Array> {
  const total = Math.max(0, space - start);
  const out = new Uint8Array(total);
  const offsets: number[] = [];
  for (let o = 0; o < total; o += SLICE) offsets.push(o);
  let next = 0;
  let done = 0;
  let failed = false; // one slice failed: the others stop (review, 2026-12-07)
  const worker = async (): Promise<void> => {
    while (!failed && next < offsets.length) {
      const o = offsets[next++] as number;
      const len = Math.min(SLICE, total - o);
      let s: AccountSlice | null;
      try {
        s = await readSlice(address, start + o, len);
      } catch (e) {
        failed = true;
        throw e;
      }
      if (!s || s.data.length !== len || s.space !== space) {
        failed = true;
        throw new Error("The buffer changed while it was being read. Reload the page.");
      }
      out.set(s.data, o);
      done++;
      onProgress?.(done / offsets.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, offsets.length) }, worker));
  return out;
}

/** SHA-256 of bytes, as hex (the same as `sha256sum program.so`). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}
