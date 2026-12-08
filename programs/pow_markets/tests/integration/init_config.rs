//! SPEC §7.1 `init_config`.

use crate::common::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ctx(s: &str) -> String {
    format!("init_config: {s}")
}

/// Asserts that a rejected `init_config` left nothing behind, then proves the same environment accepts
/// a valid call (so the failure was caused by the broken rule only).
fn assert_clean_then_control(env: &mut Env) {
    assert!(
        !env.exists(&config_pda().0),
        "failed init_config must not create Config"
    );
    assert!(
        !env.exists(&fee_vault_pda().0),
        "failed init_config must not create the fee vault"
    );
    let r = env.try_init_config(&default_init_args());
    assert_ok(&r, "control: valid init_config after a rejected one");
}

#[test]
fn init_config_happy_path_sets_every_field() {
    let mut env = Env::new();
    let args = default_init_args();
    let r = env.try_init_config(&args);
    assert_ok(&r, &ctx("happy path"));

    let (config_key, config_bump) = config_pda();
    let (fee_vault_key, fee_vault_bump) = fee_vault_pda();
    let c = env.config();
    assert_eq!(addr(c.admin), env.admin.pubkey(), "admin = signer");
    assert_eq!(addr(c.usdc_mint), env.usdc_mint);
    assert_eq!(c.fee_bps, 200);
    assert_eq!(c.protocol_fee_share_bps, 2_500, "v0.5: stored as given");
    assert_eq!(c.oracle_signer_count, 3);
    for i in 0..3 {
        assert_eq!(
            c.oracle_signers[i], args.oracle_signers[i],
            "signer {i} in given order"
        );
    }
    assert_eq!(c.oracle_signers[3], [0u8; 32]);
    assert_eq!(c.oracle_signers[4], [0u8; 32]);
    assert_eq!(c.threshold, 2);
    assert_eq!(c.dispute_window, 43_200);
    assert_eq!(c.dispute_bond, 50_000_000);
    assert!(!c.paused, "paused = false at init");
    assert_eq!(c.next_market_id, 0);
    assert_eq!(c.bump, config_bump);
    assert_eq!(c.fee_vault_bump, fee_vault_bump);

    let acc = env.account(&config_key);
    assert_eq!(acc.owner, PROGRAM_ID);
    assert!(acc.lamports >= env.svm.minimum_balance_for_rent_exemption(acc.data.len()));

    let fv = env.token_info(&fee_vault_key);
    assert_eq!(fv.mint, env.usdc_mint, "fee vault mint = usdc_mint");
    assert_eq!(fv.owner, config_key, "fee vault owner = Config PDA");
    assert_eq!(fv.amount, 0);
    assert_eq!(fv.state, 1, "fee vault initialised");
    env.check_invariants();
}

#[test]
fn init_config_accepts_single_signer_threshold_one() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.oracle_signers = signer_keys(1);
    args.threshold = 1;
    assert_ok(&env.try_init_config(&args), &ctx("1 signer, m = 1"));
    let c = env.config();
    assert_eq!(c.oracle_signer_count, 1);
    assert_eq!(c.threshold, 1);
    assert_eq!(c.oracle_signers[0], args.oracle_signers[0]);
    for s in c.oracle_signers.iter().skip(1) {
        assert_eq!(*s, [0u8; 32]);
    }
}

#[test]
fn init_config_accepts_five_signers_threshold_five() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.oracle_signers = signer_keys(MAX_ORACLE_SIGNERS);
    args.threshold = 5;
    assert_ok(&env.try_init_config(&args), &ctx("5 signers, m = 5"));
    let c = env.config();
    assert_eq!(c.oracle_signer_count, 5);
    assert_eq!(c.threshold, 5);
    for i in 0..5 {
        assert_eq!(c.oracle_signers[i], args.oracle_signers[i]);
    }
}

