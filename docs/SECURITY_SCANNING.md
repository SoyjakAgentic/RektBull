# Security scanning (added 3 December 2026)

Automated scanners run on every push and pull request, and every Monday, next to the tests
(`.github/workflows/security.yml`). They don't replace the contract audits (docs/AUDIT_BRIEF.md) or Slither
(`contracts/scripts/slither.mjs`). They catch known patterns, known-vulnerable dependencies, leaked secrets and breaks
of CLAUDE.md's rules on every change.

Each scanner fails CI on anything new that nobody has reviewed. A reviewed exception lives in a file in the repo, with
a reason a reviewer can check against the code, so accepting a finding is itself a reviewed change.

| Job | Tool (pinned) | What it checks | Reviewed exceptions |
|---|---|---|---|
| `semgrep` | Semgrep 1.185.0 (open-source, runs without an account; no code leaves the CI machine) | Semgrep's public rule sets for JavaScript, Node, Express, Python, Rust, Solidity, Dockerfiles, GitHub Actions and secrets (warnings and errors); RektBull's own rules (below) | `.semgrep/triage.json` |
| `secrets` | gitleaks 8.30.1 | Keys, tokens and passwords anywhere in the git history | `.gitleaks.toml` (public addresses, made-up test values) |
| `dependencies` | OSV-Scanner 2.7.1 | Known vulnerabilities in every lockfile: `package-lock.json` (root, `contracts/`), `solana/Cargo.lock`, from OSV (GitHub's advisories, RustSec) | `osv-scanner.toml` in the lockfile's own directory (`contracts/`, `solana/`), which covers only that directory's lockfiles; each entry expires and is looked at again |
| `codeql` | GitHub CodeQL (`security-extended`) | Data-flow analysis of the JavaScript, the Solana fixture scripts (Python) and the workflows | Results and dismissals in the repository's **Security** tab, **Code scanning** |
| `slither` (in `test.yml`) | Slither 0.11.6 | RektBull's contracts | `contracts/slither.triage.json` |
| `medusa` (in `fuzz.yml`) | Medusa 1.5.1, Foundry 1.10.1 | Every invariant suite (`contracts/test/*.invariant.t.sol`), under a second, coverage-guided fuzzer: below | None: a broken property is a bug |
| `halmos` (in `fuzz.yml`) | Halmos 0.3.3, Foundry 1.10.1 | The Meme Budgets, DEX Budgets, Trade Router and Safe Module rules, for every value of each check's arguments: below | None: a counterexample is a bug |
| `solana-lints` (in `test.yml`) | Trail of Bits' Solana lints (crytic/solana-lints at e0f31e2), cargo-dylint 3.5.1 | The order program: arbitrary CPI, bump seeds, account closing, owner and signer checks, sysvars, type cosplay: below | `solana/lints.triage.json` |
| `kani` (in `fuzz.yml`) | Kani 0.68.0 | The Solana budgets' rolling window, for every input: below | None: a counterexample is a bug |

Every GitHub Action in the workflows is pinned to a commit (with its version in a comment), so a moved or hijacked
tag can't change what runs. Dependabot (`.github/dependabot.yml`) proposes updates to them, only for releases at least
14 days old.

## RektBull's own rules (`.semgrep/rektbull.yml`)

| Rule | Checks |
|---|---|
| `rektbull-claude-only-in-ai-module` | Claude is called only from `src/ai/claude.js` |
| `rektbull-kms-only-in-signers` | Google Cloud KMS is reached only through `src/trade/kmsSigner.js` and `src/trade/solanaExecutor.js` |
| `rektbull-no-local-private-key` | A key in the server's memory is only a `DEV_*` test key, refused in production first |
| `rektbull-no-card-processor` | Crypto payments only |
| `rektbull-no-eval` | No code built from strings in the app or the pages |
| `rektbull-request-into-sql` | A request's value never reaches a query's SQL text |
| `rektbull-sql-text-through-guard` | A variable reaches a query's SQL text only through `ident` (a table or column name) or `fixed` (a piece of SQL the code picked), each from the caller's own fixed list (`src/lib/sqlText.js`); a value is always a parameter |
| `rektbull-request-into-command-or-path` | A request's value never reaches a shell command or a file path, except through a fixed table |
| `rektbull-request-into-redirect` | A request's value never decides where a redirect goes (a sponsored link's click is named in the rule: the request gives only its id, and the address is the one an admin stored, re-checked for phishing) |

