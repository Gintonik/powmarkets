//! SPEC §2 / §7.1 `merge_set`.

use crate::common::*;
use crate::mint_set::{snap, Snap};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("merge_set: {s}")
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    t: Trader,
    yes: Address,
    no: Address,
}

/// Market 0 and a trader who started with `usdc` and minted `minted` sets.
fn setup(usdc: u64, minted: u64) -> Setup {
    let (mut env, mk) = Env::with_market();
    let (t, yes, no) = env.trader_in(&mk, usdc);
    if minted > 0 {
        assert_ok(
            &env.try_mint_set(&t, &mk, yes, no, minted),
            "setup mint_set",
        );
        env.check_invariants();
    }
    Setup {
        env,
        mk,
        t,
        yes,
        no,
    }
}

impl Setup {
    fn snap(&self) -> Snap {
        snap(&self.env, &self.mk, &self.t.usdc, &self.yes, &self.no)
    }

    fn merge(&mut self, amount: u64) -> litesvm::types::TransactionResult {
        self.env
            .try_merge_set(&self.t, &self.mk, self.yes, self.no, amount)
    }

    fn accounts(&self) -> MergeSetAccounts {
        MergeSetAccounts::new(self.t.key(), &self.mk, self.t.usdc, self.yes, self.no)
    }

    fn kp(&self) -> Keypair {
        self.t.kp.insecure_clone()
    }

    /// Proves the environment still accepts a valid merge (control after a rejected one).
    fn control(&mut self) {
        let before = self.snap();
        assert_ok(&self.merge(1), "control: valid merge_set(1)");
        let after = self.snap();
        assert_eq!(after.user_usdc, before.user_usdc + 1);
        assert_eq!(after.user_yes, before.user_yes - 1);
        assert_eq!(after.user_no, before.user_no - 1);
        assert_eq!(after.vault, before.vault - 1);
        self.env.check_invariants();
    }
}

#[test]
fn merge_set_happy_path_partial() {
    let mut s = setup(10 * USDC, 10 * USDC);
    let before = s.snap();
    assert_ok(&s.merge(4 * USDC), &ctx("partial merge"));
    let after = s.snap();
    assert_eq!(after.user_yes, before.user_yes - 4 * USDC, "YES burned");
    assert_eq!(after.user_no, before.user_no - 4 * USDC, "NO burned");
    assert_eq!(after.yes_supply, 6 * USDC);
    assert_eq!(after.no_supply, 6 * USDC);
    assert_eq!(after.vault, 6 * USDC, "vault -> user");
    assert_eq!(after.user_usdc, 4 * USDC);
    assert_eq!(after.market_raw, before.market_raw, "Market unchanged");
    assert_eq!(after.config_raw, before.config_raw, "Config unchanged");
    s.env.check_invariants();
}

#[test]
fn merge_set_amount_one_and_everything() {
    let mut s = setup(5 * USDC, 5 * USDC);
    assert_ok(&s.merge(1), &ctx("amount 1"));
    let a = s.snap();
    assert_eq!(
        (a.user_usdc, a.user_yes, a.user_no, a.vault),
        (1, 5 * USDC - 1, 5 * USDC - 1, 5 * USDC - 1)
    );
    s.env.check_invariants();
    assert_ok(&s.merge(5 * USDC - 1), &ctx("merge the rest"));
    let a = s.snap();
    assert_eq!(
        (a.user_usdc, a.user_yes, a.user_no, a.vault),
        (5 * USDC, 0, 0, 0)
    );
    assert_eq!((a.yes_supply, a.no_supply), (0, 0));
    s.env.check_invariants();
}

#[test]
fn merge_set_zero_fails_zero_amount() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let before = s.snap();
    assert_err(&s.merge(0), "ZeroAmount", &ctx("amount 0"));
    assert_eq!(s.snap(), before);
    s.control();
}

#[test]
fn merge_set_more_than_held_fails() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let before = s.snap();
    assert_fails(&s.merge(5 * USDC + 1), &ctx("balance + 1"));
    assert_fails(&s.merge(u64::MAX), &ctx("u64::MAX"));
    assert_eq!(s.snap(), before);
    s.env.check_invariants();
    s.control();
}

