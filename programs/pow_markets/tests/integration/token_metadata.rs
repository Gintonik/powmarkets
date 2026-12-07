//! SPEC v0.10 §7.6 `set_market_token_metadata(args: SetTokenMetadataArgs)` (token labels), the §4
//! gates row (every status, not blocked by pause), the §7.2 row and §8 invariant 15.
//!
//! Written from the spec only. The Metaplex Token Metadata binary is the devnet dump in
//! `tests/fixtures/mpl_token_metadata.so`, loaded at `TOKEN_METADATA_PROGRAM_ID`. The Metaplex
//! account is hand-decoded (`MetadataView` in `common.rs`); Metaplex pads name / symbol / uri with
//! trailing NUL bytes, so values are compared after trimming them (the `harness_` tests below check
//! the decoder and that padding against the fixture itself, with no pow_markets instruction).

use crate::common::*;
use litesvm::types::{TransactionMetadata, TransactionResult};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

fn ctx(s: &str) -> String {
    format!("set_market_token_metadata: {s}")
}

fn args(kind: TokenKind, name: &str, symbol: &str, uri: &str) -> SetTokenMetadataArgs {
    SetTokenMetadataArgs {
        kind,
        name: name.to_string(),
        symbol: symbol.to_string(),
        uri: uri.to_string(),
    }
}

fn uri_of(file: &str) -> String {
    format!("{TOKEN_URI_PREFIX}{file}")
}

/// `ready()` + one default market (id 0, `Created`) + the Metaplex fixture.
fn labels_env() -> (Env, MarketKeys) {
    let (mut env, mk) = Env::with_market();
    env.load_token_metadata_program();
    (env, mk)
}

/// `resolution_market()` (seeded, `Trading`) + Metaplex, with a trader holding YES, NO and LP.
fn trading_env() -> (Env, MarketKeys, Vec<Address>) {
    let (mut env, mk, admin_w) = Env::resolution_market();
    env.load_token_metadata_program();
    let t = env.new_wallet(&mk, 50 * USDC);
    env.do_mint_set(&t, &mk, 5 * USDC);
    env.do_buy(&t, &mk, Side::Yes, 3 * USDC, 0);
    env.do_add(&t, &mk, 4 * USDC, 0, u64::MAX, u64::MAX);
    assert!(env.balance(&t.lp) > 0 && env.balance(&t.yes) > 0 && env.balance(&t.no) > 0);
    let extra = vec![
        t.usdc,
        t.yes,
        t.no,
        t.lp,
        admin_w.usdc,
        admin_w.yes,
        admin_w.no,
        admin_w.lp,
    ];
    (env, mk, extra)
}

/// Sends a successful label call and checks every §7.6 effect and §8 invariant 15:
/// the decoded Metaplex account; create branch (no data before): the admin pays exactly the fee plus
/// what the metadata account gained (rent + Metaplex fee) and the account is rent exempt; update
/// branch: the metadata lamports do not change and the admin pays only the fee; every other account
/// (Config, Markets, mints, vaults, pools, lp_locked, bond escrows, other labels, `extra`) is
/// byte-identical; all §8 invariants still hold.
#[track_caller]
fn label_ok(
    env: &mut Env,
    mk: &MarketKeys,
    a: &SetTokenMetadataArgs,
    extra: &[Address],
    name: &str,
) -> TransactionMetadata {
    let mint = a.kind.mint(mk);
    let md = metadata_pda(&mint);
    let admin = env.admin.pubkey();
    let md_before = env.svm.get_account(&md);
    let created = md_before.as_ref().is_none_or(|acc| acc.data.is_empty());
    let md_lamports_before = md_before.as_ref().map_or(0, |acc| acc.lamports);
    let admin_before = env.lamports(&admin);
    let snap = env.label_snapshot(Some(md), extra);

    let r = env.try_label(mk, a);
    assert_ok(&r, &ctx(name));
    let meta = r.unwrap();

    let acc = env.account(&md);
    assert_eq!(
        acc.owner, TOKEN_METADATA_PROGRAM_ID,
        "{name}: owned by Metaplex"
    );
    MetadataView::decode(&acc.data).assert_label(
        &mk.market,
        &mint,
        &a.name,
        &a.symbol,
        &a.uri,
        &ctx(name),
    );
    let admin_paid = admin_before - env.lamports(&admin);
    if created {
        assert!(
            acc.lamports >= env.svm.minimum_balance_for_rent_exemption(acc.data.len()),
            "{name}: metadata account rent exempt"
        );
        assert_eq!(
            admin_paid,
            meta.fee + (acc.lamports - md_lamports_before),
            "{name}: create: the admin pays the tx fee + the metadata account's rent and Metaplex fee"
        );
    } else {
        assert_eq!(
            acc.lamports, md_lamports_before,
            "{name}: update never returns or adds rent"
        );
        assert_eq!(
            admin_paid, meta.fee,
            "{name}: update: the admin pays only the tx fee"
        );
    }
    assert_eq!(
        env.label_snapshot(Some(md), extra),
        snap,
        "{name}: §8.15 every other account byte-identical"
    );
    env.check_invariants();
    meta
}

/// A rejected label call: fails (with `err` if given) and changes no account at all, including
/// every metadata account.
#[track_caller]
fn rejected(env: &Env, r: &TransactionResult, err: Option<&str>, snap: &AccountsSnap, name: &str) {
    match err {
        Some(e) => assert_err(r, e, &ctx(name)),
        None => assert_fails(r, &ctx(name)),
    }
    assert_eq!(
        &env.label_snapshot(None, &[]),
        snap,
        "{name}: nothing changed"
    );
    env.check_invariants();
}

/// `snap` of `label_snapshot(None, &[])` (no extra accounts).
fn snap0(env: &Env) -> AccountsSnap {
    env.label_snapshot(None, &[])
}

// =============================================================================================
// Harness self-checks (no pow_markets instruction; must pass before the feature exists)
// =============================================================================================

#[test]
fn harness_metaplex_fixture_is_the_pinned_dump() {
    let bytes = std::fs::read(metaplex_fixture_path()).expect("fixture present");
    let h = hex(&sha256(&bytes));
    assert_eq!(METAPLEX_FIXTURE_SHA256.len(), 64);
    assert_eq!(
        h, METAPLEX_FIXTURE_SHA256,
        "fixture sha256 is not the pinned devnet dump (scripts/fetch-metaplex-fixture.sh)"
    );
    let mut env = Env::new();
    env.load_token_metadata_program();
    assert!(env.account(&TOKEN_METADATA_PROGRAM_ID).executable);
}

#[test]
fn harness_metadata_pda_and_builder_follow_the_spec() {
    let mk = MarketKeys::derive(4);
    let admin = Keypair::new().pubkey();
    for (kind, byte) in [
        (TokenKind::Yes, 0u8),
        (TokenKind::No, 1),
        (TokenKind::Lp, 2),
    ] {
        let mint = kind.mint(&mk);
        let md = Address::find_program_address(
            &[
                b"metadata",
                TOKEN_METADATA_PROGRAM_ID.as_ref(),
                mint.as_ref(),
            ],
            &TOKEN_METADATA_PROGRAM_ID,
        )
        .0;
        assert_eq!(metadata_pda(&mint), md);
        let a = SetTokenMetadataAccounts::new(admin, &mk, kind);
        let ix = set_market_token_metadata_ix(&a, &args(kind, "N", "S", "U"));
        let mut data = ix_discriminator("set_market_token_metadata").to_vec();
        data.push(byte);
        for s in ["N", "S", "U"] {
            data.extend_from_slice(&1u32.to_le_bytes());
            data.extend_from_slice(s.as_bytes());
        }
        assert_eq!(ix.data, data);
        assert_eq!(
            set_market_token_metadata_ix_raw(&a, byte, "N", "S", "U").data,
            data
        );
        let keys: Vec<Address> = ix.accounts.iter().map(|m| m.pubkey).collect();
        assert_eq!(
            keys,
            vec![
                admin,
                config_pda().0,
                mk.market,
                mint,
                md,
                TOKEN_METADATA_PROGRAM_ID,
                SYSTEM_PROGRAM_ID
            ]
        );
        let flags: Vec<(bool, bool)> = ix
            .accounts
            .iter()
            .map(|m| (m.is_signer, m.is_writable))
            .collect();
        assert_eq!(
            flags,
            vec![
                (true, true),
                (false, false),
                (false, false),
                (false, false),
                (false, true),
                (false, false),
                (false, false)
            ]
        );
    }
    assert_eq!(TOKEN_URI_PREFIX.len(), 33);
    assert!(TOKEN_URI_PREFIX.ends_with('/'));
    assert_eq!("·".len(), 2);
}