`.semgrep/rektbull.js` holds each rule's tests (what it must find, and what it must not). `scripts/semgrep.mjs` runs
them first, so a broken rule fails CI instead of passing silently. It also fails when Semgrep couldn't finish a rule on a
file (a timeout, its taint analysis giving up, running out of memory). Semgrep reports that only as a warning, and the
findings it would have made are simply missing.

## Fuzzing and symbolic checks (`.github/workflows/fuzz.yml`, added 24 December 2026)

The contracts' tests (`contracts/`, `npm test`) already run every invariant suite under Hardhat's fuzzer: random
sequences of a handler's steps (budgets opened, buys, sales, prices moved, attackers' trades, time passing), with each
invariant checked after every step. Two more engines run on top, as free tools in CI:

- **Medusa** (Trail of Bits) runs the same handlers and the same invariants, but keeps the call sequences that reach
  new code and builds on them, so it gets deeper into a contract than random sequences do. `contracts/scripts/medusa.mjs
  write` makes a harness per suite (`contracts/fuzz/medusa/<Suite>Medusa.sol`, with its config `<Suite>.json`): it runs
  the suite's setUp, forwards each handler step, and turns each `invariant_X` into a `property_X`. `check` fails if
  they're out of step with the suites, so a new invariant can't be left out; `run <Suite> [seconds]` fuzzes one.
  Five minutes a suite on each push, an hour on Mondays.

- **Halmos** (a16z) checks `contracts/fuzz/halmos/*.halmos.sol` symbolically: each `check_` holds for every value of
  its arguments, not only the values a fuzzer tried. For Meme Budgets and DEX Budgets: every budget that opens is
  within the contract's limits; only the executor buys or sells; no buy over the per-trade limit or after the budget's
  end; no sale after the sale window; and the owner's withdrawal is never blocked, at any time, budget open, ended or
  cancelled. For Meme Budgets also: no buy over the total or the period's amount, and no buy past the period's count.
  Halmos can't reason about ECDSA, so DEX Budgets' signature checks are left to the fuzzers (forged and reused
  signatures in `DexBudgets.invariant.t.sol`). For the Safe Module (added with the second Opus audit, 25 December
  2026): only the live session key makes the Safe call anything, and only the router's `swap`, with value 0 and CALL,
  never after the session's end; only a Safe sets its own session; forwarded (longer) calldata is refused; only the
  Safe, an owner or the key ends a session, and an ended one stays ended; a retired key is never named. For the Trade
  Router: limits are set only within their bounds, only with exact calldata, and lower limits end the sell credit
  (TS2-5, TS2-3); nothing trades once revoked or expired; nobody moves another
  account's tokens; a buy pays only the account, takes exactly the fee, keeps nothing in the router, stays within the
  limits and is no worse than the price bound; and an exempt sale spends exactly its credit. The router's buy and
  exempt-sale checks pick the trade's size and price from fixed values: with symbolic ones, the credit arithmetic
  (`mulDiv`) is more than the solvers finish. `halmos` from `contracts/fuzz/` runs them (`halmos.toml` there); after
  the build they take under a minute. Each check was tried against a contract with its rule taken out, and failed.

When DEX Budgets' suite was written (24 December 2026), each of the contract's checks was taken out in turn (the
period's amount and count, the total, the term, the sale window, the floor, the fee, the executor, the checker's
signature), and an invariant failed each time. The one check left untested is the refund of quote asset a buy didn't
use, which a v2 pool never leaves. Medusa found the missing sale window too.

Both build with Foundry (`contracts/fuzz/foundry.toml`: the compilers and settings of `hardhat.config.js`, solc 0.8.24
and 0.8.39 for the budgets contracts, the Trade Router and the Safe Module, except that DEX Budgets is optimized for 200 runs rather than 1, as their test chains don't
apply the contract size limit), and only for these. Its root is `contracts/fuzz/`, so that Slither, which looks for a
framework's config from `contracts/` upwards, doesn't build with it. `fuzz/contracts` and `fuzz/node_modules` are links
to `contracts/`'s, and `fuzz/test/` links each invariant suite (`scripts/medusa.mjs write` makes those links). The
deployments and the other tests use Hardhat. Not run: Echidna
(Medusa is its successor, by the same team), Certora (free for this, but its rules are written by hand in its own
language; a later step), and MythX (retired).

