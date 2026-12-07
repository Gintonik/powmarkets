//! Self-checks of the test harness itself (no pow_markets instruction involved). These must pass
//! even before the program is implemented; if they fail, fix the harness, not the program.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

#[test]
fn harness_anchor_discriminator_matches_known_value() {
    // Well-known Anchor value: sha256("global:initialize")[..8].
    assert_eq!(
        ix_discriminator("initialize"),
        [175, 175, 109, 31, 13, 152, 155, 237]
    );
}

#[test]
fn harness_program_is_upgradeable_with_requested_authority() {
    let env = Env::new();
    let pd = env.account(&programdata_address(&PROGRAM_ID));
    assert_eq!(pd.owner, BPF_UPGRADEABLE_LOADER_ID);
    assert_eq!(&pd.data[0..4], &3u32.to_le_bytes());
    assert_eq!(pd.data[12], 1, "Some(authority)");
    assert_eq!(&pd.data[13..45], env.admin.pubkey().as_ref());

    let other = Keypair::new().pubkey();
    let env = Env::with_authority(UpgradeAuthority::Other(other));
    let pd = env.account(&programdata_address(&PROGRAM_ID));
    assert_eq!(&pd.data[13..45], other.as_ref());

    let env = Env::with_authority(UpgradeAuthority::None);
    let pd = env.account(&programdata_address(&PROGRAM_ID));
    assert_eq!(pd.data[12], 0, "None");
}

#[test]
fn harness_spl_token_accepts_hand_packed_accounts() {
    let mut env = Env::new();
    let alice = env.new_trader(10 * USDC);
    let bob = env.new_trader(0);
    assert_eq!(env.supply(&env.usdc_mint), 10 * USDC);
    let ix = spl_transfer_ix(alice.usdc, bob.usdc, alice.key(), 4 * USDC);
    assert_ok(&env.send(&[ix], &[&alice.kp]), "transfer");
    assert_eq!(env.balance(&alice.usdc), 6 * USDC);
    assert_eq!(env.balance(&bob.usdc), 4 * USDC);
    let ix = spl_burn_ix(bob.usdc, env.usdc_mint, bob.key(), USDC);
    assert_ok(&env.send(&[ix], &[&bob.kp]), "burn");
    assert_eq!(env.supply(&env.usdc_mint), 9 * USDC);
    // Over-spend fails at the token program.
    let ix = spl_transfer_ix(alice.usdc, bob.usdc, alice.key(), 7 * USDC);
    assert!(env.send(&[ix], &[&alice.kp]).is_err());
    let mi = env.mint_info(&env.usdc_mint);
    assert_eq!(mi.decimals, 6);
    assert!(mi.is_initialized);
}

#[test]
fn harness_clock_is_set() {
    let env = Env::new();
    let clock: solana_clock::Clock = env.svm.get_sysvar();
    assert_eq!(clock.unix_timestamp, NOW);
}

#[test]
fn harness_default_usdc_mint_is_classic_6_decimals_without_freeze_authority() {
    // SPEC v0.3 §7.1 init_config check 2: the powUSD mint must have no freeze authority, so the
    // default mock used by every test must not have one either.
    let env = Env::new();
    let mi = env.mint_info(&env.usdc_mint);
    assert!(mi.is_initialized);
    assert_eq!(mi.decimals, USDC_DECIMALS);
    assert_eq!(
        mi.freeze_authority, None,
        "default powUSD mock must not be freezable"
    );
}

fn stale_guard_dir(name: &str) -> std::path::PathBuf {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("src/instructions")).unwrap();
    dir
}

fn touch(path: &std::path::Path, t: std::time::SystemTime) {
    std::fs::write(path, b"x").unwrap();
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(t)
        .unwrap();
}

#[test]
#[should_panic(
    expected = "pow_markets.so is older than programs/pow_markets/src — run scripts/build-program.sh first"
)]
fn harness_stale_guard_panics_when_so_older_than_nested_source() {
    let dir = stale_guard_dir("stale_guard_old");
    let t0 = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    touch(&dir.join("pow_markets.so"), t0);
    touch(&dir.join("src/lib.rs"), t0);
    // Only a nested file is newer: the walk must be recursive.
    touch(
        &dir.join("src/instructions/mint_set.rs"),
        t0 + std::time::Duration::from_secs(60),
    );
    assert_so_not_stale(&dir.join("pow_markets.so"), &dir.join("src"));
}