/// Calls Metaplex directly (keypair mint authority, as the powUSD script does) to pin the account
/// layout, the NUL padding, the Fungible token standard of a 6-decimals mint, the update path, the
/// byte-identical same-values update and the prefunded (lamports-only) create.
#[test]
fn harness_metaplex_direct_create_update_and_decoder() {
    let mut env = Env::new();
    env.load_token_metadata_program();
    let auth = env.funded_keypair();
    for prefund in [0u64, 1_000_000] {
        let mint = Keypair::new().pubkey();
        env.put_account(
            mint,
            TOKEN_PROGRAM_ID,
            pack_mint(Some(auth.pubkey()), 0, 6, None),
        );
        let md = metadata_pda(&mint);
        if prefund > 0 {
            env.svm.airdrop(&md, prefund).unwrap();
            assert!(env.account(&md).data.is_empty());
        }
        let uri = uri_of("powusd.json");
        let ix = metaplex_create_v3_ix(
            mint,
            auth.pubkey(),
            auth.pubkey(),
            auth.pubkey(),
            "powUSD",
            "powUSD",
            &uri,
        );
        let before = env.lamports(&auth.pubkey());
        let r = env.send(&[ix], &[&auth]);
        assert_ok(&r, "direct CreateMetadataAccountV3");
        let fee = r.unwrap().fee;
        let acc = env.account(&md);
        assert_eq!(acc.owner, TOKEN_METADATA_PROGRAM_ID);
        assert_eq!(
            before - env.lamports(&auth.pubkey()),
            fee + acc.lamports - prefund,
            "payer covers rent + Metaplex fee"
        );
        let m = MetadataView::decode(&acc.data);
        m.assert_label(
            &auth.pubkey(),
            &mint,
            "powUSD",
            "powUSD",
            &uri,
            "direct create",
        );
        assert_eq!(m.name.len(), MAX_TOKEN_NAME_LEN, "name NUL-padded");
        assert_eq!(m.symbol.len(), MAX_TOKEN_SYMBOL_LEN, "symbol NUL-padded");
        assert_eq!(m.uri.len(), MAX_TOKEN_URI_LEN, "uri NUL-padded");

        let lamports = acc.lamports;
        let uri2 = uri_of("x.json");
        let ix = metaplex_update_v2_ix(mint, auth.pubkey(), "Other ·", "OTH", &uri2);
        assert_ok(
            &env.send(std::slice::from_ref(&ix), &[&auth]),
            "direct update",
        );
        let acc = env.account(&md);
        assert_eq!(acc.lamports, lamports);
        MetadataView::decode(&acc.data).assert_label(
            &auth.pubkey(),
            &mint,
            "Other ·",
            "OTH",
            &uri2,
            "direct update",
        );
        assert_ok(&env.send(&[ix], &[&auth]), "direct update, same values");
        assert_eq!(
            env.account(&md),
            acc,
            "same-values update is byte-identical"
        );
    }
}

// =============================================================================================
// Create (empty metadata)
// =============================================================================================

#[test]
fn create_for_each_kind_writes_the_label() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        assert!(env.metadata_of(&kind.mint(&mk)).is_none());
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(&mut env, &mk, &a, &[], &format!("create {kind:?}"));
    }
    // The three labels are independent and all still decode.
    for kind in ALL_KINDS {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        let mint = kind.mint(&mk);
        env.metadata_of(&mint).unwrap().assert_label(
            &mk.market,
            &mint,
            &a.name,
            &a.symbol,
            &a.uri,
            "after all",
        );
    }
    // Mints unchanged: supply, decimals, authorities.
    for kind in ALL_KINDS {
        let mi = env.mint_info(&kind.mint(&mk));
        assert_eq!(mi.supply, 0);
        assert_eq!(mi.decimals, USDC_DECIMALS);
        assert_eq!(mi.mint_authority, Some(mk.market));
    }
}

#[test]
fn create_in_any_order_and_with_holders_leaves_every_balance_byte_identical() {
    // §8.15 on a live market: trader and admin hold YES, NO, LP and USDC.
    let (mut env, mk, extra) = trading_env();
    for kind in [TokenKind::Lp, TokenKind::No, TokenKind::Yes] {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(
            &mut env,
            &mk,
            &a,
            &extra,
            &format!("trading create {kind:?}"),
        );
    }
}

#[test]
fn prefunded_metadata_pda_with_lamports_only_still_takes_the_create_branch() {
    // Anyone can send SOL to the (not yet created) metadata address. A plain transfer to a new
    // account must leave it rent exempt, so the smallest possible prefund is the 0-byte minimum.
    let (mut env, mk) = labels_env();
    let min0 = env.svm.minimum_balance_for_rent_exemption(0);
    for (kind, prefund) in [
        (TokenKind::Yes, min0),
        (TokenKind::No, min0 + 1),
        (TokenKind::Lp, 50_000_000),
    ] {
        let md = metadata_pda(&kind.mint(&mk));
        env.svm.airdrop(&md, prefund).unwrap();
        let acc = env.account(&md);
        assert!(acc.data.is_empty() && acc.owner == SYSTEM_PROGRAM_ID);
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(
            &mut env,
            &mk,
            &a,
            &[],
            &format!("prefunded {prefund} {kind:?}"),
        );
        assert!(env.lamports(&md) >= prefund);
    }
}

// =============================================================================================
// Update (second call)
// =============================================================================================

#[test]
fn second_call_updates_and_same_values_are_idempotent() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        let first = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(&mut env, &mk, &first, &[], "create");
        let second = args(
            kind,
            "Kurodake · fixed label",
            "POW-X",
            &uri_of(&format!("v2-{}.json", kind.mint(&mk))),
        );
        label_ok(&mut env, &mk, &second, &[], "update to new values");
        let md = metadata_pda(&kind.mint(&mk));
        let bytes = env.account(&md);
        label_ok(&mut env, &mk, &second, &[], "update with the same values");
        assert_eq!(
            env.account(&md),
            bytes,
            "same values: metadata byte-identical"
        );
        // Back to the first values (labels are fixable any number of times).
        label_ok(&mut env, &mk, &first, &[], "update back");
    }
}

#[test]
fn update_shorter_values_leave_no_trace_of_the_old_ones() {
    let (mut env, mk) = labels_env();
    let long = args(
        TokenKind::Yes,
        &"N".repeat(MAX_TOKEN_NAME_LEN),
        &"S".repeat(MAX_TOKEN_SYMBOL_LEN),
        &format!("{TOKEN_URI_PREFIX}{}", "u".repeat(MAX_TOKEN_URI_LEN - 33)),
    );
    label_ok(&mut env, &mk, &long, &[], "long");
    let short = args(TokenKind::Yes, "a", "b", &uri_of("a")); // shortest valid uri (34 B)
    label_ok(&mut env, &mk, &short, &[], "short");
}

// =============================================================================================
// Every status, pause
// =============================================================================================

