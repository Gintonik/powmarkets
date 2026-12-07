# How it's built

POW Markets is built with AI-assisted development inside a strict, gated process. The process matters more than
the tooling: every rule lives in a spec, every behaviour is pinned by tests written independently of the code, and
nothing merges without a review and a security audit. This page describes the method.

## 1. Spec first

Every change starts as a change to a written specification:

- [`SPEC.md`](../SPEC.md) defines the on-chain program: every account, check, error, event and invariant.
- Each off-chain component has its own spec in [`docs/`](README.md) (oracle, services, relay, web app, pricing).
- Sections are numbered, and code comments, tests and commits cite them (for example `SPEC §5.2` or
  `docs/oracle.md §20.3`), so any line of code can be traced back to the rule it implements.
- Decisions are recorded with their reasons: [oracle decisions](oracle-decisions.md), review rulings in each spec,
  and the review rounds in [`services/`](../services) (`REVIEW-1/2/3-DECISIONS.md`).

## 2. Separate roles, separate permissions

The work is split into roles that cannot do each other's jobs:

| Role | Does | Does not |
|---|---|---|
| Architect | Owns the specs, the invariants and the threat model | Write implementation code |
| Test engineer | Writes tests from the spec alone, before the code exists | Write tests from the implementation |
| Developers | Implement one area each (program, oracle, services, web app) on their own branch | Edit another area, or weaken a test |
| Reviewer | Checks correctness, clarity and spec conformance of each diff | Edit anything (read-only) |
| Security auditor | Adversarial review of the program and the oracle signing path | Edit anything (read-only); it reports, never fixes |
| Data verifier | Checks each proposed market's settlement source against real data before the market exists | Create markets |

## 3. Tests before code

- Interfaces are written down first as **test contracts** ([`docs/test-contracts/`](test-contracts),
  `*/TEST-CONTRACT.md`), so tests can be written before the implementation.
- The program has unit tests, **property tests** on the AMM math and **LiteSVM integration tests** for every
  instruction, plus random-sequence suites that check the [SPEC §8](../SPEC.md#8-invariants-property-tested-fuzzed)
  invariants after every step.
- Rust and TypeScript share byte-level **golden vectors** (AMM quotes, the report format, the rules hash), so the
  web app, the relay and the oracle compute exactly what the program checks.
- Station readers are tested against **saved real responses** from each data publisher, including error pages,
  truncated files and layout changes.
- A **localnet rehearsal** runs the real admin tools end to end against a fresh validator: create, trade, settle,
  finalize, redeem.

## 4. Gated review

Every change passes, in order:

1. The **pre-commit gate** ([`.githooks/pre-commit`](../.githooks/pre-commit)): it refuses key material, then runs
   formatting, lint, types and the test suites for every part the commit touches (everything, for the program and
   shared files). A nightly run on `main` covers what a narrow gate might miss, and browser click-tests run in CI.
2. An **independent correctness review** of the diff against the spec.
3. An **adversarial security audit** for anything touching the program or the oracle signing path.

Findings become **regression tests first**, then fixes, and the ruling on each finding is written down.

## 5. Guard rails

- Every service and script refuses any cluster except devnet or localnet; nothing in the repository can target
  mainnet.
- Keys never enter the repository; the commit gate refuses key files and `.env` files.
- Each service runs as its own locked-down system user holding only its own key; oracle key holders have no
  network at all.
- Deploys, program upgrades, new markets and dispute rulings are approved by a person, every time.

## 6. What is not done yet

The method is honest about its gaps. A 24-hour invariant fuzzing run, an independent external audit, a multisig for
the admin and upgrade authority, and oracle signers on separate machines are all **mainnet gate** items
([SPEC §10](../SPEC.md#10-mainnet-gate-not-before-all-of-these)), not claims about today.
