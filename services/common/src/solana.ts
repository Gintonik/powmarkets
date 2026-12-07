// The one place other packages (oracle/src/signer) take the web3 classes from, so exactly one copy of each is
// loaded (the services code and the tests then share classes). The oracle package has no @solana dependency.
export { Connection, PublicKey } from "@solana/web3.js";
export type { Commitment } from "@solana/web3.js";
