//! SPEC §7.1 `set_paused` (and §4 pause rules).

use crate::common::*;
use solana_signer::Signer;

/// Config bytes with the `paused` flag masked out, to prove "nothing else changes".
fn config_without_paused(env: &Env) -> ConfigState {
    let mut c = env.config();
    c.paused = false;
    c
}

#[test]
fn set_paused_true_then_false_changes_only_the_flag() {
    let mut env = Env::ready();
    env.create_market_default();
    let before = config_without_paused(&env);
    let raw_len = env.raw_data(&config_pda().0).len();

    assert_ok(&env.try_set_paused(true), "set_paused(true)");
    assert!(env.config().paused);
    assert_eq!(config_without_paused(&env), before, "only `paused` changes");
    assert_eq!(env.raw_data(&config_pda().0).len(), raw_len);
    env.check_invariants();

    assert_ok(&env.try_set_paused(false), "set_paused(false)");
    assert!(!env.config().paused);
    assert_eq!(config_without_paused(&env), before);
    env.check_invariants();
}

#[test]
fn set_paused_is_idempotent() {
    let mut env = Env::ready();
    let before = env.raw_data(&config_pda().0);
    assert_ok(
        &env.try_set_paused(false),
        "set_paused(false) when not paused",
    );
    assert_eq!(
        env.raw_data(&config_pda().0),
        before,
        "setting the current value changes nothing"
    );

    assert_ok(&env.try_set_paused(true), "set_paused(true)");
    let paused_bytes = env.raw_data(&config_pda().0);
    // Works while paused, and is idempotent.
    assert_ok(&env.try_set_paused(true), "set_paused(true) while paused");
    assert_eq!(env.raw_data(&config_pda().0), paused_bytes);
    assert!(env.config().paused);
    assert_ok(&env.try_set_paused(false), "set_paused(false) while paused");
    assert!(!env.config().paused);
    assert_eq!(env.raw_data(&config_pda().0), before);
}

#[test]
fn set_paused_by_non_admin_fails_unauthorized() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let before = env.raw_data(&config_pda().0);
    for value in [true, false] {
        let ix = set_paused_ix(attacker.pubkey(), true, config_pda().0, value);
        let r = env.send(&[ix], &[&attacker]);
        assert_err(
            &r,
            "Unauthorized",
            &format!("set_paused({value}) by non-admin"),
        );
        assert_eq!(env.raw_data(&config_pda().0), before);
    }
    // Also while paused: a non-admin cannot unpause.
    env.set_paused(true);
    let ix = set_paused_ix(attacker.pubkey(), true, config_pda().0, false);
    assert_err(
        &env.send(&[ix], &[&attacker]),
        "Unauthorized",
        "non-admin unpause",
    );
    assert!(env.config().paused);
}

#[test]
fn set_paused_admin_must_sign() {
    let mut env = Env::ready();
    let payer = env.funded_keypair();
    let ix = set_paused_ix(env.admin.pubkey(), false, config_pda().0, true);
    assert_fails(
        &env.send(&[ix], &[&payer]),
        "set_paused: admin not a signer",
    );
    assert!(!env.config().paused);
    // Control.
    env.set_paused(true);
}

#[test]
fn set_paused_rejects_forged_config_copy() {
    let mut env = Env::ready();
    let attacker = env.funded_keypair();
    let attacker_key = attacker.pubkey();
    // A program-owned copy of Config, at a non-PDA address, naming the attacker as admin.
    let forged = env.forge_config_copy(|c| c.admin = attacker_key.to_bytes());
    let ix = set_paused_ix(attacker_key, true, forged, true);
    assert_fails(
        &env.send(&[ix], &[&attacker]),
        "set_paused with forged config",
    );
    assert!(!env.config().paused);

    // Forged copy naming the real admin (signed by the admin), still not the PDA.
    let forged2 = env.forge_config_copy(|_| {});
    let admin = env.admin.insecure_clone();
    let ix = set_paused_ix(admin.pubkey(), true, forged2, true);
    assert_fails(
        &env.send(&[ix], &[&admin]),
        "set_paused with config copy at wrong address",
    );
    assert!(!env.config().paused);

    // Control.
    env.set_paused(true);
}

#[test]
fn set_paused_before_init_config_fails() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let ix = set_paused_ix(admin.pubkey(), true, config_pda().0, true);
    assert_fails(&env.send(&[ix], &[&admin]), "set_paused without Config");
    // Control.
    env.init_config_default();
    env.set_paused(true);
}
