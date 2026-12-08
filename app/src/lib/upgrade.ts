// Approving a program update with a wallet (/approve-update/; security finding H1: the upgrade
// authority moves off the server). scripts/prepare-upgrade.sh writes the new program into a buffer whose authority
// is the program's upgrade authority; the page reads the three loader accounts, shows what will be installed and
// has that wallet sign the BPF Upgradeable Loader's Upgrade instruction. Pure: runs in node tests.
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

export const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const SYSVAR_RENT = new PublicKey("SysvarRent111111111111111111111111111111111");
export const SYSVAR_CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");

/** UpgradeableLoaderInstruction::Upgrade, bincode: the variant index 3 as a little-endian u32, no fields. */
export const UPGRADE_DATA: readonly number[] = [3, 0, 0, 0];

/** Account headers (UpgradeableLoaderState, bincode). The program's code follows the buffer and programdata headers. */
export const PROGRAM_LEN = 36; // u32 2, programdata pubkey
export const BUFFER_HEADER = 37; // u32 1, Option<Pubkey> (u8 + 32 bytes, always reserved)
export const PROGRAMDATA_HEADER = 45; // u32 3, u64 slot, Option<Pubkey>

/** Where the loader keeps a program's code: the PDA of the program id under the loader. */
export function programDataAddress(program: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([program.toBytes()], UPGRADEABLE_LOADER)[0];
}

/**
 * Upgrade: programdata (w), program (w), buffer (w), spill (w, gets the buffer's lamports), rent, clock,
 * authority (signer). The spill is the authority: the buffer's rent goes back to the wallet that approves.
 */
export function upgradeInstruction(a: { program: PublicKey; buffer: PublicKey; authority: PublicKey }): TransactionInstruction {
  return new TransactionInstruction({
    programId: UPGRADEABLE_LOADER,
    keys: [
      { pubkey: programDataAddress(a.program), isSigner: false, isWritable: true },
      { pubkey: a.program, isSigner: false, isWritable: true },
      { pubkey: a.buffer, isSigner: false, isWritable: true },
      { pubkey: a.authority, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK, isSigner: false, isWritable: false },
      { pubkey: a.authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.from(UPGRADE_DATA),
  });
}

/** The transaction the wallet signs: the authority pays the fee, one instruction, nothing else. */
export function upgradeTransaction(a: { program: PublicKey; buffer: PublicKey; authority: PublicKey; blockhash: string }): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: a.authority,
    recentBlockhash: a.blockhash,
    instructions: [upgradeInstruction(a)],
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

const u32 = (d: Uint8Array, at: number): number => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(at, true);
const key = (d: Uint8Array, at: number): string => new PublicKey(d.subarray(at, at + 32)).toBase58();
/** Option<Pubkey>: a u8 tag, then the key when the tag is 1. */
const optKey = (d: Uint8Array, at: number): string | null | undefined =>
  d[at] === 0 ? null : d[at] === 1 && d.length >= at + 33 ? key(d, at + 1) : undefined;

/** A program account: where its code lives. null when the bytes are not one. */
export function readProgram(d: Uint8Array): { programData: string } | null {
  return d.length >= PROGRAM_LEN && u32(d, 0) === 2 ? { programData: key(d, 4) } : null;
}

/** A buffer's header: who may use it (null: nobody, it can't be used). */
export function readBuffer(d: Uint8Array): { authority: string | null } | null {
  if (d.length < BUFFER_HEADER || u32(d, 0) !== 1) return null;
  const authority = optKey(d, 4);
  return authority === undefined ? null : { authority };
}

/** A programdata header: the slot of the last deploy and the upgrade authority (null: no updates any more). */
export function readProgramData(d: Uint8Array): { slot: bigint; authority: string | null } | null {
  if (d.length < PROGRAMDATA_HEADER || u32(d, 0) !== 3) return null;
  const authority = optKey(d, 12);
  if (authority === undefined) return null;
  return { slot: new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(4, true), authority };
}

/** What the page read from the chain. A missing account, or one the loader doesn't own, is null. */
export interface UpgradeFacts {
  program: string;
  /** The program account's bytes (first PROGRAM_LEN), or null. */
  programAcc: Uint8Array | null;
  /** The programdata header (first PROGRAMDATA_HEADER bytes) and its account size, or null. */
  programDataAcc: { header: Uint8Array; space: number } | null;
  /** The buffer header and its account size, or null (used, closed, or never written). */
  bufferAcc: { header: Uint8Array; space: number } | null;
  /** The connected wallet, or null. */
  wallet: string | null;
}

export type UpgradeVerdict =
  | { kind: "ready"; authority: string }
  | { kind: "connect"; authority: string }
  | { kind: "wrong_wallet"; authority: string; wallet: string }
  | { kind: "blocked"; text: string };

export const short = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Whether the connected wallet can approve this update, and if not, why, in plain words. */
export function upgradeVerdict(f: UpgradeFacts): UpgradeVerdict {
  const program = f.programAcc ? readProgram(f.programAcc) : null;
  if (!program) return { kind: "blocked", text: "This isn't an updatable program on this network." };
  if (program.programData !== programDataAddress(new PublicKey(f.program)).toBase58())
    return { kind: "blocked", text: "This program's code isn't where the loader keeps it." };
  const pd = f.programDataAcc ? readProgramData(f.programDataAcc.header) : null;
  if (!pd) return { kind: "blocked", text: "This program's code account can't be read." };
  if (pd.authority === null) return { kind: "blocked", text: "This program can't be updated any more: it has no upgrade authority." };
  if (!f.bufferAcc) return { kind: "blocked", text: "This update was already used, or its buffer is gone. Nothing to approve." };
  const buf = readBuffer(f.bufferAcc.header);
  if (!buf) return { kind: "blocked", text: "The buffer address isn't a program buffer." };
  if (buf.authority !== pd.authority)
    return {
      kind: "blocked",
      text: `This buffer belongs to ${buf.authority ? short(buf.authority) : "nobody"}, not to the program's authority ${short(pd.authority)}. Run prepare-upgrade again.`,
    };
  const code = f.bufferAcc.space - BUFFER_HEADER;
  if (code <= 0) return { kind: "blocked", text: "The buffer is empty. Run prepare-upgrade again." };
  const room = f.programDataAcc!.space - PROGRAMDATA_HEADER;
  if (code > room)
    return {
      kind: "blocked",
      text: `The new program (${code.toLocaleString("en-US")} bytes) is bigger than the room this program has (${room.toLocaleString("en-US")} bytes). Extend the program first.`,
    };
  if (!f.wallet) return { kind: "connect", authority: pd.authority };
  if (f.wallet !== pd.authority) return { kind: "wrong_wallet", authority: pd.authority, wallet: f.wallet };
  return { kind: "ready", authority: pd.authority };
}

/** A base58 address, or null (for the page's query string). */
export function parseAddress(v: unknown): PublicKey | null {
  if (typeof v !== "string" || v.length < 32 || v.length > 44) return null;
  try {
    return new PublicKey(v);
  } catch {
    return null;
  }
}

export const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
