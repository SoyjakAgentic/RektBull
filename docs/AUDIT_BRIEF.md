# RektBull: audit brief

*For the external security audit (milestone 0b in [SESSION_KEYS.md](SESSION_KEYS.md)).
Nothing here may hold real funds until this audit is done and every finding is
fixed or explicitly accepted.*

## 1. What to audit

| File | nSLOC | Lines |
|---|---|---|
| `contracts/contracts/RektBullTradeRouter.sol` | 256 | 381 |
| `contracts/contracts/RektBullSafeModule.sol` | 70 | 126 |
| `contracts/contracts/RektBullMemeRouter.sol` (automatic meme trades from orders the user signs; [MEME_ROUTER.md](MEME_ROUTER.md) states its guarantees, `contracts/test/memeRouter.test.js` tries to break them; added after this brief, for the same engagement) | ~190 | 267 |
| `solana/programs/rektbull-orders/src/lib.rs` (Solana, Anchor 0.32: the Meme Router's twin for pump.fun, PumpSwap and Jupiter; [SOLANA_ORDERS.md](SOLANA_ORDERS.md) states its guarantees; `tests/orders.rs` and `tests/pump_fun.rs` try to break them, `tests/venues.rs` checks PumpSwap and Jupiter, `tests/js_client.rs` runs the trade service's own transactions; budgets, its automatic buys within limits it enforces, are in [BUDGET_ORDERS.md](BUDGET_ORDERS.md) and `tests/budgets.rs`; their trades on DEX pools and launchpads beyond pump.fun (Raydium AMM v4, CPMM, CLMM and LaunchLab, Orca Whirlpools, Meteora DLMM, DAMM v2 and DBC, with a second key's Ed25519 signature on every trade; added 3 December 2026) are in BUDGET_ORDERS.md "Solana DEX pools and launchpads" and `tests/dex.rs`; a Solana specialist may be a separate engagement. The trade service that fills orders, `src/trade/solanaOrders.js`, is for reading: the program doesn't trust it) | — | ~1,150 with tests in the file |
| `contracts/contracts/RektBullMemeBudgets.sol` and `RektBullMemeHold.sol` (BNB Chain and Base budgets: automatic meme buys within limits the contract enforces, the coins in a hold per user, exits by a floor; [BUDGET_ORDERS.md](BUDGET_ORDERS.md) "BNB Chain and Base" states the guarantees, `contracts/test/memeBudgets.test.js` and `MemeBudgets.invariant.t.sol` try to break them, `contracts/scripts/memeBudgets{Bsc,Base}Check.js` run them against four.meme, PancakeSwap, Virtuals, Clanker and Uniswap v4 on copies of the chains; added 29 November 2026, for the same engagement) | ~570 | 754 |
| `contracts/contracts/RektBullDexBudgets.sol` (automatic copy buys in ordinary DEX pools on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain: Uniswap v2/v3/v4, SushiSwap, PancakeSwap v2/v3, Camelot v2/v3, Aerodrome classic and Slipstream; the same budget, hold and floor model as the Meme Budgets, plus a second key's EIP-712 signature on every buy and sale, a minimum pool depth and a price-impact bound; [BUDGET_ORDERS.md](BUDGET_ORDERS.md) "DEX pools" states the guarantees and the accepted risk, `contracts/test/dexBudgets.test.js` runs it against each venue's real pools on copies of the four chains and `DexBudgets.invariant.t.sol` tries to break them; added 3 December 2026, the owner's decision, for the same engagement) | ~620 | 780 |
| **Total** | **326 + the Meme Router** | |

- **Commit:** `31c9c8c` on `main` of `SoyjakAgentic/RektBull` (or the commit we
  freeze when the audit is booked).
- **Compiler:** solc 0.8.24, optimizer on (200 runs), `viaIR: true`, EVM target `cancun`. The Trade Router and the
  Safe Module: solc 0.8.39 at the same settings (second Opus audit, TS2-6). The budgets contracts, each
  with the `RektBullMemeHold.sol` it creates: solc 0.8.39, `viaIR: true`, `cancun`; `RektBullDexBudgets.sol` optimized
  for 1 run (for size), `RektBullMemeBudgets.sol` for 200 (second Opus audits, DB2-3 and MB2-2).
- **Dependencies:** OpenZeppelin Contracts 5.6.1 (`SafeERC20`, `ReentrancyGuard`,
  `IERC20Metadata`).
- **Out of scope** (but their integration with ours is in scope):
  - MetaMask Delegation Framework v1.3.0: `DelegationManager`,
    `EIP7702StatelessDeleGator` and the Redeemer, Timestamp, AllowedTargets,
    AllowedMethods and Nonce enforcers.
  - Safe 1.4.1.
  - Coinbase Smart Wallet and Coinbase's Spend Permission Manager.
  - 0x's AllowanceHolder.
  - Chainlink feeds.
  - Test mocks (`contracts/contracts/test/Mocks.sol`).
  - `contracts/contracts/SignInCheck6492.sol`: optional, low priority. It is
    never deployed and holds nothing; the server runs it in a read-only
    `eth_call` to check sign-in signatures from smart wallets that aren't
    deployed yet (EIP-6492). It affects sign-in only, not funds.
  - The off-chain service (`src/`).

## 2. What the system does

RektBull trades for users from **their own wallets**, through a limited,
revocable permission they sign. RektBull never holds user funds or keys. The
Trade Router is the only contract any permission lets RektBull call, and it is
what makes the promise "we can't rug you" true onchain.

**Actors**
- **The trading account:** the user's wallet. It is one of:
  - a MetaMask smart account (an EOA upgraded with EIP-7702);
  - a Safe;
  - a Coinbase Smart Wallet.
- **RektBull's session key:** one key, held in Google Cloud KMS (HSM),
  used by RektBull's trade service. **Assume it is compromised**: that is the
  main threat this audit is about.
- **Fee wallet:** fixed at deployment (a Safe or hardware wallet).
- **Venues:** exchanges allowlisted at deployment. On mainnet that is 0x's
  AllowanceHolder, `0x0000000000001fF3684f28c67538d4D072C22734`.
- **Price feeds:** Chainlink TOKEN/USD feeds per token, plus the L2 sequencer
  uptime feed. All are fixed at deployment.

**The three ways a trade reaches the router**

| Wallet | Path | Who is `account` |
|---|---|---|
| MetaMask (EIP-7702) | Session key → `DelegationManager.redeemDelegations` → user's account → `router.swap` | `msg.sender` (the user's account) |
| Safe | Session key → `RektBullSafeModule.swap(safe, p)` → `Safe.execTransactionFromModuleReturnData(router, 0, swap(p), CALL)` → `router.swap` | `msg.sender` (the Safe) |
| Coinbase Smart Wallet | Session key (named by the wallet via `setOperator`) → `router.swapWithSpendPermission(sp, p)` → `SpendPermissionManager.spend(sp, amountIn)` pulls into the router | `sp.account` |

**The MetaMask delegation's caveats** (built and checked by RektBull's
service, enforced by MetaMask's contracts):
- Redeemer: only the session key may redeem it.
- Timestamp: it expires within 30 days.
- AllowedTargets: the router only.
- AllowedMethods: `swap` only.

**The account's own setup:** it approves the router (or grants Coinbase spend
permissions to it) and calls `setLimits`. Only the account can set its limits,
operator or revocation, so the session key can never call `setLimits`,
`setOperator` or `revoke` for it.

## 3. The guarantees to verify

These must hold **even with RektBull's session key and backend fully
compromised**, and with the venue calldata entirely attacker-chosen (within
an allowlisted venue).

| # | Guarantee | Where |
|---|---|---|
| G1 | Funds are only ever taken from the trading account, and only for a trade that account allowed: `swap` pulls from `msg.sender`; `swapWithSpendPermission` only for `sp.account`, only when `msg.sender == operatorOf[sp.account]` (which only the account can set), only when `sp.spender == router` and `sp.token == tokenIn` | `swap`, `swapWithSpendPermission` |
| G2 | All output goes to the trading account, and any input the venue didn't use goes back to it. The router keeps nothing between transactions | `_trade` |
| G3 | The fee is at most 1% (`MAX_FEE_BPS`, a constant), paid only to the immutable `FEE_WALLET` | constructor, `_trade` |
| G4 | The output is at least the Chainlink fair value less `MAX_SLIPPAGE_BPS` (≤ 5%, deployed at 2%), and at least the caller's `minAmountOut`. Calldata that pays someone else, pays less, or takes more than approved must revert the whole trade | `_trade` |
| G5 | Every trade fits the account's own limits: per-trade USD, per-period USD, expiry (after which nothing trades, exempt sales included). Selling up to what this router bought for the account (with trades that counted) under its current epoch is exempt from the per-trade and period limits; everything else counts. `revoke()`, new limits after the grant ended, and lower limits move the epoch on | `_check`, `_spend`, `_trade`, `setLimits` |
| G6 | Prices are fresh (per-token max age), positive, and not used while the L2 sequencer is down or within an hour of restarting | `_price`, `_checkSequencer` |
| G7 | No owner, admin, upgrade, pause or setter for the fee, fee wallet, venues, tokens or feeds. Every write function only changes the caller's own state, or trades for an account under G1 | whole contract |
| G8 | Safe module: only the Safe's named session key, before its expiry (≤ 30 days), can make the Safe call exactly `router.swap(p)`, with value 0 and operation CALL. Only the Safe itself can set its session; the Safe, any one of its owners (`revokeFor`) or the session key (`renounce`, `retire`) can end it | `RektBullSafeModule` |
| G9 | Each venue approval is for exactly the trade amount and is reset to 0 after the call | `_trade` |

**Accepted worst case when the session key is compromised:**
- trades within the user's limits, each at up to the slippage bound (2%) below
  fair value, plus the 1% fee;
- while the grant lasts, sales of what the router bought for the account (up to
  its credit, not counted against the limits, so one sale can be larger than
  them; credits add up across renewals at the same or higher limits), at the
  same price bound;
- buying a token that later loses value.

**Never acceptable:** any transfer to an address other than the account, the
fee wallet, or the venue during a trade.

## 4. Threats and specific questions

Please look hard at these:

1. **0x AllowanceHolder `exec` forwards to an arbitrary `target` chosen in the
   calldata,** with a temporary allowance for an arbitrary `operator`. An
   attacker's target can therefore pull up to the approved amount from the
   router. We rely on the output check in `_trade` (G4) to revert any trade
   whose output falls short. Is there any way to take the approved input and
   still pass the check: reentrancy, tokens arriving from elsewhere, or
   `balanceOf` games?
2. **Balance-delta accounting.** `received`, `amountOut` and `leftover` are all
   balance differences. Consider fee-on-transfer, rebasing and ERC-777-style
   tokens. Tokens are allowlisted with price feeds, so which token properties
   should we require when listing one?
3. **Reentrancy.** `swap` and `swapWithSpendPermission` are `nonReentrant`.
   `setLimits`, `setOperator` and `revoke` are not. Can a venue or token hook
   call them mid-trade on the account's behalf? We believe not, because they
   act on `msg.sender`, which would be the venue or token.