/// One environment per market status, each reached through real instructions; returns the
/// market and the token accounts of its users.
fn status_cases() -> Vec<(&'static str, Env, MarketKeys, Vec<Address>)> {
    let mut out = Vec::new();

    let (env, mk) = Env::with_market();
    out.push(("Created", env, mk, vec![]));

    let (env, mk, w) = Env::resolution_market();
    out.push(("Trading", env, mk, vec![w.usdc, w.yes, w.no, w.lp]));

    let (mut env, mk, w) = Env::resolution_market();
    env.propose_yes_now(&mk);
    out.push(("Proposed", env, mk, vec![w.usdc, w.yes, w.no, w.lp]));

    let (mut env, mk, w) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    out.push(("Disputed", env, mk, vec![w.yes, w.no, w.lp, d.usdc]));

    let (mut env, mk, w) = Env::resolution_market();
    env.propose_yes_now(&mk);
    env.finalize_at_deadline(&mk);
    env.redeem_all(&w, &mk);
    out.push((
        "Finalized by finalize (redeemed)",
        env,
        mk,
        vec![w.usdc, w.yes, w.no, w.lp],
    ));

    let (mut env, mk, w) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    env.admin_resolve_ok(&mk, Outcome::Void, d.usdc);
    out.push((
        "Finalized by admin_resolve",
        env,
        mk,
        vec![w.usdc, w.yes, w.no, w.lp, d.usdc],
    ));

    let (mut env, mk) = Env::with_market();
    let end = env.market(&mk).window_end;
    env.warp_to(end + NO_DATA_TIMEOUT);
    env.void_ok(&mk);
    out.push(("Finalized by void_market", env, mk, vec![]));

    let (mut env, mk, w) = Env::resolution_market();
    env.propose_yes_now(&mk);
    let d = env.new_wallet(&mk, 20 * USDC);
    env.dispute_ok(&d, &mk);
    let t = env.ruling_deadline(&mk) + 1;
    env.warp_to(t);
    env.void_stale_ok(&mk, d.usdc);
    out.push((
        "Finalized by void_stale_dispute",
        env,
        mk,
        vec![w.usdc, w.yes, w.no, w.lp, d.usdc],
    ));

    let expected = [
        MarketStatus::Created,
        MarketStatus::Trading,
        MarketStatus::Proposed,
        MarketStatus::Disputed,
        MarketStatus::Finalized,
        MarketStatus::Finalized,
        MarketStatus::Finalized,
        MarketStatus::Finalized,
    ];
    for ((name, env, mk, _), st) in out.iter_mut().zip(expected) {
        assert_eq!(env.market(mk).status, st, "{name}");
        env.load_token_metadata_program();
    }
    out
}

#[test]
fn works_in_every_market_status_including_finalized() {
    for (name, mut env, mk, extra) in status_cases() {
        for kind in ALL_KINDS {
            let a = SetTokenMetadataArgs::conventional(&mk, kind);
            label_ok(
                &mut env,
                &mk,
                &a,
                &extra,
                &format!("{name}: create {kind:?}"),
            );
        }
        let fix = args(
            TokenKind::No,
            "Fixed NO label",
            "POW-NO",
            &uri_of("no-fixed.json"),
        );
        label_ok(&mut env, &mk, &fix, &extra, &format!("{name}: update"));
    }
}

#[test]
fn works_while_paused_and_does_not_unpause() {
    for (name, mut env, mk, extra) in status_cases().into_iter().take(5) {
        env.set_paused(true);
        for kind in ALL_KINDS {
            let a = SetTokenMetadataArgs::conventional(&mk, kind);
            label_ok(
                &mut env,
                &mk,
                &a,
                &extra,
                &format!("paused {name}: create {kind:?}"),
            );
        }
        let fix = args(TokenKind::Lp, "LP · fixed", "POW-LP", &uri_of("lp.json"));
        label_ok(
            &mut env,
            &mk,
            &fix,
            &extra,
            &format!("paused {name}: update"),
        );
        assert!(env.config().paused, "{name}: still paused");
    }
}

// =============================================================================================
// Authority
// =============================================================================================

#[test]
fn non_admin_signer_fails_unauthorized_on_create_and_update() {
    let (mut env, mk) = labels_env();
    let attacker = env.funded_keypair();
    let evil = |kind| args(kind, "Free money", "SCAM", &uri_of("scam.json"));
    for kind in ALL_KINDS {
        let a = SetTokenMetadataAccounts::new(attacker.pubkey(), &mk, kind);
        let snap = snap0(&env);
        let r = env.label_with(&a, &evil(kind), &[&attacker]);
        rejected(
            &env,
            &r,
            Some("Unauthorized"),
            &snap,
            &format!("create {kind:?}"),
        );
        assert!(env.metadata_of(&kind.mint(&mk)).is_none());
    }
    // Labels exist: the attacker still cannot change them.
    for kind in ALL_KINDS {
        label_ok(
            &mut env,
            &mk,
            &SetTokenMetadataArgs::conventional(&mk, kind),
            &[],
            "admin create",
        );
    }
    for kind in ALL_KINDS {
        let a = SetTokenMetadataAccounts::new(attacker.pubkey(), &mk, kind);
        let snap = snap0(&env);
        let r = env.label_with(&a, &evil(kind), &[&attacker]);
        rejected(
            &env,
            &r,
            Some("Unauthorized"),
            &snap,
            &format!("update {kind:?}"),
        );
    }
    // Also while paused (the pause never opens the door to non-admins).
    env.set_paused(true);
    let a = SetTokenMetadataAccounts::new(attacker.pubkey(), &mk, TokenKind::Yes);
    let snap = snap0(&env);
    let r = env.label_with(&a, &evil(TokenKind::Yes), &[&attacker]);
    rejected(&env, &r, Some("Unauthorized"), &snap, "paused");
}

#[test]
fn admin_must_sign() {
    let (mut env, mk) = labels_env();
    let payer = env.funded_keypair();
    let a = SetTokenMetadataAccounts::new(env.admin.pubkey(), &mk, TokenKind::Yes);
    let mut ix =
        set_market_token_metadata_ix(&a, &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes));
    ix.accounts[0].is_signer = false;
    let snap = snap0(&env);
    let r = env.send(&[ix], &[&payer]);
    rejected(&env, &r, None, &snap, "admin not a signer");
}

#[test]
fn forged_config_naming_the_attacker_as_admin_fails() {
    let (mut env, mk) = labels_env();
    let attacker = env.funded_keypair();
    let forged = env.forge_config_copy(|c| c.admin = attacker.pubkey().to_bytes());
    let mut a = SetTokenMetadataAccounts::new(attacker.pubkey(), &mk, TokenKind::Yes);
    a.config = forged;
    let snap = snap0(&env);
    let r = env.label_with(
        &a,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
        &[&attacker],
    );
    rejected(&env, &r, None, &snap, "forged config");
}

// =============================================================================================
// Length bounds and URI prefix
// =============================================================================================

/// `(name, symbol, uri, ok)` cases; each failing case must report `InvalidTokenMetadata`.
fn check_cases(cases: &[(String, String, String, bool)]) {
    let (mut env, mk) = labels_env();
    for (i, (name, symbol, uri, ok)) in cases.iter().enumerate() {
        let what = format!(
            "case {i}: name {} B, symbol {} B, uri {} B {uri:?}",
            name.len(),
            symbol.len(),
            uri.len()
        );
        for kind in ALL_KINDS {
            let a = args(kind, name, symbol, uri);
            if *ok {
                label_ok(&mut env, &mk, &a, &[], &format!("{what} {kind:?}"));
            } else {
                let before = env.svm.get_account(&metadata_pda(&kind.mint(&mk)));
                let snap = snap0(&env);
                let r = env.try_label(&mk, &a);
                rejected(
                    &env,
                    &r,
                    Some("InvalidTokenMetadata"),
                    &snap,
                    &format!("{what} {kind:?}"),
                );
                assert_eq!(env.svm.get_account(&metadata_pda(&kind.mint(&mk))), before);
            }
        }
    }
}

fn s(x: &str) -> String {
    x.to_string()
}