## Solana program (added 25 December 2026)

The order program (`solana/`) has the same three kinds of check as the contracts, with the second Opus audit
(docs/AUDIT_BRIEF.md):

- **A stateful fuzzer of budgets** (`tests/budget_fuzz.rs`, run with the program's own tests): random runs of buys on
  PumpSwap and the curve, sales, time passing, the owner's cancels, withdrawals and approval changes, and what a
  stranger or a hacked executor might try, on LiteSVM. A model written from BUDGET_ORDERS.md says whether each step
  must go through and what it moves, and after every step the limits (per trade, the period's amount and count, the
  total, the end date, the market-cap ceiling on what was paid, the exit floor) and the owner's rights (coins only to
  their hold or wallet, cancel and withdraw never refused) are checked on the chain. 24 runs of 120 steps on each push
  (about 16 seconds), and the test fails if they didn't reach every part of the model; `RB_FUZZ_RUNS`,
  `RB_FUZZ_STEPS` and `RB_FUZZ_SEED` run more or replay one. 1,000 runs of 200 steps found nothing (25 December 2026).
- **Kani** (model checking) proves `src/proofs.rs`: a buy is let through only with room for it in the period, in count
  and amount, the slot it's remembered in holds no buy from the period, and it's refused only without room, for every
  input. With time that never goes back, no span of the period ever holds more. The fee and rounding functions were
  tried too and didn't finish in 30 minutes (128-bit division is hard for the solvers): their unit tests and the
  fuzzer cover them, not a proof. `cargo kani -p rektbull-orders` from `solana/`.
- **Trail of Bits' Solana lints** (`solana/scripts/lints.mjs`), for the Sealevel attacks. They're built for an older
  nightly (2025-01-09) than the program's dependencies ask for; the script switches on the two library features those
  use. Each lint was checked to fire on its own insecure examples on this set-up (24 of 24). Six are clean; the
  signer-check lint's seven findings are accounts that sign through seeds or never sign (each reviewed in
  `solana/lints.triage.json`).

Also run by hand on 25 December 2026, not in CI: cargo-audit (RustSec), which found only the advisories already in
`solana/osv-scanner.toml`, and Clippy's stricter lints (arithmetic, casts, indexing, `unwrap`), whose 67 warnings are
all bounded before use or fail the transaction at worst (the release build has overflow checks). Radar (Auditware)
wasn't run: it runs as a set of services in Docker.

## Running them yourself

```sh
pip install semgrep==1.185.0 && node scripts/semgrep.mjs
go install github.com/zricethezav/gitleaks/v8@v8.30.1 && gitleaks git --redact --config .gitleaks.toml .
go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.7.1 && osv-scanner scan source -r .
# Medusa and Halmos (with Foundry 1.10.1's forge, and Medusa 1.5.1, on the PATH):
cd contracts && pip install crytic-compile==0.4.2 && node scripts/medusa.mjs run MemeBudgets 300
cd contracts/fuzz && pip install halmos==0.3.3 && halmos
# The Solana program (from solana/): the fuzzer, Kani 0.68.0, and the lints (see solana/scripts/lints.mjs for the set-up)
cargo test -p rektbull-orders --test budget_fuzz
cargo kani -p rektbull-orders
SOLANA_LINTS=/path/to/solana-lints node scripts/lints.mjs
```

## When a scanner fails

1. Read the finding against the code. Fix it if it's real.
2. A vulnerable dependency: update it, or add an npm `overrides` entry for the fixed release, if that release is at
   least two weeks old. Run the tests.
3. Only if it can't reach users, or it's a false alarm, add it to that scanner's exceptions file with the reason.
   Never to get CI green without reading it. A dependency's goes in the `osv-scanner.toml` next to the lockfile it was
   found in: the same package in another directory is a separate review.
4. CodeQL alerts are reviewed in the Security tab; dismiss one there only with a reason.

## The first run (3 December 2026)

