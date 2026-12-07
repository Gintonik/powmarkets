//! SPEC §2 / §7.1 `mint_set`.

use crate::common::*;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("mint_set: {s}")
}

/// Every balance and account the instruction may touch.
#[derive(Debug, PartialEq, Eq)]
pub struct Snap {
    pub user_usdc: u64,
    pub user_yes: u64,
    pub user_no: u64,
    pub vault: u64,
    pub yes_supply: u64,
    pub no_supply: u64,
    pub market_raw: Vec<u8>,
    pub config_raw: Vec<u8>,
}

pub fn snap(env: &Env, mk: &MarketKeys, usdc: &Address, yes: &Address, no: &Address) -> Snap {
    Snap {
        user_usdc: env.balance(usdc),
        user_yes: env.balance(yes),
        user_no: env.balance(no),
        vault: env.balance(&mk.vault),
        yes_supply: env.supply(&mk.yes_mint),
        no_supply: env.supply(&mk.no_mint),
        market_raw: env.raw_data(&mk.market),
        config_raw: env.raw_data(&config_pda().0),
    }
}

struct Setup {
    env: Env,
    mk: MarketKeys,
    t: Trader,
    yes: Address,
    no: Address,
}

fn setup(usdc: u64) -> Setup {
    let (mut env, mk) = Env::with_market();
    let (t, yes, no) = env.trader_in(&mk, usdc);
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

    fn mint(&mut self, amount: u64) -> litesvm::types::TransactionResult {
        self.env
            .try_mint_set(&self.t, &self.mk, self.yes, self.no, amount)
    }

    fn accounts(&self) -> MintSetAccounts {
        MintSetAccounts::new(self.t.key(), &self.mk, self.t.usdc, self.yes, self.no)
    }

    /// Proves the environment still accepts a valid mint (control after a rejected one).
    fn control(&mut self) {
        let before = self.snap();
        let r = self.mint(1);
        assert_ok(&r, "control: valid mint_set(1)");
        let after = self.snap();
        assert_eq!(after.user_usdc, before.user_usdc - 1);
        assert_eq!(after.user_yes, before.user_yes + 1);
        assert_eq!(after.user_no, before.user_no + 1);
        self.env.check_invariants();
    }
}

#[test]
fn mint_set_happy_path() {
    let mut s = setup(10 * USDC);
    let before = s.snap();
    let r = s.mint(3 * USDC);
    assert_ok(&r, &ctx("happy path"));
    let after = s.snap();
    assert_eq!(
        after.user_usdc,
        before.user_usdc - 3 * USDC,
        "USDC user -> vault"
    );
    assert_eq!(after.vault, before.vault + 3 * USDC);
    assert_eq!(after.user_yes, 3 * USDC, "YES minted to user_yes");
    assert_eq!(after.user_no, 3 * USDC, "NO minted to user_no");
    assert_eq!(after.yes_supply, 3 * USDC);
    assert_eq!(after.no_supply, 3 * USDC);
    assert_eq!(
        after.market_raw, before.market_raw,
        "Market account unchanged"
    );
    assert_eq!(after.config_raw, before.config_raw, "Config unchanged");
    // Pools untouched.
    assert_eq!(s.env.balance(&s.mk.pool_yes), 0);
    assert_eq!(s.env.balance(&s.mk.pool_no), 0);
    s.env.check_invariants();

    // A second mint accumulates.
    assert_ok(&s.mint(2 * USDC), &ctx("second mint"));
    let after2 = s.snap();
    assert_eq!(after2.user_usdc, 5 * USDC);
    assert_eq!(
        (after2.user_yes, after2.user_no, after2.vault),
        (5 * USDC, 5 * USDC, 5 * USDC)
    );
    s.env.check_invariants();
}

#[test]
fn mint_set_amount_one() {
    let mut s = setup(1);
    assert_ok(&s.mint(1), &ctx("amount 1"));
    let a = s.snap();
    assert_eq!((a.user_usdc, a.user_yes, a.user_no, a.vault), (0, 1, 1, 1));
    s.env.check_invariants();
}