4. **The limits.**
   - Can the period window be gamed (`periodStartedAt` resets on the first trade
     after the period ends)?
   - Can rounding in `valueUsd` let many tiny trades count as $0?
   - Can the sell exemption (`boughtByRouter`) be inflated? For example, by
     buying with exempt funds, by trades whose output comes from elsewhere, or
     by wash trades between two router tokens.
5. **`amountForUsd` / `valueUsd`:** precision, overflow for 18-decimal tokens
   with 8-decimal feeds, and the order of multiplication and division.
6. **Oracles:** the staleness thresholds (section 6), negative or zero answers,
   the sequencer grace period, and feed decimals.
7. **`swapWithSpendPermission`:**
   - Anyone can pass any `sp`. Is the `operatorOf[sp.account]` check enough?
   - What if the account names an operator and later its Coinbase permission
     is replaced?
   - Is there an interaction with `SpendPermissionManager.spend`'s own checks
     (period, allowance, revocation) that we've missed?
8. **The Safe module:**
   - `abi.decode(ret, (uint256))` on the router's return data.
   - What happens if the module is enabled on a Safe that never set a session.
   - Is a 30-day maximum session sensible?
9. **The MetaMask path:**
   - With only the five caveats above, can a redemption reach anything but
     `router.swap` (for example through a batch execution mode)?
   - Our service only builds single-mode executions; please confirm the caveats
     themselves enforce this.
10. **Griefing.**
    - Can someone make a user's trades fail, or burn their period allowance,
      without the session key?
    - Can someone trigger trades on a Coinbase account without being its
      operator?