#[test]
fn merge_set_insufficient_yes_fails() {
    let mut s = setup(5 * USDC, 5 * USDC);
    // Move 2 YES away (outside the program): YES 3, NO 5.
    let other = s
        .env
        .create_token_account(s.mk.yes_mint, Keypair::new().pubkey(), 0);
    let ix = spl_transfer_ix(s.yes, other, s.t.key(), 2 * USDC);
    let kp = s.kp();
    assert_ok(&s.env.send(&[ix], &[&kp]), "move YES away");
    let before = s.snap();
    assert_fails(&s.merge(3 * USDC + 1), &ctx("enough NO, not enough YES"));
    assert_eq!(s.snap(), before);
    assert_ok(&s.merge(3 * USDC), &ctx("merge what YES allows"));
    let a = s.snap();
    assert_eq!(
        (a.user_yes, a.user_no, a.user_usdc),
        (0, 2 * USDC, 3 * USDC)
    );
    s.env.check_invariants();
}

#[test]
fn merge_set_insufficient_no_fails() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let other = s
        .env
        .create_token_account(s.mk.no_mint, Keypair::new().pubkey(), 0);
    let ix = spl_transfer_ix(s.no, other, s.t.key(), 4 * USDC);
    let kp = s.kp();
    assert_ok(&s.env.send(&[ix], &[&kp]), "move NO away");
    let before = s.snap();
    assert_fails(&s.merge(USDC + 1), &ctx("enough YES, not enough NO"));
    assert_eq!(s.snap(), before);
    s.env.check_invariants();
    s.control();
}

#[test]
fn merge_set_with_no_outcome_tokens_fails() {
    let mut s = setup(5 * USDC, 0);
    assert_fails(&s.merge(1), &ctx("empty YES/NO accounts"));
    s.env.check_invariants();
    assert_ok(&s.env.try_mint_set(&s.t, &s.mk, s.yes, s.no, 2), "mint");
    s.control();
}

#[test]
fn merge_set_works_while_paused() {
    let mut s = setup(5 * USDC, 5 * USDC);
    s.env.set_paused(true);
    assert_ok(&s.merge(2 * USDC), &ctx("paused"));
    let a = s.snap();
    assert_eq!((a.user_usdc, a.vault), (2 * USDC, 3 * USDC));
    assert!(s.env.config().paused);
    s.env.check_invariants();
}

#[test]
fn merge_set_allowed_in_every_status_before_finalized() {
    for status in [
        MarketStatus::Created,
        MarketStatus::Trading,
        MarketStatus::Proposed,
        MarketStatus::Disputed,
    ] {
        let mut s = setup(5 * USDC, 5 * USDC);
        s.env.set_market_status(&s.mk, status);
        let before = s.snap();
        assert_ok(&s.merge(USDC), &ctx(&format!("status {status:?}")));
        let after = s.snap();
        assert_eq!(after.user_usdc, before.user_usdc + USDC);
        assert_eq!(
            after.market_raw, before.market_raw,
            "Market unchanged ({status:?})"
        );
        s.env.check_invariants();
        // Also while paused.
        s.env.set_paused(true);
        assert_ok(&s.merge(USDC), &ctx(&format!("status {status:?}, paused")));
        s.env.check_invariants();
    }
}

#[test]
fn merge_set_blocked_when_finalized() {
    let mut s = setup(5 * USDC, 5 * USDC);
    s.env.set_market_status(&s.mk, MarketStatus::Finalized);
    let before = s.snap();
    assert_err(&s.merge(USDC), "InvalidState", &ctx("Finalized"));
    s.env.set_paused(true);
    assert_err(&s.merge(USDC), "InvalidState", &ctx("Finalized and paused"));
    s.env.set_paused(false);
    let mut after = s.snap();
    after.config_raw = before.config_raw.clone();
    assert_eq!(after, before);
    s.env.check_invariants();
    s.env.set_market_status(&s.mk, MarketStatus::Disputed);
    s.control();
}

