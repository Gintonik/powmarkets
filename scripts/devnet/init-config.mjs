// Sends init_config to devnet. Called only by scripts/devnet-init-config.sh (which checks devnet).
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

const { values: a } = parseArgs({
  options: {
    program: { type: "string" }, mint: { type: "string" },
    signers: { type: "string" }, wallet: { type: "string" },
  },
});

const FEE_BPS = 200;                 // 2%
const PROTOCOL_FEE_SHARE_BPS = 2500; // 25% of the fee to the treasury
const THRESHOLD = 2;                 // 2-of-3
const DISPUTE_WINDOW = 12n * 3600n;  // 12 hours
const DISPUTE_BOND = 50_000_000n;    // 50 powUSD (SPEC v0.13; set_dispute_bond changes a live Config)

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const rpc = process.env.RPC_URL;
if (!rpc || !/devnet/.test(new URL(rpc).hostname)) throw new Error("not a devnet RPC");

const programId = new PublicKey(a.program);
const mint = new PublicKey(a.mint);
const signers = a.signers.split(",").map((s) => new PublicKey(s));
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.wallet, "utf8"))));

const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
const [feeVault] = PublicKey.findProgramAddressSync([Buffer.from("fees")], programId);
const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);

// Borsh: discriminator | u16 | u16 | vec<pubkey> | u8 | i64 | u64
const disc = Buffer.from([23, 235, 115, 232, 168, 96, 1, 231]);
const head = Buffer.alloc(8);
head.writeUInt16LE(FEE_BPS, 0);
head.writeUInt16LE(PROTOCOL_FEE_SHARE_BPS, 2);
head.writeUInt32LE(signers.length, 4);
const tail = Buffer.alloc(17);
tail.writeUInt8(THRESHOLD, 0);
tail.writeBigInt64LE(DISPUTE_WINDOW, 1);
tail.writeBigUInt64LE(DISPUTE_BOND, 9);
const data = Buffer.concat([disc, head, ...signers.map((s) => s.toBuffer()), tail]);

const ix = new TransactionInstruction({
  programId,
  keys: [
    { pubkey: admin.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: true },
    { pubkey: feeVault, isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: programId, isSigner: false, isWritable: false },
    { pubkey: programData, isSigner: false, isWritable: false },
    { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ],
  data,
});

const conn = new Connection(rpc, "confirmed");
if (await conn.getAccountInfo(config)) {
  console.log(`init-config: config already exists at ${config.toBase58()}, nothing to do`);
  process.exit(0);
}
const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [admin]);
console.log(`init-config: config ${config.toBase58()}, treasury ${feeVault.toBase58()}, tx ${sig}`);
process.exit(0);