- **gitleaks:** 53 matches in the history, all public. EVM and Solana addresses in code and test fixtures, two made-up
  test values, and an environment variable name in the docs. No secret was ever committed.
- **OSV-Scanner:** 23 package versions with a known advisory.
  - **Fixed (npm overrides):**
    - `ws` 8.23.0 (a memory-exhaustion DoS) in the app, `contracts/` and `snap/`. The app's WebSocket is Node's own,
      so ethers' copy wasn't reached, but it's updated anyway.
    - In the Snap's build tools: `fast-xml-parser` 5.12.1 and `ws` 7.5.14. (`terser` is at 5.51.4, from Dependabot's
      update.)
  - **Accepted, with reasons:**
    - `zod` inside Hardhat (no fix for zod 3);
    - `elliptic` inside the Snap's build tools (no fix released);
    - `cross-spawn` inside Jest in `snap/` (two advisories, both Windows only), until 13 December 2026, when its fix is two weeks old: then
      merge Dependabot's pull request for it and remove the entry;
    - 11 advisories in the Solana SDK and Anchor dependency tree: unmaintained crates, and timing or signing issues in
      host-side crypto that the program doesn't use (it holds no keys and uses the runtime's syscalls). They clear
      when Anchor and the Solana SDK upgrade.
- **Semgrep:**
  - 20 actions not pinned to a commit: pinned.
  - 6 false alarms, reviewed in `.semgrep/triage.json`: the font route's fixed table, the metadata server's plain-http
    address, the PDF renderer, and the DEX budget contract's guarded swap callbacks. A seventh, the sponsored link's
    stored address, is handled in the redirect rule itself: Semgrep's taint analysis reported it on some machines and
    not others, so a triage entry for it couldn't stay accurate.
  - RektBull's own rules found nothing else: no SQL text, file path or redirect built from a request, and Claude and KMS
    only where they belong.
- **CodeQL** (26 alerts, reviewed 4 December 2026 against the same CodeQL 2.27.4 and `security-extended` run locally):
  - **Fixed:**
    - The Aster relay read a signed request into a plain object, so a parameter named `__proto__` was invisible to
      its shape check and reached Aster unchecked. Parameters now go into an object with no prototype, and such a name
      is refused like any other unknown parameter (`test/aster.test.js`).
    - The extension page installed whatever Snap `?snap=` named, then handed it a link token: a link could make it
      install someone else's Snap. Only `local:` Snaps served on this computer are taken now (for development).
    - The test workflow's token was write-capable; it's read-only now (8 alerts, one per job).
    - Smaller: the admin panel's tab picked from its own list of names and the token page's chains checked as own
      names (`#constructor` threw), the token links' parts URL-encoded, every line break in the newsletter footer, the look-alike-address
      test's regex written plainly, and four test-only matches made exact.
  - **False alarms, dismissed in the Security tab with these reasons:**
    - `js/insufficient-password-hash` (src/polymarket/auto.js): HMAC request signing that Polymarket's API specifies;
      the secret is an API key, not a password.
    - `js/client-side-request-forgery` (public/common.js): same-site `/v1/...` paths, whose parts are checked against
      fixed lists or a strict pattern first.
    - `js/file-access-to-http` (src/providers/polymarket.js): the "file data" is test fixtures that the tests feed to a
      stub of the HTTP client.
    - `js/incomplete-multi-character-sanitization` (src/pages/seo.js): plain text of RektBull's own FAQ, written into
      JSON-LD where `<` is escaped.
    - `js/bad-tag-filter` and `js/incomplete-multi-character-sanitization` (test/agentPages.test.js): a test's helper
      reading RektBull's own pages.
    - `js/remote-property-injection` (src/aster/relay.js): after the fix above, the parameters go into an object with
      no prototype, and every name is checked against the action's own list before anything is relayed.
  - **Accepted by the owner (4 December 2026), dismissed in the Security tab as "Won't fix":**
    `js/clear-text-storage-of-sensitive-data` (public/predictions.js). The Polymarket trading page keeps the user's
    own Polymarket API credentials in the browser tab's `sessionStorage`, so the wallet signs for them once per tab
    instead of on every page load. The reasons:
    - They're derived in the browser from the user's own wallet signature and sent only to Polymarket's order book;
      RektBull's server never receives them.
    - They can cancel the user's orders and read their account, but can't place an order (each one needs the wallet's
      own signature) or move money.
    - They stay in that tab and go when it closes (a browser restoring a session may bring them back), and a refused
      request (401) clears them.
    - A script running on the page could take them from memory just the same while the tab is open, so keeping them
      in memory only would cost a signature per page load without closing that route; the page's script policy is
      what guards against it.

