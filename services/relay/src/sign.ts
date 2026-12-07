// docs/relay.md §5 and R1: the only module that touches the relay key. It signs only as fee payer
// at index 0 of a two-signer transaction whose relay slot is still empty; anything else throws.
import { VersionedTransaction, type Keypair } from "@solana/web3.js";

export function signAsFeePayer(tx: VersionedTransaction, relay: Keypair): VersionedTransaction {
  const msg = tx.message;
  const feePayer = msg.staticAccountKeys[0];
  const slot0 = tx.signatures[0];
  const slot1 = tx.signatures[1];
  if (
    msg.header.numRequiredSignatures !== 2 ||
    tx.signatures.length !== 2 ||
    !feePayer?.equals(relay.publicKey) ||
    msg.staticAccountKeys[1]?.equals(relay.publicKey) !== false ||
    !slot0 ||
    !slot1 ||
    !slot0.every((b) => b === 0)
  )
    throw new Error("refusing to sign: the relay is not the fee payer at index 0");
  const out = new VersionedTransaction(msg, [new Uint8Array(64), Uint8Array.from(slot1)]);
  out.sign([relay]);
  return out;
}