11. **`RektBullDexBudgets` (DEX pools, added 3 December 2026).**
    - **The checker's signature.** Can a `Check` signed for one budget, coin, venue, pool and side be used for another
      (another budget, chain, contract, a buy's for a sale, a pool the same route names after a factory change, the
      native and WETH sides of v4)? Is the 15-minute bound and replay within it acceptable, given every budget limit still applies?
    - **Pools found, never named.** `_poolOf` asks each pinned factory; v4 keys are rebuilt with no hook. Can a route
      reach a pool the factory didn't record, or a hooked v4 pool?
    - **Depth and impact.** `_state` reads v2 reserves, v3/Algebra `slot0`/`globalState` and `liquidity`, and v4's
      pool state through `extsload` (StateLibrary's slot 6, liquidity at offset 3). Are the virtual-reserve and
      spot-price formulas right for both token orders, and can a single-transaction price move (a flash loan before
      the buy, in the same block) defeat the impact bound in a way the minimum and the ceiling don't cover?
    - **Untrusted coins.** The coin may be any token the checker signed for. Can its code (transfer hooks, lying
      `balanceOf`/`totalSupply`, reentrancy into the callbacks or `receive()`) take more than the budget's limits, or
      touch another user's hold or budget?
    - **Callbacks.** `uniswapV3SwapCallback`, `pancakeV3SwapCallback`, `algebraSwapCallback` and `unlockCallback` pay
      only `_activePool`, at most the input given. Is there a path where the pool in use asks for more, or another
      contract becomes `_activePool`?
    - **Solidly pools.** Aerodrome's and Camelot v2's own `getAmountOut` prices the swap; can a pool from those
      factories return an amount that drains the input without delivering?
    - **Through 0x (venue 255, added 6 December 2026, the owner's decision; [BUDGET_ORDERS.md](BUDGET_ORDERS.md)
      "Through 0x").** `_swap0x` approves AllowanceHolder (fixed at deployment) for exactly the trade's amount, calls
      `exec` with the Settler the registry (fixed at deployment) names now (`ownerOf(2)`) as operator and target and the
      checker-signed calldata (its keccak256 is the `Check`'s `data`), then sets the approval back to 0. The contract
      measures the hold's coins (a buy) or its own quote balance (a sale) before and after. Can signed calldata, or a
      Settler 0x names, take more than the amount lent, leave an allowance behind, pay anyone but the hold or the
      contract in a way the balance checks miss, reenter `buy`/`sell`/`withdraw` (AllowanceHolder's transient
      allowance; the coin's own hooks), or reach the user's other tokens? The depth and price-impact checks don't run
      there (the checker's signed least out stands in): is that boundary stated rightly? A registry pause makes
      `ownerOf` revert: does anything other than 0x trades stop? The contract is compiled at 1 optimizer run to fit
      24,576 bytes (`hardhat.config.js` overrides): check nothing relies on gas-specific behaviour.
12. **The Solana program's DEX venues (`dex_buy`, `dex_sell`, added 3 December 2026).**
    - **The checker's signature** (`verify_check`): the Ed25519 instruction just before, one signature, its key,
      signature and message all inside it (offsets with instruction index `u16::MAX`). Can its offsets, another
      Ed25519 instruction, or a message for another budget, position, side or sequence number pass? Is the sequence
      number (the budget's `total_used`, the position's `amount`) enough to stop a replay within the 15 minutes?
    - **Pools** (`dex_pool`, `DEX_VENUES`): the owner, the discriminator (Raydium AMM v4: the size), the two coins and
      the wrapped-SOL vault at the offsets read from live pools, and the pool's place in each swap's accounts. Can a
      swap in the allowed list reach a pool other than the one checked (a second pool in its accounts, a router), or
      can a pool account of another type with the same discriminator (Raydium's `PoolState` is shared by CPMM, CLMM and
      LaunchLab, told apart by owner) pass?
    - **The allowed swaps:** is every id in `DEX_VENUES` a single-pool swap with nothing else a trader signing as
      transit could do (close accounts, claim, add or remove liquidity)?

## 5. Tests and how to run them

```bash
cd contracts
npm install
npm test        # 53 tests on a fork of Base Sepolia
```

- `test/breakIt.test.js`: 28 tests for the router and the MetaMask path,
  against MetaMask's real deployed contracts.
- `test/walletsBreakIt.test.js`: 19 tests for the Safe module, against real
  Safe 1.4.1, and the Coinbase path, against Coinbase's real factory and Spend
  Permission Manager.
- `test/signInCheck.test.js`: 7 tests for the sign-in check (optional scope).
- `../test/autonomous.e2e.js`: the off-chain service driving all three wallets
  end to end on a fork. Context only; the service is out of scope.
- `test/*.invariant.t.sol`: invariant suites (Trade Router, Safe Module,
  Meme Router, Meme Budgets, DEX Budgets), run by `npm test` under
  Hardhat's fuzzer and in CI under Medusa too (`fuzz/medusa/`, made from the
  suites by `scripts/medusa.mjs`). `fuzz/halmos/`: Halmos's symbolic checks of
  the budgets' limits. See [SECURITY_SCANNING.md](SECURITY_SCANNING.md),
  "Fuzzing and symbolic checks".

Live on Base Sepolia (test tokens, feeds and exchange): see
`contracts/deployments/base-sepolia.json` and the contracts README.

## 6. Mainnet deployment (Base, then Ethereum and Arbitrum)

Every value is in `contracts/config/base.json`, checked onchain on 2026-11-08.
The deployment script checks every one again, including each feed's heartbeat
measured from its round history, and refuses to send anything if one is off
([ROUTER_DEPLOYMENT.md](ROUTER_DEPLOYMENT.md)).

| Parameter | Value |
|---|---|
| `feeBps` | 100 (1%) |
| `maxSlippageBps` | 200 (2%) |
| `sequencerUptimeFeed` | `0xBCF85224fc0756B9Fa45aA7892530B47e10b6433` (L2 Sequencer Uptime Status Feed) |
| `spendPermissionManager` | `0xf85210B21cC50302F477BA56686d2019dC9b67Ad` (Coinbase) |
| venues | `0x0000000000001fF3684f28c67538d4D072C22734` (0x AllowanceHolder) |
| USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | feed `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` (USDC / USD), heartbeat 24 h, `maxAge` 90000 (25 h) |
| WETH `0x4200000000000000000000000000000000000006` | feed `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` (ETH / USD), heartbeat 20 min, `maxAge` 1800 (30 min) |
| cbBTC `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf` (Coinbase Wrapped BTC, 8 decimals) | feed `0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D` (cbBTC / USD), heartbeat 20 min, `maxAge` 1800 (30 min) |
| `feeWallet` | A Safe controlled by RektBull's owners, given at deployment; the script refuses anything that isn't a Safe |

Heartbeats were measured from each feed's last 12 rounds (the longest gaps
were 24 h, 20 min and 20 min).

The Safe Module is deployed in the same run, pointing at the router. Both are
deployed from a hardware wallet through Frame (no key on the computer); the
deploying account has no power over either contract afterwards. After
deploying, `npm run verify:base` compares the onchain code with the compiled
audited source and reads back every setting; then the source is verified on
Basescan.

### Ethereum and Arbitrum

The same contracts, deployed once per chain with that chain's settings
(`contracts/config/ethereum.json`, `arbitrum.json`, checked onchain on
2026-11-11; heartbeats as published in Chainlink's reference data directory
and measured from the last 12 rounds). Fee 1%, price bound 2%, the same venue
and Spend Permission Manager addresses, a fees Safe on each chain.

| Chain | `sequencerUptimeFeed` | Tokens (feed heartbeat → `maxAge`) |
|---|---|---|
| Ethereum (1) | `address(0)`: no sequencer; `_checkSequencer` returns early | USDC (23 h → 25 h), USDT (24 h → 25 h), DAI (1 h → 90 min), WETH via ETH / USD (1 h → 90 min), cbBTC (24 h → 25 h) |
| Arbitrum (42161) | `0xFdB631F5EE196F0ed6FAa767959853A9F217697D` | USDC (4 min → 8 min), USD₮0 via USDT / USD (4 min → 8 min), WETH via ETH / USD (29 min → 45 min), WBTC (24 h → 25 h), ARB (24 h → 25 h) |

Two points for review: the zero sequencer address on Ethereum (the
constructor allows it, and the Base Sepolia deployment already runs with it),
and USDT's approval behaviour on Ethereum (the router uses SafeERC20's
`forceApprove`, which handles a token that requires a zero allowance first).

## 7. Practicalities

- **Size:** 273 nSLOC. Small, but security-critical and integration-heavy.
- **Ask firms for:** a fixed quote, the timeline, one fix-review round, and a
  public report.
- **Shortlist:** firms that have audited delegation/session-key or DEX-router
  code. Ask each for comparable past reports.
- **Contact:** the repository owner (SoyjakAgentic).

## 8. Changes since the November 2026 audit

The November 2026 audit covered the **Trade Router** (at commit `31c9c8c`)
and the Yield Router (since removed, with automatic yield). The **Safe Module**
was not covered. Before any deployment, the next engagement should cover:

- **Trade Router, finding H-1 (High), fixed.** Found by the pre-audit checks
  (an AI security review with a working proof, 12 November 2026); it is the
  case asked about in section 4, question 4. The output of every trade was
  credited to `boughtByRouter`, including trades that were themselves exempt.
  So selling what the router bought (exempt) credited the proceeds, buying
  back with them was exempt too, and so on: sell-and-buy-back could loop with
  no limit, each round paying the fee and up to `MAX_SLIPPAGE_BPS`. **Fix:**
  `_check` returns the exempt part of the input, and `_trade` credits only
  the counted share of the output, `amountOut × (amountIn − exempt) /
  amountIn`. Regression test: "what an exempt sale brings in is not exempt
  itself" in `contracts/test/breakIt.test.js`. Please review the fix and the
  rest of the exemption logic again.
- **Safe Module:** the whole contract (81 lines), never audited.
- **Meme Router:** the whole contract, new.
- **Solana order program:** the whole program, new (SOLANA_ORDERS.md), if
  the same firm covers Solana, **with budgets** (BUDGET_ORDERS.md, added 28
  November 2026). Budgets are the one place where RektBull, not the user,
  chooses the trade, so please look hard at these:
  - Can the rolling window (the last 32 buys in `Budget.recent`, `window_slot`)
    be made to forget a buy that is still inside the period, or to allow more
    than `period_max` in any span of `period_secs`?
  - The market-cap ceiling, `paid × supply ≤ max_mcap_lamports × delivered`.
    Is `paid` (what the venue used plus the fee) what really left the user, on
    both the unwrapped (pump.fun curve) and wrapped-SOL (PumpSwap) paths? Can
    `supply` or `delivered` be inflated within the transaction?
  - The mint check (`mint_allowed`): no mint or freeze authority, only the
    MetadataPointer and TokenMetadata extensions. Is anything missing that lets
    a coin's creator take, freeze or tax the user's coins?
  - The buy-only lists (`PUMP_FUN_BUYS`, `PUMP_AMM_BUYS`). Can a "buy" on a pool
    with wrapped SOL as its base, or a pump.fun buy with unusual accounts, do
    something other than turn the owner's wrapped SOL into coins for the owner?
  - Order fills now run through the same `swap` function. Please confirm the
    move changed nothing for orders (their 28 tests and the venue tests pass
    unchanged). The input's mover is now a parameter (the delegate, or the
    owner's hold for exits), with a list of addresses never passed to the
    exchange.
  - **Exits** (`budget_sell`, `withdraw_position`, the hold and `Position`):
    - Can the hold sign anything but moving a position's coins to the owner's
      transit, or the owner's withdrawal?
    - Can a sale's floor be met with SOL that wasn't the sale's (lamports sent
      to the owner during the transaction)? `delivered` is the owner's lamport
      increase, as in an order's fill.
    - Can `sold` (the hold's balance drop) or the pro-rata cost be gamed, for
      example with coins sent to the hold?
    - `BudgetBuy.position` uses `init_if_needed`. A fresh account is told apart
      by its zero owner, and an existing one must belong to the same budget. Is
      a re-initialisation or substitution possible?
    - Does `withdraw_position` always close an open position (it reads the
      position's address itself) and send every coin to the owner only?
- **Below the bar on the Trade Router, for your view:** `setLimits` resets
  what was spent this period (only the user can call it); for a token that
  taxes transfers, the price is checked before the tax.

### Second AI audit (Fable 5.2, 15 November 2026)

An independent AI review of all five contracts, one reviewer each, run before
this engagement. Every finding came with a proof test; every proof was re-run
and reproduced, and each fixed one is kept as a regression test that now
asserts the safe behaviour. No Critical or High finding. Please review each fix.

| Contract | Finding | What changed | Regression test |
|---|---|---|---|
| Trade Router | **M-1** A sell exemption (`boughtByRouter`) never expired: it survived `revoke()` and new limits, and later covered tokens the user got elsewhere (about $30k sold in one trade under a $10/day limit) | Credits belong to a grant: `setLimits()` and `revoke()` move the account's `creditEpoch` on, and older credits read as zero | `TradeRouterAudit.t.sol` M1 tests |
| | L-1 Real volume is up to 2× the period limit (4× across a window boundary): counted buys plus exempt sales of them | Disclosed on the permission screen and in SESSION_KEYS.md | `test_L1_volumeBoundIsAsDisclosed` |
| | L-2 A trade worth under 1e-8 USD had no price floor | Zero-size and zero-value trades refused | `test_L2_dustAndZeroTradesAreRefused` |
| | L-3 Chainlink min/max answers unchecked | Deploy pre-flight requires each price ≥ 10× the aggregator's minimum and ≥ 3% under its maximum. **Known bound:** the USDC and USDT feeds cap at $1.05, live only if the coin trades above $1.05 | `routerDeploy.test.js` (real feeds) |
| | I-2, I-3 A token could be a venue; duplicate tokens; no onchain cap on a grant | Constructor refuses both; `validUntil` at most 30 days (`MAX_GRANT`) | I2, I3 tests |
| Meme Router | **M-1** A token listed as a venue would let anyone drain approvals of it (anyone can fill their own order) | Constructor refuses the wrapped native and base assets as venues; orders can't trade a venue. Deployment requirement: no venue may answer as a token (pre-flight, when the deploy script is written) | `memeRouterAudit.test.js` M-1 |
| | M-2 A hacked executor can fill a floor order at its floor while the market is higher | The documented worst case; stated plainly in MEME_ROUTER.md | M-2 test checks the bound |
| | L-1 Orders signed by an account that later gains code (EIP-7702) stopped being fillable | ECDSA first, then EIP-1271 | L-1 test |
| | L-2 Native coin a venue handed back stayed in the router | Sent to the account (wrapped where possible) | L-2 test |
| | L-3 No executor-side minimum | `Fill.minAmountOut`, checked with the user's | L-3 test |
| | Info: the input fee was charged on input the venue didn't use | Charged on what was used | memeRouter.test.js |
| Safe Module | L-2 A Safe with the module set as its fallback handler let outsiders set its session | `setSession` and `revoke` accept only exact calldata (a forwarded call carries 20 extra bytes) | `safeModuleAudit.test.js` L-2 (real Safe 1.4.1) |
| | L-1 Disabling the module doesn't end a session; re-enabling revives it | Documented: `revoke()` is the stop, not disabling alone (the app's stop button must send it: re-review N-3) | L-1 test |
| | I-1 No fast stop: RektBull couldn't drop a session, one owner couldn't stop it | `renounce(safe)` by the session key; `revokeFor(safe)` by any single owner (both only end sessions) | I-1 test |
| Solana orders | **M-1** One shared `transit` let anyone (naming themselves executor) use its signature for any venue instruction, e.g. closing its pump.fun volume account and taking the rent, which the next user's buy then paid again | Each owner has their own transit (`["transit", owner]`); a fill may only call the venue's swap instructions (`is_swap`) | orders.rs, pump_fun.rs (real pump.fun) |
| | L-1 Signer flags were forwarded to the venue | Only transit signs a venue call; a fill the owner signed is refused | orders.rs |
| | L-2 The input fee was charged on input the venue didn't use | Charged on what was used (`fee_on_used`) | orders.rs, venues.rs |

### Re-review of the fixes (Fable 5.2, 16 November 2026)

The same AI reviewer, one per contract, reviewing only what changed after the
second AI audit: the fixes above and the break-even cooldown. All the earlier
fixes held; nothing Critical, High or Medium. Every proof was re-run and
reproduced before anything was changed; each fix has a regression test.

| Contract | Finding | What changed | Regression test |
|---|---|---|---|
| Trade Router | N-1 The "twice the limit in a day" disclosure was wrong: credits build across days, so one sale can be far over the daily and per-trade limits | Disclosure corrected (permission screen, SESSION_KEYS.md): over a grant, up to twice (days × daily limit); one sale of everything bought can exceed both limits | (wording) |
| | N-2 Moving bought tokens out doesn't reduce what may be sold exempt within the grant | Accepted and documented: bounded by the grant's buys, each sale still price-checked | (wording) |
| | N-3 Renewing or changing limits wiped the sell credits, so a stop-loss could take days | `setLimits` moves the epoch on only when the grant had ended (or was revoked); an early renewal keeps the credits | `test_M1_renewalKeepsCreditsANewGrantEndsThem` |
| | N-4 A full 30 days could fail on a clock ahead of the chain | The app asks for 10 minutes less | — (it was yield.e2e.js, removed with automatic yield) |
| | I-2 (refined) The spend-permission manager as a venue would let anyone spend another wallet's permission | Constructor refuses it as a venue | `test_spendPermissionManagerIsNotAVenue` |
| Meme Router | N-1 Refusing orders that trade a venue didn't protect approvals of a token wrongly listed as a venue | Constructor refuses any venue that answers `totalSupply()` or `balanceOf()` (0x's AllowanceHolder and four.meme's TokenManager2 revert both, checked onchain). A venue with a pull-from-`from` function (Permit2-style) can't be told apart by a call: the venue list must be reviewed for that before deployment | `memeRouterAudit.test.js` M-1 |
| | N-2 With no wrapped native, one wei sent to the router could block fills for wallets refusing native coin | A wrapped native is required | re-review N-2 test |
| | N-3, N-4, N-5 (Info) Unused input still consumes the order; native refunds on non-unwrap fills pay the fee; docs out of date | Documented in MEME_ROUTER.md | (docs) |
| Safe Module | N-1 `revokeFor` forwarded through a nested owner-Safe's fallback let an outsider end another Safe's session | `revokeFor` and `renounce` take exact calldata | `safeModuleReReview.test.js` N-1 (real Safe 1.4.1) |
| | N-2 `renounce` is one transaction per Safe, and a pending signed `setSession` could revive a key | `retire()`: the session key gives up every session at once, for good; a retired key can't trade or be named again | N-2 test |
| | N-3 The documented stop (revoke with disabling) isn't in the app yet | NatSpec no longer claims it; the app's stop button must send `revoke()` (Stage 4, trade service integration). Built after the second Opus audit (TS2-2): the stop sends `revokeFor(safe)` from the signed-in owner | `tradeRouterSafeAudit2.test.js` TS2-2 |
| | N-4 `SessionRevoked` was emitted with no session | Emitted only when a session ended | N-4 test |
| Solana orders | N-1 Per-owner transit stranded rent: users' volume accounts (about 0.0037 SOL) and the executor's token accounts (about 0.002 SOL per user and coin) | A fill closes transit's emptied token accounts, rent back to the executor who opened them (left open if Token-2022 withheld fees prevent closing); new `close_volume_account`, signed by the owner, closes their transit's pump.fun or PumpSwap volume account and returns its rent to them (only that instruction, never from a fill) | orders.rs; pump_fun.rs `the_owner_gets_their_volume_accounts_rent_back` (real pump.fun) |
| | N-2 The input fee could silently be 0 when the venue used everything | A fill that leaves no room for the fee is refused (`NoRoomForFee`) | `a_fill_that_leaves_no_room_for_the_fee_is_refused` |
| | N-3, N-4, N-5 (Info) The swap allowlist pins third-party instruction names; other transit token accounts aren't checked for leftovers; tests and docs | Documented in SOLANA_ORDERS.md; `fee_on_used` unit test added | lib.rs tests |

Also new since the first list above: fills need address lookup tables (a
PumpSwap fill is 1,317 bytes without one), and each user pays the rent of
pump.fun's and PumpSwap's volume accounts for their own transit (about 0.0018
SOL each, once) in their first order transaction (SOLANA_ORDERS.md).

### Third AI audit: budgets (Fable 5.2, 1 December 2026)

The same AI reviewer, one per area, on everything no AI audit had covered: `RektBullMemeBudgets.sol` and
`RektBullMemeHold.sol` (new), the Solana program's budgets (`lib.rs`, changed since the re-review: the diff
`9af100b..75dacd6`), and `SignInCheck6492.sol`. The executor key was assumed stolen. Every finding came with a proof
test; every proof was re-run here and reproduced before anything was changed, and each is now a regression test that
asserts the safe behaviour. No Critical or High finding. Please review each fix.