#[test]
fn mint_set_whole_balance() {
    let mut s = setup(7 * USDC + 3);
    assert_ok(&s.mint(7 * USDC + 3), &ctx("whole balance"));
    let a = s.snap();
    assert_eq!(a.user_usdc, 0);
    assert_eq!(a.vault, 7 * USDC + 3);
    s.env.check_invariants();
}

#[test]
fn mint_set_zero_fails_zero_amount() {
    let mut s = setup(10 * USDC);
    let before = s.snap();
    assert_err(&s.mint(0), "ZeroAmount", &ctx("amount 0"));
    assert_eq!(s.snap(), before);
    s.control();
}

#[test]
fn mint_set_insufficient_usdc_fails() {
    let mut s = setup(5 * USDC);
    let before = s.snap();
    assert_fails(&s.mint(5 * USDC + 1), &ctx("balance + 1"));
    assert_fails(&s.mint(u64::MAX), &ctx("u64::MAX with small balance"));
    assert_eq!(s.snap(), before, "nothing moved");
    s.env.check_invariants();
    s.control();
}

#[test]
fn mint_set_with_empty_usdc_account_fails() {
    let mut s = setup(0);
    assert_fails(&s.mint(1), &ctx("empty USDC account"));
    s.env.check_invariants();
    // Control: fund and retry.
    let mut acc = s.env.account(&s.t.usdc);
    acc.data[64..72].copy_from_slice(&10u64.to_le_bytes());
    s.env.svm.set_account(s.t.usdc, acc).unwrap();
    s.control();
}

#[test]
fn mint_set_u64_max_succeeds_when_funded_and_overflow_fails_cleanly() {
    let mut s = setup(u64::MAX);
    assert_ok(&s.mint(u64::MAX), &ctx("u64::MAX, funded"));
    let a = s.snap();
    assert_eq!(
        (a.vault, a.yes_supply, a.no_supply, a.user_usdc),
        (u64::MAX, u64::MAX, u64::MAX, 0)
    );
    s.env.check_invariants();

    // A second wallet with a (hand-crafted) USDC balance: one more set would overflow the supply.
    let (t2, yes2, no2) = s.env.trader_in(&s.mk, 10);
    let r = s.env.try_mint_set(&t2, &s.mk, yes2, no2, 1);
    assert_fails(&r, &ctx("supply overflow"));
    assert_eq!(s.env.balance(&t2.usdc), 10);
    assert_eq!(s.env.balance(&s.mk.vault), u64::MAX);
    s.env.check_invariants();
}

#[test]
fn mint_set_while_paused_fails_paused() {
    let mut s = setup(10 * USDC);
    s.env.set_paused(true);
    let before = s.snap();
    assert_err(&s.mint(USDC), "Paused", &ctx("paused"));
    assert_eq!(s.snap().user_usdc, before.user_usdc);
    s.env.check_invariants();
    s.env.set_paused(false);
    s.control();
}

#[test]
fn mint_set_allowed_in_trading() {
    let mut s = setup(10 * USDC);
    s.env.set_market_status(&s.mk, MarketStatus::Trading);
    assert_ok(&s.mint(USDC), &ctx("status Trading"));
    assert_eq!(s.env.market(&s.mk).status, MarketStatus::Trading);
    s.env.check_invariants();
}

#[test]
fn mint_set_blocked_after_proposal_and_finalisation() {
    for status in [
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
    ] {
        let mut s = setup(10 * USDC);
        s.env.set_market_status(&s.mk, status);
        let before = s.snap();
        assert_err(
            &s.mint(USDC),
            "InvalidState",
            &ctx(&format!("status {status:?}")),
        );
        assert_eq!(s.snap(), before);
        s.env.check_invariants();
        s.env.set_market_status(&s.mk, MarketStatus::Created);
        s.control();
    }
}