#[test]
fn name_length_bounds_in_utf8_bytes() {
    let sym = s("POW-YES");
    let uri = uri_of("a.json");
    let dot30 = format!("{}·", "a".repeat(30)); // 31 chars, 32 bytes
    let dot31 = format!("{}·", "a".repeat(31)); // 32 chars, 33 bytes
    let base = "Kurodake YES · 20cm Dec 5"; // 26 bytes
    let conv32 = format!("{base}{}", "x".repeat(32 - base.len()));
    assert_eq!(conv32.len(), 32);
    check_cases(&[
        (s(""), sym.clone(), uri.clone(), false),
        ("a".repeat(33), sym.clone(), uri.clone(), false),
        (dot31.clone(), sym.clone(), uri.clone(), false),
        ("·".repeat(17), sym.clone(), uri.clone(), false), // 17 chars, 34 bytes
        (s("a"), sym.clone(), uri.clone(), true),
        (s("·"), sym.clone(), uri.clone(), true),
        ("a".repeat(32), sym.clone(), uri.clone(), true),
        (dot30, sym.clone(), uri.clone(), true),
        ("·".repeat(16), sym.clone(), uri.clone(), true),
        (conv32, sym.clone(), uri.clone(), true),
    ]);
}

#[test]
fn symbol_length_bounds_in_utf8_bytes() {
    let name = s("Cervinia YES · 30cm Dec 5");
    let uri = uri_of("a.json");
    check_cases(&[
        (name.clone(), s(""), uri.clone(), false),
        (name.clone(), "S".repeat(11), uri.clone(), false),
        (
            name.clone(),
            format!("{}·", "S".repeat(9)),
            uri.clone(),
            false,
        ), // 10 chars, 11 bytes
        (name.clone(), s("Y"), uri.clone(), true),
        (name.clone(), "S".repeat(10), uri.clone(), true),
        (
            name.clone(),
            format!("{}·", "S".repeat(8)),
            uri.clone(),
            true,
        ), // 10 bytes
        (name.clone(), s("POW-YES"), uri.clone(), true),
    ]);
}

/// The bytes allowed after `TOKEN_URI_PREFIX` (§7.6 check 2), in an order with no `..`.
const URI_TAIL_CHARSET: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-";

/// `TOKEN_URI_PREFIX` + a tail of `total - 33` allowed bytes cycling through every allowed byte.
fn uri_mixed(total: usize) -> String {
    let tail: String = URI_TAIL_CHARSET
        .chars()
        .cycle()
        .take(total - TOKEN_URI_PREFIX.len())
        .collect();
    format!("{TOKEN_URI_PREFIX}{tail}")
}

/// §7.6 check 2 rule for the part after the prefix (test-side model, used only to self-check the
/// case lists below).
fn plain_file_name(t: &str) -> bool {
    !t.is_empty()
        && !t.contains("..")
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

#[test]
fn uri_length_bounds() {
    let name = s("Cervinia YES · 30cm Dec 5");
    let sym = s("POW-YES");
    let pad = |total: usize| {
        format!(
            "{TOKEN_URI_PREFIX}{}",
            "u".repeat(total - TOKEN_URI_PREFIX.len())
        )
    };
    assert_eq!(pad(200).len(), 200);
    assert_eq!(uri_mixed(200).len(), 200);
    assert_eq!(uri_mixed(201).len(), 201);
    assert!(plain_file_name(&uri_mixed(201)[TOKEN_URI_PREFIX.len()..]));
    assert_eq!(uri_of("a").len(), 34);
    check_cases(&[
        (name.clone(), sym.clone(), s(""), false),
        (name.clone(), sym.clone(), s("h"), false),
        // v0.10 check 2: the rest after the prefix must be non-empty, so the bare prefix fails.
        (name.clone(), sym.clone(), s(TOKEN_URI_PREFIX), false),
        (name.clone(), sym.clone(), pad(201), false),
        (name.clone(), sym.clone(), uri_mixed(201), false),
        (name.clone(), sym.clone(), pad(300), false),
        // 200 bytes, but the last byte is not allowed.
        (name.clone(), sym.clone(), format!("{}/", pad(199)), false),
        // Shortest valid URI: the prefix plus one allowed byte (34 bytes).
        (name.clone(), sym.clone(), uri_of("a"), true),
        (name.clone(), sym.clone(), pad(34), true),
        (name.clone(), sym.clone(), pad(200), true),
        (name.clone(), sym.clone(), uri_mixed(200), true),
        (
            name.clone(),
            sym.clone(),
            uri_mixed(33 + URI_TAIL_CHARSET.len()),
            true,
        ),
        (
            name.clone(),
            sym.clone(),
            format!("{TOKEN_URI_PREFIX}{}.json", Keypair::new().pubkey()),
            true,
        ),
    ]);
}

/// v0.10 §7.6 check 2: after the prefix only a plain file name (`A–Z a–z 0–9 . _ -`, no `..`) is
/// accepted, so a label can only name a file directly inside `/brand/tokens/`. Failures are checked
/// on the create branch (fresh labels) and on the update branch (after a valid label exists).
#[test]
fn uri_tail_must_be_a_plain_file_name() {
    let name = s("Cervinia YES · 30cm Dec 5");
    let sym = s("POW-YES");
    let bad_tails = [
        "../x.json",
        "a/b.json",
        "a.json?x",
        "a#b",
        "%2e%2e/x",
        "a\\b",
        "a b.json",
        "é.json",
        "a..json",
        // more of the same rule
        "..",
        "...",
        "a..",
        "..a",
        "a/",
        "/a.json",
        "./a.json",
        "a\0",
        "a\n",
        "a\tb",
        "a+b",
        "a~b",
        "a:b",
        "a@b",
        "a=b",
        "a&b",
        "a,b",
        "a;b",
        "a!b",
        "a*b",
        "a'b",
        "a\"b",
        "a(b)",
        "a[b]",
        "a{b}",
        "a|b",
        "a^b",
        "a`b",
        "a<b>",
        "a$b",
        "a.json\u{7f}",
        "a\u{a0}b",
        "\u{2024}\u{2024}x", // one-dot leader (not ASCII '.')
    ];
    let good_tails = [
        "powusd.json".to_string(),
        format!("{}.json", Keypair::new().pubkey()),
        "a_b-c.d".to_string(),
        "A.JSON".to_string(),
        "a.b.c".to_string(),
        "-".to_string(),
        "_".to_string(),
        "0".to_string(),
    ];
    for t in bad_tails {
        assert!(!plain_file_name(t), "self-check: {t:?} breaks the rule");
    }
    for t in &good_tails {
        assert!(plain_file_name(t), "self-check: {t:?} follows the rule");
    }
    let bad: Vec<(String, String, String, bool)> = bad_tails
        .iter()
        .map(|t| (name.clone(), sym.clone(), uri_of(t), false))
        .collect();
    // Create branch: nothing labelled yet.
    check_cases(&bad);
    // Update branch: a valid label first, then every bad tail, then the other valid tails.
    let mut cases = vec![(name.clone(), sym.clone(), uri_of("powusd.json"), true)];
    cases.extend(bad.iter().cloned());
    cases.extend(
        good_tails
            .iter()
            .map(|t| (name.clone(), sym.clone(), uri_of(t), true)),
    );
    check_cases(&cases);
}

#[test]
fn uri_must_start_with_the_exact_prefix() {
    let name = s("Cervinia YES · 30cm Dec 5");
    let sym = s("POW-YES");
    let bad = [
        "http://pow.markets/brand/tokens/a.json",
        "https://POW.markets/brand/tokens/a.json",
        "https://pow.Markets/brand/tokens/a.json",
        "HTTPS://pow.markets/brand/tokens/a.json",
        "https://pow.markets.example.com/brand/tokens/a.json",
        "https://pow.markets.example.com/",
        "https://evil.example/https://pow.markets/brand/tokens/a.json",
        "https://pow.markets/brand/tokens", // prefix without the trailing slash
        "https://pow.markets/brand/tokensX/a.json",
        "https://pow.markets/brand/token/a.json",
        "https://pow.markets/brand/Tokens/a.json",
        "https://pow.markets/brand/a.json",
        "https://pow.markets/",
        " https://pow.markets/brand/tokens/a.json",
        "https://www.pow.markets/brand/tokens/a.json",
        "https://pow.markets:443/brand/tokens/a.json",
        "https://pow.markets//brand/tokens/a.json",
        "ipfs://pow.markets/brand/tokens/a.json",
    ];
    let mut cases: Vec<(String, String, String, bool)> = bad
        .iter()
        .map(|u| (name.clone(), sym.clone(), s(u), false))
        .collect();
    // Every strict prefix of TOKEN_URI_PREFIX fails (the bare prefix too, see `uri_length_bounds`);
    // the prefix plus a plain file name passes.
    for n in 1..TOKEN_URI_PREFIX.len() {
        cases.push((name.clone(), sym.clone(), s(&TOKEN_URI_PREFIX[..n]), false));
    }
    cases.push((name, sym, uri_of("ok.json"), true));
    check_cases(&cases);
}

// =============================================================================================
// Account checks: mint, market, metadata, programs, kind
// =============================================================================================

#[test]
fn mint_of_another_kind_of_the_same_market_fails() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        for other in ALL_KINDS.into_iter().filter(|o| *o != kind) {
            let wrong = other.mint(&mk);
            let mut a = SetTokenMetadataAccounts::new(env.admin.pubkey(), &mk, kind);
            a.mint = wrong;
            a.metadata = metadata_pda(&wrong); // consistent with the mint passed
            let label = SetTokenMetadataArgs::conventional(&mk, kind);
            let admin = env.admin.insecure_clone();
            let snap = snap0(&env);
            let r = env.label_with(&a, &label, &[&admin]);
            rejected(
                &env,
                &r,
                None,
                &snap,
                &format!("kind {kind:?} with the {other:?} mint"),
            );
            assert!(env.metadata_of(&wrong).is_none());
        }
    }
}

