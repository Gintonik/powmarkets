//! SPEC v0.13 §7.8 `set_dispute_bond(amount: u64)` and the `DisputeBondSet` event (owner decision
//! 2026-12-07): admin-only (`has_one admin`, else `Unauthorized`), `amount > 0` (else
//! `InvalidDisputeBond`), works while paused, idempotent, changes only `Config.dispute_bond`.
//! Only markets created afterwards copy the new value; `dispute`, `admin_resolve` and
//! `void_stale_dispute` always use the market's own `Market.dispute_bond`.
//!
//! Written from the spec only. Instruction data and the event bytes are built by hand (see the
//! v0.13 section of `common.rs`).

use crate::common::*;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_signer::Signer;

const NEW: u64 = DISPUTE_BOND; // 50 USDC (new devnet value)
const OLD: u64 = OLD_DISPUTE_BOND; // 5 USDC (old devnet value)

fn ctx(s: &str) -> String {
    format!("set_dispute_bond: {s}")
}

/// Asserts a failed call left everything as it was and logged no event.
#[track_caller]
fn assert_nothing_changed(
    env: &Env,
    r: &litesvm::types::TransactionResult,
    config_before: &[u8],
    world_before: &[(solana_address::Address, Option<Account>)],
    name: &str,
) {
    assert_eq!(
        env.raw_data(&config_pda().0),
        config_before,
        "{name}: Config unchanged"
    );
    assert_eq!(
        &env.world_snapshot()[..],
        world_before,
        "{name}: no market account changed"
    );
    assert!(
        program_data_lines(r).is_empty(),
        "{name}: a failed call logs no `Program data:` line, got {:?}",
        program_data_lines(r)
    );
    env.check_invariants();
}

/// `set_dispute_bond(amount)` signed and paid by `signer`, with an explicit `config` account.
fn send_as(
    env: &mut Env,
    signer: &Keypair,
    config: solana_address::Address,
    amount: u64,
) -> litesvm::types::TransactionResult {
    let ix = set_dispute_bond_ix(signer.pubkey(), true, config, amount);
    env.send(&[ix], &[signer])
}

/// A deployment whose markets were all created under the OLD (5 USDC) bond, in every reachable
/// status: 0 Created, 1 Trading, 2 Proposed (YES at NOW), 3 Disputed (at NOW, 5 USDC escrowed),
/// 4 Finalized (YES finalised). The Config bond is OLD at the end; the clock is at NOW.
struct Busy {
    env: Env,
    created: MarketKeys,
    trading: MarketKeys,
    proposed: MarketKeys,
    disputed: MarketKeys,
    finalized: MarketKeys,
    disputer: Wallet,
}

fn busy_env() -> Busy {
    let mut env = Env::ready();
    env.set_dispute_bond(OLD);
    let start = NOW - DISPUTE_WINDOW - 100;
    env.warp_to(start);
    let created = env.create_market_default();
    let trading = env.create_market_default();
    env.seed_market(&trading, 100 * USDC);
    let proposed = env.create_market_default();
    env.seed_market(&proposed, 100 * USDC);
    let disputed = env.create_market_default();
    env.seed_market(&disputed, 100 * USDC);
    let finalized = env.create_market_default();
    env.seed_market(&finalized, 100 * USDC);
    let t = env.new_wallet(&trading, 50 * USDC);
    env.do_buy(&t, &trading, Side::Yes, 10 * USDC, 0);
    env.propose_yes_now(&finalized);
    env.warp_to(start + DISPUTE_WINDOW);
    env.finalize_ok(&finalized);
    env.warp_to(NOW);
    env.propose_yes_now(&proposed);
    env.propose_yes_now(&disputed);
    let disputer = env.new_wallet(&disputed, 20 * USDC);
    env.dispute_ok(&disputer, &disputed);
    assert_eq!(env.balance(&disputed.bond_escrow), OLD);
    for mk in [created, trading, proposed, disputed, finalized] {
        assert_eq!(
            env.market(&mk).dispute_bond,
            OLD,
            "market {} has the old bond",
            mk.id
        );
    }
    assert_eq!(env.config().dispute_bond, OLD);
    env.check_invariants();
    Busy {
        env,
        created,
        trading,
        proposed,
        disputed,
        finalized,
        disputer,
    }
}