#[test]
fn mint_set_ignores_the_clock() {
    let mut s = setup(10 * USDC);
    let end = s.env.market(&s.mk).window_end;
    s.env.set_clock(end + 30 * DAY);
    assert_ok(&s.mint(USDC), &ctx("after window_end, status Created"));
    s.env.set_market_status(&s.mk, MarketStatus::Trading);
    assert_ok(&s.mint(USDC), &ctx("after window_end, status Trading"));
    s.env.check_invariants();
}

#[test]
fn mint_set_user_must_sign() {
    let mut s = setup(10 * USDC);
    let payer = s.env.funded_keypair();
    let mut a = s.accounts();
    a.user_signs = false;
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&payer]),
        &ctx("user not a signer"),
    );
    assert_eq!(s.env.balance(&s.t.usdc), 10 * USDC);
    s.control();
}

#[test]
fn mint_set_cannot_spend_someone_elses_usdc() {
    let mut s = setup(10 * USDC);
    let attacker = s.env.funded_keypair();
    let (ay, an) = s.env.outcome_accounts(attacker.pubkey(), &s.mk);
    // Attacker signs, victim's USDC account, attacker's YES/NO accounts.
    let a = MintSetAccounts::new(attacker.pubkey(), &s.mk, s.t.usdc, ay, an);
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&attacker]),
        &ctx("victim's user_usdc"),
    );
    assert_eq!(s.env.balance(&s.t.usdc), 10 * USDC);
    assert_eq!(s.env.balance(&ay), 0);
    s.env.check_invariants();
    s.control();
}

#[test]
fn mint_set_outcome_account_owner_is_not_checked() {
    let mut s = setup(10 * USDC);
    let bob = Keypair::new().pubkey();
    let (bob_yes, bob_no) = s.env.outcome_accounts(bob, &s.mk);
    let a = MintSetAccounts::new(s.t.key(), &s.mk, s.t.usdc, bob_yes, bob_no);
    let kp = s.t.kp.insecure_clone();
    assert_ok(
        &s.env.mint_set_with(&a, 2 * USDC, &[&kp]),
        &ctx("mint to Bob's YES/NO accounts"),
    );
    assert_eq!(s.env.balance(&bob_yes), 2 * USDC);
    assert_eq!(s.env.balance(&bob_no), 2 * USDC);
    assert_eq!(s.env.balance(&s.t.usdc), 8 * USDC);
    s.env.check_invariants();
}