## Since the first run

- **5 December 2026:** two advisories published on 4 December, both in `snap/`'s test tools (Jest), accepted with
  reasons in `snap/osv-scanner.toml`:
  - a third `cross-spawn` advisory (Windows only), fixed in 7.1.1, which Dependabot's 7.1.2 includes: until 13
    December, like the other two;
  - `glob` 7.2.3 dropping an absolute ignore pattern under a path with braces: fixed only in glob 14.0.6, which no Jest
    release uses (Jest 29 needs glob 7, Jest 30 glob 10), so it's looked at again by 1 March 2027.
- **5 December 2026:** the exceptions were split by directory (from CodeRabbit's review of #162). One
  `osv-scanner.toml` passed with `--config` applied every exception to every lockfile, so a package reviewed in
  `snap/`'s test tools would also have been ignored in the app's own lockfile. Now `contracts/`, `snap/` and `solana/`
  each have their own file, OSV-Scanner applies each only to the lockfiles in its directory (it doesn't look in parent
  directories), and the root and `analyzer/` have none.

- **26 December 2026:** `analyzer/` (the contract audit's Slither service), `snap/` and `extension/` were removed with
  the services they served, and with them their lockfiles and `snap/osv-scanner.toml`. The entries above that name them
  are kept as they were.

## Not run here, for the owner to decide

These need a GitHub App installed by an owner of the repository's organisation:
- **Socket** (free for this): flags malicious or hijacked packages (install scripts, typosquats, new maintainers) in
  each pull request that changes dependencies. Recommended; nothing above checks for that.
- **An AI pull-request reviewer: CodeRabbit** (chosen 4 December 2026; free for public repositories), as a trial. It
  reads each pull request for logic mistakes, with CLAUDE.md as its rules and `.coderabbit.yaml` for what to check in
  each part of the code. It sends the diff to CodeRabbit; the repository is public. Install its GitHub App
  (github.com/apps/coderabbitai) on the organisation, for this repository only. It reviews each pull request into
  `main` on its own when it's opened, and again after every push (it did on the first one, #155, with the repository
  at 0 stars). By default it would stop after five reviewed commits; `.coderabbit.yaml` turns that pause off
  (`auto_pause_after_reviewed_commits: 0`), as the late fixes on a long pull request are the ones most worth a second
  look. A draft is reviewed once it's marked ready for review; a pull request into any other branch is reviewed
  only when someone comments `@coderabbitai review` (CodeRabbit's defaults, which `.coderabbit.yaml` keeps: drafts
  aren't ready, and pull requests here go into `main`). The same comment asks for another review at any time. When
  its review allowance runs out, a push isn't reviewed: CodeRabbit then posts a rate-limit comment and a passing check
  titled "Review rate limited" (passing by design); `@coderabbitai rate limit` says when to ask again. Its
  semgrep, gitleaks and OSV copies are off (they run here with reviewed exceptions), Dependabot's pull requests are
  skipped, and only the organisation's members can direct it in comments. Since 6 December 2026 it reports only bugs
  and security problems (the owner's choice: doc wording, test polish, unlikely edge cases and design notes held pull
  requests back): the `quiet` profile, instructions saying what counts, and its generated tests, title and description
  checks, effort estimates and related-issue and label suggestions turned off. Its findings are checked against the
  code like any reviewer's, and acted on only where the risk is real (money spent or lost, a wrong trade or exit,
  security, data loss, or a bug that would happen in use); a security finding stays open until the owner decides.
- **Snyk and Endor Labs:** not needed for now. They repeat OSV and Dependabot; Endor's reachability analysis would help
  only if dependency alerts become noisy.

Also worth turning on, in **Settings → Code security**: **Dependabot alerts** (already on), **Secret scanning** with
**Push protection** (blocks a push that contains a key), and **Private vulnerability reporting** (so a researcher can
report a problem privately).