// =============================================================================== layout

#[test]
fn set_dispute_bond_ix_layout_and_discriminators() {
    let h = sha256(b"global:set_dispute_bond");
    assert_eq!(ix_discriminator("set_dispute_bond"), h[..8]);
    let e = sha256(b"event:DisputeBondSet");
    assert_eq!(event_discriminator("DisputeBondSet"), e[..8]);
    let admin = Keypair::new().pubkey();
    let ix = set_dispute_bond_ix(admin, true, config_pda().0, 0x0102_0304_0506_0708);
    assert_eq!(ix.program_id, PROGRAM_ID);
    assert_eq!(ix.data.len(), 16, "discriminator + u64");
    assert_eq!(&ix.data[..8], &h[..8]);
    assert_eq!(&ix.data[8..], &0x0102_0304_0506_0708u64.to_le_bytes());
    assert_eq!(ix.accounts.len(), 2);
    assert_eq!(ix.accounts[0].pubkey, admin);
    assert!(ix.accounts[0].is_signer && !ix.accounts[0].is_writable);
    assert_eq!(ix.accounts[1].pubkey, config_pda().0);
    assert!(!ix.accounts[1].is_signer && ix.accounts[1].is_writable);
    // Config byte range of dispute_bond: right after dispute_window.
    assert_eq!(
        CONFIG_DISPUTE_BOND_RANGE.start,
        CONFIG_DISPUTE_WINDOW_RANGE.end
    );
    assert_eq!(CONFIG_DISPUTE_BOND_RANGE.len(), 8);
}

// =============================================================================== happy path

#[test]
fn set_dispute_bond_happy_path_changes_only_the_bond_and_emits_the_event() {
    let mut b = busy_env();
    let env = &mut b.env;
    let key = config_pda().0;
    let acc_before = env.account(&key);
    let world_before = env.world_snapshot();
    let admin = env.admin.pubkey();
    let admin_lamports = env.lamports(&admin);

    let r = env.try_set_dispute_bond(NEW);
    assert_ok(&r, &ctx("5 -> 50 USDC by the admin"));
    let fee = r.as_ref().unwrap().fee;

    let acc_after = env.account(&key);
    let mut expected = acc_before.data.clone();
    expected[CONFIG_DISPUTE_BOND_RANGE].copy_from_slice(&NEW.to_le_bytes());
    assert_eq!(acc_after.data, expected, "only Config.dispute_bond changes");
    assert_eq!(acc_after.owner, PROGRAM_ID);
    assert_eq!(acc_after.lamports, acc_before.lamports, "Config lamports");
    assert_eq!(env.config().dispute_bond, NEW);
    assert_eq!(
        env.config().dispute_window,
        DISPUTE_WINDOW,
        "window untouched"
    );
    assert_eq!(
        env.world_snapshot(),
        world_before,
        "no market account, fee vault or mint changes"
    );
    assert_eq!(
        env.lamports(&admin),
        admin_lamports - fee,
        "admin pays only the fee"
    );

    // Event: exactly one line, from this program, exact bytes.
    let all = program_data_lines(&r);
    assert_eq!(all.len(), 1, "exactly one Program data line: {all:?}");
    assert_eq!(program_data_lines_of_pow(&r), all, "logged by this program");
    let data = base64_decode(&all[0]).expect("valid base64");
    assert_eq!(data.len(), DISPUTE_BOND_SET_EVENT_LEN, "56 bytes");
    assert_eq!(&data[..8], &event_discriminator("DisputeBondSet"));
    assert_eq!(&data[8..16], &OLD.to_le_bytes(), "old_amount");
    assert_eq!(&data[16..24], &NEW.to_le_bytes(), "new_amount");
    assert_eq!(&data[24..56], admin.as_ref(), "admin");
    for mk in [b.created, b.trading, b.proposed, b.disputed, b.finalized] {
        assert_eq!(
            env.market(&mk).dispute_bond,
            OLD,
            "market {} keeps 5 USDC",
            mk.id
        );
    }
    env.check_invariants();
}