/// Review (v0.10): the same six wrong-kind combinations once all three labels exist (update
/// branch). Each must fail and leave every label byte-identical.
#[test]
fn mint_of_another_kind_fails_on_the_update_branch_too() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(&mut env, &mk, &a, &[], &format!("create {kind:?}"));
    }
    let admin = env.admin.insecure_clone();
    let mut combos = 0;
    for kind in ALL_KINDS {
        for other in ALL_KINDS.into_iter().filter(|o| *o != kind) {
            let wrong = other.mint(&mk);
            let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind);
            a.mint = wrong;
            a.metadata = metadata_pda(&wrong); // the (existing) label of the mint passed
            let label = args(kind, "Hijacked label", "HIJACK", &uri_of("hijack.json"));
            let snap = snap0(&env);
            let r = env.label_with(&a, &label, &[&admin]);
            rejected(
                &env,
                &r,
                None,
                &snap,
                &format!("update: kind {kind:?} with the {other:?} mint and its metadata"),
            );
            combos += 1;
        }
    }
    assert_eq!(combos, 6);
    for kind in ALL_KINDS {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        let mint = kind.mint(&mk);
        env.metadata_of(&mint).unwrap().assert_label(
            &mk.market,
            &mint,
            &a.name,
            &a.symbol,
            &a.uri,
            "labels unchanged after the wrong-kind calls",
        );
    }
}

#[test]
fn mint_of_another_market_fails_both_ways() {
    let (mut env, m0) = labels_env();
    let m1 = env.create_market_default();
    let admin = env.admin.insecure_clone();
    for kind in ALL_KINDS {
        for (market, mint_of) in [(m0, m1), (m1, m0)] {
            let mint = kind.mint(&mint_of);
            let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &market, kind);
            a.mint = mint;
            a.metadata = metadata_pda(&mint);
            let snap = snap0(&env);
            let r = env.label_with(
                &a,
                &SetTokenMetadataArgs::conventional(&mint_of, kind),
                &[&admin],
            );
            rejected(
                &env,
                &r,
                None,
                &snap,
                &format!(
                    "market {} with market {}'s {kind:?} mint",
                    market.id, mint_of.id
                ),
            );
            assert!(env.metadata_of(&mint).is_none());
        }
    }
    // Each market still labels its own mints.
    for mk in [m0, m1] {
        for kind in ALL_KINDS {
            label_ok(
                &mut env,
                &mk,
                &SetTokenMetadataArgs::conventional(&mk, kind),
                &[],
                "own",
            );
        }
    }
}

#[test]
fn random_mints_fail_even_with_the_market_pda_as_mint_authority() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    let random = env.create_mint(TOKEN_PROGRAM_ID, USDC_DECIMALS);
    // A look-alike mint whose mint authority is the market PDA (Metaplex alone would accept it).
    let lookalike = Keypair::new().pubkey();
    env.put_account(
        lookalike,
        TOKEN_PROGRAM_ID,
        pack_mint(Some(mk.market), 0, USDC_DECIMALS, None),
    );
    let usdc = env.usdc_mint;
    for kind in ALL_KINDS {
        for (what, mint) in [
            ("random", random),
            ("look-alike", lookalike),
            ("USDC", usdc),
        ] {
            let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind);
            a.mint = mint;
            a.metadata = metadata_pda(&mint);
            let snap = snap0(&env);
            let r = env.label_with(
                &a,
                &SetTokenMetadataArgs::conventional(&mk, kind),
                &[&admin],
            );
            rejected(&env, &r, None, &snap, &format!("{what} mint as {kind:?}"));
            assert!(
                env.svm.get_account(&metadata_pda(&mint)).is_none(),
                "{what}: no metadata"
            );
        }
    }
}

#[test]
fn forged_market_account_fails() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    let forged = env.forge_market_copy(&mk, |_| {});
    let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, TokenKind::Yes);
    a.market = forged;
    let snap = snap0(&env);
    let r = env.label_with(
        &a,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
        &[&admin],
    );
    rejected(&env, &r, None, &snap, "forged market copy");
}

#[test]
fn wrong_metadata_address_fails() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    let other_market = env.create_market_default();
    // An existing label of another mint must not be overwritten through the wrong address.
    label_ok(
        &mut env,
        &mk,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::No),
        &[],
        "NO label",
    );
    for kind in [TokenKind::Yes, TokenKind::Lp] {
        let mint = kind.mint(&mk);
        let wrong = [
            (
                "metadata PDA of the NO mint (exists)",
                metadata_pda(&mk.no_mint),
            ),
            (
                "metadata PDA of another market's mint",
                metadata_pda(&kind.mint(&other_market)),
            ),
            ("random address", Keypair::new().pubkey()),
            (
                "same seeds under pow_markets",
                Address::find_program_address(
                    &[
                        b"metadata",
                        TOKEN_METADATA_PROGRAM_ID.as_ref(),
                        mint.as_ref(),
                    ],
                    &PROGRAM_ID,
                )
                .0,
            ),
            ("the mint itself", mint),
            ("the market", mk.market),
        ];
        for (what, md) in wrong {
            let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind);
            a.metadata = md;
            let snap = snap0(&env);
            let r = env.label_with(
                &a,
                &SetTokenMetadataArgs::conventional(&mk, kind),
                &[&admin],
            );
            rejected(&env, &r, None, &snap, &format!("{kind:?}: {what}"));
        }
    }
}

#[test]
fn fake_metaplex_program_fails() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    // A byte-identical copy of Metaplex deployed at another address.
    let fake = Keypair::new().pubkey();
    let bytes = std::fs::read(metaplex_fixture_path()).unwrap();
    env.svm.add_program(fake, &bytes).unwrap();
    let fake_pda = |mint: &Address| {
        Address::find_program_address(&[b"metadata", fake.as_ref(), mint.as_ref()], &fake).0
    };
    for kind in ALL_KINDS {
        let mint = kind.mint(&mk);
        let cases = [
            (
                "Metaplex copy, real metadata PDA",
                fake,
                metadata_pda(&mint),
            ),
            ("Metaplex copy, its own metadata PDA", fake, fake_pda(&mint)),
            ("pow_markets", PROGRAM_ID, metadata_pda(&mint)),
            ("SPL Token", TOKEN_PROGRAM_ID, metadata_pda(&mint)),
            ("System", SYSTEM_PROGRAM_ID, metadata_pda(&mint)),
            (
                "random non-program",
                Keypair::new().pubkey(),
                metadata_pda(&mint),
            ),
        ];
        for (what, program, md) in cases {
            let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind);
            a.token_metadata_program = program;
            a.metadata = md;
            let snap = snap0(&env);
            let r = env.label_with(
                &a,
                &SetTokenMetadataArgs::conventional(&mk, kind),
                &[&admin],
            );
            rejected(&env, &r, None, &snap, &format!("{kind:?}: {what}"));
            assert!(env.svm.get_account(&fake_pda(&mint)).is_none());
        }
    }
}

