# Contributing

Thanks for looking. pow.markets is a small devnet beta, so the process is short but strict.

1. **Spec first.** Behaviour changes start in [`SPEC.md`](SPEC.md) or the component spec in [`docs/`](docs/README.md).
   Cite the section you change (for example `SPEC §5.2`) in code comments, tests and the commit message.
2. **Tests first.** Add or update tests that fail without your change. Never weaken or delete a test to make it pass.
3. **Run the gate.** Enable the hook once with `git config core.hooksPath .githooks`. It checks only what a commit
   touches (the table is in the hook's header): app changes run the app's types and tests; `services/` and `oracle/`
   changes run their format, lint, type and unit checks (each other's too where they share code); installer
   scripts also run the slow installer suites; the program, Cargo/Anchor files, `config/`, `oracle/sources.yaml`,
   the rules template, the hook itself and any unknown path run **everything** (`cargo fmt`, `cargo clippy -D
   warnings`, the Rust tests and all of the above). `POW_GATE_FULL=1 git commit …` forces everything. A nightly full
   run on main (`scripts/nightly-gate.sh`) covers what a narrow gate may miss.
4. **Review.** Every change gets an independent code review and a security review before merge; findings become
   regression tests first, then fixes.
5. **Never commit secrets.** Keys live in `keys/` and settings in `.env`, both ignored; the hook refuses key files.
   Only public addresses belong in `config/`.

Everything runs on devnet or localnet only; nothing in this repository may target mainnet.