#[test]
fn set_dispute_bond_boundaries_1_and_u64_max_are_accepted() {
    let mut env = Env::ready();
    let admin = env.admin.pubkey();
    let mut old = NEW;
    for amount in [1u64, u64::MAX, 2, NEW, OLD, NEW] {
        let r = env.try_set_dispute_bond(amount);
        assert_ok(&r, &ctx(&format!("{old} -> {amount}")));
        let lines = program_data_lines(&r);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(
            base64_decode(&lines[0]),
            Some(dispute_bond_set_event(old, amount, &admin))
        );
        assert_eq!(env.config().dispute_bond, amount);
        env.check_invariants();
        old = amount;
    }
    // A market created under bond 1 copies 1; a wallet with exactly 1 base unit can dispute it.
    env.set_dispute_bond(1);
    let mk = env.create_market_default();
    env.seed_market(&mk, 10 * USDC);
    assert_eq!(env.market(&mk).dispute_bond, 1);
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 1);
    env.dispute_ok(&d, &mk);
    assert_eq!(env.balance(&mk.bond_escrow), 1);
    assert_eq!(env.balance(&d.usdc), 0);
}

// =============================================================================== value check

#[test]
fn set_dispute_bond_zero_fails_invalid_dispute_bond() {
    let mut b = busy_env();
    let env = &mut b.env;
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();
    let r = env.try_set_dispute_bond(0);
    let name = ctx("0 by the admin");
    assert_err(&r, "InvalidDisputeBond", &name);
    assert_nothing_changed(env, &r, &config_before, &world_before, &name);
    assert_eq!(env.config().dispute_bond, OLD);
    // Control.
    env.set_dispute_bond(NEW);
}

// =============================================================================== signer / config

#[test]
fn set_dispute_bond_by_non_admin_fails_unauthorized() {
    let mut b = busy_env();
    let env = &mut b.env;
    let attacker = env.funded_keypair();
    for amount in [NEW, 1, u64::MAX, OLD] {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = send_as(env, &attacker, config_pda().0, amount);
        let name = ctx(&format!("non-admin, amount = {amount}"));
        assert_err(&r, "Unauthorized", &name);
        assert_nothing_changed(env, &r, &config_before, &world_before, &name);
    }
    // Two rules broken at once (non-admin and zero): either error.
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();
    let r = send_as(env, &attacker, config_pda().0, 0);
    let name = ctx("non-admin and zero");
    assert_err_any(&r, &["Unauthorized", "InvalidDisputeBond"], &name);
    assert_nothing_changed(env, &r, &config_before, &world_before, &name);
    // The disputer of an existing market and an oracle signer are not the admin either.
    let d = b.disputer.kp.insecure_clone();
    let r = send_as(env, &d, config_pda().0, 1);
    assert_err(&r, "Unauthorized", &ctx("the disputer"));
    let oracle = oracle_keypair(0);
    env.svm.airdrop(&oracle.pubkey(), 1_000_000_000).unwrap();
    let r = send_as(env, &oracle, config_pda().0, 1);
    assert_err(&r, "Unauthorized", &ctx("oracle signer"));
    assert_eq!(env.config().dispute_bond, OLD);
    // Control.
    env.set_dispute_bond(NEW);
}

