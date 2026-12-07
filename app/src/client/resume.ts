// Whether a sign-in should be resumed on page load (LazyWallets, 2026-12-04): then the wallet stack loads at once
// instead of waiting for a click, so a returning visitor stays signed in.

/** localStorage keys that mean "signed in last time": the wallet adapter's remembered wallet, or a Privy session. */
export const REMEMBERED_KEYS = ["walletName", "privy:token", "privy:refresh_token", "privy:id_token", "privy:pat"] as const;

/** A remembered wallet or Privy session, or the return from a Google sign-in (privy_oauth_* in the query). */
export function hasSignInToResume(storage: Pick<Storage, "getItem"> | null, search: string): boolean {
  if (/[?&]privy_oauth_/.test(search)) return true;
  if (!storage) return false;
  return REMEMBERED_KEYS.some((k) => {
    try {
      const v = storage.getItem(k);
      return v !== null && v !== "" && v !== "null";
    } catch {
      return false;
    }
  });
}