#[test]
fn wrong_system_program_fails() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    for program in [TOKEN_PROGRAM_ID, PROGRAM_ID, Keypair::new().pubkey()] {
        let mut a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, TokenKind::Yes);
        a.system_program = program;
        let snap = snap0(&env);
        let r = env.label_with(
            &a,
            &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
            &[&admin],
        );
        rejected(
            &env,
            &r,
            None,
            &snap,
            &format!("system_program = {program}"),
        );
    }
}

#[test]
fn unknown_kind_byte_fails() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.insecure_clone();
    for byte in [3u8, 4, 128, 255] {
        for kind in ALL_KINDS {
            let a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind);
            let c = SetTokenMetadataArgs::conventional(&mk, kind);
            let ix = set_market_token_metadata_ix_raw(&a, byte, &c.name, &c.symbol, &c.uri);
            let snap = snap0(&env);
            let r = env.send(&[ix], &[&admin]);
            rejected(
                &env,
                &r,
                None,
                &snap,
                &format!("kind byte {byte} with the {kind:?} mint"),
            );
        }
    }
    // Truncated data (no strings) also fails.
    let a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, TokenKind::Yes);
    let mut ix = set_market_token_metadata_ix_raw(&a, 0, "a", "b", &uri_of("a.json"));
    ix.data.truncate(9);
    let snap = snap0(&env);
    let r = env.send(&[ix], &[&admin]);
    rejected(&env, &r, None, &snap, "truncated args");
}

#[test]
fn without_the_metaplex_program_the_call_fails() {
    let (mut env, mk) = Env::with_market(); // fixture NOT loaded
    let snap = snap0(&env);
    let r = env.try_label(
        &mk,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
    );
    rejected(&env, &r, None, &snap, "Metaplex not loaded");
}

#[test]
fn admin_short_of_sol_fails_then_succeeds_when_funded() {
    let (mut env, mk) = labels_env();
    let admin = env.admin.pubkey();
    let mut acc = env.account(&admin);
    acc.lamports = 1_000_000; // covers the tx fee, not the metadata rent + Metaplex fee
    env.svm.set_account(admin, acc).unwrap();
    let a = SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes);
    let r = env.try_label(&mk, &a);
    assert_fails(&r, &ctx("admin short of SOL"));
    assert!(env.metadata_of(&mk.yes_mint).is_none());
    env.check_invariants();
    env.svm.airdrop(&admin, 10_000_000_000).unwrap();
    label_ok(&mut env, &mk, &a, &[], "after funding");
}

// =============================================================================================
// Labels never affect money (§2, §8.15: "No instruction reads a metadata account")
// =============================================================================================

#[test]
fn labelled_and_unlabelled_markets_behave_identically_through_a_full_lifecycle() {
    let run = |labelled: bool| -> Vec<(PoolSnap, u64, u64, u64)> {
        let (mut env, mk, admin_w) = Env::resolution_market();
        env.load_token_metadata_program();
        let mut trace = Vec::new();
        let label_all = |env: &mut Env, tag: &str| {
            if labelled {
                for kind in ALL_KINDS {
                    let a = args(
                        kind,
                        &format!("{tag} {}", kind.side_label()),
                        "POW",
                        &uri_of(tag),
                    );
                    label_ok(env, &mk, &a, &[], tag);
                }
            }
        };
        label_all(&mut env, "seeded");
        let t = env.new_wallet(&mk, 40 * USDC);
        env.do_mint_set(&t, &mk, 4 * USDC);
        label_all(&mut env, "after-mint-set");
        env.do_buy(&t, &mk, Side::Yes, 6 * USDC, 0);
        env.do_sell(&t, &mk, Side::No, USDC, u64::MAX);
        env.do_add(&t, &mk, 3 * USDC, 0, u64::MAX, u64::MAX);
        label_all(&mut env, "after-trades");
        env.propose_yes_now(&mk);
        label_all(&mut env, "proposed");
        env.finalize_at_deadline(&mk);
        label_all(&mut env, "finalized");
        let lp = env.balance(&t.lp);
        env.do_remove(&t, &mk, lp, 0, 0);
        env.redeem_all(&t, &mk);
        env.redeem_all(&admin_w, &mk);
        label_all(&mut env, "redeemed");
        let mut pool = env.pool_snap(&mk);
        pool.config_raw.clear(); // holds the random admin / mint keys
        trace.push((
            pool,
            env.balance(&t.usdc),
            env.balance(&admin_w.usdc),
            env.fee_vault_balance(),
        ));
        env.check_invariants();
        trace
    };
    // Market PDAs are deterministic, so the Market accounts compare directly.
    let plain = run(false);
    let labelled = run(true);
    assert_eq!(plain, labelled, "labels change no amount anywhere");
}

// =============================================================================================
// Compute units and transaction size (reported numbers)
// =============================================================================================

#[test]
fn compute_units_of_create_and_update_are_reported_and_under_200k() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        let create = label_ok(&mut env, &mk, &a, &[], "create").compute_units_consumed;
        let mut b = a.clone();
        b.name = format!("{} upd", kind.side_label());
        let update = label_ok(&mut env, &mk, &b, &[], "update").compute_units_consumed;
        println!(
            "CU set_market_token_metadata {kind:?}: create {create}, update {update} \
             (incl. the ~150 CU compute-budget instruction)"
        );
        assert!(create < 200_000, "create used {create} CU");
        assert!(update < 200_000, "update used {update} CU");
    }
}

fn build_tx(env: &Env, ixs: &[Instruction], signers: &[&Keypair]) -> Transaction {
    let mut all = vec![compute_limit_ix(1_400_000)];
    all.extend_from_slice(ixs);
    Transaction::new_signed_with_payer(
        &all,
        Some(&signers[0].pubkey()),
        signers,
        env.svm.latest_blockhash(),
    )
}

/// `create_market` (with `resort`) and the three label instructions for the new market.
struct OneTx {
    env: Env,
    mk: MarketKeys,
    admin: Keypair,
    ixs: Vec<Instruction>,
    labels: Vec<SetTokenMetadataArgs>,
}

fn one_tx_case(resort: &str, name_of: impl Fn(TokenKind) -> String) -> OneTx {
    let mut env = Env::ready();
    env.load_token_metadata_program();
    let admin = env.admin.insecure_clone();
    let mut margs = default_market_args(env.config().next_market_id);
    margs.resort = resort.to_string();
    margs.rules_hash = sha256(placeholder_rules_text(&margs).as_bytes());
    let mk = MarketKeys::derive(margs.market_id);
    let mut ixs = vec![create_market_ix(
        &CreateMarketAccounts::new(admin.pubkey(), env.usdc_mint, &mk),
        &margs,
    )];
    let labels: Vec<SetTokenMetadataArgs> = ALL_KINDS
        .iter()
        .map(|&k| {
            let name = name_of(k);
            assert!(name.len() <= MAX_TOKEN_NAME_LEN);
            args(
                k,
                &name,
                &format!("POW-{}", k.side_label()),
                &format!("{TOKEN_URI_PREFIX}{}.json", k.mint(&mk)),
            )
        })
        .collect();
    for l in &labels {
        let a = SetTokenMetadataAccounts::new(admin.pubkey(), &mk, l.kind);
        ixs.push(set_market_token_metadata_ix(&a, l));
    }
    env.svm.expire_blockhash();
    OneTx {
        env,
        mk,
        admin,
        ixs,
        labels,
    }
}