// SPEC v0.5 §7.1 check 3 / §7.4 "Test changes required": the v0.3 test "fee 0 is valid at init"
// becomes "fee 49 fails with FeeTooLow, fee 50 succeeds" (MIN_FEE_BPS = 50; 0 is no longer valid).
#[test]
fn init_config_fee_bps_below_min_fails_fee_too_low() {
    for fee in [0u16, 1, MIN_FEE_BPS - 1] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.fee_bps = fee;
        assert_err(
            &env.try_init_config(&args),
            "FeeTooLow",
            &ctx(&format!("fee {fee}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_fee_bps_min_is_valid() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.fee_bps = MIN_FEE_BPS;
    assert_ok(&env.try_init_config(&args), &ctx("fee 50"));
    assert_eq!(env.config().fee_bps, 50);
}

#[test]
fn init_config_protocol_share_boundaries() {
    // v0.5 §7.1 check 4: protocol_fee_share_bps <= 5_000, 0 valid.
    for share in [0u16, 1, 2_500, MAX_PROTOCOL_FEE_SHARE_BPS] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.protocol_fee_share_bps = share;
        assert_ok(&env.try_init_config(&args), &ctx(&format!("share {share}")));
        assert_eq!(env.config().protocol_fee_share_bps, share);
    }
    for share in [MAX_PROTOCOL_FEE_SHARE_BPS + 1, 10_000, u16::MAX] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.protocol_fee_share_bps = share;
        assert_err(
            &env.try_init_config(&args),
            "ProtocolShareTooHigh",
            &ctx(&format!("share {share}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_fee_and_share_extremes_together() {
    // Both at their limits is valid; each rule is checked on its own.
    let mut env = Env::new();
    let mut args = default_init_args();
    args.fee_bps = MAX_FEE_BPS;
    args.protocol_fee_share_bps = MAX_PROTOCOL_FEE_SHARE_BPS;
    assert_ok(&env.try_init_config(&args), &ctx("fee 1000, share 5000"));
    let mut env = Env::new();
    let mut args = default_init_args();
    args.fee_bps = MIN_FEE_BPS;
    args.protocol_fee_share_bps = 0;
    assert_ok(&env.try_init_config(&args), &ctx("fee 50, share 0"));
}

#[test]
fn init_config_fee_bps_max_is_valid() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.fee_bps = MAX_FEE_BPS;
    assert_ok(&env.try_init_config(&args), &ctx("fee 1000"));
    assert_eq!(env.config().fee_bps, 1_000);
}

#[test]
fn init_config_fee_bps_above_max_fails_fee_too_high() {
    for fee in [1_001u16, 10_000, u16::MAX] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.fee_bps = fee;
        assert_err(
            &env.try_init_config(&args),
            "FeeTooHigh",
            &ctx(&format!("fee {fee}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_rejects_zero_signers() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.oracle_signers = vec![];
    args.threshold = 1;
    assert_err(
        &env.try_init_config(&args),
        "InvalidOracleSigners",
        &ctx("0 signers"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_six_signers() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.oracle_signers = signer_keys(6);
    args.threshold = 2;
    assert_err(
        &env.try_init_config(&args),
        "InvalidOracleSigners",
        &ctx("6 signers"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_duplicate_signers() {
    let mut env = Env::new();
    let mut args = default_init_args();
    let k = Keypair::new().pubkey().to_bytes();
    let other = Keypair::new().pubkey().to_bytes();
    args.oracle_signers = vec![k, other, k];
    args.threshold = 2;
    assert_err(
        &env.try_init_config(&args),
        "InvalidOracleSigners",
        &ctx("duplicate signers"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_default_pubkey_signer() {
    for pos in 0..3 {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.oracle_signers[pos] = [0u8; 32];
        assert_err(
            &env.try_init_config(&args),
            "InvalidOracleSigners",
            &ctx(&format!("Pubkey::default() at position {pos}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_threshold_zero_fails() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.threshold = 0;
    assert_err(
        &env.try_init_config(&args),
        "InvalidThreshold",
        &ctx("m = 0"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_threshold_above_len_fails() {
    for (len, m) in [(3usize, 4u8), (1, 2), (5, 6), (3, u8::MAX)] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.oracle_signers = signer_keys(len);
        args.threshold = m;
        assert_err(
            &env.try_init_config(&args),
            "InvalidThreshold",
            &ctx(&format!("m = {m} > len {len}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_threshold_one_and_len_are_valid() {
    for m in [1u8, 3] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.threshold = m;
        assert_ok(&env.try_init_config(&args), &ctx(&format!("m = {m} of 3")));
        assert_eq!(env.config().threshold, m);
    }
}

#[test]
fn init_config_dispute_window_invalid_values_fail() {
    for dw in [0i64, -1, i64::MIN, MAX_DISPUTE_WINDOW + 1, i64::MAX] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.dispute_window = dw;
        assert_err(
            &env.try_init_config(&args),
            "InvalidDisputeWindow",
            &ctx(&format!("dispute_window {dw}")),
        );
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_dispute_window_boundaries_are_valid() {
    for dw in [1i64, MAX_DISPUTE_WINDOW] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.dispute_window = dw;
        assert_ok(
            &env.try_init_config(&args),
            &ctx(&format!("dispute_window {dw}")),
        );
        assert_eq!(env.config().dispute_window, dw);
    }
}

#[test]
fn init_config_dispute_bond_zero_fails() {
    let mut env = Env::new();
    let mut args = default_init_args();
    args.dispute_bond = 0;
    assert_err(
        &env.try_init_config(&args),
        "InvalidDisputeBond",
        &ctx("bond 0"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_dispute_bond_one_and_max_are_valid() {
    for bond in [1u64, u64::MAX] {
        let mut env = Env::new();
        let mut args = default_init_args();
        args.dispute_bond = bond;
        assert_ok(&env.try_init_config(&args), &ctx(&format!("bond {bond}")));
        assert_eq!(env.config().dispute_bond, bond);
    }
}

#[test]
fn init_config_signer_not_upgrade_authority_fails_unauthorized() {
    let authority = Keypair::new();
    let mut env = Env::with_authority(UpgradeAuthority::Other(authority.pubkey()));
    // `admin` signs but is not the upgrade authority.
    assert_err(
        &env.try_init_config(&default_init_args()),
        "Unauthorized",
        &ctx("admin != upgrade authority"),
    );
    assert!(!env.exists(&config_pda().0));

    // Control: the real upgrade authority can initialise and becomes the admin.
    env.svm
        .airdrop(&authority.pubkey(), 10_000_000_000)
        .unwrap();
    let accounts = InitConfigAccounts::new(authority.pubkey(), env.usdc_mint);
    let r = env.init_config(&accounts, &default_init_args(), &[&authority]);
    assert_ok(&r, "control: upgrade authority initialises");
    assert_eq!(addr(env.config().admin), authority.pubkey());
}

#[test]
fn init_config_immutable_program_fails_unauthorized() {
    let mut env = Env::with_authority(UpgradeAuthority::None);
    assert_err(
        &env.try_init_config(&default_init_args()),
        "Unauthorized",
        &ctx("no upgrade authority"),
    );
    assert!(!env.exists(&config_pda().0));
}

#[test]
fn init_config_rejects_program_data_of_another_program() {
    let mut env = Env::new();
    // Same ELF deployed at a second id, with `admin` as its upgrade authority.
    let other_id = Keypair::new().pubkey();
    load_program(&mut env.svm, other_id, Some(env.admin.pubkey()));
    let admin = env.admin.insecure_clone();

    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.program_data = programdata_address(&other_id);
    let r = env.init_config(&accounts, &default_init_args(), &[&admin]);
    assert_fails(&r, &ctx("program_data of another program"));

    // Consistent pair, but not this program.
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.program = other_id;
    accounts.program_data = programdata_address(&other_id);
    let r = env.init_config(&accounts, &default_init_args(), &[&admin]);
    assert_fails(&r, &ctx("program + program_data of another program"));

    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_fake_program_data_account() {
    let mut env = Env::new();
    // A loader-owned account that looks like ProgramData with admin as authority, at a wrong address.
    let real = env.account(&programdata_address(&PROGRAM_ID));
    let fake = Keypair::new().pubkey();
    let mut data = real.data.clone();
    data[12] = 1;
    data[13..45].copy_from_slice(env.admin.pubkey().as_ref());
    env.put_account(fake, BPF_UPGRADEABLE_LOADER_ID, data);
    let admin = env.admin.insecure_clone();
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.program_data = fake;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("fake ProgramData"),
    );

    // Same bytes, owned by the system program at a wrong address.
    let fake2 = Keypair::new().pubkey();
    env.put_account(fake2, SYSTEM_PROGRAM_ID, real.data.clone());
    accounts.program_data = fake2;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("ProgramData-shaped system account"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_usdc_mint_with_wrong_decimals() {
    for decimals in [9u8, 0, 5, 7] {
        let mut env = Env::new();
        let bad_mint = env.create_mint(TOKEN_PROGRAM_ID, decimals);
        let admin = env.admin.insecure_clone();
        let accounts = InitConfigAccounts::new(admin.pubkey(), bad_mint);
        let r = env.init_config(&accounts, &default_init_args(), &[&admin]);
        assert_err(&r, "InvalidMint", &ctx(&format!("{decimals} decimals")));
        assert_clean_then_control(&mut env);
    }
}

#[test]
fn init_config_mint_authority_is_not_checked() {
    // SPEC v0.3 §7.1 check 2: mint authority is not checked (present or absent both accepted);
    // freeze authority must be None. Replaces the v0.2 test that also accepted a freeze authority.
    let some_authority = Keypair::new().pubkey();
    for (name, mint_authority) in [
        ("no mint authority", None),
        ("some mint authority", Some(some_authority)),
    ] {
        let mut env = Env::new();
        let admin = env.admin.insecure_clone();
        let mint = Keypair::new().pubkey();
        env.put_account(
            mint,
            TOKEN_PROGRAM_ID,
            pack_mint(mint_authority, 0, 6, None),
        );
        let accounts = InitConfigAccounts::new(admin.pubkey(), mint);
        assert_ok(
            &env.init_config(&accounts, &default_init_args(), &[&admin]),
            &ctx(name),
        );
        assert_eq!(addr(env.config().usdc_mint), mint);
    }
}

#[test]
fn init_config_rejects_mint_with_freeze_authority() {
    // SPEC v0.3 §7.1 check 2: `freeze_authority == None`, else InvalidMint. Fails against an
    // implementation that only checks decimals (the v0.2 rule).
    #[derive(Clone, Copy, Debug)]
    enum Freezer {
        Random,
        Admin,
        ConfigPda,
    }
    for freezer in [Freezer::Random, Freezer::Admin, Freezer::ConfigPda] {
        for mint_authority in [None, Some(Keypair::new().pubkey())] {
            let mut env = Env::new();
            let admin = env.admin.insecure_clone();
            let freeze = match freezer {
                Freezer::Random => Keypair::new().pubkey(),
                Freezer::Admin => admin.pubkey(),
                Freezer::ConfigPda => config_pda().0,
            };
            let mint = Keypair::new().pubkey();
            env.put_account(
                mint,
                TOKEN_PROGRAM_ID,
                pack_mint(mint_authority, 0, 6, Some(freeze)),
            );
            let accounts = InitConfigAccounts::new(admin.pubkey(), mint);
            let r = env.init_config(&accounts, &default_init_args(), &[&admin]);
            assert_err(
                &r,
                "InvalidMint",
                &ctx(&format!(
                    "6 decimals, freeze authority {freezer:?}, mint authority {mint_authority:?}"
                )),
            );
            assert_clean_then_control(&mut env);
        }
    }
}

#[test]
fn init_config_rejects_mint_with_freeze_authority_and_wrong_decimals() {
    // Both halves of check 2 broken at once: still InvalidMint (same check, same error).
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let mint = Keypair::new().pubkey();
    env.put_account(
        mint,
        TOKEN_PROGRAM_ID,
        pack_mint(None, 0, 9, Some(Keypair::new().pubkey())),
    );
    let accounts = InitConfigAccounts::new(admin.pubkey(), mint);
    let r = env.init_config(&accounts, &default_init_args(), &[&admin]);
    assert_err(&r, "InvalidMint", &ctx("freeze authority and 9 decimals"));
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_succeeds_when_config_and_fee_vault_pdas_are_prefunded() {
    // Anti-griefing: anyone can send lamports to the `["config"]` and `["fees"]` addresses before
    // init_config. Fails against an implementation that creates them with a raw
    // `system_program::create_account` (which rejects accounts that already hold lamports).
    // The runtime only lets a 0-byte system account exist at or above its rent-exempt minimum, so
    // that is the smallest possible donation (still below what Config / the fee vault need).
    let floor = Env::new().svm.minimum_balance_for_rent_exemption(0);
    for lamports in [floor, 5_000_000_000] {
        let mut env = Env::new();
        let griefer = env.funded_keypair();
        let ixs = [
            system_transfer_ix(griefer.pubkey(), config_pda().0, lamports),
            system_transfer_ix(griefer.pubkey(), fee_vault_pda().0, lamports),
        ];
        assert_ok(
            &env.send(&ixs, &[&griefer]),
            "griefer pre-funds config and fees",
        );
        assert_eq!(env.account(&config_pda().0).owner, SYSTEM_PROGRAM_ID);
        let args = default_init_args();
        let r = env.try_init_config(&args);
        assert_ok(
            &r,
            &ctx(&format!("PDAs pre-funded with {lamports} lamports")),
        );
        let c = env.config();
        assert_eq!(addr(c.admin), env.admin.pubkey());
        assert_eq!(addr(c.usdc_mint), env.usdc_mint);
        assert_eq!(c.next_market_id, 0);
        assert!(!c.paused);
        let fv = env.token_info(&fee_vault_pda().0);
        assert_eq!(fv.mint, env.usdc_mint);
        assert_eq!(fv.owner, config_pda().0);
        assert_eq!(fv.amount, 0);
        assert_eq!(fv.state, 1);
        // The system still works afterwards.
        let mk = env.create_market_default();
        assert_eq!(env.market(&mk).market_id, 0);
        env.check_invariants();
    }
}

#[test]
fn init_config_rejects_token_2022_mint() {
    let mut env = Env::new();
    let t22_mint = env.create_mint(TOKEN_2022_PROGRAM_ID, 6);
    let admin = env.admin.insecure_clone();
    let accounts = InitConfigAccounts::new(admin.pubkey(), t22_mint);
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("Token-2022 mint"),
    );

    // Token-2022 mint with Token-2022 as the token program.
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), t22_mint);
    accounts.token_program = TOKEN_2022_PROGRAM_ID;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("Token-2022 mint + Token-2022 program"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_non_mint_usdc_account() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    // A token account (not a mint) owned by the token program.
    let token_acc = env.create_token_account(env.usdc_mint, admin.pubkey(), 0);
    let accounts = InitConfigAccounts::new(admin.pubkey(), token_acc);
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("token account as mint"),
    );
    // A system-owned account with mint-shaped data.
    let fake = Keypair::new().pubkey();
    env.put_account(fake, SYSTEM_PROGRAM_ID, pack_mint(None, 0, 6, None));
    let accounts = InitConfigAccounts::new(admin.pubkey(), fake);
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("system-owned mint data"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_token_2022_program() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.token_program = TOKEN_2022_PROGRAM_ID;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("Token-2022 program id"),
    );
    accounts.token_program = SYSTEM_PROGRAM_ID;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("system program as token program"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_rejects_wrong_config_and_fee_vault_addresses() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();

    // Config at a non-PDA address (signed, so the system program could create it).
    let fake_config = Keypair::new();
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.config = fake_config.pubkey();
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin, &fake_config]),
        &ctx("config at a keypair address"),
    );

    // Config at a PDA with other seeds.
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.config = pda(&[b"config2"]).0;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("config PDA wrong seeds"),
    );

    // Config and fee vault swapped.
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.config = fee_vault_pda().0;
    accounts.fee_vault = config_pda().0;
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin]),
        &ctx("config/fee_vault swapped"),
    );

    // Fee vault at a non-PDA address.
    let fake_vault = Keypair::new();
    let mut accounts = InitConfigAccounts::new(admin.pubkey(), env.usdc_mint);
    accounts.fee_vault = fake_vault.pubkey();
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&admin, &fake_vault]),
        &ctx("fee_vault at a keypair address"),
    );
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_admin_must_sign() {
    let mut env = Env::new();
    let payer = env.funded_keypair();
    let mut accounts = InitConfigAccounts::new(env.admin.pubkey(), env.usdc_mint);
    accounts.admin_signs = false;
    let r = env.init_config(&accounts, &default_init_args(), &[&payer]);
    assert_fails(&r, &ctx("admin not a signer"));
    assert_clean_then_control(&mut env);
}

#[test]
fn init_config_only_once() {
    let mut env = Env::ready();
    let before = env.raw_data(&config_pda().0);

    // Same admin, other (valid) args. (v0.5: fee 0 is invalid now, so a valid other fee is used.)
    let mut args = default_init_args();
    args.fee_bps = MIN_FEE_BPS;
    args.protocol_fee_share_bps = 0;
    args.oracle_signers = signer_keys(1);
    args.threshold = 1;
    assert_fails(&env.try_init_config(&args), &ctx("second call"));
    // Identical args.
    assert_fails(
        &env.try_init_config(&default_init_args()),
        &ctx("second call, same args"),
    );
    assert_eq!(
        env.raw_data(&config_pda().0),
        before,
        "Config unchanged by a rejected second init"
    );
    assert_eq!(env.balance(&fee_vault_pda().0), 0);

    // An attacker with a fresh mint cannot re-initialise either.
    let attacker = env.funded_keypair();
    let accounts = InitConfigAccounts::new(attacker.pubkey(), env.usdc_mint);
    assert_fails(
        &env.init_config(&accounts, &default_init_args(), &[&attacker]),
        &ctx("second call by attacker"),
    );
    assert_eq!(env.raw_data(&config_pda().0), before);
    env.check_invariants();
}