#[test]
fn set_dispute_bond_admin_must_sign() {
    let mut b = busy_env();
    let env = &mut b.env;
    let payer = env.funded_keypair();
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();
    let ix = set_dispute_bond_ix(env.admin.pubkey(), false, config_pda().0, NEW);
    let r = env.send(&[ix], &[&payer]);
    let name = ctx("admin key passed but not signing");
    assert_fails(&r, &name);
    assert_nothing_changed(env, &r, &config_before, &world_before, &name);
    env.set_dispute_bond(NEW);
}

#[test]
fn set_dispute_bond_rejects_forged_or_foreign_config() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let attacker_key = attacker.pubkey();
    let admin = env.admin.insecure_clone();
    let config_before = env.raw_data(&config_pda().0);
    let world_before = env.world_snapshot();

    // A program-owned copy naming the attacker as admin.
    let forged = env.forge_config_copy(|c| c.admin = attacker_key.to_bytes());
    let forged_before = env.raw_data(&forged);
    let r = send_as(&mut env, &attacker, forged, 1);
    let name = ctx("forged copy naming the attacker");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    assert_eq!(env.raw_data(&forged), forged_before);

    // An exact copy at another address, signed by the real admin.
    let copy = env.forge_config_copy(|_| {});
    let copy_before = env.raw_data(&copy);
    let r = send_as(&mut env, &admin, copy, 1);
    let name = ctx("exact copy at another address");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);
    assert_eq!(env.raw_data(&copy), copy_before);

    // A copy owned by another program.
    let real = env.account(&config_pda().0);
    let addr = Keypair::new().pubkey();
    env.svm
        .set_account(
            addr,
            Account {
                owner: TOKEN_PROGRAM_ID,
                ..real.clone()
            },
        )
        .unwrap();
    let r = send_as(&mut env, &admin, addr, 1);
    let name = ctx("copy owned by the token program");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);

    // The fee vault (a token account) as config.
    let r = send_as(&mut env, &admin, fee_vault_pda().0, 1);
    let name = ctx("fee vault as config");
    assert_fails(&r, &name);
    assert_nothing_changed(&env, &r, &config_before, &world_before, &name);

    env.set_dispute_bond(NEW + 1);
}

#[test]
fn set_dispute_bond_before_init_config_fails() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let r = send_as(&mut env, &admin, config_pda().0, NEW);
    assert_fails(&r, &ctx("no Config yet"));
    assert!(program_data_lines(&r).is_empty());
    env.init_config_default();
    env.set_dispute_bond(OLD);
}

#[test]
fn set_dispute_bond_rejects_truncated_instruction_data() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    for len in [0usize, 4, 7] {
        let mut ix = set_dispute_bond_ix(admin.pubkey(), true, config_pda().0, OLD);
        ix.data.truncate(8 + len);
        let before = env.raw_data(&config_pda().0);
        let r = env.send(&[ix], &[&admin]);
        let name = ctx(&format!("{len} argument bytes instead of 8"));
        assert_fails(&r, &name);
        assert_eq!(env.raw_data(&config_pda().0), before, "{name}");
        assert!(program_data_lines(&r).is_empty(), "{name}: no event");
    }
    env.set_dispute_bond(OLD);
}

// =============================================================================== pause

#[test]
fn set_dispute_bond_works_while_paused_and_paused_stays_true() {
    let mut b = busy_env();
    let env = &mut b.env;
    env.set_paused(true);
    let world_before = env.world_snapshot();
    env.set_dispute_bond(NEW);
    let c = env.config();
    assert!(c.paused, "paused stays true");
    assert_eq!(c.dispute_bond, NEW);
    assert_eq!(env.world_snapshot(), world_before);
    // Value and signer rules still apply while paused.
    assert_err(
        &env.try_set_dispute_bond(0),
        "InvalidDisputeBond",
        &ctx("0 while paused"),
    );
    let attacker = env.funded_keypair();
    let r = send_as(env, &attacker, config_pda().0, 1);
    assert_err(&r, "Unauthorized", &ctx("non-admin while paused"));
    assert_eq!(env.config().dispute_bond, NEW);
    env.set_paused(false);
    assert_eq!(
        env.config().dispute_bond,
        NEW,
        "unpausing keeps the new bond"
    );
}