impl OneTx {
    /// Records the market for the invariant checks and verifies the three labels.
    fn finish(mut self, ctx: &str) {
        let env = &mut self.env;
        env.markets.push(self.mk);
        let p = MarketParams::of(&env.market(&self.mk)).bytes();
        env.params.push((self.mk.market, p));
        for l in &self.labels {
            let mint = l.kind.mint(&self.mk);
            env.metadata_of(&mint).expect("label created").assert_label(
                &self.mk.market,
                &mint,
                &l.name,
                &l.symbol,
                &l.uri,
                ctx,
            );
        }
        assert_eq!(env.market(&self.mk).status, MarketStatus::Created);
        env.check_invariants();
    }
}

/// The admin tool sends `create_market` together with the three label instructions when it fits
/// (§7.6 "Admin tool"). Typical market: resort "Cervinia", conventional names
/// ("Cervinia YES · 30cm Dec 5"), symbols and URIs (mint base58).
#[test]
fn create_market_plus_three_conventional_labels_fit_in_one_transaction() {
    let mut c = one_tx_case("Cervinia", |k| {
        format!("Cervinia {} · 30cm Dec 5", k.side_label())
    });
    let tx = build_tx(&c.env, &c.ixs, &[&c.admin]);
    let size = legacy_tx_size(&tx);
    println!(
        "typical create_market + 3 labels in one legacy tx: {size} bytes (limit \
         {PACKET_DATA_SIZE}), {} account keys",
        tx.message.account_keys.len()
    );
    assert!(size <= PACKET_DATA_SIZE, "typical case fits: {size} bytes");
    let r = c.env.svm.send_transaction(tx);
    assert_ok(&r, "create_market + 3 labels in one tx");
    println!(
        "typical create_market + 3 labels in one tx: {} CU",
        r.as_ref().unwrap().compute_units_consumed
    );
    c.finish("one tx");
}

/// Worst case (32-byte resort, 32-byte names): measure the one-transaction size; when it does not
/// fit, `create_market` goes first and the three labels follow in a second transaction, which must
/// always fit.
#[test]
fn worst_case_create_market_plus_three_labels_and_the_two_transaction_fallback() {
    let resort = "Saint-Martin-de-Belleville Les M"; // 32 bytes
    assert_eq!(resort.len(), MAX_RESORT_LEN);
    let mut c = one_tx_case(resort, |k| {
        let base = format!("Saint-Mar {} · 30cm Dec 25", k.side_label());
        format!("{base}{}", "x".repeat(MAX_TOKEN_NAME_LEN - base.len()))
    });
    let tx = build_tx(&c.env, &c.ixs, &[&c.admin]);
    let size = legacy_tx_size(&tx);
    println!("worst-case create_market + 3 labels in one legacy tx: {size} bytes");
    if size <= PACKET_DATA_SIZE {
        assert_ok(&c.env.svm.send_transaction(tx), "worst case in one tx");
    } else {
        println!("worst case DOES NOT FIT in one tx: two transactions needed");
        let admin = c.admin.insecure_clone();
        let create = c.ixs[0].clone();
        assert_ok(&c.env.send(&[create], &[&admin]), "create_market alone");
        let tx2 = build_tx(&c.env, &c.ixs[1..], &[&admin]);
        let size2 = legacy_tx_size(&tx2);
        println!("worst-case three labels in a second tx: {size2} bytes");
        assert!(size2 <= PACKET_DATA_SIZE, "three labels alone always fit");
        let r = c.env.svm.send_transaction(tx2);
        assert_ok(&r, "three labels in a second tx");
        println!(
            "three labels in one tx: {} CU",
            r.as_ref().unwrap().compute_units_consumed
        );
    }
    c.finish("worst case");
}

// =============================================================================================
// Error numbers (review, v0.10)
// =============================================================================================

/// Every `PowError` keeps the number of its place in the spec's lists (§7.1, §7.3, §7.4, §7.5,
/// §7.6, each appended after the previous one): `InstructionError::Custom(6000 + index)`.
/// `assert_err` / `assert_err_any` / `assert_fails_with_one_of` (common.rs) check the number of
/// every error the suite triggers; this test pins the list itself and the v0.10 error on-chain.
#[test]
fn error_numbers_follow_the_spec_order_and_invalid_token_metadata_is_last() {
    assert_eq!(
        POW_ERRORS.len(),
        38,
        "18 + 2 + 15 + 2 + 1 errors in the spec"
    );
    let mut names = POW_ERRORS.to_vec();
    names.sort_unstable();
    names.dedup();
    assert_eq!(names.len(), POW_ERRORS.len(), "error names are unique");
    for (i, n) in POW_ERRORS.iter().enumerate() {
        assert_eq!(pow_error_code(n), Some(6000 + i as u32), "{n}");
    }
    // The first and last error of every spec list.
    for (name, code) in [
        ("Unauthorized", 6000),
        ("InvalidSources", 6017),
        ("AmountTooSmall", 6018),
        ("QuoteFailed", 6019),
        ("FeeTooLow", 6020),
        ("UnexpectedInstruction", 6034),
        ("RulingTimeoutNotReached", 6035),
        ("RulingTimeoutPassed", 6036),
        ("InvalidTokenMetadata", 6037),
    ] {
        assert_eq!(pow_error_code(name), Some(code), "{name}");
    }
    assert_eq!(POW_ERRORS.last(), Some(&"InvalidTokenMetadata"));
    assert_eq!(POW_ERRORS[POW_ERRORS.len() - 2], "RulingTimeoutPassed");

    // On-chain: create branch.
    let (mut env, mk) = labels_env();
    for (what, a) in [
        (
            "empty name",
            args(TokenKind::Yes, "", "POW-YES", &uri_of("a.json")),
        ),
        (
            "symbol too long",
            args(TokenKind::No, "N", &"S".repeat(11), &uri_of("a.json")),
        ),
        (
            "bad prefix",
            args(TokenKind::Lp, "N", "S", "https://evil.example/a.json"),
        ),
        (
            "bad file name",
            args(TokenKind::Yes, "N", "S", &uri_of("../a.json")),
        ),
    ] {
        let snap = snap0(&env);
        let r = env.try_label(&mk, &a);
        assert_custom_code(&r, "InvalidTokenMetadata", 6037, &ctx(what));
        rejected(&env, &r, Some("InvalidTokenMetadata"), &snap, what);
    }
    let attacker = env.funded_keypair();
    let acc = SetTokenMetadataAccounts::new(attacker.pubkey(), &mk, TokenKind::Yes);
    let r = env.label_with(
        &acc,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
        &[&attacker],
    );
    assert_custom_code(&r, "Unauthorized", 6000, &ctx("non-admin"));

    // On-chain: update branch.
    label_ok(
        &mut env,
        &mk,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
        &[],
        "create",
    );
    let r = env.try_label(
        &mk,
        &args(TokenKind::Yes, "N", "S", &"x".repeat(MAX_TOKEN_URI_LEN + 1)),
    );
    assert_custom_code(&r, "InvalidTokenMetadata", 6037, &ctx("update, bad uri"));
    let r = env.label_with(
        &acc,
        &SetTokenMetadataArgs::conventional(&mk, TokenKind::Yes),
        &[&attacker],
    );
    assert_custom_code(&r, "Unauthorized", 6000, &ctx("update, non-admin"));
}

// =============================================================================================
// Audit (v0.10)
// =============================================================================================