| Area | Finding | What changed | Regression test |
|---|---|---|---|
| Meme Budgets | **M-1** A stranger's EIP-1167 clone of four.meme's token code, initialised by them (its `init` has no caller check), passed as a four.meme coin: a stolen key bought it into the stranger's pool, who took 99% of each buy, the ceiling met by a supply they chose | four.meme's TokenManager2 must list the coin as its own (`_tokenInfos(token).base == token`; zero for a clone it never made, checked on a copy of BNB Chain, where a real coin still buys) | `memeBudgetsFable2.test.js` M-1 (stand-ins and BNB Chain fork) |
| | **M-2** Anyone can open the v4 pool the contract builds for a Clanker coin (`initializePoolOpen` on Clanker's hook) at their own price: a buy went there at 10 times the market | The hook must record Clanker's locker for that very pool (`hook.locker(poolId) == factory locker`; zero for an opened pool, read on Base) | M-2 (Base fork); `memeBudgetsBaseCheck.js` still buys and sells a real Clanker coin |
| | L-1 The executor's right to sell a position never ended (a stolen key could sell at the floor a year later, keeping the gain) | `Position.sellUntil` = the budget's end + `SELL_GRACE` (30 days), after which sales are refused (`SellEnded`); `endPosition(token)` lets the owner end it at once, the coins left in the hold | L-1 |
| | I-1 A position emptied straight from the hold stayed alive with one unit sent to the hold, blocking the owner's new budget | A position past `sellUntil`, or whose budget was cancelled, gives way to the owner's new budget | I-1 |
| | I-2 A "no ceiling" budget (`maxMcap` = max uint) could never buy: the check overflowed | `openBudget` refuses `maxMcap` above `MAX_MCAP` (2^128 − 1), which the check can always multiply | I-2 |
| | I-3 Unchecked casts of cost and amount | `SafeCast` | (covered by the suite) |
| | I-4, I-5, I-6 Limits count `amountIn`, not what was paid; Virtuals' graduated path not yet seen live; SignInCheck6492's factory is the signer's | Accepted and documented; the server treats a failed `eth_call` as an invalid signature (already) | — |
| Solana budgets | **F-1** (Medium) A stolen key bought into a hold token account it had made and kept the close authority of; the owner's `withdraw_position` then failed every time (its close was refused) | A buy delivers only to the hold's associated token account; `close_if_empty` leaves alone an account with a close authority or one closed into itself, so no withdrawal or sale depends on a close | `fable2_budgets.rs` f1 |
| | F-2 (Low) Transit's whole output balance counted: one unit of a junk mint sent to transit first met the minimum and the ceiling while the exchange paid the real coins elsewhere | Only what the exchange pays in during the swap is forwarded and counted (transit's output balance at the start is left in the account). A first version required the account to be empty, but transit's accounts are anyone's to send to, so dust would have blocked fills and exits; caught here before the re-review (orders too) | f2 (three) |
| | I-1 A coin the executor made itself passed the mint check; on PumpSwap anyone can open a pool | A budget's PumpSwap buy must go through the coin's canonical pool (`canonical_pool`: pump.fun's pool authority, index 0, with wrapped SOL), checked against a mainnet pool | i1 (both) |
| | I-2, I-4 A hacked executor can sell at exactly the floor; a position keeps the executor it was bought with | Documented in BUDGET_ORDERS.md, for the page | — |
| | I-3, I-5 One hold account per withdrawal; rent of a hold account to the payer | I-3 solved, I-5 reduced, by the associated-token-account rule | — |

Not run here: the 9 Solana tests against copies of pump.fun's and PumpSwap's mainnet accounts (they need fixtures
that aren't committed; docs/SOLANA_ORDERS.md says how to fetch them). Everything that depends on those programs'
own behaviour was marked unverified by the reviewer.

### Re-review of the budget fixes (Fable 5.2, 2 December 2026)

The same reviewer, one per area, on the fixes above. Every fix held; nothing Critical, High or Medium. Each proof was
re-run here before anything changed; each fix has a regression test (`memeBudgetsFable2ReReview.test.js`,
`fable2_rereview.rs`, which also keep the variants that held).

| Area | Finding | What changed | Regression test |
|---|---|---|---|
| Solana budgets | N-1 (Low, before the fixes too) Coins parked in transit's account for a sale (anyone can send to it) came "back" to the hold, so the sale looked like it sold nothing and was refused, every time | A budget sale counts what transit's input account held at entry as sold-and-returned (`Swapped.in_entry`): the sale goes through; the parked coins end up in the owner's hold, outside the position. Orders are unchanged (transit still ends empty) | `n1_` |
| | N-2 (Info) `delivered` was the hold's rise, whatever path the coins took | Never more than what came through transit's output account | `n2_` |
| | N-3 (Info) The pool check assumes PumpSwap's four buy instructions all take the pool first; only `buy_exact_quote_in_v2` is exercised by the client | Accepted: PumpSwap's IDL puts `pool` first in every swap (the client's v2 builder follows it); the real-venue tests (`pumpswap_js.rs`) must be run with mainnet fixtures before deployment | — |
| | N-4 (Info) Stale wording | Corrected (comments name this the third AI audit; I-5 is reduced, not solved: the rent of a hold account someone else opened still goes to the position's payer, about 0.002 SOL) | — |
| Meme Budgets | RR-1 (Info) A position that gave way to a new budget ended silently | `PositionEnded` is emitted; the trade service ends its record when the contract's position belongs to another budget | RR-1 |
| | RR-2 (Info) A budget that ended but wasn't cancelled keeps its coin from the owner's new budget for SELL_GRACE | Accepted: the way out is to cancel the ended budget or end the position; the app should cancel an ended budget when the user renews | RR-2 |

Not confirmed: that a pool opened on Clanker's second listed hook (`0xd60d…68cc`) gets no locker (the reviewer's
`initializePoolOpen` call on it reverted, so it's proven on the first hook only), and whether four.meme's manager (an
unverified upgradeable proxy) can be made to list a coin it didn't create.

### Referral payouts audit (Fable 5.2, 2 December 2026)

Before launch, on what feeds referral cash and pays it out (`rewards/referrals.js`, `rewards/payouts.js`, the fee
paths into `rewards/points.js`, sign-in and wallet linking). Each finding came with a proof that passed against the
code; each proof was re-run here, then turned into a regression test asserting the fix (`test/referralsFable.test.js`).

| Finding | What changed |
|---|---|
| F1 (Critical) A Trade desk proposal was confirmed by any transaction that moved one unit of its token for the wallet, and its planned fee counted (Points, then referral cash paid out) | A trade confirms only when its transaction carries the swap call RektBull prepared, as the transaction's own call or inside the wallet's batch, and (Solana) was signed by the wallet; one transaction confirms one trade (a unique index on confirmed rows). The fee counts only as far as the chain shows it paid (`positions.feeProof`): a token fee's Transfer to the fee wallet; a native fee's call sent as the transaction's own call, a separately sent fee transfer (the page reports each step's hash), or a Safe fee wallet's `SafeReceived`; on Solana the fee wallet's SOL rising. Migration `060`. The per-trade amount stays the user's own setting: a large trade now earns only on a fee it really paid |
| F2 (High) A LI.FI cross-chain swap was marked delivered by anyone's LI.FI transaction, and its quoted fee counted | LI.FI's record must be this hash, from this wallet, to its recipient, of the quoted token, at least the amount quoted less the fee, under RektBull's integrator name; otherwise the swap fails and no fee counts (`crosschain.lifiMismatch`) |
| F3 (High) An old admin session passed the 15-minute check: `/v1/auth/unlink` returned a newly issued token with no signature | Freshness is the token's `sat` (when a wallet last signed), set only by a signature; an unlink keeps the caller's `sat` and expiry, and needs a fresh signature itself |
| F4 (Medium) A SOL payout that landed was marked "never landed" on one empty status answer, so it could be paid twice | Failed only on a finalized error, or when still unseen (status and full transaction) on three checks over two minutes, 150 blocks past its last valid height at finalized |
| F5 (Medium) A stolen session alone could link its own wallet and, 48 hours later, withdraw to it | Linking or unlinking needs a signature from one of the account's wallets in the last 15 minutes, and the owner is alerted on every channel when a wallet is linked |
| F6 (Low) Ten withdrawals that couldn't be sent (an empty float) filled every tick, and nothing behind them was tried | A withdrawal that waits is tried again in a few minutes (`next_try_at`, migration `061`) |
| F7 (Low) After a dropped broadcast, the next payout was signed with the same nonce: one could never confirm, and never failed | Each payout's nonce is kept, and the next is past every payout still on its way; one whose nonce another transaction took fails after repeated checks, and its amount is available again |
| F8 (Low) Freezing an account didn't stop a withdrawal it had already queued | Freezing moves its queued withdrawals to review, the payout job checks the freeze before signing, and a frozen account's withdrawal can't be released |

### Re-review of the referral payout fixes (Opus, 2 December 2026)

The Fable credits ran out as this started, so two Opus reviewers (extra-high effort) re-reviewed the fixes above, one on
the fee paths (F1, F2) and one on sign-in and the payout job (F3 to F8). They found 16 issues, each with a proof that
passed against the code; each proof was re-run here, then turned into a regression test asserting the fix
(`test/feeProofReReview.test.js`, `test/payoutsReReview.test.js`, which also keep the variants that held).

| Finding | What changed |
|---|---|
| RR-A1 (Critical) One paid fee credited again for any number of fake trades: a step hash could name any transaction the wallet ever sent, and only the first fee transaction was checked for reuse | A step's transaction counts only if it is exactly that step's prepared call, from the wallet. A fee counts only from a prepared call the wallet itself ran (`trade/txProof.js`): the transaction is the call, or `debug_traceTransaction` finds the wallet's own call frame in a batch; only what that frame paid the fee wallet counts. Every transaction a fee is counted from is recorded once for any product (`fee_txs`, migration 060) |
| RR-A2 (High) A stranger's fee claimed by wrapping their smart-wallet call in the attacker's transaction (and the victim's trade then failed) | Fees only from the wallet's own call frame; one confirmation per wallet per transaction (`trade_proposals_confirmed_tx` on chain, hash, wallet) |
| RR-A3 (Medium) Two honest smart-wallet trades in one ERC-4337 bundle: the first took both fees, the second never confirmed | The same: each confirms, with its own fee |
| RR-A4 (High) A LI.FI transfer built under RektBull's integrator name, paying no fee, counted as delivered with its fee | The fee counts only when the transaction is the quoted call, sent by the swap's wallet (or traced in its batch); otherwise the swap shows delivered with no Points or referral cash |
| RR-A5 (Low) A cross-chain hash could be squatted by reporting it first | A hash is held only by a swap that succeeded with it (migration 062); a Relay swap records the deposit Relay saw |
| RR-A6 (Low) A native fee paid inside a call was credited in full | Measured from the trace; untraced, the fee on the least the trade was sure to deliver (`min_raw`) |
| RR-B1 (Medium) The wallet-link alert (F5) was queued before the link was saved, so it was never delivered | Queued after the link commits |
| RR-B2 (Medium) Seven older admin routes (airdrops, sponsored links, the research digest) accepted an old admin session | All need a fresh admin signature; a test walks every non-GET `/v1/admin` route |
| RR-B3 (Medium) Admin rights followed the account: a wallet linked to the admin's account could sign in as admin | Tokens carry the signing wallet (`sw`); admin rights need it in `ADMIN_WALLETS`. Linking or unlinking keeps the session's signing time, signer and expiry |
| RR-B4 (Low) A lagging nonce count could hand a payout a nonce already used by one marked sent | The next nonce is past every payout signed (sending or sent) and the mined count |
| RR-B5 (Low) A payout that landed could be failed, and paid again, when RPC nodes lagged or lacked history | Never failed for not being found: marked stuck after 30 minutes, the owners alerted, and the owner marks it never landed (owner's decision, 2 December 2026) |
| RR-B6 (Low) A payout could go to a wallet since unlinked, or one the owner blocked | Held for review; the user can cancel a queued or held withdrawal |
| RR-B7 (Low) Payouts signed beyond the float or the gas; a wrong pending count could leave a nonce gap | Payouts on their way count against the float and the gas; the nonce comes from the mined count and RektBull's own record |
| RR-B8 (Info) A receipt status other than "0x1" counted as a revert | Only 1 is paid and 0 reverted; anything else waits |
| RR-B9 (Info) A 0% partner rate lifted every limit | A partner is a rate above 0% |
| RR-B10 (Info) Freezing doesn't recall a payout already signed | Accepted and documented: its transaction is the payout |

### Second re-review of the referral payout fixes (Opus, 2 December 2026)

Two Opus reviewers (extra-high effort) on the fixes above found 14 more issues, each with a proof; each was re-run here
and turned into a regression test (`test/feeProofReReview2.test.js`, `test/payoutsReReview2.test.js`). The root of the
fee findings was measuring a whole receipt or call tree as the wallet's: the fix counts only the payments a trace shows
inside the wallet's own fee-paying call.

| Finding | What changed |
|---|---|
| RR2-A1 (High) One fee credited to every wallet whose call enclosed it (a four.meme refund, or an approval to an attacker's token, running someone else's paying call) | Fees only from fee-paying calls (0x legs, four.meme's sale, the fee step; never an approval), measured only from the trace inside the wallet's own frame, leaving out anything that calls back into the wallet. Each payment keyed by where it is (`fee_txs`: chain, hash, payment). Untraced, only a fee step sent as a plain transfer counts |
| RR2-A2 (Medium) One failed trace taken as "no tracing", for good | A trace that fails for a passing reason is asked again (for 30 minutes); "no tracing" only when every endpoint of our own refuses the method. Tracing asks only our own endpoints, never public ones |
| RR2-A3 (Low) Two real fees in one batch counted once; two Relay requests in one transaction, the second shown failed | Per-payment keys; Relay swaps keyed by request, no hash index on them |
| RR2-A4 (Info) A trade shown only by calldata set a position and exits | 'unverified': no position, no exits, no fee (owner's decision) |
| RR2-A5 (Info) Migrations 060 and 061 edited after their first commit | Restored as first committed; every later change in migration 063 |
| RR2-A6 (Low) A Relay success without a listed deposit kept the reported hash | No hash is kept |
| RR2-B1 (High) "Never landed" could fail an EVM payout that could still be mined, so it was paid twice | Refused unless the chain shows it can't land; the owner's Speed up (same transfer, same nonce, higher fee) for a stuck EVM payout (owner's decision) |
| RR2-B2 (Medium) Payouts signed behind a stuck one left a nonce gap | A stuck payout holds new payouts on its chain |
| RR2-B3 (Low) A session without `sw` gained one on a re-link | `sw` only from a real signer |
| RR2-B4 (Low) A block on one of an account's wallets didn't hold payouts to the other | Both checked |
| RR2-B5 (Low) Only the 50 oldest payouts on their way were confirmed | All are |
| RR2-B6 (Low) A Solana admin wallet: no alerts, changes logged under no wallet | Alerts match either wallet; changes logged under the signing wallet |
| RR2-B7 (Info) "Waiting" notes overwrote cancelled rows | Only queued rows |
| RR2-B8 (Low, pre-existing) A SOL payout's amount came from one price quote | DefiLlama and CoinGecko must agree within 2% |

### Third review (Opus, 2 December 2026)

Two more Opus reviewers on the fixes above: 13 findings, none High; each proof re-run here and turned into a regression
test (`test/feeProofReview3.test.js`, `test/payoutsReview3.test.js`).

| Finding | What changed |
|---|---|
| RR3-A1 (Medium) Another account's paying call run inside the wallet's fee-paying call (a token's hook) was measured as the wallet's: a victim's credit wiped, a shortfall topped up, one payment counted for two products | Payments only along the path the product pays through (AllowanceHolder and its Settler, TokenManager, the fee token, the fee wallet, DELEGATECALLs of these); any other frame ends the walk |
| RR3-A2 (Low) One plain fee transfer keyed `tx` untraced and `call:r` traced | One key, `call:r`, both ways |
| RR3-A3 (Low) "No tracing" decided on the last endpoint's error, with a broad word list | Only when every endpoint refuses the method itself (JSON-RPC -32601, or a message naming the method as unavailable) |
| RR3-A4 (Low) The trace retry counted from submission; 50 rows could starve a trade | From the first failure, at least 5 tries over 30 minutes; the job takes the trades it checked least recently first (migration 064) |
| RR3-A5 (Low) A smart wallet's later step dropped though its trace showed it | Kept when the trace shows the wallet ran that step's call |
| RR3-A6 (Low, pre-existing) A token without standard Transfer events failed every buy | A swap shown to have run confirms with its fee, without a position |
| RR3-B1 (Medium) "Never landed" read receipts before the nonce count, on any endpoint | One endpoint of our own, the count first (12 blocks deep), then every hash's receipt, and the owner names the transaction that used the nonce, checked |
| RR3-B2 (Low) A SOL payout marked never landed on "not found" | Only when the payout wallet's own history covers its window and doesn't hold it (by slot since the final review, FR-B2) |
| RR3-B3 (Low) A payout on its way counted against the daily limit only for 24 hours; Speed up reset it | Every payout on its way counts; `sent_at` stays the first signing (`resigned_at` for the stuck timer) |
| RR3-B4 (Low) No fee ceiling | Per-chain ceilings (`PAYOUT_MAX_FEE_GWEI_<CHAIN>`) in send and Speed up |
| RR3-B5 (Info) A speed-up that couldn't be signed stopped the rebroadcast | The current transaction keeps going out; the failure is shown |
| RR3-B6 (Info) The two SOL prices weren't independent (DefiLlama's `coingecko:` id) | DefiLlama and Coinbase's exchange ticker |
| RR3-B7 (Info) A second speed-up request raced the first | Refused while one is pending or once it is no longer stuck |

### Final review (Opus, 3 December 2026)

One last pair of Opus reviewers, end to end: every way a fee becomes Points and referral cash, and every step of a
withdrawal. 15 findings: one High, three Medium. Each proof was re-run here and turned into a regression test
(`test/feesFinalReview.test.js`, `test/payoutsFinalReview.test.js`; migrations 065 and 066).

| Finding | What changed |
|---|---|
| FR-A1 (High) Any account could take another wallet's Polymarket fills (and the referral cash on them) by preparing an unsigned order naming that wallet: automatic entries' fills were matched by wallet, to the newest order naming it | A fill is matched by the hash of the order RektBull prepared (the hash covers the account's own key as signer), automatic entries' hashes included (now kept), or by a wallet derived from the account's own key (the key itself, or its Deposit Wallet). A wallet only named (a Proxy, a Safe, an older Deposit Wallet) never matches by wallet |
| FR-A2 (Medium) A fee credited once in Points could pay referral cash again to another account, or after an unfreeze | One row per fee (`fee_credits`, source and reference) in the same transaction: a fee already credited to anyone pays nothing more. A fee that earned no Points still counts as an account's first trade |
| FR-A3 (Low) A fill matched by `takerOrderHash` whatever its side and maker | Only a TAKER fill, of that order's own wallet |
| FR-A4 (Low) A Hyperliquid order relayed from the page credited the signed-in account whoever's agent signed it | Credited only when the order's L1 signer is the account's wallet or an agent it approved (Hyperliquid's `extraAgents`, read fresh) |
| FR-A5 (Low) A Solana Filled event read from any program's log line | Only lines the order program itself logged (the invoke stack followed; cut-short logs give none), for that order, and exactly one; the budget events too |
| FR-A6 (Info) A CoW buy credited the fee on what was paid in | On what's bought, after CoW's network cost |
| FR-A7 (Info) "Never more than the fee" held only by the default settings | The shares are taken in turn from what's left of the fee, the referrer's cash last; a partner rate past what's left is refused |
| FR-B1 (Medium) Speed up on BNB Chain re-signed a legacy payout at 1 wei, and only that was broadcast again | A legacy payout is re-signed as legacy, at the node's price or 125% of its own (the higher), refused under a 10% raise; every transaction signed for a payout is broadcast again |
| FR-B2 (Medium) Anyone could make a stuck SOL payout impossible to settle by padding the payout wallet's history | "Never landed" is checked from the slot the payout's blockhash was read at (recorded): our node's ledger must reach back to it and not hold the transaction |
| FR-B3 (Low) A node's blockhash of any length went into the signed SOL message | Every key and the blockhash exactly 32 bytes, the message exactly 150, the blockhash only from our own endpoint |
| FR-B4 (Low) A smart wallet's sign-in was checked on whichever chain the client named, a testnet among them | A smart wallet signs in only on the chain its account first proved it on (`contract_chain_id`), and never on a testnet in production |
| FR-B5 (Low) Payouts ran last in the chained trade job: any earlier failure skipped them | A job of their own (`referral_payouts`) |
| FR-B6 (Info) The signed message said $10.00 while $10.004999 was paid | Withdrawals are whole cents, rounded down |
| FR-B7 (Info) Nothing in the schema stopped two payouts at one nonce | A unique index on the asset, wallet and nonce of payouts on their way or sent |
| FR-B8 (Info) Two confirmations at once gave a 500 | The second is refused (409) |

### Opus 5.5 audit: DEX budgets (3 December 2026)

Two Opus 5.5 reviewers, one per area, on what was built on 3 December: `RektBullDexBudgets.sol` (EVM DEX pools, PR
#139) and the order program's `dex_buy` and `dex_sell` (Solana DEX pools and launchpads, PR #140). The executor key was
assumed stolen. Every proof was re-run here and reproduced before anything changed; each is now a regression test
(`contracts/test/dexBudgetsOpus.test.js`, on copies of Ethereum and Base; `solana/.../tests/opus_dex.rs`). No Critical
or High finding. In both, the weakness was the same: a checker signature allowed more than the one trade it was made
for, so one stolen key could do part of what should need both. Please review each fix.

| Area | Finding | What changed | Regression test |
|---|---|---|---|
| DEX Budgets (EVM) | **OP-1** (Medium) A checker signature named no amount and no least out, and worked any number of times for 15 minutes. With the executor key alone, a published sale signature sold whole positions at their floor in a dumped pool (3 users, 21.6 WETH lost on a copy of Ethereum), and a published buy signature spent budgets at 4x the price | The `Check` signs the exact amount, the least out and a sequence number (the budget's `totalUsed` for a buy, the position's amount for a sale), and each digest is used once (`checkUsed`, `CheckUsed`). The checks service prices the trade itself (DexScreener's price of the coin against the quote asset's) and refuses a least out more than 20% under it. The trade service prices a trade by simulating it with a signature whose least out is the most there is, which can never fill; the buy's least-out check now comes after the impact and ceiling checks, so such a simulation still reports them | OP-1 (sale), OP-1 (buy) |
| | OP-2 (Low) The impact and depth checks read the pool as it is: a move earlier in the block passes both | The signed least out, priced before the trade, holds the price; documented that these checks aren't manipulation-proof | OP-2 |
| | OP-3 (Info) A signature made days ahead (a far deadline) worked days later | It names the budget's spend so far (or the position's coins), so it dies once the budget trades; documented | OP-3 |
| | OP-4 (Low) Native coin forced in (SELFDESTRUCT) was counted as the next v4 trade's: it blocked smaller v4 buys and went to the next trader as a refund | Only the native coin a trade itself produced is wrapped | OP-4 |
| | OP-6 (Info) The ceiling check could overflow | `Math.mulDiv`, rounded up | (covered by the suite) |
| | OP-9 (Info) A Camelot v2 stable pair would be priced as x*y=k | Refused (`stableSwap()` true) | — (reasoned; no stable pair on the forks' venues) |
| | OP-5, OP-7, OP-8, OP-10 (Info) v3/v4 depth is virtual; a cancelled budget's positions stay sellable until 30 days after its end; tokens sent to the contract stay there; the service must price independently and send privately | Documented in BUDGET_ORDERS.md ("What the checks don't do"); the service prices independently (OP-1) and already sends through private relays where set | — |
| Solana DEX venues | **OS-1** (Medium) The executor key alone sold a DEX-bought position through the old `budget_sell`, with no checker signature, in a PumpSwap pool it opened itself, at the floor; `budget_sell` didn't require the canonical pool, as the docs said it did | A PumpSwap sale through `budget_sell` must name the coin's canonical pool first (as a buy must). A coin that isn't pump.fun's has neither curve nor canonical pool, so a DEX-bought position sells only through `dex_sell` | `os1_` (both) |
| | OS-2 (Low) A sale's signature worked again once a buy brought the position back to the signed size, or after it closed and reopened | `dex_buy` and `dex_sell` take the signed message's SHA-256 and create a record at it (`CheckUsed`, Anchor `init`): a second use fails. `close_check` closes it after the deadline (anyone may send it; the rent goes back to the executor that paid it, about 0.0012 SOL), which the trade service does each pass (migration 072) | `os2_` (three, with the closing) |
| | OS-3 (Info) A buy's signature worked again on a budget cancelled and placed again at the same address | The same record | `os3_` |
| | OS-5 (Info) Coins parked in transit, more than a sale's amount, failed that sale (`Math`) | `sold` is counted as what was held plus what was parked, less what's left: the sale goes through and the parked coins end up in the hold | `os5_` |
| | OS-4, OS-6 (Info) `min_liquidity` reads a vault anyone can add to (and on concentrated pools isn't depth at the price); the venues' own programs (all upgradeable) are the boundary; Solana positions have no sale end date | Documented in BUDGET_ORDERS.md ("What the program doesn't check") | — |

The service follows: `src/trade/solanaOrderProgram.js` (the record, `close_check`), `src/trade/solanaBudgetTx.js`,
`src/trade/sniper.js` (closing records), `src/checks/service.js` and `src/checks/evmCheck.js` (the exact trade and its
price), `src/trade/dexBudgets.js` (simulate, then sign). `tests/budget_client.rs` now also compares the service's
`dex_buy`, `dex_sell` and `close_check` with the program's own account lists and encoding.

### Second Opus audit: the checks service (23 December 2026)

One reviewer on the checks service (`src/checks/`, `src/routes/checks.js`) and the DEX-budget trade-service code
around it, and one on `RektBullDexBudgets.sol` (its findings, DB2-1 to DB2-4, are fixed in a PR of their own). The
trade service and its executor key were assumed compromised. Every proof was re-run here before anything changed. Each
is now a regression test in `test/checksAudit2.test.js`, asserting the fixed behaviour; CK2-1's is also on a copy of
Base in `contracts/test/checksAudit2.fork.test.js`. There was no Critical or High finding.

| Finding | What changed | Regression test |
|---|---|---|
| **CK2-1** (Medium) A pool trade was priced only within 20% of DexScreener, in any pool a listed factory records. A trade service that opened a pool at an unused fee tier took about a fifth of each buy and each sale, and a followed wallet could lead copies into its own pool for about 6% each way. Solana had the same 20% against Jupiter | A pool trade's least out must be within `CHECKS_POOL_PRICE_GAP_BPS` (3%) of the checks service's own 0x price for the same trade (EVM, the best across the chain's pools) or Jupiter's quote (Solana). The trade service asks for half of it below what it simulated. DexScreener's 20% stays as a second source | CK2-1, both files |
| **CK2-2** (Medium) The coin checks failed open: without GoPlus a coin passed on 0x's probe alone, and an RPC failure read as "not upgradeable". Rows in the shared `admin_settings` switched those sources off for the checks service | A coin is refused unless GoPlus, the explorer, the RPC's ownership read and 0x's probe each ran, and the refusal names which one didn't. An RPC failure is a check that didn't run. The checks service ignores the admin panel's provider switches and limits. Its own database role is documented (docs/DEPLOY.md), for the owner to set up | CK2-2 (a), (b) |
| CK2-3 (Low) `CHECKS_CALLER` was read from `Authorization`, which Cloud Run passes on unchecked when `X-Serverless-Authorization` is sent | The signing service's rule: the one token Cloud Run checked, and a request with both is refused (`src/lib/idToken.js`) | CK2-3 |
| CK2-4 (Low) A hint fixed the coin's verdict for six hours | The checks service signs a buy only on a scan at most `CHECKS_COIN_SCAN_TTL_SECONDS` (5 minutes) old. Signals count against an hourly budget of their own | CK2-4 |
| CK2-5 (Low) Any unreadable pair (13 dust pairs on another DEX, an empty v4 pool the PositionManager doesn't know) kept a coin off 0x | Each pair's factory is read, so another DEX's pairs are dropped. An unknown v4 pool's depth is read from its id alone, and below the budget's depth it doesn't count. Up to 40 pairs are read | CK2-5 |
| CK2-6 (Info) The 0x-sale rule rests on `check_decisions`, which every service can write | It holds once the checks service has its own role and schema (docs/DEPLOY.md). A 0x sale's price is held to 1.5% of the service's own quote either way | CK2-6 (still shows the gap) |
| CK2-7 (Info) A pool at an unusual fee tier that DexScreener doesn't list wasn't seen | Every v3 tier a factory may enable is looked up, and every tick spacing a Slipstream factory lists | CK2-7 |
| CK2-8 (Low) The checks service's RPC URL, with its key in it, reached the user's budget screen | URLs and keys are taken out of what the checks service returns and records, and of a DEX position's `last_error` (`src/lib/scrubUrls.js`) | CK2-8 |
| CK2-9 (Low) The room kept for exits in daily limits didn't reach the checks service | A sale's request runs inside `usage.protective` there, and so does the trade service's exit pass from its listener | CK2-9 |

**Since (31 December 2026, the owner's decision of 25 December):** GoPlus has a stand-in in CK2-2's rule. When it
doesn't answer, RektBull's own read of the largest holders (Blockscout's holder list, each holder's code and the supply
from the RPC) takes its place; a coin neither could check is still refused, naming both (`dueDiligence.STAND_INS`,
docs/TOKEN_CHECKS.md). The explorer, the RPC's ownership read and 0x's probe have none. `test/checksAudit2.test.js` keeps
the refusal; `test/tokenCheckSources.test.js` the stand-in.

The contract reviewer's note on pool trades: the trade service asked for 85% of its own simulation, and private
sending was on only on BNB Chain, so on Ethereum any searcher could take up to about 15% of a trade. Both are fixed:
the 3% gap above, and private sending on Ethereum by default (docs/PRIVATE_SEND.md).

### Second Opus audit: DEX Budgets (23 December 2026)

A second review of `RektBullDexBudgets.sol` (with the `RektBullMemeHold.sol` it creates), the 0x route included, assuming
a stolen executor key, a stolen checker key, both, a hostile coin, a hostile pool from a listed factory, and a hostile
or re-pointed 0x Settler. 0 Critical, 0 High, 0 Medium, 1 Low, 3 Info: every limit, the hold-only delivery on pool
routes, the floor, the sale window and "the most a user can lose is the budget" held. Each proof is now a regression
test (`contracts/test/dexBudgetsAudit2.test.js`, with `contracts/contracts/test/Audit2Mocks.sol`). Please review each fix.

| Finding | What changed | Regression test |
|---|---|---|
| **DB2-1** (Low) A sale's sequence number was the position's amount, which moves both ways: an unused sale signature (dropped, or reverted at its least out, and public) worked again once the position traded back to that amount | A position counts its buys and sales (`trades`, a `uint32` beside `quote` and `sellUntil`), and a closed position keeps the count (only its budget, cost and amount are cleared), so it only grows. A sale is signed at `(trades << 128) \| amount` | DB2-1 |
| DB2-2 (Info) A simulation's signature (least out 2^256 − 1) never filled only because a position's amount is 128 bits: a coin reporting the most there is as delivered passed every check before the cast | Stated as a rule: a least out of 2^256 − 1 is refused (`BelowMinimum`) on buys and sales; the service's pricing still reads `BelowMinimum`'s first argument | DB2-2 (buy and sale) |
| DB2-3 (Info) solc 0.8.24 via-IR has two optimizer bugs published in 2026 (SOL-2026-7, fixed in 0.8.38; SOL-2026-10, fixed in 0.9.1, unreleased), and 47 bytes of code were left | Built with 0.8.39 (24,391 bytes, 185 to spare); the hold's pragma allows both builds. Re-check SOL-2026-10 when 0.9.1 ships | DB2-3 (the version, from the code's metadata, and the size) |
| DB2-4 (Info) Docs and comments overstated what the contract checks: sale signatures, a sale's price, "only" on 0x routes, the both-keys worst case, the hold's comments, "nothing can stop that" | Corrected in the contract's and the hold's comments, `BUDGET_ORDERS.md` and the checks service's comments; the page's exits text names a coin's own transfer controls | DB2-4 (a sale isn't checked for impact) |

The checks service and the trade service follow: a sale is signed at the position's `trades` and amount
(`src/checks/service.js`, `src/trade/dexBudgetTx.js`). CLAUDE.md's DEX-pools sentence on 0x ("the coins go only to the
user's hold") and its both-keys worst case are the owner's to correct (DB2-4).

`contracts/config/<chain>.json` lists the Trade Router and the Safe Module
under `awaitingAudit`, so the deploy pre-flight refuses both until the new
audit's commit replaces `auditedCommit` and the entries are removed.

### Second Opus audit: the Solana order program (25 December 2026)

A second review of `solana/programs/rektbull-orders/src/lib.rs` (orders, budgets, `dex_buy` and `dex_sell`), assuming
a stolen executor key, a stolen checker key, a stranger, and a hostile coin, pool or venue account. 0 Critical, 1 High,
0 Medium, 1 Low, 3 Info. Every earlier fix held (the 121 earlier tests pass). Each proof is now a regression test
(`solana/programs/rektbull-orders/tests/opus2_audit.rs`, with 8 `holds_*` tests of attacks that were tried and held).
Please review each fix.

| Finding | What changed | Regression test |
|---|---|---|
| **SO2-5** (High) A stolen executor key could make every withdrawal of a position it had opened fail, for good: it empties its own address and deploys a program there. `withdraw_position` credited the position's payer twice in one instruction, the hold account's rent through a Token CPI and the position's rent directly, and the runtime doesn't copy a CPI's change to an executable account back into the caller, so the instruction failed (`UnbalancedInstruction`). Nothing else moves the hold's coins. A sale that sells a position out had the same pattern | The hold account's rent goes into the position (an account of this program's, which is synced after the CPI), then the position's lamports go to the payer in one direct credit; when the payer's address is a program, to the owner instead (`WithdrawPosition.owner` is now writable; `src/trade/solanaOrderProgram.js` marks it so). The same in `sell()` | `so2_5_*`; `holds_the_owners_withdrawal_isnt_blocked_by_an_empty_payer` |
| SO2-1 (Low) A SOL output (an order's sale, `budget_sell`, `dex_sell`) counted SOL that was in transit before the exchange call: a stolen executor key could top transit up to the user's minimum or floor in an earlier instruction and have the exchange pay the real proceeds elsewhere. The user still got their minimum or floor (the documented worst case), for free to the attacker | What transit and its wrapped-SOL output account hold at entry is measured, and what reaches the owner counts only up to what the exchange paid in beyond it, less the fee (F-2 does this for tokens). The SOL that was there still reaches the owner | `so2_1_*` (orders, budget sales, checked DEX sales), `so2_1_2_*` |
| SO2-2 (Info) A curve buy's unwrap sent the executor everything in transit's wrapped-SOL account above `amount_in`, not only its rent | What that account held before the buy stays in transit and reaches the owner as unused input; the executor gets only the rent. The exchange can't spend it either (CodeRabbit on the fix): what a curve buy uses, with the fee, is at most `amount_in`, so a position's cost is never more than the budget counted | `so2_2_*` |
| SO2-3 (Info) `dex_sell` doesn't check `min_liquidity`; the docs stated the rule for DEX pools in general | Docs: the minimum is for buys, so a position can always be sold; the checker's least out bounds a sale's price (`BUDGET_ORDERS.md`, CLAUDE.md) | `info_so2_3_*` |
| SO2-4 (Info) `withdraw_position` moves the hold account it's given, not "everything the hold has of the coin" | Docs and comments say so: the app passes the coin's own account, and any other account of the hold comes out with a second call (`BUDGET_ORDERS.md`, `lib.rs`, `solanaOrderProgram.js`) | `info_so2_4_*` |

The audit also listed statements in the docs and comments that the findings made untrue ("nothing can stop" a
withdrawal, "an exchange paying someone else fails the price check", "only the account's rent", the program header's
venues); the fixes make the first three true again, and the rest are corrected. `tests/orders.rs`'
`random_sequences_keep_the_invariants` now runs 96 sequences instead of 64 to keep its floor of 150 fills: some of the
fills it counted before were SO2-1 itself (stray SOL in transit making up the user's minimum).

Alongside the audit, the program got the tools the contracts have (docs/SECURITY_SCANNING.md, "Solana program"): a
stateful fuzzer of budgets against a model (`tests/budget_fuzz.rs`), Kani proofs of the rolling window
(`src/proofs.rs`), and Trail of Bits' Solana lints with a reviewed exceptions file (`solana/lints.triage.json`). None
of them found SO2-5 or SO2-1, which depend on what the runtime does with a program's address and on SOL left in
transit from outside the instruction.

Not confirmed: SO2-1 against the real Jupiter, PumpSwap and DEX programs (whether a trader can name a receiving account
outside transit; the repo has no saved copies of those programs), and SO2-5 on a live validator (proven on Agave 4.3.2
in LiteSVM). Both fixes hold either way.

### Second Opus audit: the Trade Router and Safe Module (25 December 2026)

A second review of `RektBullTradeRouter.sol` and `RektBullSafeModule.sol` and of how the app uses them (the delegation
template, the permissions registry, the setup calls, the exit watcher and the page's stop), assuming a stolen session
key (with code, through EIP-7702), a hostile venue or 0x Settler behind 0x's real AllowanceHolder, and an outsider. 0
Critical, 0 High, 0 Medium, 5 Low, 2 Info. Nothing found moves a user's funds to anyone but the account, the fee
wallet or the exchange's counterparty (G1 to G9 held, with 14 attacks tried and refused). Each proof is now a
regression test (`contracts/test/TradeRouterSafeAudit2.t.sol` and `contracts/test/tradeRouterSafeAudit2.test.js`,
with `contracts/contracts/test/TradeSafeAudit2Mocks.sol`: on copies of Base Sepolia, against MetaMask's, Safe's and
Coinbase's real contracts, and of Base, against 0x's real AllowanceHolder). Please review each fix.

| Finding | What changed | Regression test |
|---|---|---|
| TS2-1 (Low) MetaMask: the page's stop sent only the router's `revoke()`. The delegation stayed valid, and the next `setLimits` revived every unexpired delegation the wallet had signed, including one to a key RektBull had rotated out | Every Trade Router delegation carries a fifth caveat, MetaMask's NonceEnforcer at the wallet's current nonce (the registry requires it and checks the nonce onchain); the stop moves the nonce on (`incrementNonce`), which ends them all for good | TS2-1 (real DelegationManager v1.3.0); `test/trading.test.js` (the registry) |
| TS2-2 (Low) Safe: the stop sent the router's `revoke()` from the owner's own wallet, so the Safe's session and limits stayed live while the page said it had stopped (the re-review's N-3, still open) | `POST /v1/trading/auto/stop` (`permissions.stop`) gives the calls the signed-in wallet sends: the module's `revokeFor(safe)` for each Safe the account linked whose session is live. The Safe's own router limits can only be cleared from the Safe: listed for its owners | TS2-2 (real Safe 1.4.1); `test/autonomous.e2e.js` (the stop, end to end) |
| TS2-3 (Low) Sell credits outlived a lowering of the limits and added up across renewals: a stolen key sold $4,800 of WETH the user got elsewhere, exempt, under a $10 limit | `setLimits` with a lower per-trade or period limit moves the epoch on, as an ended grant does; a live renewal at the same or higher limits still keeps the credits (N-3), which now add up across renewals by design, as the NatSpec and SESSION_KEYS.md say | TS2-3 (both) |
| TS2-4 (Low) The wallet-side caps the app set up (a Coinbase spend permission of one day's limit at the setup price; ERC-20 approvals of the limits at the day's price) could refuse the stop-loss, which always sold the whole position and retried it forever | The exit watcher sells what the wallet allows now (its balance, and the allowance or what is left of the spend permission's period) and the rest at a later check, alerting the user when an approval is what's short (`exits.sellableNow`). A token the router buys gets twice the limits' worth (Coinbase: over the whole permission, a day) | TS2-4 (Coinbase, real Spend Permission Manager; ERC-20) |
| TS2-5 (Low) The router's setters accepted calls forwarded by a Safe's fallback handler: a Safe that made the router its fallback handler let any outsider set its limits and trade it | `setLimits`, `setOperator` and `revoke` take exact calldata, as the module's setters do. `swap`'s calldata is dynamic, so a forwarded `swap` can't be told apart: it stays within the limits the owners set. SESSION_KEYS.md: never make the router or the module a Safe's fallback handler | TS2-5 (real Safe 1.4.1) |
| TS2-6 (Info) Both were built with solc 0.8.24 via IR, which has two published 2026 optimizer bugs (SOL-2026-7, SOL-2026-10); no miscompilation was found | Built with 0.8.39 at the same settings; the deploy pre-flight requires it (`checkSources`). Re-check SOL-2026-10 when 0.9.1 ships | TS2-6 (the version, from the code's metadata) |
| TS2-7 (Info) "An exit is never blocked by them" was false: once the grant ends nothing trades, exempt sales included | The NatSpec, SESSION_KEYS.md, `exits.js` and the permission screen state the rule (no grace period: a stolen key would keep selling after the grant) | TS2-7 |

The audit also listed 20 statements in the NatSpec, this brief, SESSION_KEYS.md, ROUTER_DEPLOYMENT.md, `exits.js` and
the page that weren't true (among them the line counts, G8's "only the Safe itself", the accepted worst case, "per
token", the Smart Sessions module, the Safe Module's size and the stop button); all are corrected. Alongside it the two
contracts got Halmos checks (`contracts/fuzz/halmos/SafeModule.halmos.sol`, 7, and `TradeRouter.halmos.sol`, 7, among
them TS2-3's and TS2-5's rules; two pick the trade's size from fixed values, because the credit arithmetic is too much
for the solver with a symbolic one). Each was run against the contract with its rule taken out (16 such changes), and
failed each time. Their Medusa suites ran 30 minutes each with no failure, and Slither found nothing new. Moving to
0.8.39 showed a test-harness quirk: its optimizer may keep one read of `block.timestamp` across a `vm.warp`, so
`TradeRouterAudit.t.sol` now reads the time with `vm.getBlockTimestamp()` (the contracts aren't affected: the time
is constant within a real transaction).

`contracts/config/<chain>.json` still lists both contracts under `awaitingAudit`: this review doesn't replace the
external audit, so the deploy pre-flight refuses them until that audit's commit replaces `auditedCommit`.

### Second Opus audit: sign-in and wallet linking (29 December 2026)

A second review of sign-in (EVM, smart wallets through EIP-1271 and EIP-6492, Solana, Telegram's Mini App), sessions,
and linking and unlinking wallets, with what trusts the linked wallet (referral payouts, automatic trading, the admin
panel, data export and deletion), assuming an attacker with their own wallets, a stolen session, or a leaked key of one
of the account's wallets. 0 Critical, 0 High, 1 Medium, 4 Low, 2 Info. The signatures held: no one signs in as a wallet
they don't hold, or links one they don't control; challenges are single-use, expiring and bound to their purpose and
account; admin rights come only from the wallet that signed the session. The gaps were in what a session could still
do afterwards. Each proof is now a regression test (`test/signInAudit1.test.js` to `test/signInAudit7.test.js`), each
failing before its fix.

| Finding | What changed |
|---|---|
| SI-1 (Medium) A session kept working for its 7 days after the wallet that signed it was unlinked, and still counted as fresh: a leaked key's holder, signed out by the owner's unlink, linked their own wallet with it and then unlinked the owner's | `optionalAuth` reads the account's wallets on every request: a full session counts only while its signer (`sw`) is still one of them (one with none is refused), and the request sees the wallets as they are now. So a wallet can't unlink itself (its session would end with it): the other wallet's session does it, and the account menu offers Unlink only there |
| SI-2 (Low) A block reached only the wallets named in the token, so a session issued before the blocked wallet was linked kept working | The block is checked against the token's wallets and the account's wallets now |
| SI-3 (Low) A session alone, of any age, linked the attacker's Telegram and switched on "Trade from Telegram", a lasting hold on the account's Hyperliquid grant, and the owner wasn't told | Both need a fresh signature from a full session (`requireFreshSignIn`), as linking a wallet does; switching off never does. A linked chat is told to every channel of the account |
| SI-4 (Low) The session that links a wallet could first remove every channel, unseen, so the wallet-link alert reached nobody | A removed channel is told it was removed; the wallet-link alert is critical (no minimum severity holds it back) |
| SI-5 (Low) Deleting data went through while a Solana, meme or DEX budget was open, which kept trading with its alerts going nowhere | Refused while any of them is open and current, its rows locked as the orders' are |
| SI-6 (Info) OpenSSL accepted small-order Ed25519 public keys, so one fixed signature signed in as two Solana addresses nobody holds | `siws.signedBy` refuses small-order keys (y = 0, 1, p − 1 and the two of order 8, either sign) and encodings of y at or above p |
| SI-7 (Info) Unlinking the EVM wallet neither named nor ended automatic GMX trading (it ended only at its next send, dropping a queued stop-loss) | `walletChange` names and ends GMX's grant (as `gmx/auto.js` ends one) and automatic GMX follows with the rest |

Follow-up from the security review of the fixes: a Telegram chat a session linked, and "Trade from Telegram" a session
switched on, outlived an unlink of the wallet that signed that session in (SI-1 ends the session, not what it set up).
The chat now records the session's wallet (`alert_channels.linked_by`, from the link code's `signer`), and the switch
its own (`telegram_trading.switched_on_by`); unlinking that wallet, either kind, names them in its confirmation and
turns them off in the unlink's transaction (`walletChange.telegramEnds`, `test/telegramUnlink.test.js`). A chat or a
switch that names no wallet counts as the unlinked wallet's.
What a session had under way is held to it too (CodeRabbit on #276): a link code is used, its wallet checked as still
linked and the chat linked in one transaction, and "Trade from Telegram" is switched on only after the same check, each
under the account row's lock the unlink takes (`walletChange.signerLinked`). A code asked for before the unlink links
nothing after it, and an enable already past the sign-in check when the unlink commits is refused.

Not changed, as the audit found them sound or inherent: the challenge id is a bearer token, so a phished signature of
RektBull's message signs the victim in for the phisher (EIP-4361 wallets warn on a domain mismatch; most Solana wallets
don't check); the link message doesn't name the account, which is no worse than that; Telegram launch data can be
replayed within its hour; Hyperliquid copy follows outlive a deletion, idle with no grant.

### Second Opus audit: referral payouts (29 December 2026)

A second review of the referral payouts (`src/rewards/payouts.js`, `src/rewards/referrals.js`, the fee crediting that
feeds them, the admin payout controls), after the five rounds of 2-3 December and the removal of the paid services on
26-27 December, assuming an attacker with many accounts and wallets who can race requests, or a stolen user or admin
session. 0 Critical, 0 High, 0 Medium, 1 Low, 4 Info. The payout path held: each fee is credited once, cash never
exceeds the fee, withdrawals are serialized per account and checked again against earnings at send, a payout goes only
to the account's current 48-hour-linked wallet, which signed for it, it is signed and recorded before it's broadcast,
and no admin route names a destination. Since the cleanup, cash comes only from fees on results (no sold product is
left in `SOURCES`). Each finding is a regression test in `test/payoutsAudit2.test.js`, each failing before its fix.

| Finding | What changed |
|---|---|
| PO-1 (Low) For about a minute after each start, the trade service ran on the environment's defaults, not the owner's settings: payouts up to the default all-accounts limit ($10,000) went out with no limit alert, and fees were credited Points at the default rate | The payout job reads the all-accounts limit from the database before each payout, as the pause and the blocks are read. The worker and the trade service load the settings before their jobs start, and don't start if they can't |
| PO-2 (Info) A withdrawal's asset could be a name from Object's prototype (`constructor`): queued, never payable, its amount reserved until cancelled | Only the listed assets (`Object.hasOwn`), and the table takes only those (migration 117) |
| PO-3 (Info) A payout was marked paid or failed on any endpoint, the keyless public fallback included, and failed on a revert in the head block, while "never landed" needs our own endpoint and 12 blocks of depth | Paid or failed only on RektBull's own endpoint; a revert counts 12 blocks deep. With no endpoint of our own, the payout is only broadcast again, and after 30 minutes the owner is told it's stuck |
| PO-4 (Info) The pause was read once per pass, so a pause made during a pass let the rest of it (up to 10 payouts) go out | Read again just before each payout is signed |
| PO-5 (Info) A blocked wallet's check counted as "not blocked" if its read failed | The error stops the payout; it's tried again in 2 minutes |

Not changed, as the audit found them sound or out of reach: a smart wallet's withdrawal signature is checked on the
payout chain (an attacker would need a contract at the same address there); "never landed" on Solana relies on our
node's history index covering the payout's slot (operational, and the owner still acts); rounding to a millionth of a
dollar, within the cap on shares; a referral attached before a pending fee is credited; one-level loops between two
accounts, bounded by the fee.

### Second Opus audit: the trade service's decisions (30 December 2026)

A second review of the code that decides what RektBull's executor does without the user's signature on each trade:
the copy signals (`src/services/walletTracker.js`, `walletStream.js`, `solanaTracker.js`), the coin checks before an
automatic buy (`src/trade/memeBudgets.js`, `sniper.js`, `autonomous.js`), the exit passes of the Solana, BNB Chain and
Base, and DEX budgets, the executor's sending (`src/trade/privateSend.js`) and the emergency stop, assuming an outsider
who can send any wallet coins or transactions, a bad or lying RPC or block engine, and free data plans that refuse
calls. 0 Critical, 0 High, 2 Medium, 3 Low, 2 Info. The onchain limits held throughout: nothing found lets the
executor spend a budget beyond its limits, buy outside its venues, or send a user's coins or proceeds anywhere but to
the user. Each finding is a regression test (`test/tradeAudit2-<n>-*.test.js`), each failing before its fix.

| Finding | What changed |
|---|---|
| TS-1 (Medium) A copy started by a "buy" the followed wallet never made: on EVM a swap (a token in and one out) counted without checking who sent the transaction, so anyone could move a followed wallet's approved tokens and send it a coin in one transaction; on Solana any transaction touching the wallet's token accounts counted, signed by it or not. Either started automatic copy buys of a coin the attacker chose | A swap counts only if the followed wallet sent the transaction (its receipt's `from`, which the stream already has; one that can't be read fails the read, which tries again, so no sale is dropped); on Solana only a transaction the wallet signed |
| TS-2 (Low) Deleting an account's data while one of its budgets was open | Fixed by the sign-in audit's SI-5 (#269), which refuses the deletion while a budget is open |
| TS-3 (Low) Two exit passes at once (the tick's and the listener's) sent two sales of one position; the second reverted, at the executor's gas | Each pass claims the position atomically before it sends a sale (DEX, BNB Chain and Base, and Solana budgets) |
| TS-4 (Medium) The coin checks before an automatic buy failed open: the BNB Chain and Base budgets (whose contract takes no checker's signature) refused a coin only when both 0x's probe and GoPlus failed, and the sniper passed a coin whose holders couldn't be read, as "low risk"; the session-key trades the same | One rule (`dueDiligence.buyCheck`, the checks service's CK2-2): a coin passes only if GoPlus, the explorer, the RPC's ownership read and 0x's probe all ran (on Solana: the mint, the largest holders and Jupiter's probe), with no critical or high risk |
| TS-5 (Low) No ceiling on the executor's EVM fees: an RPC answering a 5,000 gwei priority fee made every budget trade and meme fill pay it, until the executor's gas money ran out (and with it the users' exits) | The fee is lowered to the chain's ceiling (`EXECUTOR_MAX_FEE_GWEI_<CHAIN>`, else the no-op's); when the node's own price is over it, nothing is signed and the owners are told |
| TS-6 (Info) The executor's Jito tips went to whatever account the block engine's `getTipAccounts` named, kept a day | Only Jito's 8 pinned tip accounts, as the trades users sign |
| TS-7 (Info) The admin guide said the emergency stop sends no exits, but budgets keep selling under it (by design: a stop never leaves coins without their exits) | docs/ADMIN.md says so, and what does stop them |

### Second Opus audit: the web surface and the Aster relay (30 December 2026)

A second review of every route (`src/routes/*.js`, `src/app.js` and its middleware: ownership of every id, sign-in and
admin checks, input, SSRF, XSS in the pages, leaks, CSRF and CORS, the signing service's routes, Telegram's webhook and
the Mini App) and of the Aster relay (`src/aster/relay.js`: the allowlist, smuggled parameters, fee rates, another
account's keys, an open proxy over RektBull's address), assuming an attacker with a copy of a user's session token (not
their wallet), many accounts, or none. 0 Critical, 0 High, 1 Medium, 0 Low, 2 Info. Every handler held to the
signed-in account; the relay relays only its 16 endpoints, with RektBull's builder and rates, never a withdrawal,
transfer or spot call. Each finding is a regression test in `test/webAudit2.test.js`, each failing before its fix.

| Finding | What changed |
|---|---|
| WA-1 (Medium) A copied session, however old, linked the thief's own Telegram chat and switched on "Trade from Telegram". The chat then traded the account's Hyperliquid automatic grant within its terms (`/long`, `/short`, `/close`, the Mini App's fresh tokens) long after the session expired, and the owner was never told | Linking an alert channel (Telegram, email, push) and switching on "Trade from Telegram" need a signature from the last 15 minutes (`requireFreshSignIn`), as linking a wallet does (F5); switching off never does. A newly linked channel tells the owner, in the inbox and on every channel, at critical so no channel's threshold holds it back (`accountNotice`, as sign-in audit SI-3 does for Telegram). Telegram trading trades only from the chats linked when it was switched on (`telegram_trading.chats`, migration 119); the Perps page lists them |
| WA-2 (Info) A push subscription could name any `https://` host, so alerts (encrypted with the caller's keys) could be pointed at any server, and the worker posted to any host named | Only the browsers' own push services (FCM, Mozilla's, Apple's, WNS); adding one needs a fresh signature and tells the owner (WA-1) |
| WA-3 (Info) `POST /v1/claims/:id/confirm` read any transactions named for a claim already confirmed, so anyone with its id could mark it failed | A confirmed claim is recorded once: confirming it again returns what was recorded |