// =============================================================================== idempotence

#[test]
fn set_dispute_bond_same_value_succeeds_and_emits_the_event() {
    let mut b = busy_env();
    let env = &mut b.env;
    let admin = env.admin.pubkey();
    for _ in 0..2 {
        let config_before = env.raw_data(&config_pda().0);
        let world_before = env.world_snapshot();
        let r = env.try_set_dispute_bond(OLD);
        assert_ok(&r, &ctx("same value"));
        assert_eq!(
            env.raw_data(&config_pda().0),
            config_before,
            "same value: Config byte-identical"
        );
        assert_eq!(env.world_snapshot(), world_before);
        let lines = program_data_lines(&r);
        assert_eq!(lines.len(), 1, "same value still emits: {lines:?}");
        assert_eq!(
            base64_decode(&lines[0]),
            Some(dispute_bond_set_event(OLD, OLD, &admin)),
            "old_amount == new_amount"
        );
    }
    env.set_dispute_bond(NEW);
    env.set_dispute_bond(NEW);
}

#[test]
fn set_dispute_bond_failures_log_no_event() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let admin = env.admin.insecure_clone();
    let forged = env.forge_config_copy(|_| {});
    let mut results = vec![
        ("0", env.try_set_dispute_bond(0)),
        ("non-admin", send_as(&mut env, &attacker, config_pda().0, 1)),
        ("forged config", send_as(&mut env, &admin, forged, 1)),
    ];
    let payer = env.funded_keypair();
    let ix = set_dispute_bond_ix(admin.pubkey(), false, config_pda().0, 1);
    results.push(("admin not signing", env.send(&[ix], &[&payer])));
    for (name, r) in &results {
        assert_fails(r, &ctx(name));
        assert!(
            program_data_lines(r).is_empty(),
            "{name}: no Program data line on failure, got {:?}",
            program_data_lines(r)
        );
    }
    assert_eq!(env.config().dispute_bond, NEW, "nothing changed");
}

// =============================================================================== scope: old markets

#[test]
fn existing_markets_keep_their_bond_and_new_markets_copy_the_new_one() {
    let mut b = busy_env();
    b.env.set_dispute_bond(NEW);
    let env = &mut b.env;
    for mk in [b.created, b.trading, b.proposed, b.disputed, b.finalized] {
        assert_eq!(
            env.market(&mk).dispute_bond,
            OLD,
            "market {}: unaffected",
            mk.id
        );
    }
    // The already disputed market still escrows exactly the old 5.
    assert_eq!(env.balance(&b.disputed.bond_escrow), OLD);
    // The proposed old market: a dispute escrows exactly 5, even with Config at 50, and a wallet
    // holding only 5 is enough.
    let d_old = env.new_wallet(&b.proposed, OLD);
    env.dispute_ok(&d_old, &b.proposed);
    assert_eq!(
        env.balance(&b.proposed.bond_escrow),
        OLD,
        "old market escrows 5"
    );
    assert_eq!(env.balance(&d_old.usdc), 0);
    // A market created now copies 50; 50 - 1 is not enough to dispute it, 50 is.
    let new = env.create_market_default();
    env.seed_market(&new, 100 * USDC);
    assert_eq!(env.market(&new).dispute_bond, NEW, "new market copies 50");
    env.propose_yes_now(&new);
    let poor = env.new_wallet(&new, NEW - 1);
    let before = env.pool_snap(&new);
    assert_fails(
        &env.try_dispute(&poor, &new),
        &ctx("49.999999 USDC on a 50 USDC market"),
    );
    assert_eq!(env.pool_snap(&new), before);
    assert!(!env.exists(&new.bond_escrow));
    let d_new = env.new_wallet(&new, NEW);
    env.dispute_ok(&d_new, &new);
    assert_eq!(env.balance(&new.bond_escrow), NEW, "new market escrows 50");
    // The Trading old market proposed and disputed later still uses 5.
    env.propose_yes_now(&b.trading);
    let d_tr = env.new_wallet(&b.trading, 20 * USDC);
    env.dispute_ok(&d_tr, &b.trading);
    assert_eq!(env.balance(&b.trading.bond_escrow), OLD);
    assert_eq!(env.balance(&d_tr.usdc), 20 * USDC - OLD);
    env.check_invariants();
}

