// pow.markets' own role wallets (public config): never listed, no public profile (docs/webapp.md §4.5).
import { config } from "../generated/config.ts";

const HOUSE = new Set<string>(
  [config.admin, config.faucetWallet, config.keeper, config.relayFeePayer, ...config.oracleSigners].filter(
    (k): k is string => typeof k === "string" && k !== "",
  ),
);

export function isHouseWallet(a: string): boolean {
  return HOUSE.has(a);
}