#[test]
fn harness_stale_guard_accepts_so_newer_than_sources() {
    let dir = stale_guard_dir("stale_guard_new");
    let t0 = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    touch(&dir.join("src/lib.rs"), t0);
    touch(&dir.join("src/instructions/mint_set.rs"), t0);
    touch(
        &dir.join("pow_markets.so"),
        t0 + std::time::Duration::from_secs(60),
    );
    assert_so_not_stale(&dir.join("pow_markets.so"), &dir.join("src"));
}

// ---- v0.4 §7.3 harness pieces ----

#[test]
fn harness_v04_constants_match_math_library() {
    assert_eq!(BPS, pow_markets::math::BPS);
    assert_eq!(MIN_LIQUIDITY, pow_markets::math::MIN_LIQUIDITY);
}

#[test]
fn harness_side_borsh_encoding_is_one_byte() {
    assert_eq!(borsh::to_vec(&Side::Yes).unwrap(), vec![0u8]);
    assert_eq!(borsh::to_vec(&Side::No).unwrap(), vec![1u8]);
    assert_eq!(Side::Yes.other(), Side::No);
}

#[test]
fn harness_lp_locked_pda_uses_spec_seeds() {
    let mk = MarketKeys::derive(3);
    let expected = solana_address::Address::find_program_address(
        &[b"lp_locked", mk.market.as_ref()],
        &PROGRAM_ID,
    )
    .0;
    assert_eq!(mk.lp_locked, expected);
    assert_eq!(lp_locked_pda(&mk.market).0, expected);
    assert_ne!(mk.lp_locked, mk.lp_mint);
}

fn le(x: u64) -> [u8; 8] {
    x.to_le_bytes()
}

#[test]
fn harness_v04_builders_follow_spec_encoding_and_account_order() {
    let mk = MarketKeys::derive(0);
    let kp = Keypair::new();
    let wlt = Wallet {
        kp: kp.insecure_clone(),
        usdc: Keypair::new().pubkey(),
        yes: Keypair::new().pubkey(),
        no: Keypair::new().pubkey(),
        lp: Keypair::new().pubkey(),
    };
    let keys = |ix: &solana_instruction::Instruction| -> Vec<solana_address::Address> {
        ix.accounts.iter().map(|m| m.pubkey).collect()
    };

    let ix = seed_liquidity_ix(&SeedLiquidityAccounts::new(kp.pubkey(), &mk, &wlt), 7);
    let mut data = ix_discriminator("seed_liquidity").to_vec();
    data.extend_from_slice(&le(7));
    assert_eq!(ix.data, data);
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            mk.yes_mint,
            mk.no_mint,
            mk.lp_mint,
            mk.vault,
            mk.pool_yes,
            mk.pool_no,
            mk.lp_locked,
            wlt.usdc,
            wlt.yes,
            wlt.no,
            wlt.lp,
            TOKEN_PROGRAM_ID,
            SYSTEM_PROGRAM_ID
        ]
    );
    assert!(ix.accounts[0].is_signer);

    // v0.4: four u64 arguments in signature order (amount, min_shares, max_yes_in, max_no_in).
    let ix = add_liquidity_ix(&AddLiquidityAccounts::new(&mk, &wlt), 5, 9, 11, u64::MAX);
    let mut data = ix_discriminator("add_liquidity").to_vec();
    data.extend_from_slice(&le(5));
    data.extend_from_slice(&le(9));
    data.extend_from_slice(&le(11));
    data.extend_from_slice(&le(u64::MAX));
    assert_eq!(data.len(), 8 + 4 * 8);
    assert_eq!(ix.data, data);
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            mk.yes_mint,
            mk.no_mint,
            mk.lp_mint,
            mk.vault,
            mk.pool_yes,
            mk.pool_no,
            wlt.usdc,
            wlt.yes,
            wlt.no,
            wlt.lp,
            TOKEN_PROGRAM_ID
        ]
    );

    let ix = remove_liquidity_ix(&RemoveLiquidityAccounts::new(&mk, &wlt), 4, 2, 3);
    let mut data = ix_discriminator("remove_liquidity").to_vec();
    for x in [4, 2, 3] {
        data.extend_from_slice(&le(x));
    }
    assert_eq!(ix.data, data);
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            mk.market,
            mk.yes_mint,
            mk.no_mint,
            mk.lp_mint,
            mk.pool_yes,
            mk.pool_no,
            wlt.lp,
            wlt.yes,
            wlt.no,
            TOKEN_PROGRAM_ID
        ]
    );

    for (side, byte, outcome) in [(Side::Yes, 0u8, wlt.yes), (Side::No, 1u8, wlt.no)] {
        let a = TradeAccounts::new(&mk, &wlt, side);
        let expected_keys = vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            mk.yes_mint,
            mk.no_mint,
            mk.vault,
            mk.pool_yes,
            mk.pool_no,
            fee_vault_pda().0,
            wlt.usdc,
            outcome,
            TOKEN_PROGRAM_ID,
        ];
        for (name, ix) in [
            ("buy", buy_ix(&a, side, 11, 12)),
            ("sell", sell_ix(&a, side, 11, 12)),
        ] {
            let mut data = ix_discriminator(name).to_vec();
            data.push(byte);
            data.extend_from_slice(&le(11));
            data.extend_from_slice(&le(12));
            assert_eq!(ix.data, data, "{name} data");
            assert_eq!(keys(&ix), expected_keys, "{name} accounts");
            assert_eq!(trade_ix_raw_side(name, &a, byte, 11, 12).data, data);
        }
    }
}

