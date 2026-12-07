// Minimal program coder built from the IDL JSON: instruction discriminators and error names. The app encodes
// the few user-instruction arguments itself (u64 little-endian, Side as one byte), so the heavy Anchor
// runtime stays out of the browser bundle; tests decode the output back through the real Anchor coder.
import { PublicKey } from "@solana/web3.js";

export interface PowCoder {
  readonly programId: PublicKey;
  instructionDiscriminator(name: string): Uint8Array;
  errorName(code: number): string | null;
}

interface IdlLike {
  address: string;
  instructions: { name: string; discriminator: number[] }[];
  errors?: { code: number; name: string }[];
}

export function createCoder(idl: IdlLike): PowCoder {
  const errors = new Map((idl.errors ?? []).map((e) => [e.code, e.name]));
  return {
    programId: new PublicKey(idl.address),
    instructionDiscriminator(name) {
      const i = idl.instructions.find((x) => x.name === name);
      if (!i) throw new Error(`IDL has no instruction ${name}`);
      return Uint8Array.from(i.discriminator);
    },
    errorName(code) {
      return errors.get(code) ?? null;
    },
  };
}
