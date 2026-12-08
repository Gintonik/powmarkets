//! SPEC §7.1 `create_market`.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

type AccountsEdit = Box<dyn Fn(&mut CreateMarketAccounts)>;

fn ctx(s: &str) -> String {
    format!("create_market: {s}")
}

/// After a rejected create: nothing was created for `id`, `next_market_id` is unchanged, and a valid
/// create of the next id succeeds (so the failure was caused by the broken rule only).
fn assert_rejected_then_control(env: &mut Env, id: u64) {
    let mk = MarketKeys::derive(id);
    if !env.markets.contains(&mk) {
        assert!(
            !env.exists(&mk.market),
            "rejected create_market must not create the market"
        );
        assert!(!env.exists(&mk.yes_mint));
        assert!(!env.exists(&mk.vault));
    }
    assert_eq!(env.config().next_market_id, env.markets.len() as u64);
    env.check_invariants();
    let next = env.config().next_market_id;
    let r = env.try_create_market(&default_market_args(next));
    assert_ok(&r, "control: valid create_market after a rejected one");
    env.check_invariants();
}

fn try_args(
    env: &mut Env,
    edit: impl FnOnce(&mut CreateMarketArgs),
) -> litesvm::types::TransactionResult {
    let id = env.config().next_market_id;
    let mut args = default_market_args(id);
    edit(&mut args);
    env.try_create_market(&args)
}

#[test]
fn create_market_happy_path_sets_every_field() {
    let mut env = Env::ready();
    let mut args = default_market_args(0);
    args.resort = "Cervinia".into();
    args.threshold_mm = 250;
    args.window_start = NOW + 3_600;
    args.window_end = NOW + 2 * DAY;
    args.source_id = 17;
    // SPEC §6.2 rules v2 text for exactly these values (v0.6; v1 texts are no longer produced).
    args.rules_hash = sha256(placeholder_rules_text(&args).as_bytes());
    assert_ne!(
        args.rules_hash,
        default_market_args(0).rules_hash,
        "hash follows the values"
    );
    args.opening_p_bps = 4_200;
    args.low_confidence = true;
    let r = env.try_create_market(&args);
    assert_ok(&r, &ctx("happy path"));
    let mk = MarketKeys::derive(0);
    assert!(env.markets.contains(&mk));

    let m = env.market(&mk);
    assert_eq!(m.market_id, 0);
    assert_eq!(m.resort, "Cervinia");
    assert_eq!(m.threshold_mm, 250);
    assert_eq!(m.window_start, NOW + 3_600);
    assert_eq!(m.window_end, NOW + 2 * DAY);
    assert_eq!(m.source_id, 17);
    assert_eq!(m.rules_hash, args.rules_hash);
    assert_eq!(m.metric, Metric::HnSum);
    assert_eq!(m.opening_p_bps, 4_200);
    assert!(m.low_confidence);
    assert_eq!(m.fee_bps, 200, "copied from Config.fee_bps");
    // v0.5: copied from Config.
    assert_eq!(m.protocol_fee_share_bps, 2_500);
    assert_eq!(m.dispute_window, DISPUTE_WINDOW);
    assert_eq!(m.dispute_bond, DISPUTE_BOND);
    assert_eq!(m.status, MarketStatus::Created);
    assert_eq!((m.y, m.n, m.total_shares), (0, 0, 0));
    assert_eq!(m.outcome, None);
    assert_eq!(m.dispute_deadline, 0);
    // v0.5 resolution fields start empty.
    assert_eq!(m.report_outcome, None);
    assert_eq!(m.report_value_mm, 0);
    assert_eq!(m.report_observed_until, 0);
    assert_eq!(m.report_raw_data_hash, [0u8; 32]);
    assert_eq!(m.last_report_nonce, 0);
    assert_eq!(m.proposed_at, 0);
    assert_eq!(m.disputer, [0u8; 32]);
    assert_eq!(m.disputed_at, 0);
    assert_eq!(m.bond_escrow_bump, 0);
    assert!(!env.exists(&mk.bond_escrow), "no bond escrow at creation");
    let b = mk.bumps();
    assert_eq!(
        [
            m.bump,
            m.yes_mint_bump,
            m.no_mint_bump,
            m.lp_mint_bump,
            m.vault_bump,
            m.pool_yes_bump,
            m.pool_no_bump
        ],
        b,
        "canonical bumps"
    );
    let acc = env.account(&mk.market);
    assert_eq!(acc.owner, PROGRAM_ID);
    assert!(acc.lamports >= env.svm.minimum_balance_for_rent_exemption(acc.data.len()));

    for (name, mint) in [("YES", mk.yes_mint), ("NO", mk.no_mint), ("LP", mk.lp_mint)] {
        let mi = env.mint_info(&mint);
        assert!(mi.is_initialized, "{name} mint initialised");
        assert_eq!(mi.decimals, 6, "{name} decimals");
        assert_eq!(
            mi.mint_authority,
            Some(mk.market),
            "{name} mint authority = market PDA"
        );
        assert_eq!(mi.freeze_authority, None, "{name} has no freeze authority");
        assert_eq!(mi.supply, 0, "{name} supply 0");
    }
    for (name, acc, mint) in [
        ("vault", mk.vault, env.usdc_mint),
        ("pool_yes", mk.pool_yes, mk.yes_mint),
        ("pool_no", mk.pool_no, mk.no_mint),
    ] {
        let t = env.token_info(&acc);
        assert_eq!(t.mint, mint, "{name} mint");
        assert_eq!(t.owner, mk.market, "{name} owner = market PDA");
        assert_eq!(t.amount, 0, "{name} balance 0");
        assert_eq!(t.state, 1, "{name} initialised");
    }

    let c = env.config();
    assert_eq!(c.next_market_id, 1);
    env.check_invariants();
}