/// Auditor: extra `remaining_accounts` (the vault, SPL Token, the market as writable, the pools,
/// `lp_locked`, the fee vault, a user's USDC account) appended to the instruction. The call may
/// succeed (then every money account is byte-identical and only the label changed) or fail (then
/// nothing changed at all). Both branches.
#[test]
fn extra_remaining_accounts_never_touch_money() {
    let (mut env, mk, extra) = trading_env();
    let admin = env.admin.insecure_clone();
    let fee_vault = fee_vault_pda().0;
    for round in ["create", "update"] {
        for kind in ALL_KINDS {
            let mut a = SetTokenMetadataArgs::conventional(&mk, kind);
            if round == "update" {
                a.name = format!("{} relabelled", kind.side_label());
            }
            let mint = kind.mint(&mk);
            let md = metadata_pda(&mint);
            let mut ix = set_market_token_metadata_ix(
                &SetTokenMetadataAccounts::new(admin.pubkey(), &mk, kind),
                &a,
            );
            ix.accounts.extend([
                AccountMeta::new(mk.vault, false),
                AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
                AccountMeta::new(mk.market, false),
                AccountMeta::new(mk.pool_yes, false),
                AccountMeta::new(mk.pool_no, false),
                AccountMeta::new(mk.lp_locked, false),
                AccountMeta::new(fee_vault, false),
                AccountMeta::new(extra[0], false),
            ]);
            let money = env.label_snapshot(Some(md), &extra);
            let all = env.label_snapshot(None, &extra);
            let what = format!("{round} {kind:?} with extra remaining accounts");
            let r = env.send(&[ix], &[&admin]);
            if r.is_ok() {
                println!("{what}: accepted");
                env.metadata_of(&mint).expect("label").assert_label(
                    &mk.market,
                    &mint,
                    &a.name,
                    &a.symbol,
                    &a.uri,
                    &ctx(&what),
                );
                assert_eq!(
                    env.label_snapshot(Some(md), &extra),
                    money,
                    "{what}: every money account byte-identical"
                );
                env.check_invariants();
            } else {
                println!("{what}: rejected");
                assert_fails(&r, &ctx(&what));
                assert_eq!(
                    env.label_snapshot(None, &extra),
                    all,
                    "{what}: nothing changed"
                );
                env.check_invariants();
                // The plain call still works (and gives the next round its label).
                label_ok(&mut env, &mk, &a, &extra, &format!("{what}, then plain"));
            }
        }
    }
}

/// Writes at the metadata PDA of `mint` a Metaplex metadata account made by hand: a real account
/// created by calling Metaplex directly for a throw-away 6-decimals mint, with `update_authority`
/// and `mint` patched in (and the edition nonce of `mint`, as Metaplex would have stored it).
fn hand_made_metadata(
    env: &mut Env,
    mint: &Address,
    update_authority: &Address,
    name: &str,
    symbol: &str,
    uri: &str,
) {
    let auth = env.funded_keypair();
    let template_mint = Keypair::new().pubkey();
    env.put_account(
        template_mint,
        TOKEN_PROGRAM_ID,
        pack_mint(Some(auth.pubkey()), 0, USDC_DECIMALS, None),
    );
    let ix = metaplex_create_v3_ix(
        template_mint,
        auth.pubkey(),
        auth.pubkey(),
        auth.pubkey(),
        name,
        symbol,
        uri,
    );
    assert_ok(
        &env.send(&[ix], &[&auth]),
        "direct Metaplex create (template)",
    );
    let mut acc = env.account(&metadata_pda(&template_mint));
    let view = MetadataView::decode(&acc.data);
    assert!(view.creators.is_none(), "template has no creators");
    acc.data[1..33].copy_from_slice(&update_authority.to_bytes());
    acc.data[33..65].copy_from_slice(&mint.to_bytes());
    let edition_bump = Address::find_program_address(
        &[
            b"metadata",
            TOKEN_METADATA_PROGRAM_ID.as_ref(),
            mint.as_ref(),
            b"edition",
        ],
        &TOKEN_METADATA_PROGRAM_ID,
    )
    .1;
    if view.edition_nonce.is_some() {
        // key, update_authority, mint, name, symbol, uri, seller fee, creators (None),
        // primary_sale_happened, is_mutable, then the edition_nonce tag.
        let off = 1
            + 32
            + 32
            + (4 + view.name.len())
            + (4 + view.symbol.len())
            + (4 + view.uri.len())
            + 2
            + 1
            + 1
            + 1;
        assert_eq!(acc.data[off], 1, "edition_nonce tag at offset {off}");
        acc.data[off + 1] = edition_bump;
    }
    env.svm.set_account(metadata_pda(mint), acc).unwrap();
    let got = env.metadata_of(mint).expect("hand-made metadata");
    assert_eq!(got.update_authority, *update_authority);
    assert_eq!(got.mint, *mint);
    assert_eq!(got.name_trimmed(), name);
    assert_eq!(got.symbol_trimmed(), symbol);
    assert_eq!(got.uri_trimmed(), uri);
    assert!(got.is_mutable);
    if view.edition_nonce.is_some() {
        assert_eq!(got.edition_nonce, Some(edition_bump));
    }
}

/// Auditor: a label seeded outside the program (as Metaplex's seed authority would: update
/// authority = the market PDA, mutable, other name / uri). The instruction takes the update branch
/// (no new rent, only the tx fee) and overwrites it.
#[test]
fn label_seeded_outside_the_program_is_overwritten_through_the_update_branch() {
    let (mut env, mk) = labels_env();
    for kind in ALL_KINDS {
        let mint = kind.mint(&mk);
        hand_made_metadata(
            &mut env,
            &mint,
            &mk.market,
            "Seeded by someone else",
            "SEED",
            &uri_of("seeded.json"),
        );
        env.check_invariants();
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        // label_ok sees existing data, so it asserts the update-branch effects.
        label_ok(
            &mut env,
            &mk,
            &a,
            &[],
            &format!("overwrite seeded {kind:?}"),
        );
    }
}

/// Auditor: a metadata account whose update authority is not the market PDA (a real label with
/// the field patched). The call fails and changes nothing; the market's money paths (`mint_set`,
/// `merge_set`, `buy`) still work, because no instruction reads a metadata account (§8.15).
#[test]
fn label_with_a_foreign_update_authority_fails_and_money_paths_still_work() {
    let (mut env, mk, mut extra) = trading_env();
    for kind in ALL_KINDS {
        let a = SetTokenMetadataArgs::conventional(&mk, kind);
        label_ok(&mut env, &mk, &a, &extra, &format!("create {kind:?}"));
    }
    let foreign = env.funded_keypair();
    for kind in ALL_KINDS {
        let mint = kind.mint(&mk);
        let md = metadata_pda(&mint);
        let mut acc = env.account(&md);
        acc.data[1..33].copy_from_slice(&foreign.pubkey().to_bytes());
        env.svm.set_account(md, acc).unwrap();
        env.foreign_labels.push(md);
        assert_eq!(
            env.metadata_of(&mint).unwrap().update_authority,
            foreign.pubkey()
        );
    }
    for kind in ALL_KINDS {
        let snap = env.label_snapshot(None, &extra);
        let r = env.try_label(
            &mk,
            &args(kind, "Relabel attempt", "POW-R", &uri_of("relabel.json")),
        );
        assert_fails(&r, &ctx(&format!("foreign update authority {kind:?}")));
        assert_eq!(
            env.label_snapshot(None, &extra),
            snap,
            "{kind:?}: nothing changed"
        );
        env.check_invariants();
    }
    let labels: Vec<_> = ALL_KINDS
        .iter()
        .map(|k| env.account(&metadata_pda(&k.mint(&mk))))
        .collect();

    let t = env.new_wallet(&mk, 10 * USDC);
    extra.extend_from_slice(&[t.usdc, t.yes, t.no, t.lp]);
    let usdc0 = env.balance(&t.usdc);
    env.do_mint_set(&t, &mk, 3 * USDC);
    assert_eq!(env.balance(&t.yes), 3 * USDC);
    assert_eq!(env.balance(&t.no), 3 * USDC);
    assert_ok(&env.try_merge_set_w(&t, &mk, 2 * USDC), "merge_set");
    env.check_after_step();
    assert_eq!(env.balance(&t.yes), USDC);
    assert_eq!(env.balance(&t.no), USDC);
    assert_eq!(env.balance(&t.usdc), usdc0 - USDC);
    env.do_buy(&t, &mk, Side::Yes, USDC, 0);
    let after: Vec<_> = ALL_KINDS
        .iter()
        .map(|k| env.account(&metadata_pda(&k.mint(&mk))))
        .collect();
    assert_eq!(
        after, labels,
        "money paths never touch the metadata accounts"
    );
    env.check_invariants();
}