#[test]
fn harness_rng_is_deterministic_and_in_range() {
    let mut a = Rng(42);
    let mut b = Rng(42);
    for _ in 0..100 {
        let x = a.range(3, 9);
        assert_eq!(x, b.range(3, 9));
        assert!((3..=9).contains(&x));
    }
    assert_eq!(Rng(1).range(5, 5), 5);
}

#[test]
fn harness_max_sell_out_is_the_largest_affordable_r() {
    let mut m = MarketState {
        market_id: 0,
        resort: String::new(),
        threshold_mm: 1,
        window_start: 0,
        window_end: 1,
        source_id: 1,
        rules_hash: [1; 32],
        metric: Metric::HnSum,
        opening_p_bps: 5_000,
        low_confidence: false,
        fee_bps: 200,
        protocol_fee_share_bps: 0,
        dispute_window: 1,
        dispute_bond: 1,
        status: MarketStatus::Trading,
        y: 100 * USDC,
        n: 100 * USDC,
        total_shares: 100 * USDC,
        outcome: None,
        report_outcome: None,
        report_value_mm: 0,
        report_observed_until: 0,
        report_raw_data_hash: [0; 32],
        last_report_nonce: 0,
        proposed_at: 0,
        dispute_deadline: 0,
        disputer: [0; 32],
        disputed_at: 0,
        bump: 0,
        yes_mint_bump: 0,
        no_mint_bump: 0,
        lp_mint_bump: 0,
        vault_bump: 0,
        pool_yes_bump: 0,
        pool_no_bump: 0,
        bond_escrow_bump: 0,
    };
    for (side, held) in [(Side::Yes, 7 * USDC), (Side::No, 1), (Side::Yes, 0)] {
        let r = max_sell_out(&m, side, held);
        let (s, o) = side_reserves(&m, side);
        if r > 0 {
            assert!(quote_sell(r, s, o, 200).unwrap().tokens_in <= held);
        }
        assert!(quote_sell(r + 1, s, o, 200).is_none_or(|q| q.tokens_in > held));
    }
    m.y = 3;
    assert_eq!(with_side_reserves(&m, Side::No, 8, 9).n, 8);
    assert_eq!(with_side_reserves(&m, Side::No, 8, 9).y, 9);
}

// ---- v0.5 §5.1 / §7.4 harness pieces ----

#[test]
fn harness_v05_constants() {
    assert_eq!(REPORT_DOMAIN_TAG.len(), 16);
    assert_eq!(REPORT_LEN, 175);
    assert_eq!(NO_DATA_TIMEOUT, 72 * 3_600);
    assert_eq!(MIN_FEE_BPS, 50);
    assert_eq!(MAX_PROTOCOL_FEE_SHARE_BPS, 5_000);
}