#[test]
fn merge_set_ignores_the_clock() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let end = s.env.market(&s.mk).window_end;
    s.env.set_clock(end + 365 * DAY);
    assert_ok(&s.merge(USDC), &ctx("long after window_end"));
    s.env.check_invariants();
}

#[test]
fn merge_set_user_must_sign() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let payer = s.env.funded_keypair();
    let mut a = s.accounts();
    a.user_signs = false;
    let before = s.snap();
    assert_fails(
        &s.env.merge_set_with(&a, USDC, &[&payer]),
        &ctx("user not a signer"),
    );
    assert_eq!(s.snap(), before);
    s.control();
}

#[test]
fn merge_set_cannot_burn_someone_elses_tokens() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let attacker = s.env.new_trader(0);
    let (ay, an) = s.env.outcome_accounts(attacker.key(), &s.mk);
    let cases: Vec<(&str, MergeSetAccounts)> = vec![
        (
            "victim's YES and NO",
            MergeSetAccounts::new(attacker.key(), &s.mk, attacker.usdc, s.yes, s.no),
        ),
        (
            "victim's YES, attacker's NO",
            MergeSetAccounts::new(attacker.key(), &s.mk, attacker.usdc, s.yes, an),
        ),
        (
            "attacker's YES, victim's NO",
            MergeSetAccounts::new(attacker.key(), &s.mk, attacker.usdc, ay, s.no),
        ),
    ];
    for (name, a) in cases {
        let before = s.snap();
        assert_fails(&s.env.merge_set_with(&a, USDC, &[&attacker.kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        assert_eq!(s.env.balance(&attacker.usdc), 0);
    }
    s.env.check_invariants();
    s.control();
}

#[test]
fn merge_set_usdc_destination_owner_is_not_checked() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let bob_usdc = s
        .env
        .create_token_account(s.env.usdc_mint, Keypair::new().pubkey(), 0);
    let mut a = s.accounts();
    a.user_usdc = bob_usdc;
    let kp = s.kp();
    assert_ok(
        &s.env.merge_set_with(&a, 2 * USDC, &[&kp]),
        &ctx("pay out to Bob's USDC account"),
    );
    assert_eq!(s.env.balance(&bob_usdc), 2 * USDC);
    assert_eq!(s.env.balance(&s.yes), 3 * USDC);
    assert_eq!(s.env.balance(&s.t.usdc), 0);
    s.env.check_invariants();
}

#[test]
fn merge_set_rejects_wrong_mints() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let kp = s.kp();
    let other_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s.env.create_token_account(other_mint, s.t.key(), 0);
    let cases: Vec<(&str, MergeSetAccounts)> = vec![
        ("user_usdc of another mint", {
            let mut a = s.accounts();
            a.user_usdc = wrong_usdc;
            a
        }),
        ("user_yes/user_no swapped", {
            let mut a = s.accounts();
            a.user_yes = s.no;
            a.user_no = s.yes;
            a
        }),
        ("user_usdc is the user's YES account", {
            let mut a = s.accounts();
            a.user_usdc = s.yes;
            a
        }),
        ("user_no = user_yes", {
            let mut a = s.accounts();
            a.user_no = s.yes;
            a
        }),
    ];
    for (name, a) in cases {
        let before = s.snap();
        assert_fails(&s.env.merge_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
    }
    s.env.check_invariants();
    s.control();
}

#[test]
fn merge_set_cannot_drain_another_markets_vault() {
    // Attacker (s.t) starts with 10 USDC and mints 5 sets in market 0 ...
    let mut s = setup(10 * USDC, 5 * USDC);
    let kp = s.kp();
    // Market 1 holds other people's money.
    let mk2 = s.env.create_market_default();
    let (t2, y2, n2) = s.env.trader_in(&mk2, 50 * USDC);
    assert_ok(
        &s.env.try_mint_set(&t2, &mk2, y2, n2, 50 * USDC),
        "fund market 1",
    );
    // ... and 5 real sets in market 1, so the cross-market cases below hold real tokens and can
    // only fail because of the PDA checks (not because a burn from 0-balance accounts fails).
    let (my_y2, my_n2) = s.env.outcome_accounts(s.t.key(), &mk2);
    assert_ok(
        &s.env.try_mint_set(&s.t, &mk2, my_y2, my_n2, 5 * USDC),
        "attacker mints 5 sets in market 1",
    );
    assert_eq!(s.env.balance(&my_y2), 5 * USDC);
    assert_eq!(s.env.balance(&my_n2), 5 * USDC);
    s.env.check_invariants();

    let cases: Vec<(&str, MergeSetAccounts)> = vec![
        ("vault of market 1", {
            let mut a = s.accounts();
            a.vault = mk2.vault;
            a
        }),
        ("market 1 account, market 0 mints and vault", {
            let mut a = s.accounts();
            a.market = mk2.market;
            a
        }),
        ("market 1 account and vault, market 0 mints and tokens", {
            let mut a = s.accounts();
            a.market = mk2.market;
            a.vault = mk2.vault;
            a
        }),
        (
            "market 0 account and vault, mints of market 1, funded market-1 token accounts",
            {
                let mut a = s.accounts();
                a.yes_mint = mk2.yes_mint;
                a.no_mint = mk2.no_mint;
                a.user_yes = my_y2;
                a.user_no = my_n2;
                a
            },
        ),
        (
            "market 0 account and vault, market-1 YES mint and tokens",
            {
                let mut a = s.accounts();
                a.yes_mint = mk2.yes_mint;
                a.user_yes = my_y2;
                a
            },
        ),
        ("market 0 account and vault, market-1 NO mint and tokens", {
            let mut a = s.accounts();
            a.no_mint = mk2.no_mint;
            a.user_no = my_n2;
            a
        }),
        ("yes_mint/no_mint swapped", {
            let mut a = s.accounts();
            std::mem::swap(&mut a.yes_mint, &mut a.no_mint);
            a
        }),
        ("vault = pool_yes", {
            let mut a = s.accounts();
            a.vault = s.mk.pool_yes;
            a
        }),
    ];
    for (name, a) in cases {
        let before = s.snap();
        let v2 = s.env.balance(&mk2.vault);
        let m2_raw = s.env.raw_data(&mk2.market);
        assert_fails(&s.env.merge_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        assert_eq!(
            s.env.balance(&s.mk.vault),
            5 * USDC,
            "{name}: market 0 vault"
        );
        assert_eq!(
            s.env.balance(&mk2.vault),
            v2,
            "{name}: market 1 vault untouched"
        );
        assert_eq!(s.env.balance(&my_y2), 5 * USDC, "{name}: market-1 YES kept");
        assert_eq!(s.env.balance(&my_n2), 5 * USDC, "{name}: market-1 NO kept");
        assert_eq!(s.env.supply(&mk2.yes_mint), 55 * USDC);
        assert_eq!(s.env.supply(&mk2.no_mint), 55 * USDC);
        assert_eq!(s.env.raw_data(&mk2.market), m2_raw);
        s.env.check_invariants();
    }
    s.control();
    // The attacker's market-1 sets are still redeemable through market 1 itself.
    assert_ok(
        &s.env.try_merge_set(&s.t, &mk2, my_y2, my_n2, 5 * USDC),
        "honest merge in market 1",
    );
    s.env.check_invariants();
}

#[test]
fn merge_set_rejects_lp_mint_as_outcome_mint() {
    // The LP mint has the market PDA as authority, like YES/NO. An implementation that checks only
    // `user_yes.mint == yes_mint` (not that `yes_mint` is the `["yes", market]` PDA) would burn LP
    // (+ NO) and pay USDC out of the vault, leaving YES supply > vault.
    // A user cannot hold LP tokens in v0.3 (no add_liquidity yet), so the LP balance is written
    // directly into the token account, as it would be after a future add_liquidity.
    let mut s = setup(5 * USDC, 5 * USDC);
    let kp = s.kp();
    let lp_acc = s
        .env
        .create_token_account(s.mk.lp_mint, s.t.key(), 5 * USDC);
    assert_eq!(s.env.balance(&lp_acc), 5 * USDC);
    let cases: Vec<(&str, MergeSetAccounts)> = vec![
        ("yes_mint = lp_mint, user_yes = LP account", {
            let mut a = s.accounts();
            a.yes_mint = s.mk.lp_mint;
            a.user_yes = lp_acc;
            a
        }),
        ("no_mint = lp_mint, user_no = LP account", {
            let mut a = s.accounts();
            a.no_mint = s.mk.lp_mint;
            a.user_no = lp_acc;
            a
        }),
        ("both mints = lp_mint, both accounts = LP account", {
            let mut a = s.accounts();
            a.yes_mint = s.mk.lp_mint;
            a.no_mint = s.mk.lp_mint;
            a.user_yes = lp_acc;
            a.user_no = lp_acc;
            a
        }),
    ];
    for (name, a) in cases {
        let before = s.snap();
        let lp_supply = s.env.supply(&s.mk.lp_mint);
        assert_fails(&s.env.merge_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        assert_eq!(s.env.balance(&lp_acc), 5 * USDC, "{name}: LP not burned");
        assert_eq!(s.env.supply(&s.mk.lp_mint), lp_supply);
        assert_eq!(
            s.env.balance(&s.mk.vault),
            5 * USDC,
            "{name}: vault unchanged"
        );
        s.env.check_invariants();
    }
    s.control();
}

#[test]
fn merge_set_rejects_fake_vault() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let kp = s.kp();
    // A funded USDC account owned by the market PDA, not at the vault PDA.
    let fake_vault = s
        .env
        .create_token_account(s.env.usdc_mint, s.mk.market, 100 * USDC);
    let mut a = s.accounts();
    a.vault = fake_vault;
    let before = s.snap();
    assert_fails(
        &s.env.merge_set_with(&a, USDC, &[&kp]),
        &ctx("fake vault owned by market PDA"),
    );
    assert_eq!(s.snap(), before);
    assert_eq!(s.env.balance(&fake_vault), 100 * USDC);
    s.control();
}

#[test]
fn merge_set_rejects_forged_market_copy() {
    let mut s = setup(5 * USDC, 5 * USDC);
    s.env.set_market_status(&s.mk, MarketStatus::Finalized);
    let forged = s
        .env
        .forge_market_copy(&s.mk, |m| m.status = MarketStatus::Trading);
    let mut a = s.accounts();
    a.market = forged;
    let kp = s.kp();
    let before = s.snap();
    assert_fails(
        &s.env.merge_set_with(&a, USDC, &[&kp]),
        &ctx("forged Trading market copy"),
    );
    assert_eq!(s.snap(), before);
    s.env.set_market_status(&s.mk, MarketStatus::Trading);
    s.control();
}

#[test]
fn merge_set_rejects_wrong_token_program() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let kp = s.kp();
    for tp in [TOKEN_2022_PROGRAM_ID, SYSTEM_PROGRAM_ID] {
        let mut a = s.accounts();
        a.token_program = tp;
        assert_fails(
            &s.env.merge_set_with(&a, USDC, &[&kp]),
            &ctx(&format!("token program {tp}")),
        );
    }
    s.control();
}

#[test]
fn merge_set_rejects_token_2022_accounts() {
    let mut s = setup(5 * USDC, 5 * USDC);
    let kp = s.kp();
    let t22_usdc =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.env.usdc_mint, s.t.key(), 0);
    let t22_yes =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.mk.yes_mint, s.t.key(), 5 * USDC);
    let mut a = s.accounts();
    a.user_usdc = t22_usdc;
    assert_fails(
        &s.env.merge_set_with(&a, USDC, &[&kp]),
        &ctx("Token-2022 user_usdc"),
    );
    let mut a = s.accounts();
    a.user_yes = t22_yes;
    assert_fails(
        &s.env.merge_set_with(&a, USDC, &[&kp]),
        &ctx("Token-2022 user_yes"),
    );
    s.env.check_invariants();
    s.control();
}