#[test]
fn create_market_ids_are_sequential_and_next_market_id_increments() {
    let mut env = Env::ready();
    let before = env.config();
    for id in 0..3u64 {
        assert_eq!(env.config().next_market_id, id);
        let mk = env.create_market_args(&default_market_args(id));
        assert_eq!(env.market(&mk).market_id, id);
        assert_eq!(env.config().next_market_id, id + 1);
        env.check_invariants();
    }
    // Only next_market_id changed in Config.
    let mut after = env.config();
    after.next_market_id = before.next_market_id;
    assert_eq!(after, before);
    // All PDAs distinct.
    let mut all: Vec<_> = env
        .markets
        .iter()
        .flat_map(|m| {
            [
                m.market, m.yes_mint, m.no_mint, m.lp_mint, m.vault, m.pool_yes, m.pool_no,
            ]
        })
        .collect();
    all.sort();
    all.dedup();
    assert_eq!(all.len(), 21);
}

#[test]
fn create_market_id_greater_than_next_fails_invalid_market_id() {
    let mut env = Env::ready();
    for id in [1u64, 2, u64::MAX] {
        let r = env.try_create_market(&default_market_args(id));
        assert_err(&r, "InvalidMarketId", &ctx(&format!("id {id} with next 0")));
    }
    assert_rejected_then_control(&mut env, 1);
    // Now next = 1: id 2 still rejected.
    let r = env.try_create_market(&default_market_args(2));
    assert_err(&r, "InvalidMarketId", &ctx("id 2 with next 1"));
    assert_rejected_then_control(&mut env, 2);
}