#[test]
fn harness_report_layout_matches_spec_offsets() {
    let r = Report {
        domain_tag: *REPORT_DOMAIN_TAG,
        program_id: [2; 32],
        market: [3; 32],
        market_id: 0x0102_0304_0506_0708,
        source_id: 0x0a0b,
        rules_hash: [4; 32],
        outcome: 1,
        value_mm: 0x1122_3344,
        observed_until: -2,
        raw_data_hash: [5; 32],
        nonce: 0x99,
    };
    let b = r.to_bytes();
    assert_eq!(b.len(), 175);
    assert_eq!(&b[0..16], b"POW_MARKETS_RPT1");
    assert_eq!(&b[16..48], &[2; 32]);
    assert_eq!(&b[48..80], &[3; 32]);
    assert_eq!(&b[80..88], &0x0102_0304_0506_0708u64.to_le_bytes());
    assert_eq!(&b[88..90], &[0x0b, 0x0a]);
    assert_eq!(&b[90..122], &[4; 32]);
    assert_eq!(b[122], 1);
    assert_eq!(&b[123..127], &0x1122_3344u32.to_le_bytes());
    assert_eq!(&b[127..135], &(-2i64).to_le_bytes());
    assert_eq!(&b[135..167], &[5; 32]);
    assert_eq!(&b[167..175], &0x99u64.to_le_bytes());
}

#[test]
fn harness_v05_builders_follow_spec_encoding_and_account_order() {
    let mk = MarketKeys::derive(2);
    assert_eq!(
        mk.bond_escrow,
        solana_address::Address::find_program_address(&[b"bond", mk.market.as_ref()], &PROGRAM_ID)
            .0
    );
    let kp = Keypair::new();
    let wlt = Wallet {
        kp: kp.insecure_clone(),
        usdc: Keypair::new().pubkey(),
        yes: Keypair::new().pubkey(),
        no: Keypair::new().pubkey(),
        lp: Keypair::new().pubkey(),
    };
    let keys = |ix: &solana_instruction::Instruction| -> Vec<solana_address::Address> {
        ix.accounts.iter().map(|m| m.pubkey).collect()
    };
    let report = [7u8; 175];
    let ix = propose_resolution_ix(&ProposeAccounts::new(kp.pubkey(), &mk), &report);
    let mut data = ix_discriminator("propose_resolution").to_vec();
    data.extend_from_slice(&report);
    assert_eq!(ix.data, data, "[u8; 175] is borsh-encoded as 175 raw bytes");
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            INSTRUCTIONS_SYSVAR_ID
        ]
    );
    assert!(!ix.accounts[3].is_writable);

    let usdc_mint = Keypair::new().pubkey();
    let ix = dispute_ix(&DisputeAccounts::new(kp.pubkey(), wlt.usdc, usdc_mint, &mk));
    assert_eq!(ix.data, ix_discriminator("dispute").to_vec());
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            mk.bond_escrow,
            usdc_mint,
            wlt.usdc,
            TOKEN_PROGRAM_ID,
            SYSTEM_PROGRAM_ID
        ]
    );

    let a = AdminResolveAccounts::new(kp.pubkey(), &mk, wlt.usdc);
    for (o, byte) in [(Outcome::Yes, 0u8), (Outcome::No, 1), (Outcome::Void, 2)] {
        let ix = admin_resolve_ix(&a, o);
        let mut data = ix_discriminator("admin_resolve").to_vec();
        data.push(byte);
        assert_eq!(ix.data, data);
        assert_eq!(admin_resolve_ix_raw(&a, byte).data, data);
    }
    assert_eq!(
        keys(&admin_resolve_ix(&a, Outcome::Yes)),
        vec![
            kp.pubkey(),
            config_pda().0,
            mk.market,
            mk.bond_escrow,
            fee_vault_pda().0,
            wlt.usdc,
            TOKEN_PROGRAM_ID
        ]
    );

    let ix = finalize_ix(mk.market);
    assert_eq!(ix.data, ix_discriminator("finalize").to_vec());
    assert_eq!(keys(&ix), vec![mk.market]);

    let ix = void_market_ix(kp.pubkey(), true, mk.market);
    assert_eq!(ix.data, ix_discriminator("void_market").to_vec());
    assert_eq!(keys(&ix), vec![kp.pubkey(), mk.market]);

    let ix = redeem_ix(&RedeemAccounts::new(&mk, &wlt), 5, 6);
    let mut data = ix_discriminator("redeem").to_vec();
    data.extend_from_slice(&le(5));
    data.extend_from_slice(&le(6));
    assert_eq!(ix.data, data);
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            mk.market,
            mk.yes_mint,
            mk.no_mint,
            mk.vault,
            wlt.yes,
            wlt.no,
            wlt.usdc,
            TOKEN_PROGRAM_ID
        ]
    );

    let ix = withdraw_treasury_ix(&WithdrawAccounts::new(kp.pubkey(), wlt.usdc), 9);
    let mut data = ix_discriminator("withdraw_treasury").to_vec();
    data.extend_from_slice(&le(9));
    assert_eq!(ix.data, data);
    assert_eq!(
        keys(&ix),
        vec![
            kp.pubkey(),
            config_pda().0,
            fee_vault_pda().0,
            wlt.usdc,
            TOKEN_PROGRAM_ID
        ]
    );
}