#[test]
fn mint_set_rejects_wrong_mints() {
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    let other_usdc_mint = s.env.create_mint(TOKEN_PROGRAM_ID, 6);
    let wrong_usdc = s
        .env
        .create_token_account(other_usdc_mint, s.t.key(), 10 * USDC);
    let mk2 = s.env.create_market_default();
    let (yes2, no2) = s.env.outcome_accounts(s.t.key(), &mk2);

    let cases: Vec<(&str, MintSetAccounts)> = vec![
        ("user_usdc of another mint", {
            let mut a = s.accounts();
            a.user_usdc = wrong_usdc;
            a
        }),
        ("user_yes holds NO", {
            let mut a = s.accounts();
            a.user_yes = s.no;
            a.user_no = s.yes;
            a
        }),
        ("user_yes is a NO account", {
            let mut a = s.accounts();
            a.user_yes = s.no;
            a
        }),
        ("user_no is a YES account", {
            let mut a = s.accounts();
            a.user_no = s.yes;
            a
        }),
        ("user_yes of another market", {
            let mut a = s.accounts();
            a.user_yes = yes2;
            a
        }),
        ("user_no of another market", {
            let mut a = s.accounts();
            a.user_no = no2;
            a
        }),
        ("user_usdc is a YES account", {
            let mut a = s.accounts();
            a.user_usdc = s.yes;
            a
        }),
    ];
    for (name, a) in cases {
        let before = s.snap();
        assert_fails(&s.env.mint_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        s.env.check_invariants();
    }
    s.control();
}

#[test]
fn mint_set_rejects_pdas_of_another_market() {
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    let mk2 = s.env.create_market_default();
    // Fund market 2 so that mixing could move real money.
    let (t2, y2, n2) = s.env.trader_in(&mk2, 5 * USDC);
    assert_ok(
        &s.env.try_mint_set(&t2, &mk2, y2, n2, 5 * USDC),
        "fund market 2",
    );
    let (my_yes2, my_no2) = s.env.outcome_accounts(s.t.key(), &mk2);

    let cases: Vec<(&str, MintSetAccounts)> = vec![
        ("vault of market 2", {
            let mut a = s.accounts();
            a.vault = mk2.vault;
            a
        }),
        ("yes/no mints of market 2 (with market 1)", {
            let mut a = s.accounts();
            a.yes_mint = mk2.yes_mint;
            a.no_mint = mk2.no_mint;
            a.user_yes = my_yes2;
            a.user_no = my_no2;
            a
        }),
        ("market 2 with market 1 mints and vault", {
            let mut a = s.accounts();
            a.market = mk2.market;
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
        ("config = market", {
            let mut a = s.accounts();
            a.config = s.mk.market;
            a
        }),
    ];
    for (name, a) in cases {
        let before = s.snap();
        let vault2 = s.env.balance(&mk2.vault);
        assert_fails(&s.env.mint_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        assert_eq!(s.env.balance(&mk2.vault), vault2);
        s.env.check_invariants();
    }
    s.control();
}

#[test]
fn mint_set_rejects_fake_vault() {
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    // A USDC token account owned by the market PDA, but not at the vault PDA.
    let fake_vault = s.env.create_token_account(s.env.usdc_mint, s.mk.market, 0);
    let mut a = s.accounts();
    a.vault = fake_vault;
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("fake vault owned by market"),
    );
    // A USDC account owned by the attacker.
    let attacker_vault = s.env.create_token_account(s.env.usdc_mint, s.t.key(), 0);
    a.vault = attacker_vault;
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("vault owned by user"),
    );
    assert_eq!(s.env.balance(&s.t.usdc), 10 * USDC);
    assert_eq!(s.env.balance(&fake_vault), 0);
    s.control();
}

#[test]
fn mint_set_rejects_forged_config_while_paused() {
    let mut s = setup(10 * USDC);
    s.env.set_paused(true);
    let forged = s.env.forge_config_copy(|c| c.paused = false);
    let mut a = s.accounts();
    a.config = forged;
    let kp = s.t.kp.insecure_clone();
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("forged unpaused config copy"),
    );
    assert_eq!(s.env.balance(&s.t.usdc), 10 * USDC);
    s.env.set_paused(false);
    s.control();
}

#[test]
fn mint_set_rejects_forged_market_copy() {
    let mut s = setup(10 * USDC);
    s.env.set_market_status(&s.mk, MarketStatus::Finalized);
    let forged = s
        .env
        .forge_market_copy(&s.mk, |m| m.status = MarketStatus::Created);
    let mut a = s.accounts();
    a.market = forged;
    let kp = s.t.kp.insecure_clone();
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("forged Created market copy"),
    );
    assert_eq!(s.env.balance(&s.t.usdc), 10 * USDC);
    s.env.set_market_status(&s.mk, MarketStatus::Created);
    s.control();
}

#[test]
fn mint_set_rejects_wrong_token_program() {
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    for tp in [TOKEN_2022_PROGRAM_ID, SYSTEM_PROGRAM_ID] {
        let mut a = s.accounts();
        a.token_program = tp;
        assert_fails(
            &s.env.mint_set_with(&a, USDC, &[&kp]),
            &ctx(&format!("token program {tp}")),
        );
    }
    s.control();
}

#[test]
fn mint_set_rejects_token_2022_user_accounts() {
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    // Token-2022-owned accounts with the right mint fields.
    let t22_usdc = s.env.create_token_account_with(
        TOKEN_2022_PROGRAM_ID,
        s.env.usdc_mint,
        s.t.key(),
        10 * USDC,
    );
    let t22_yes =
        s.env
            .create_token_account_with(TOKEN_2022_PROGRAM_ID, s.mk.yes_mint, s.t.key(), 0);
    let mut a = s.accounts();
    a.user_usdc = t22_usdc;
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("Token-2022 user_usdc"),
    );
    let mut a = s.accounts();
    a.user_yes = t22_yes;
    assert_fails(
        &s.env.mint_set_with(&a, USDC, &[&kp]),
        &ctx("Token-2022 user_yes"),
    );
    s.env.check_invariants();
    s.control();
}