#[test]
fn create_market_reused_id_fails() {
    let mut env = Env::ready();
    let mk0 = env.create_market_default();
    let before = env.raw_data(&mk0.market);
    let mut args = default_market_args(0);
    args.resort = "Other".into();
    assert_fails(&env.try_create_market(&args), &ctx("id 0 reused"));
    assert_eq!(
        env.raw_data(&mk0.market),
        before,
        "existing market unchanged"
    );
    assert_eq!(env.config().next_market_id, 1);
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_market_pda_must_match_market_id() {
    let mut env = Env::ready();
    // args.market_id = 0 but accounts derived for id 1.
    let wrong = MarketKeys::derive(1);
    let accounts = CreateMarketAccounts::new(env.admin.pubkey(), env.usdc_mint, &wrong);
    let admin = env.admin.insecure_clone();
    let r = env.create_market_with(&accounts, &default_market_args(0), &[&admin]);
    assert_fails(&r, &ctx("market PDA of another id"));
    assert!(!env.exists(&wrong.market));
    // Market at a keypair address.
    let kp = Keypair::new();
    let mut accounts =
        CreateMarketAccounts::new(env.admin.pubkey(), env.usdc_mint, &MarketKeys::derive(0));
    accounts.market = kp.pubkey();
    let r = env.create_market_with(&accounts, &default_market_args(0), &[&admin, &kp]);
    assert_fails(&r, &ctx("market at keypair address"));
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_rejects_wrong_child_pdas() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let mk = MarketKeys::derive(0);
    let other = MarketKeys::derive(5);
    let m = mk.market;
    let variants: Vec<(&str, AccountsEdit)> = vec![
        (
            "yes/no swapped",
            Box::new(|a: &mut CreateMarketAccounts| {
                std::mem::swap(&mut a.yes_mint, &mut a.no_mint)
            }),
        ),
        (
            "lp mint of other market",
            Box::new(move |a: &mut CreateMarketAccounts| a.lp_mint = other.lp_mint),
        ),
        (
            "yes mint of other market",
            Box::new(move |a: &mut CreateMarketAccounts| a.yes_mint = other.yes_mint),
        ),
        (
            "vault wrong seeds",
            Box::new(move |a: &mut CreateMarketAccounts| a.vault = pda(&[b"vault2", m.as_ref()]).0),
        ),
        (
            "vault of other market",
            Box::new(move |a: &mut CreateMarketAccounts| a.vault = other.vault),
        ),
        (
            "pool_yes/pool_no swapped",
            Box::new(|a: &mut CreateMarketAccounts| {
                std::mem::swap(&mut a.pool_yes, &mut a.pool_no)
            }),
        ),
        (
            "pool_no of other market",
            Box::new(move |a: &mut CreateMarketAccounts| a.pool_no = other.pool_no),
        ),
        (
            "config at fee vault",
            Box::new(|a: &mut CreateMarketAccounts| a.config = fee_vault_pda().0),
        ),
    ];
    for (name, edit) in variants {
        let mut a = CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk);
        edit(&mut a);
        let r = env.create_market_with(&a, &default_market_args(0), &[&admin]);
        assert_fails(&r, &ctx(name));
        assert!(!env.exists(&mk.market), "{name}: nothing created");
    }
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_rejects_forged_config_copy() {
    let mut env = Env::ready();
    env.set_paused(true);
    let attacker = env.funded_keypair();
    let ak = attacker.pubkey();
    // Program-owned copy of Config: attacker as admin, not paused.
    let forged = env.forge_config_copy(|c| {
        c.admin = ak.to_bytes();
        c.paused = false;
    });
    let mut a = CreateMarketAccounts::new(ak, env.usdc_mint, &MarketKeys::derive(0));
    a.config = forged;
    assert_fails(
        &env.create_market_with(&a, &default_market_args(0), &[&attacker]),
        &ctx("forged config"),
    );
    assert!(!env.exists(&MarketKeys::derive(0).market));
    env.set_paused(false);
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_by_non_admin_fails_unauthorized() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let a = CreateMarketAccounts::new(attacker.pubkey(), env.usdc_mint, &MarketKeys::derive(0));
    let r = env.create_market_with(&a, &default_market_args(0), &[&attacker]);
    assert_err(&r, "Unauthorized", &ctx("non-admin"));
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_admin_must_sign() {
    let mut env = Env::ready();
    let payer = env.funded_keypair();
    let mut a =
        CreateMarketAccounts::new(env.admin.pubkey(), env.usdc_mint, &MarketKeys::derive(0));
    a.admin_signs = false;
    let r = env.create_market_with(&a, &default_market_args(0), &[&payer]);
    assert_fails(&r, &ctx("admin not a signer"));
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_while_paused_fails_paused() {
    let mut env = Env::ready();
    env.set_paused(true);
    assert_err(
        &env.try_create_market(&default_market_args(0)),
        "Paused",
        &ctx("paused"),
    );
    assert_eq!(env.config().next_market_id, 0);
    env.set_paused(false);
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_resort_length_boundaries() {
    let mut env = Env::ready();
    // 0 bytes.
    assert_err(
        &try_args(&mut env, |a| a.resort = String::new()),
        "InvalidResort",
        &ctx("empty resort"),
    );
    // 33 ASCII bytes.
    assert_err(
        &try_args(&mut env, |a| a.resort = "a".repeat(33)),
        "InvalidResort",
        &ctx("33-byte resort"),
    );
    // 11 x '€' = 33 bytes but 11 chars: the limit is in bytes.
    let euro = "€".repeat(11);
    assert_eq!(euro.len(), 33);
    assert_err(
        &try_args(&mut env, |a| a.resort = euro.clone()),
        "InvalidResort",
        &ctx("33 bytes, 11 chars"),
    );
    // Long string (fails cleanly).
    assert_err(
        &try_args(&mut env, |a| a.resort = "x".repeat(200)),
        "InvalidResort",
        &ctx("200-byte resort"),
    );
    assert_eq!(env.config().next_market_id, 0);

    // Valid: 1 byte, 32 ASCII bytes, 32 bytes of multi-byte UTF-8 (16 x 'é').
    let e16 = "é".repeat(16);
    assert_eq!(e16.len(), 32);
    for resort in [
        "A".to_string(),
        "b".repeat(32),
        e16,
        "Val d'Isère".to_string(),
    ] {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.resort = resort.clone();
        let mk = env.create_market_args(&args);
        assert_eq!(env.market(&mk).resort, resort, "resort stored exactly");
    }
    env.check_invariants();
}

#[test]
fn create_market_threshold_mm_boundaries() {
    let mut env = Env::ready();
    assert_err(
        &try_args(&mut env, |a| a.threshold_mm = 0),
        "InvalidSnowThreshold",
        &ctx("threshold 0"),
    );
    assert_eq!(env.config().next_market_id, 0);
    for t in [1u32, u32::MAX] {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.threshold_mm = t;
        let mk = env.create_market_args(&args);
        assert_eq!(env.market(&mk).threshold_mm, t);
    }
}

#[test]
fn create_market_window_rules() {
    let mut env = Env::ready();
    let bad: Vec<(&str, i64, i64)> = vec![
        ("start == end", NOW + DAY, NOW + DAY),
        ("start > end", NOW + 2 * DAY, NOW + DAY),
        ("end == now", NOW - DAY, NOW),
        ("end < now", NOW - 2 * DAY, NOW - 1),
        ("end far in the past", 0, 1),
        ("start == end == now", NOW, NOW),
        ("i64 extremes reversed", i64::MAX, i64::MIN),
    ];
    for (name, start, end) in bad {
        let r = try_args(&mut env, |a| {
            a.window_start = start;
            a.window_end = end;
        });
        assert_err(&r, "InvalidWindow", &ctx(name));
    }
    assert_eq!(env.config().next_market_id, 0);

    let good: Vec<(&str, i64, i64)> = vec![
        ("end = now + 1, start in past", NOW - DAY, NOW + 1),
        ("start == now", NOW, NOW + DAY),
        ("start far in the past", i64::MIN, NOW + DAY),
        ("end = i64::MAX", NOW, i64::MAX),
    ];
    for (name, start, end) in good {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.window_start = start;
        args.window_end = end;
        let r = env.try_create_market(&args);
        assert_ok(&r, &ctx(name));
        let m = env.market(&MarketKeys::derive(id));
        assert_eq!((m.window_start, m.window_end), (start, end), "{name}");
    }
    env.check_invariants();
}

#[test]
fn create_market_window_uses_the_clock() {
    let mut env = Env::ready();
    // The same args are valid before window_end and invalid once the clock reaches it.
    let mut args = default_market_args(0);
    args.window_start = NOW - DAY;
    args.window_end = NOW + 100;
    env.set_clock(NOW + 100);
    assert_err(
        &env.try_create_market(&args),
        "InvalidWindow",
        &ctx("clock == window_end"),
    );
    env.set_clock(NOW + 99);
    assert_ok(
        &env.try_create_market(&args),
        &ctx("clock just before window_end"),
    );
    env.check_invariants();
}

// SPEC v0.5 §7.1 check 7 / §7.4 "Test changes required": the v0.3 fallback-source tests
// (`InvalidSources` for duplicates) are replaced by "all-zero rules_hash fails with InvalidSources".
// Any source_id is accepted.
#[test]
fn create_market_all_zero_rules_hash_fails_invalid_sources() {
    let mut env = Env::ready();
    for source_id in [0u16, 1, u16::MAX] {
        let r = try_args(&mut env, |a| {
            a.source_id = source_id;
            a.rules_hash = [0u8; 32];
        });
        assert_err(
            &r,
            "InvalidSources",
            &ctx(&format!("zero rules_hash, source {source_id}")),
        );
    }
    assert_eq!(env.config().next_market_id, 0);
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_any_source_id_and_nonzero_rules_hash_are_stored() {
    let mut env = Env::ready();
    let mut one_last = [0u8; 32];
    one_last[31] = 1;
    let mut one_first = [0u8; 32];
    one_first[0] = 0x80;
    for (source_id, hash) in [
        (0u16, one_last),
        (1, one_first),
        (u16::MAX, [0xff; 32]),
        (42, sha256(b"rules")),
    ] {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.source_id = source_id;
        args.rules_hash = hash;
        let mk = env.create_market_args(&args);
        let m = env.market(&mk);
        assert_eq!(m.source_id, source_id);
        assert_eq!(m.rules_hash, hash);
    }
}

#[test]
fn create_market_opening_price_boundaries() {
    let mut env = Env::ready();
    for p in [0u16, 1, 2_999, 7_001, 9_900, 10_000, u16::MAX] {
        assert_err(
            &try_args(&mut env, |a| a.opening_p_bps = p),
            "InvalidOpeningPrice",
            &ctx(&format!("opening_p_bps {p}")),
        );
    }
    assert_eq!(env.config().next_market_id, 0);
    for p in [MIN_OPENING_P_BPS, 5_000, MAX_OPENING_P_BPS] {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.opening_p_bps = p;
        let mk = env.create_market_args(&args);
        assert_eq!(env.market(&mk).opening_p_bps, p);
    }
}

#[test]
fn create_market_low_confidence_is_stored() {
    let mut env = Env::ready();
    for lc in [false, true] {
        let id = env.config().next_market_id;
        let mut args = default_market_args(id);
        args.low_confidence = lc;
        let mk = env.create_market_args(&args);
        assert_eq!(env.market(&mk).low_confidence, lc);
    }
}

// v0.5: fee values below MIN_FEE_BPS can no longer be configured (§7.1 check 3), so the copied
// fees are the valid extremes.
#[test]
fn create_market_copies_config_fee() {
    for fee in [MIN_FEE_BPS, 200, MAX_FEE_BPS] {
        let mut env = Env::new();
        let mut init = default_init_args();
        init.fee_bps = fee;
        assert_ok(&env.try_init_config(&init), "init_config");
        let mk = env.create_market_default();
        assert_eq!(
            env.market(&mk).fee_bps,
            fee,
            "Market.fee_bps copied from Config ({fee})"
        );
    }
}

#[test]
fn create_market_copies_protocol_share_dispute_window_and_bond() {
    // v0.5 §7.1: protocol_fee_share_bps, dispute_window and dispute_bond are copied from Config.
    for (share, window, bond) in [
        (0u16, 1i64, 1u64),
        (2_500, DISPUTE_WINDOW, DISPUTE_BOND),
        (MAX_PROTOCOL_FEE_SHARE_BPS, MAX_DISPUTE_WINDOW, u64::MAX),
    ] {
        let mut env = Env::new();
        let mut init = default_init_args();
        init.protocol_fee_share_bps = share;
        init.dispute_window = window;
        init.dispute_bond = bond;
        assert_ok(&env.try_init_config(&init), "init_config");
        let mk = env.create_market_default();
        let m = env.market(&mk);
        assert_eq!(m.protocol_fee_share_bps, share);
        assert_eq!(m.dispute_window, window);
        assert_eq!(m.dispute_bond, bond);
        // A later Config change (stand-in for a future update) does not touch the market.
        env.set_config_dispute_params(7, 9);
        assert_eq!(env.market(&mk), m);
        let mk2 = env.create_market_default();
        let m2 = env.market(&mk2);
        assert_eq!((m2.dispute_window, m2.dispute_bond), (7, 9));
        env.check_invariants();
    }
}

#[test]
fn create_market_rejects_usdc_mint_other_than_config() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let mk = MarketKeys::derive(0);
    let other_mint = env.create_mint(TOKEN_PROGRAM_ID, 6);
    let t22_mint = env.create_mint(TOKEN_2022_PROGRAM_ID, 6);
    for (name, mint) in [
        ("other classic mint", other_mint),
        ("Token-2022 mint", t22_mint),
    ] {
        let a = CreateMarketAccounts::new(admin.pubkey(), mint, &mk);
        assert_fails(
            &env.create_market_with(&a, &default_market_args(0), &[&admin]),
            &ctx(name),
        );
        assert!(!env.exists(&mk.market));
    }
    // Token-2022 mint together with the Token-2022 program.
    let mut a = CreateMarketAccounts::new(admin.pubkey(), t22_mint, &mk);
    a.token_program = TOKEN_2022_PROGRAM_ID;
    assert_fails(
        &env.create_market_with(&a, &default_market_args(0), &[&admin]),
        &ctx("Token-2022 mint + program"),
    );
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_rejects_wrong_token_program() {
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let mk = MarketKeys::derive(0);
    for (name, tp) in [
        ("Token-2022 id", TOKEN_2022_PROGRAM_ID),
        ("system program", SYSTEM_PROGRAM_ID),
        ("this program", PROGRAM_ID),
    ] {
        let mut a = CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk);
        a.token_program = tp;
        assert_fails(
            &env.create_market_with(&a, &default_market_args(0), &[&admin]),
            &ctx(name),
        );
        assert!(!env.exists(&mk.market));
    }
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_rejects_unknown_metric_byte() {
    // `Metric` has one variant (`HnSum` = 0). Bytes 1 and 255 must not decode. Fails against an
    // implementation whose `Metric` enum has extra variants (or that reads the byte as a raw u8).
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let args = default_market_args(0);
    let mk = MarketKeys::derive(0);
    let a = CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk);
    // Offset of the metric byte: discriminator, market_id, resort (u32 len + bytes), threshold_mm,
    // window_start, window_end, source_id (u16), rules_hash (32 bytes) (v0.5).
    let off = 8 + 8 + 4 + args.resort.len() + 4 + 8 + 8 + 2 + 32;
    for bad in [1u8, 255] {
        let mut ix = create_market_ix(&a, &args);
        assert_eq!(ix.data[off], 0, "harness: metric byte located (HnSum = 0)");
        assert_eq!(
            ix.data.len(),
            off + 1 + 2 + 1,
            "harness: metric, opening_p_bps, low_confidence"
        );
        ix.data[off] = bad;
        let r = env.send(&[ix], &[&admin]);
        assert_fails(&r, &ctx(&format!("metric byte {bad}")));
        assert!(!env.exists(&mk.market));
    }
    assert_rejected_then_control(&mut env, 0);
    assert_eq!(env.market(&mk).metric, Metric::HnSum);
}

#[test]
fn create_market_rejects_wrong_system_program() {
    // Fails against an implementation that takes `system_program` unchecked and CPIs into
    // whatever program id is passed.
    let mut env = Env::ready();
    let admin = env.admin.insecure_clone();
    let mk = MarketKeys::derive(0);
    let random = Keypair::new().pubkey();
    for (name, sp) in [
        ("token program", TOKEN_PROGRAM_ID),
        ("this program", PROGRAM_ID),
        ("random key", random),
    ] {
        let mut a = CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk);
        a.system_program = sp;
        assert_fails(
            &env.create_market_with(&a, &default_market_args(0), &[&admin]),
            &ctx(&format!("system_program = {name}")),
        );
        assert!(!env.exists(&mk.market));
    }
    assert_rejected_then_control(&mut env, 0);
}

#[test]
fn create_market_maximum_size_market_succeeds_and_decodes() {
    // 32-byte resort (multi-byte UTF-8), low_confidence = true, extreme values (v0.5 layout, no
    // fallback sources). Fails against an implementation whose Market space is too small for the
    // largest market (e.g. resort counted in chars).
    let mut env = Env::ready();
    let resort = format!("{}{}", "é".repeat(12), "Cervinia"); // 24 + 8 bytes
    assert_eq!(resort.len(), MAX_RESORT_LEN);
    let args = CreateMarketArgs {
        market_id: 0,
        resort: resort.clone(),
        threshold_mm: u32::MAX,
        window_start: i64::MIN,
        window_end: i64::MAX,
        source_id: u16::MAX,
        rules_hash: [0xff; 32],
        metric: Metric::HnSum,
        opening_p_bps: MAX_OPENING_P_BPS,
        low_confidence: true,
    };
    let mk = env.create_market_args(&args);
    let m = env.market(&mk);
    assert_eq!(m.market_id, 0);
    assert_eq!(m.resort, resort);
    assert_eq!(m.threshold_mm, u32::MAX);
    assert_eq!(m.window_start, i64::MIN);
    assert_eq!(m.window_end, i64::MAX);
    assert_eq!(m.source_id, u16::MAX);
    assert_eq!(m.rules_hash, [0xff; 32]);
    assert_eq!(m.metric, Metric::HnSum);
    assert_eq!(m.opening_p_bps, MAX_OPENING_P_BPS);
    assert!(m.low_confidence);
    assert_eq!(m.fee_bps, 200);
    assert_eq!(m.status, MarketStatus::Created);
    assert_eq!((m.y, m.n, m.total_shares), (0, 0, 0));
    assert_eq!(m.outcome, None);
    assert_eq!(m.dispute_deadline, 0);
    let b = mk.bumps();
    assert_eq!(
        [
            m.bump,
            m.yes_mint_bump,
            m.no_mint_bump,
            m.lp_mint_bump,
            m.vault_bump,
            m.pool_yes_bump,
            m.pool_no_bump
        ],
        b
    );
    // The whole encoded Market fits in the account (after the 8-byte discriminator).
    let enc = borsh::to_vec(&m).unwrap();
    assert!(env.raw_data(&mk.market).len() >= 8 + enc.len());
    // A second maximum-size market also works (space does not depend on market 0's contents).
    let mut args1 = args.clone();
    args1.market_id = 1;
    let mk1 = env.create_market_args(&args1);
    assert_eq!(env.market(&mk1).resort, resort);
    env.check_invariants();
}

fn assert_market_created_normally(env: &Env, mk: &MarketKeys) {
    let m = env.market(mk);
    assert_eq!(m.market_id, mk.id);
    assert_eq!(m.status, MarketStatus::Created);
    assert_eq!((m.y, m.n, m.total_shares), (0, 0, 0));
    for mint in [mk.yes_mint, mk.no_mint, mk.lp_mint] {
        let mi = env.mint_info(&mint);
        assert!(mi.is_initialized);
        assert_eq!(mi.decimals, 6);
        assert_eq!(mi.mint_authority, Some(mk.market));
        assert_eq!(mi.freeze_authority, None);
        assert_eq!(mi.supply, 0);
    }
    for (acc, mint) in [
        (mk.vault, env.usdc_mint),
        (mk.pool_yes, mk.yes_mint),
        (mk.pool_no, mk.no_mint),
    ] {
        let t = env.token_info(&acc);
        assert_eq!(t.mint, mint);
        assert_eq!(t.owner, mk.market);
        assert_eq!(t.amount, 0);
        assert_eq!(t.state, 1);
    }
}

#[test]
fn create_market_succeeds_when_pdas_are_prefunded() {
    // Anti-griefing: anyone can send lamports to the next market's addresses before it is created.
    // Fails against an implementation that creates these accounts with a raw
    // `system_program::create_account` (rejected when the address already holds lamports).
    let mut env = Env::ready();
    let griefer = env.funded_keypair();
    let mk = MarketKeys::derive(0);
    // The runtime only lets a 0-byte system account exist at or above its rent-exempt minimum, so
    // that is the smallest possible donation (still below what each real account needs).
    let floor = env.svm.minimum_balance_for_rent_exemption(0);
    let ixs = [
        system_transfer_ix(griefer.pubkey(), mk.market, floor),
        system_transfer_ix(griefer.pubkey(), mk.yes_mint, floor + 1),
        system_transfer_ix(griefer.pubkey(), mk.vault, 5_000_000_000),
    ];
    assert_ok(
        &env.send(&ixs, &[&griefer]),
        "griefer pre-funds market 0 PDAs",
    );
    assert_eq!(env.account(&mk.market).owner, SYSTEM_PROGRAM_ID);
    let mk = env.create_market_args(&default_market_args(0));
    assert_market_created_normally(&env, &mk);

    // Every PDA of market 1 pre-funded.
    let mk1 = MarketKeys::derive(1);
    let ixs: Vec<_> = [
        mk1.market,
        mk1.yes_mint,
        mk1.no_mint,
        mk1.lp_mint,
        mk1.vault,
        mk1.pool_yes,
        mk1.pool_no,
    ]
    .into_iter()
    .map(|k| system_transfer_ix(griefer.pubkey(), k, floor))
    .collect();
    assert_ok(
        &env.send(&ixs, &[&griefer]),
        "griefer pre-funds all market 1 PDAs",
    );
    let mk1 = env.create_market_args(&default_market_args(1));
    assert_market_created_normally(&env, &mk1);

    // Markets work afterwards.
    let (t, yes, no) = env.trader_in(&mk1, 5 * USDC);
    assert_ok(&env.try_mint_set(&t, &mk1, yes, no, 5 * USDC), "mint_set");
    env.check_invariants();
}

#[test]
fn create_market_before_init_config_fails() {
    let mut env = Env::new();
    assert_fails(
        &env.try_create_market(&default_market_args(0)),
        &ctx("no Config"),
    );
    env.init_config_default();
    assert_rejected_then_control(&mut env, 0);
}

// ---- SPEC §6.2 rules text (v0.6: rules v2) used by the test markets ----

#[test]
fn test_rules_text_is_the_spec_6_2_v2_template() {
    // Written out by hand from §6.2 for the default market (id 0, Cervinia, 300 mm, source 1,
    // window NOW - 1 d .. NOW + 4 d, NOW = 2027-01-15T08:00:00Z, zone Etc/UTC, 12 h, 50 USDC).
    let expected = "pow.markets rules v2\n\
market_id: 0\n\
question: Will Cervinia get at least 30.0 cm of new snow between 2027-01-14 08:00 and 2027-01-19 08:00 (Etc/UTC)?\n\
source_id: 1\n\
source: Test station 1 (https://example.invalid/sources/1)\n\
metric: sum of the daily new-snow values published by the source for each day of the window; snow-depth changes are not used\n\
window_utc: 2027-01-14T08:00:00Z to 2027-01-19T08:00:00Z\n\
time_zone: Etc/UTC\n\
threshold_mm: 300\n\
rounding: each daily value is converted to whole millimetres, rounding down; YES if the sum is at least threshold_mm\n\
early_yes: the market resolves YES as soon as the values published for the window reach the threshold\n\
finality: otherwise it resolves only after the source has published every day of the window; the first complete publication counts and later corrections are ignored\n\
void: if the source has not published the whole window within 72 hours after the window end, the market is VOID and each YES and each NO pays 0.5 USDC\n\
disputes: anyone may dispute a proposed result within 43200 seconds by posting 50000000 USDC base units; the admin then decides; if the admin has not decided within 604800 seconds after the dispute, anyone can make the market VOID and the deposit is returned\n";
    let args = default_market_args(0);
    let text = placeholder_rules_text(&args);
    assert_eq!(text, expected);
    assert_eq!(args.rules_hash, sha256(expected.as_bytes()));
    assert_ne!(args.rules_hash, [0u8; 32]);
    // §6.2 form: LF only, exactly one final LF, no trailing spaces, 14 lines.
    assert!(!text.contains('\r'));
    assert!(text.ends_with('\n') && !text.ends_with("\n\n"));
    assert!(text.lines().all(|l| !l.ends_with(' ')));
    assert_eq!(text.lines().count(), 14);
    // One-decimal centimetres for a threshold that is not a whole cm.
    let mut a = default_market_args(0);
    a.threshold_mm = 255;
    assert!(placeholder_rules_text(&a).contains("at least 25.5 cm of new snow"));
    // Date conversion edge cases.
    assert_eq!(fmt_utc_iso(0), "1970-01-01T00:00:00Z");
    assert_eq!(fmt_utc_iso(951_782_400), "2000-02-29T00:00:00Z");
    assert_eq!(fmt_utc_iso(1_709_251_199), "2024-02-29T23:59:59Z");
    assert_eq!(fmt_utc_iso(NOW), "2027-01-15T08:00:00Z");
}