#[test]
fn harness_oracle_keys_are_deterministic_and_configured() {
    assert_eq!(oracle_keypair(0).pubkey(), oracle_keypair(0).pubkey());
    assert_ne!(oracle_keypair(0).pubkey(), oracle_keypair(1).pubkey());
    let args = default_init_args();
    assert_eq!(args.oracle_signers.len(), 3);
    assert_eq!(args.threshold, 2);
    for i in 0..3u8 {
        assert_eq!(
            args.oracle_signers[i as usize],
            oracle_keypair(i).pubkey().to_bytes()
        );
    }
    assert_eq!(args.protocol_fee_share_bps, 2_500);
    assert_ne!(default_market_args(0).rules_hash, [0u8; 32]);
}

/// LiteSVM really runs the ed25519 precompile (dev-dependency feature `precompiles`): a valid
/// instruction passes, a forged signature or a signature over other bytes fails the transaction.
/// No pow_markets instruction is involved.
#[test]
fn harness_ed25519_precompile_is_enforced() {
    let mut env = Env::new();
    let payer = env.funded_keypair();
    let (a, b) = (oracle_keypair(0), oracle_keypair(1));
    let msg = [42u8; 175];
    assert_ok(
        &env.send(&[ed25519_ix_shared(&[&a, &b], &msg)], &[&payer]),
        "valid shared ed25519 ix",
    );
    assert_ok(
        &env.send(
            &[ed25519_ix(&[
                SigEntry::signed(&a, &msg),
                SigEntry::signed(&b, &msg),
            ])],
            &[&payer],
        ),
        "valid per-entry ed25519 ix",
    );
    let mut forged = SigEntry::signed(&a, &msg);
    forged.signature[5] ^= 1;
    assert!(
        env.send(&[ed25519_ix(&[forged])], &[&payer]).is_err(),
        "forged signature must fail the precompile"
    );
    let mut other = SigEntry::signed(&a, &[1u8; 175]);
    other.message = msg.to_vec();
    assert!(
        env.send(&[ed25519_ix(&[other])], &[&payer]).is_err(),
        "signature over other bytes must fail the precompile"
    );
    let mut wrong_key = SigEntry::signed(&a, &msg);
    wrong_key.pubkey = b.pubkey().to_bytes();
    assert!(env.send(&[ed25519_ix(&[wrong_key])], &[&payer]).is_err());
    // Zero signatures with a 2-byte header is accepted by the precompile (the program must reject
    // it itself, §5.1).
    let empty = solana_instruction::Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data: vec![0, 0],
    };
    assert_ok(&env.send(&[empty], &[&payer]), "zero-signature ed25519 ix");
    // Data pointing at instruction index 1 (this ed25519 instruction itself, after the
    // compute-budget instruction at 0) also verifies.
    let mut idx = SigEntry::signed(&a, &msg);
    idx.message_instruction_index = 1;
    assert_ok(
        &env.send(&[ed25519_ix(&[idx])], &[&payer]),
        "explicit instruction index 1",
    );
    // A 174-byte message signature verifies too (the program must reject the size).
    assert_ok(
        &env.send(
            &[ed25519_ix(&[SigEntry::signed(&a, &msg[..174])])],
            &[&payer],
        ),
        "174-byte message",
    );
}

#[test]
fn harness_raw_data_hash_follows_spec_6_3() {
    let h = [0xabu8; 32];
    let expected_text = format!(
        "POWOBS/1\nsource_id=7\nrules_hash={}\n2027-01-10,12\n2027-01-11,0\n",
        "ab".repeat(32)
    );
    assert_eq!(
        raw_data_hash(7, &h, &[("2027-01-10", 12), ("2027-01-11", 0)]),
        sha256(expected_text.as_bytes())
    );
}