#[test]
fn admin_resolve_on_an_old_bond_market_moves_exactly_its_own_bond() {
    // Upheld: exactly 5 to the treasury.
    {
        let mut b = busy_env();
        b.env.set_dispute_bond(NEW);
        let env = &mut b.env;
        let fv = env.fee_vault_balance();
        let du = env.balance(&b.disputer.usdc);
        env.admin_resolve_ok(&b.disputed, Outcome::Yes, b.disputer.usdc);
        assert_eq!(
            env.fee_vault_balance(),
            fv + OLD,
            "upheld: exactly 5 forfeited"
        );
        assert_eq!(env.balance(&b.disputer.usdc), du);
        assert_eq!(env.balance(&b.disputed.bond_escrow), 0);
    }
    // Overturned: exactly 5 back to the disputer.
    {
        let mut b = busy_env();
        b.env.set_dispute_bond(NEW);
        let env = &mut b.env;
        let fv = env.fee_vault_balance();
        let du = env.balance(&b.disputer.usdc);
        env.admin_resolve_ok(&b.disputed, Outcome::Void, b.disputer.usdc);
        assert_eq!(
            env.fee_vault_balance(),
            fv,
            "overturned: treasury unchanged"
        );
        assert_eq!(env.balance(&b.disputer.usdc), du + OLD, "exactly 5 back");
        assert_eq!(env.balance(&b.disputer.usdc), 20 * USDC);
        assert_eq!(env.balance(&b.disputed.bond_escrow), 0);
    }
    // The bond lowered after a 50 USDC dispute: the 50 still moves in full.
    {
        let mut env = Env::ready();
        let mk = env.create_market_default();
        env.seed_market(&mk, 100 * USDC);
        env.propose_yes_now(&mk);
        let d = env.new_wallet(&mk, NEW);
        env.dispute_ok(&d, &mk);
        env.set_dispute_bond(1);
        env.admin_resolve_ok(&mk, Outcome::Void, d.usdc);
        assert_eq!(
            env.balance(&d.usdc),
            NEW,
            "the full 50 back after the bond was lowered"
        );
    }
}

#[test]
fn void_stale_dispute_on_an_old_bond_market_forfeits_exactly_its_own_bond() {
    let mut b = busy_env();
    b.env.set_dispute_bond(NEW);
    let env = &mut b.env;
    env.warp_to(env.ruling_deadline(&b.disputed) + 1);
    let fv = env.fee_vault_balance();
    let du = env.balance(&b.disputer.usdc);
    env.void_stale_ok(&b.disputed, b.disputer.usdc);
    assert_eq!(
        env.fee_vault_balance(),
        fv + OLD,
        "exactly 5 to the treasury"
    );
    assert_eq!(env.balance(&b.disputer.usdc), du, "nothing back");
    assert_eq!(env.balance(&b.disputed.bond_escrow), 0);
    assert_eq!(env.market(&b.disputed).outcome, Some(Outcome::Yes));
}

#[test]
fn every_market_keeps_the_bond_of_its_creation_time() {
    let mut env = Env::ready();
    let mut made = vec![];
    for bond in [OLD, NEW, 1, u64::MAX, NEW] {
        env.set_dispute_bond(bond);
        let mk = env.create_market_default();
        made.push((mk, bond));
        for (m, b) in &made {
            assert_eq!(env.market(m).dispute_bond, *b, "market {}", m.id);
        }
        env.check_invariants();
    }
}