#[test]
fn mint_set_only_touches_its_own_market() {
    let mut s = setup(10 * USDC);
    let mk2 = s.env.create_market_default();
    let m2_before = s.env.raw_data(&mk2.market);
    assert_ok(&s.mint(4 * USDC), &ctx("mint in market 0"));
    assert_eq!(s.env.balance(&mk2.vault), 0);
    assert_eq!(s.env.supply(&mk2.yes_mint), 0);
    assert_eq!(s.env.supply(&mk2.no_mint), 0);
    assert_eq!(s.env.raw_data(&mk2.market), m2_before);
    s.env.check_invariants();
}

#[test]
fn mint_set_rejects_lp_mint_as_outcome_mint() {
    // The LP mint has the market PDA as mint authority, like YES/NO. An implementation that checks
    // only `user_yes.mint == yes_mint` (not that `yes_mint` is the `["yes", market]` PDA) would mint
    // free LP shares for USDC and break YES supply == NO supply == vault.
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    let lp_acc = s.env.create_token_account(s.mk.lp_mint, s.t.key(), 0);
    let cases: Vec<(&str, MintSetAccounts)> = vec![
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
        assert_fails(&s.env.mint_set_with(&a, USDC, &[&kp]), &ctx(name));
        assert_eq!(s.snap(), before, "{name}: nothing moved");
        assert_eq!(s.env.balance(&lp_acc), 0, "{name}: no LP minted");
        assert_eq!(s.env.supply(&s.mk.lp_mint), 0, "{name}: LP supply 0");
        assert_eq!(s.env.balance(&s.mk.vault), 0, "{name}: vault unchanged");
        s.env.check_invariants();
    }
    s.control();
}

#[test]
fn mint_set_into_pool_accounts_succeeds_and_leaves_market_unchanged() {
    // §7.1: the owner of user_yes / user_no is not checked, so the market's own pool accounts are
    // valid destinations. The Market account (y = n = 0) must not change: §3 forbids reading
    // token balances for accounting. Fails against an implementation that requires
    // `user_yes.owner == user`, or that rejects/updates reserves for pool destinations.
    let mut s = setup(10 * USDC);
    let kp = s.t.kp.insecure_clone();
    let a = MintSetAccounts::new(s.t.key(), &s.mk, s.t.usdc, s.mk.pool_yes, s.mk.pool_no);
    let market_before = s.env.raw_data(&s.mk.market);
    let config_before = s.env.raw_data(&config_pda().0);
    assert_ok(
        &s.env.mint_set_with(&a, 3 * USDC, &[&kp]),
        &ctx("user_yes = pool_yes, user_no = pool_no"),
    );
    assert_eq!(s.env.balance(&s.mk.pool_yes), 3 * USDC);
    assert_eq!(s.env.balance(&s.mk.pool_no), 3 * USDC);
    assert_eq!(s.env.balance(&s.mk.vault), 3 * USDC);
    assert_eq!(s.env.balance(&s.t.usdc), 7 * USDC);
    assert_eq!(s.env.supply(&s.mk.yes_mint), 3 * USDC);
    assert_eq!(s.env.supply(&s.mk.no_mint), 3 * USDC);
    assert_eq!(
        s.env.raw_data(&s.mk.market),
        market_before,
        "Market bytes unchanged"
    );
    assert_eq!(s.env.raw_data(&config_pda().0), config_before);
    let m = s.env.market(&s.mk);
    assert_eq!((m.y, m.n, m.total_shares), (0, 0, 0));
    assert_eq!(m.status, MarketStatus::Created);
    assert_eq!(s.env.token_info(&s.mk.pool_yes).owner, s.mk.market);
    assert_eq!(s.env.token_info(&s.mk.pool_no).owner, s.mk.market);
    s.env.check_invariants();
    s.control();
}
