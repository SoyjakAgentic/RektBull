# Second-audit coverage

This page records which code that can move money, sign or decide has had the December 2026 round of second reviews
(Opus), what each review found, and where its regression tests are. It also lists what that round didn't cover. It
doesn't replace the external audit ([AUDIT_BRIEF.md](AUDIT_BRIEF.md)). Each finding listed was proved by a test that
failed before its fix, and those proofs are now the regression tests. Every later change was reviewed only as a pull
request (CodeRabbit, or a security review where CodeRabbit didn't run). A date is the review's, where it's written up
in AUDIT_BRIEF.md, otherwise the day its fixes merged.

Last brought up to date on 31 December 2026, after #271 merged.

## Contracts and the Solana program

| Code | Date | Found (C/H/M/L/I) | Fixed in | Regression tests | Where it's written up |
|---|---|---|---|---|---|
| Trade Router and Safe Module (`RektBullTradeRouter.sol`, `RektBullSafeModule.sol`) | 25 December | 0/0/0/5/2 (TS2-1 to TS2-7) | #250 | `contracts/test/TradeRouterSafeAudit2.t.sol`, `tradeRouterSafeAudit2.test.js` | AUDIT_BRIEF.md, section 8 |
| DEX Budgets (`RektBullDexBudgets.sol`, its hold) | 23 December | 0/0/0/1/3 (DB2-1 to DB2-4) | DB2 fixes, 24 December | `contracts/test/dexBudgetsAudit2.test.js` | AUDIT_BRIEF.md, section 8 |
| Meme Budgets (`RektBullMemeBudgets.sol`, `RektBullMemeHold.sol`) | 25 December | MB2-1 to MB2-3 | MB2 fixes, 25 December | `contracts/test/memeBudgetsAudit2.test.js` | BUDGET_ORDERS.md |
| Solana order program (`solana/programs/rektbull-orders`) | 25 December | 0/1/0/1/3 (SO2) | SO2 fixes, 25 December (with a fuzzer, Kani proofs and Trail of Bits' lints) | `solana/programs/rektbull-orders/tests/opus2_audit.rs` | AUDIT_BRIEF.md, section 8 |
| **Meme Router** (`RektBullMemeRouter.sol`) | **None in this round.** Its last review was Fable 5.2's second AI audit (November 2026) | | | `contracts/test/memeRouterAudit.test.js` (November's proofs) | AUDIT_BRIEF.md, section 8 |

## The services

| Code | Date | Found | Fixed in | Regression tests |
|---|---|---|---|---|
| Checks service (`src/checks/`: the second key's signatures, coin checks, pool prices, 0x calldata) | 23 December | No Critical or High (CK2-1 to CK2-9) | CK2 fixes | `test/checksAudit2.test.js`, `contracts/test/checksAudit2.fork.test.js` |
| Trade desk signing (0x, Solana, cross-chain through Relay and LI.FI, CoW Swap, approving proposals) | 26 December | TD-1 to TD-7 | #249, #253 | TRADE_DESK_STATUS.md |
| Signing guard (`public/`, what the wallet is asked to sign) | 28 December | GD-1 to GD-15 | #259 | `test/guardAudit2-*.test.js` |
| Signing service (`src/signer/`: Hyperliquid, Aster and GMX keys and terms) | 27 December | SG2-1 to SG2-7 (Medium and Low) | #255 | `test/signerAudit2.test.js`, with property tests on all three venues |
| Polymarket automatic and copy trading (`src/polymarket/`) | 27 December | 0/0/2/1/0 (PM-1 to PM-3) | #258 | `test/polymarketAudit.test.js` |
| GMX automatic and copy trading (`src/gmx/`) | 28 December | 0/0/4/6/0 (GX2-1 to GX2-10) | #260 | `test/gmxAudit2-*.test.js` |
| Aster automatic and copy trading (`src/aster/`) | 28 December | AS2-1 to AS2-4 | #264, then #268 (a direct close) | `test/asterAudit2.test.js`, `test/asterDirectClose.test.js` |
| Sign-in and wallet linking (`src/auth/`, sessions, linking, Telegram links) | 29 December | 0/0/1/4/2 (SI-1 to SI-7) | #269 | `test/signInAudit*.test.js` |
| Referral payouts and the fee crediting behind them (`src/rewards/`) | 29 December | 0/0/0/1/4 (PO-1 to PO-5) | #270 | `test/payoutsAudit2.test.js` |
| Trade service decisions: copy signals, coin checks before an automatic buy, budgets' exits, the executor's sending, the emergency stop | 30 December | 0/0/2/3/2 (TS-1 to TS-7) | #272 | `test/tradeAudit2-*.test.js` |
| Web surface (every route, the app and its middleware, Telegram's webhook and Mini App) and the Aster relay | 30 December | 0/0/1/0/2 (WA-1 to WA-3) | #273 | `test/webAudit2.test.js` |
| Hyperliquid automatic and copy trading (the relay, then the auto, copy and proposal paths) | 31 December | HL2-1 to HL2-4 | #271 | `test/hlAudit2-*.test.js` |

No review in the round found a way for RektBull, or anyone who isn't the user, to take a user's funds, or to trade
beyond the limits or terms the user signed.

## Not covered in this round

- **The Meme Router contract** (above), and the trade service's side of meme orders: filling the orders users signed
  (`src/trade/memeOrders.js`, `memeOrderTx.js`, `memeStream.js`) and its Solana counterpart (`solanaOrders.js`,
  `solanaOrderTx.js`). The Solana program itself was reviewed. The trade service decisions review covered the budgets,
  the sniper and the automatic Trade desk, not the fills of users' own orders. The contract can only fill an order the
  user signed, at the user's own price, and it returns the result in the same transaction. So a review here is about
  fills that are missed or late, not about funds being taken.
- **The token check changes in #277**, made after the checks service review: the stand-ins for GoPlus, the click's
  wait, RugCheck and the bytecode read. These change CK2-2's rule by the owner's decision. They should get a security
  review before #277 merges, as #257, #269 and #270 did.
- **Infrastructure:** Cloud Run and KMS permissions, VPC Service Controls and the CI workflows. These are the owner's
  settings, not code (OPEN_ITEMS.md, item 4). The scanners in CI check the workflows (SECURITY_SCANNING.md).
- **Read-only features** (rankings, charts, research pages, the hack tracker). They sign nothing and hold nothing, so
  they were left out on purpose. The web surface review covered their routes.

## Still to do outside this round

- **The external audit** of the contracts and the Solana program ([AUDIT_BRIEF.md](AUDIT_BRIEF.md)). Only the owner can
  book it. Until its commit replaces `auditedCommit` in `contracts/config/<chain>.json`, the deploy pre-flight refuses
  every contract listed under `awaitingAudit`.
