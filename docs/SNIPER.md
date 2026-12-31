# The graduation sniper

*Status: built (28 November 2026), **off** (`SNIPER_ENABLED`). It runs on budgets in RektBull's order program
([BUDGET_ORDERS.md](BUDGET_ORDERS.md)), which isn't audited or deployed yet. It stays off until that's done. The same
on BNB Chain and Base (built 29 November 2026, `MEME_BUDGETS_ENABLED`, off until the Meme Budgets contract is audited
and deployed): "BNB Chain and Base" below.*

The sniper buys pump.fun coins automatically the moment they graduate to PumpSwap, within a budget the user placed,
and sells them by the user's exits. It is the owner's third exception to "the user signs every trade" (CLAUDE.md).

## The rule: it only buys coins that passed the checks

The sniper buys **only coins that passed RektBull's checks**. That is the trade service's rule, not the contract's,
and the page says so. The contract enforces the user's limits (BUDGET_ORDERS.md). Even if RektBull were hacked, the
most a user can lose is their budget. The page shows it in SOL and in dollars before the user signs.

Graduation sniping follows the owner's decision: a coin about to graduate can be checked before it graduates, and
first-block sniping can't be. A coin is checked once its curve is `SNIPER_CHECK_AT_PCT` sold (85% by default):

| Check | Passes when | Source |
|---|---|---|
| Token check | No critical or high risk, and the check ran in full: the mint, the largest holders and Jupiter's sell-back probe were all read (`dueDiligence.buyCheck`; trade service second audit, TS-4) | RektBull's token check (`dueDiligence.quickCheck`) |
| Bundle and insider check | No risk at all, and the check ran | Launch Safety (`launches.forTrade`) |
| The mint | No mint or freeze authority | Solana RPC (the program refuses those too) |

A check that couldn't run fails the coin, and so does a token check that ran only in part: a coin whose holder
concentration couldn't be read (a free RPC plan often refuses `getTokenLargestAccounts`) isn't passed as low risk. The
BNB Chain and Base budgets refuse the same way when GoPlus, the explorer, the RPC's ownership read or 0x's sell-back
probe didn't answer, as the checks service does for DEX budgets (CK2-2); when GoPlus alone didn't answer, RektBull's own read of the
largest holders stands in for it, and a coin neither could check is refused (docs/TOKEN_CHECKS.md). On BNB Chain no
holder list can be read yet, so there a buy waits for GoPlus. The checks use free data plans, so at most `SNIPER_MAX_CHECKS_PER_HOUR`
run (60 by default), and only while some snipe budget is open.

At graduation the moment matters, so only what can have changed since the check is checked again:

| Check | Passes when | Source |
|---|---|---|
| Insiders | No launch-bundle group found at the check holds `SNIPER_INSIDER_DROP_PCT` (10%) less than it did, and no sale of theirs was streamed | Launch Safety (`holdingsNow`) and Meme Watch's stream (`solana_insider_sells`) |
| Liquidity | A PumpSwap pool quoted in wrapped SOL, with at least `SNIPER_MIN_POOL_SOL` (20) in it, that takes v2 trades | Solana RPC (the pool) |
| Freshness | The checks are under `SNIPER_FRESH_MINUTES` (180) old | |

The defaults for these settings (85%, 10%, 20 SOL) are starting points to tune once the sniper has watched real
graduations. `recent()` and the Launches page show each candidate's checks with their sources.

## How it works

1. **The stream** (the worker that holds the pump.fun stream, `pumpStream.js`) calls `sniper.onEvent`:
   - a trade that leaves a curve 85% sold makes the coin a candidate (`snipe_candidates`);
   - a candidate's migration (PumpSwap's pool made) is recorded, and the trade service is told at once through
     Postgres `NOTIFY rektbull_snipe`.
2. **The trade service** (the only one with the executor key) checks candidates on its tick. It listens for
   migrations and fires each checked one at once, with its tick as a fallback. A migration fires once, taken by one
   trade service.
3. **The buy**, for each open snipe budget:
   - the budget's room, read from the chain: the per-buy amount, what's left of its day and total, and its buys left
     (`budgetRoom`, as the program counts it);
   - the wrapped SOL approved;
   - the ceiling: the pool's market cap with 3% for fees, under the budget's;
   - then `budget_buy` straight on PumpSwap (`buy_exact_quote_in_v2`, pumpSwap.js), at least the pool's price less
     `SNIPER_SLIPPAGE_BPS` (15%).

   The executor signs it, and it goes through Jito and Helius Sender when they're on, with their tips in the same transaction (docs/PRIVATE_SEND.md). The coins go
   to the user's hold. The program checks every limit again.
4. **Exits**, on every tick, never blocked by a pause or the emergency stop. Each open position is valued from its
   pool and sold all at once (`budget_sell`, `sell_v2`) when:
   - its value reaches the take-profit (2× what it cost by default);
   - or it falls to the stop-loss. The service's stop sits 5 points before the onchain rule (45% for the 50% rule),
     and 50% when the rule allows any price;
   - or it has been held the time limit (24 hours by default; off if the user turns it off);
   - or Meme Watch's stream saw the coin's launch-bundle wallets sell.

   The sale takes at least the price now less the slippage, and never less than the rule's floor, which the program
   checks too. A coin worth less than the floor can't be sold until it recovers. The user is told, and can withdraw
   it and sell it themselves.
5. **Confirming**: sent trades are confirmed from the chain. The program's BudgetBought and BudgetSold events are
   kept, and each position is read back from its Position account.

## The budget screen (Launches page, "Graduation sniper")

The defaults were agreed with the owner on 28 November 2026. Every one is the user's to change:

| Setting | Default | Enforced by |
|---|---|---|
| Each buy | 0.1 SOL | The program |
| At most a day | 0.5 SOL, 5 buys | The program (a rolling 24 hours) |
| In all | 1 SOL | The program. **The worst case shown before signing** |
| For | 7 days | The program (at most 30) |
| Market-cap ceiling | 1.5× the median market cap at migration the sniper measured over 3 days; entered by the user until there are graduations to measure | The program, on what each buy paid |
| Never sell for less than | Cost less 50% (30%, 70% or any price on offer; any price comes with its risk explained) | The program |
| Sell at | 2× what it cost | The service, changeable at any time without signing |
| Or after | 24 hours (or no limit) | The service, changeable at any time without signing |

To change a limit the program enforces, the user cancels and places a new budget (one signature); their open
positions stay as they are. There is one sniper budget per account at a time.

## Copy buys (built 28 November 2026)

A **copy budget** works like a sniper budget for the buys of the Solana wallets the user follows (the Wallet
Tracker, docs/WALLET_TRACKER.md). For each followed wallet, the user switches "Copy automatically" on. The budget is
placed on the same card, with "For: Copying wallets I follow". There is one copy budget per account, beside the
sniper's.

1. **The stream** (`solanaTracker.js`) sees a followed wallet buy a coin. When someone copies that wallet
   automatically and has an open copy budget, the buy becomes a signal (`copy_signals`), and the trade service is
   told at once (`NOTIFY rektbull_copy`). This happens before the alerts' own rate limit.
2. **The trade service** checks the coin: the same token, bundle and insider, and mint checks as the sniper's, each
   naming its source. A check that couldn't run, or a signal over 90 seconds old, is skipped: a late copy isn't a
   copy. The emergency stop and the `sniper` pause stop copies too.
3. **The buy**, for each follower who copies the wallet automatically, with their copy budget:
   - on pump.fun's curve while the coin is still on it (`buy_exact_quote_in_v3`, paid in native SOL the program
     unwraps), else on its PumpSwap pool (v2);
   - within what the budget allows now and under its market-cap ceiling.

   A copy budget's ceiling is the user's own (copies come at any stage of a coin), so the screen asks for one.
4. **Exits**: the same as the sniper's.
   - A position on the curve is valued and sold on the curve (`sell_v3`, native SOL to the user). Once its coin
     graduates, it moves to its PumpSwap pool.
   - The copy also sells **when the wallet it copied sells** (`copySellSignal`, from the same stream, `NOTIFY
     rektbull_exit`), never below the budget's floor.

Placing a copy budget also opens pump.fun's volume account for the user's order address (once, paid by them), since
copies buy on the curve.

## Copy buys on any venue (built 3 December 2026)

A copy budget also copies a followed wallet's buys on Solana's DEX pools and launchpads, not only pump.fun and
PumpSwap: Raydium AMM v4, CPMM, CLMM and LaunchLab, Orca Whirlpools, and Meteora DLMM, DAMM v2 and DBC. They go through
the order program's `dex_buy` and `dex_sell` (docs/BUDGET_ORDERS.md, "Solana DEX pools and launchpads"), which need
the budget's checker's signature of each trade.

**How it copies a trade** without a client for each venue (`src/trade/solanaDex.js`):

1. **The swap.** The stream (`solanaTracker.js`) hands over the wallet's whole transaction. `swapsIn` finds that
   wallet's own swap of the coin, in one of these venues' single-pool swaps (never a router), and keeps it as a
   template: the venue, the pool, the side, the accounts and the lookup tables it used. The signal (`copy_signals`)
   records the venue, pool and template.
2. **The buy.** The template's accounts are reused, with transit (the budget's trading address, which the program
   signs for) in the wallet's place, and transit's coin and wrapped-SOL accounts in place of the wallet's. An optional
   referrer or host-fee account is set to "none". The data is rewritten as an exact-in swap of the budget's amount,
   with a least out of Jupiter's quote less `SNIPER_SLIPPAGE_BPS`. A template that names its trader anywhere else is
   refused. Each venue's account places were checked on a real mainnet swap (`test/fixtures/solanaDexSwaps.json`).
3. **The check.** The trade service sends the trade to the checks service (below), which checks it again on its own
   and signs it, or refuses. Its Ed25519 instruction goes right before `dex_buy`. A refused copy is skipped with the
   checks service's reason.
4. **The sale.** A position keeps its venue and template. On AMM v4, CPMM, LaunchLab, DAMM v2 and DBC the buy's
   template is turned around (`turned`). On CLMM, Whirlpools and DLMM, whose accounts depend on the direction, a
   recent sale in the same pool is used instead (`recentSwap`, from the pool's own transactions, kept a minute). A
   position on these venues is valued by Jupiter's quote for selling all of it. When there's no quote, it isn't
   sold and says why.

**The checks service** (`SERVICE_ROLE=checks`, `src/checks/`): a separate Cloud Run service with its own service
account, the only one that may sign with the checker keys; only the trade service may call it. Before it signs, it
reads and checks for itself:

- that the budget (or position) names its key, and the sequence number, from the chain;
- the coin's checks (`checkCoin`, the same checks as the sniper's, each naming its source);
- the pool: owned by the venue, of the coin and wrapped SOL, its wrapped-SOL vault in the swap, and at least the
  budget's `min_liquidity` deep (a DEX pool);
- the price: the least out no more than `CHECKS_POOL_PRICE_GAP_BPS` (3%) under its own Jupiter quote (for a sale,
  after the 1% fee), so a pool off the market by more than that can't be traded in (the checks audit, CK2-1). The trade
  service asks for half of it below Jupiter's quote.

The signature is good for `CHECKS_TTL_SECONDS` (two minutes). Each decision is kept in `check_decisions` and each
signature in `key_signatures` before it's made. Its cache is memory only, so nothing the trade service writes reaches
it through the cache. It shares one input with the trade service: launch data in the database (bundles and insiders).

**The budget screen** names the checker and the pool depth (`min_pool_sol`, 20 SOL by default). Its disclosure says
what the program enforces on these venues, and the worst case: "someone with both of RektBull's keys could spend your
budget, within its limits, in pools they set up. The most you can lose is still your budget."

**Not yet (Solana):** a copy budget placed before this needs placing again to name a checker (an old one keeps copying on
pump.fun and PumpSwap). Jupiter's keyless plan allows about one quote a second; many copy budgets on one signal may
need a Jupiter key (`JUPITER_API_KEY`, free), on both services.

### On Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (built 3 December 2026; Robinhood Chain 6 December)

A **copy budget in DEX pools** (`src/trade/dexBudgets.js`, the Launches page's "Automatic copies on any DEX" card) copies
a followed EVM wallet's buys in ordinary DEX pools, through RektBull's DEX Budgets contract (docs/BUDGET_ORDERS.md, "DEX
pools"). It is in the wrapped native coin, USDC or USDT (USDG on Robinhood Chain), and there is one per chain and quote
asset.

1. **The signal.** The Wallet Tracker sees the buy (`onFollowedBuy`). Its receipt gives the pools the wallet's
   transaction swapped in: each log's emitter, and the pool ids Uniswap v4's PoolManager named. The tracker's reading
   of its price gives what the wallet paid for one coin.
2. **The pool** (`routeFor`). These are the routes the contract can trade for the coin and the budget's quote asset:
   every venue, fee tier and tick spacing, asked of the contract's own `poolOf`, which reads the venues' factories.
   It picks the pool the wallet itself swapped in. A Uniswap v4 pool with no hook but an unusual fee and tick spacing
   (common on Robinhood Chain) is found from the wallet's own swap: its Swap event names the pool id and the fee, and
   the tick spacing is the one whose pool key hashes to that id exactly (`v4RouteOf`); the contract's `poolOf` must
   then find it. If the wallet bought elsewhere (another quote asset, another venue),
   it picks the pool holding the most of the quote asset; that excludes v4 pools, which share one PoolManager.
   **If no venue the contract has holds a pool of the coin** with the budget's quote asset, it goes **through 0x**
   (docs/BUDGET_ORDERS.md, "Through 0x"; only with `ZEROEX_API_KEY` set): one 0x quote for exactly what the contract
   trades, the contract as taker and the coins to the user's hold, read back before it's used. There the checks service
   checks the pool depth and price impact (from DexScreener), not the contract, and the slippage is half the budget's
   price impact. A coin 0x reports a transfer tax on isn't bought this way.
3. **The checks.** First the coin's checks (the token check, the bundle and insider check). Then the checks service
   checks again on its own and signs this budget, coin, route and side (`checks.evm`).
4. **The price.** The contract simulates the buy with that signature. It returns the coins it would deliver after its
   own depth and price-impact checks. The copy is refused over the budget's ceiling, or more than the budget's
   **`max_slip_pct`** (10% by default) over what the copied wallet paid. That one setting is the "one tap": the user
   changes it, with the exits, without signing.
   One copy of a coin is on its way at a time: while a budget's buy of it is still sent (not landed yet), another copy
   of it is skipped. The position records the wallet and the buy it copied, and its exits follow that wallet; a later
   copy recorded over an earlier one still on its way could leave it following the wrong one if only the earlier
   landed (#238 review).
5. **Sent** by the executor, with the least out that simulation less `SNIPER_SLIPPAGE_BPS`.

**Exits.** The same rules as the other budgets (the wallet selling, take-profit, a stop-loss above the floor, a time
limit). A position is valued from DexScreener's price (kept a minute) and sold only when an exit is due. At that point
the checks service signs that sale, the contract simulates it with an impossible minimum to say what it would bring,
and it's sent with that less the slippage, never below the floor. The checks service holds a sale in a pool to 3% of
its own 0x price for it; 0x saying "too many requests" is asked again twice, a second apart, and if 0x still can't price
the sale, it's held to 3% of the best the same sale brings in the coin's own pools on the contract's venues, each one
simulated by the contract (#238). An exit doesn't wait on 0x alone; a buy does (missing a copy costs the user nothing).

The executor is the meme budgets' key. Both services send under the same lock and count each other's nonces. It needs
a little ETH on Ethereum, Arbitrum and Base, and BNB on BNB Chain.

**Tests**
- `test/dexBudgets.test.js`, on the database with a stand-in contract that refuses any trade without the checker's
  signature:
  - the wallet's own pool is chosen over a deeper one;
  - the checks service's signature is recovered for the buy and the sale;
  - a copy far over the wallet's price, a coin with no pool, and a budget naming another checker are refused.
- `contracts/test/dexBudgetsService.test.js`: the service's own calls against the contract on a copy of Base. That
  covers the routes it tries (AERO's Aerodrome pool among them), opening, a buy and a sale priced the service's way,
  withdrawing and cancelling.

## Checked ahead of time (built 21 December 2026)

A copy checks its coin when the followed wallet's buy arrives. For a coin no one has checked lately, that meant
reading every source then, one after another: RektBull's token check, DexScreener's market, the bundle check, the mint
and the symbol. That took 0.5–2 seconds of a copy's time, and on a DEX budget copy the checks service paid it again
before signing. Now:

- **The checks start together.** A coin check (`sniper.checkCoin`, `memeBudgets.checkCoin`, the checks service's
  `coinChecks`) starts every read at once and judges them in the same order as before. The first check that fails is
  still the reason, and a check that couldn't run still fails the coin. While the checks run, the copy also reads what
  isn't priced: the mint, the followers' budgets, the coin's symbol and, in DEX pools, its pools. The price a buy is
  sent at is read only after the checks pass. A symbol is kept a day.
- **One fetch is shared.** Two callers asking for the same cached source at once share one fetch (`lib/cache.cached`),
  for example two copies of one coin, or a launchpad copy and a DEX copy of the same buy.
- **Coins that are likely next are checked before anyone copies them** (`checks/ahead.js`, the trade service's job
  `coin_checks_ahead`, every 15 seconds). Followed wallets often buy the same coins within minutes of each other. The
  job checks the coins followed wallets bought in the last `COIN_CHECKS_AHEAD_WINDOW_MIN` minutes (30). It starts with
  the coins the most wallets bought, then the newest, and leaves out quote assets. It checks a coin again every
  `COIN_CHECKS_AHEAD_REFRESH_S` (100), under the market's 2-minute cache. It only runs on chains where an automatic
  copy budget is open, and at most `COIN_CHECKS_AHEAD_PER_HOUR` times an hour (120; 0 switches it off), because the
  sources are on free data plans.
- **The checks service starts early too.** The trade service tells the checks service the same coins
  (`/internal/checks/ahead`, which only the trade service may call). When a copy signal arrives for a DEX pool or
  launchpad buy, it also sends that one coin straight away, so the checks service is checking while the trade service
  checks and reads the pools. The checks service runs its own checks with its own reads, into its own memory. It
  never takes a result from the trade service, so a hint can only make it spend its own hourly runs. A signal's one
  coin doesn't count against those runs: the signature's own check would read the same sources moments later. With
  `COIN_CHECKS_AHEAD_PER_HOUR=0` the checks service takes no hint at all, a signal's neither.

**Nothing is decided ahead of time.** A copy still runs every check itself when it fires, and every source keeps its
usual cache time: the token scan 6 hours, the market 2 minutes, the bundle check 30 minutes. What changes is that
those sources have usually been read before the copy needs them. A coin no followed wallet has bought lately, the
first copy's usual case, is checked as before, only with its reads running together.

## Snipe now (built 29 November 2026)

"Snipe now" is a buy the user makes **from their own wallet, before RektBull's checks finish**. The owner approved
it on 28 November 2026: "we can allow manual sniping, before the checks are completed, if the user wants to buy".
Each of Solana's newest coins on the Launches page's live list has a "Snipe now (unchecked)" button. It opens the
Trade desk with the buy ready (`snipe=1`). The user's wallet signs it, as every buy on the Trade desk, so no budget
and no exception are involved.

- **It skips** the risk checks the user chose not to wait for: the token check, the bundle and insider check, and
  selling straight back (the honeypot check).
- **It keeps** everything that protects the transaction itself: the per-trade amount, every instruction of
  Jupiter's route checked, and the simulation, which must deliver at least the minimum.
- **Nothing is prepared until the user confirms** a plain warning: "Bought before RektBull's checks: no token check,
  no bundle or insider check, no check that it can be sold back". It goes on to say that most new coins go to zero,
  many are scams, and some can't be sold at all. That is the Trade desk's usual "I've read these risks" step.
  The plan lists the skipped checks as not passed, never as passed.
- **Then the checks run on their own** (`solana.checkAfterSnipe`), and their result comes to the user as an alert,
  once per coin a day. A critical or high risk says "consider selling" and carries a sell link. A check that couldn't
  run says so.

## BNB Chain and Base (built 29 November 2026)

The owner asked for it on 29 November 2026 ("go ahead"), after the Meme Budgets contract. It's the same sniper and the same copy buys,
on budgets in RektBull's Meme Budgets contract ([BUDGET_ORDERS.md](BUDGET_ORDERS.md), "BNB Chain and Base"), built in
`src/trade/memeBudgets.js`. It is off until the contract is audited and deployed (`MEME_BUDGETS_ENABLED`,
`MEME_BUDGETS`, `MEME_BUDGETS_EXECUTOR`, `KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION`).

**What it buys:**

| | BNB Chain (in WBNB) | Base |
|---|---|---|
| Sniper (at graduation) | four.meme coins graduating to PancakeSwap | Virtuals coins graduating to Uniswap (in VIRTUAL) |
| Copies (a followed wallet's buy) | four.meme coins, on the curve or PancakeSwap | Clanker coins (in WETH, Uniswap v4); Virtuals coins (in VIRTUAL, curve or Uniswap) |

Few coins graduate on these chains: about one four.meme coin a day, and no Virtuals coins in the 30 days read before
it was built. Most buys here are copies. Clanker coins trade on Uniswap from launch, so they never graduate. A Clanker coin is
bought only as a copy, in WETH.

**Checks: the same rule as on Solana, the service's, not the contract's.**
- **What's checked:**
  - the launchpad: the coin is one of the launchpad's own, on a venue the contract trades, priced in the budget's
    asset;
  - the token check (no critical or high risk, and it must have run);
  - the bundle and insider check (no risk, and it must have run).
- **For the sniper,** a coin is checked once it's `SNIPER_CHECK_AT_PCT` sold on its curve. Candidates come from the
  Launches feed's "close to graduating" column, read every 10 seconds for everyone. At graduation (the feed's
  "graduated" column), it checks again:
  - its v2 pool, as the factory records it, holds at least `SNIPER_MIN_POOL_USD` of the quote asset;
  - no launch-bundle wallet sold since the check (Meme Watch's `meme_insider_sells`).

  The market cap at graduation (the pool's price times the supply) is recorded. It suggests the ceiling (1.5×), as on
  Solana.
- **For copies,** the Wallet Tracker, which reads BNB Chain and Base every few seconds, hands each buy by a followed
  wallet with "Copy automatically" on to the service. It's checked at once, and skipped when over 5 minutes old.
- Virtuals coins aren't bought while Virtuals' anti-sniper tax runs on them. Nothing is bought while Virtuals' code
  differs from what was checked (it's upgradeable).

**Prices come from the contract itself.**
- **A buy:** the buy simulated as the executor returns the coins it would deliver to the hold, after every fee and tax.
- **A sale:** the sale simulated with an impossible minimum reverts with what would reach the user (`BelowMinimum`, or
  `BelowFloor` under the exit rule).

So one call prices four.meme's curve, PancakeSwap, Virtuals' curve, Uniswap v2 and Clanker's v4 pools the same way,
and needs no quoter: Uniswap's v4 Quoter reverted on a large Clanker sale when this was built. A trade's minimum is that
price less `SNIPER_SLIPPAGE_BPS`. A buy is skipped when it would pay over the budget's ceiling. The contract checks
the ceiling again on what was paid.

**Exits are the same as on Solana:**
- the take-profit;
- the stop-loss, 5 points above the rule's floor;
- the time limit;
- Meme Watch seeing launch-bundle wallets sell;
- the copied wallet selling;
- and on Base, Virtuals' controls reaching a Virtuals coin or the user's hold: their wallet or hold blocked, the hold
  made a "liquidity pool", or a tax above 1% (docs/BUDGET_ORDERS.md, "Virtuals' early warning"). These also stop
  buying it.

A position is valued on each pass (`last_value`). A sale is never sent under the floor; when the price is under it,
the user is told once and RektBull keeps trying. A coin on four.meme's curve sells in whole multiples of 10^9 units, as
four.meme takes them. A position follows the coin from its curve to its v2 pool when it graduates.

**The executor:**
- its own KMS key, not the Meme Router's, so their nonces never meet;
- it pays every buy's and sale's network fee;
- it sends one transaction at a time under a Postgres advisory lock;
- each transaction is recorded before it's broadcast;
- on BNB Chain, it sends to privacy RPCs first, as the Meme Router's fills do (PRIVATE_SEND.md);
- each trade is confirmed from the contract's `BudgetBought` or `BudgetSold` event, and the position is read back from
  the contract;
- RektBull Points rebate the fee each trade paid (`budget_trade`).

**The budget screen:** the Launches page's "BNB Chain and Base" card (`public/evm-budgets.js`).
- **The settings:** the chain, sniper or copies, and the asset (on Base, VIRTUAL for Virtuals coins or WETH for
  Clanker coins).
- **The defaults:** the amounts are Solana's defaults in dollars (0.1 SOL a buy, 0.5 a day, 1 in all), in the asset at
  today's prices. The rest are the same as Solana's: 5 buys a day, 7 days, 50%, 2×, 24 hours.
- **What the screen shows:** the worst case in the asset and in dollars, the launchpads' own transfer controls, and
  the "any price" warning.
- **Opening a budget:** the user's wallet sends the calls: a wrap when the wallet holds too little WBNB or WETH, one
  approval covering all the user's open budgets in that asset, and `openBudget`. The budget opens from that
  transaction's `BudgetOpened` event, checked against what was prepared.
- **Cancelling:** `cancelBudget`, and the approval lowered to what the user's other budgets still need.
- **Withdrawing:** `withdraw(token)`.

All of them are the user's own calls, and none can be refused.

**Routes:**

| Route | What |
|---|---|
| `GET /v1/evm/budgets/recent?chain=&kind=&quote_symbol=` | What was checked and sniped lately, and the screen's defaults (public) |
| `GET /v1/evm/budgets` | The user's budgets (with their room from the contract), positions and trades |
| `POST /v1/evm/budgets` | The calls to open a budget, simulated first (refused while the sniper is paused) |
| `POST /v1/evm/budgets/:id/confirm` | `{ tx_hash }`: opened, from the transaction's `BudgetOpened` |
| `POST /v1/evm/budgets/:id/cancel` | The calls to cancel it (never refused) |
| `PUT /v1/evm/budgets/:id/exits` | The service's exits, without a signature (never refused) |
| `POST /v1/evm/budgets/positions/:id/withdraw` | The call to withdraw a coin to the user's wallet (never refused) |

**Tests:**
- `test/memeBudgets.test.js`, on the real database with a stand-in chain (`test/helpers/budgetChain.js`):
  - off until set up;
  - a copy budget's defaults in dollars;
  - the wrap, the approval and `openBudget`, decoded;
  - the worst case and the launchpad's control;
  - opened from its receipt, and refused when the receipt says something else;
  - one budget a kind and asset;
  - a followed wallet's buy: a signal once, checked, priced by the contract, the buy decoded (the room, the minimum
    less the slippage), logged before signing, recorded, confirmed from `BudgetBought`, the position read back,
    Points;
  - a late signal, a coin the token check stops, and the emergency stop, none of them bought;
  - exits:
    - valued from a simulated sale;
    - below the floor: nothing sent, the user told once;
    - the take-profit selling in whole multiples of 10^9 units, never under the floor, confirmed from `BudgetSold`,
      the position closed;
    - the copied wallet selling;
  - the sniper: a 91% sold coin a candidate (and a 40% one not), checked with its sources, graduated, bought in its
    PancakeSwap pool after the liquidity and insider checks, the market cap recorded, fired once;
  - a second budget's approval covering both;
  - cancelling (the approval lowered), withdrawing, and a cancelled budget read back.
- `test/virtualsWarning.test.js`: Virtuals' early warning, on Base: a coin taxed above 1% fails its checks, a blocked
  wallet or hold or a hold made a pool stops that budget's buy, and a held position is sold, within the floor, with
  the user told once per change; a read that fails stops a buy and leaves the usual exits.
- `contracts/test/memeBudgetsService.test.js`: the service's calls, reads, events, errors and its `room()` against the
  contract itself.
- `test/browser/evmBudgets.js`: the card in Chromium. It checks:
  - the defaults in each chain's asset and the worst case in dollars;
  - the launchpads' controls;
  - the sniper on Base offered only in VIRTUAL;
  - a copy budget's own ceiling;
  - the "any price" warning;
  - phone width;
  - no page errors.

**Before switching it on:**
1. The Meme Budgets contract audited and deployed on each chain, with the settings in
   `src/trade/memeBudgetParams.js`.
2. Its executor's KMS key, funded with a little BNB and ETH.
3. The Wallet Tracker running (copies) and the Launches feed read (the sniper).
4. Meme Watch's stream on, for the insider checks and exits.

## Routes

| Route | What |
|---|---|
| `GET /v1/solana/sniper/recent` | What was checked and sniped lately, the defaults, SOL's price (public) |
| `GET /v1/solana/sniper` | The user's budgets (with their room from the chain), positions and trades |
| `POST /v1/solana/sniper/budgets` | The transaction to place a budget (refused while the sniper is paused) |
| `POST /v1/solana/sniper/budgets/:id/confirm` | Read back from the chain once the wallet sent it |
| `POST /v1/solana/sniper/budgets/:id/cancel` | The transaction to cancel it (never refused) |
| `PUT /v1/solana/sniper/budgets/:id/exits` | The service's exits, without a signature (never refused) |
| `POST /v1/solana/sniper/positions/:id/withdraw` | The transaction to withdraw a coin to the user's wallet (never refused) |
| `PUT /v1/wallet-tracker/wallets/:id/auto-copy` | `{ on }`: copy a followed Solana wallet's buys automatically |

`POST /v1/solana/sniper/budgets` takes `kind`: `snipe` (the default) or `copy`.

The admin panel's service switch `sniper` pauses new budgets and new buys. Exits, cancelling and withdrawing stay
open. The emergency stop for automatic trading stops buys too, never exits.

## Tests

`test/sniper.test.js` runs on the real database with a stand-in chain. It covers:
- the defaults;
- a budget prepared (the worst case in SOL and dollars, only the user signs, the approval for its total) and
  confirmed;
- one budget at a time;
- a curve 90% sold becoming a candidate, and one 50% sold not;
- the checks: one passes, with each check naming its source, and one fails for a high risk;
- a graduation bought for the budget straight on PumpSwap, with only the executor signing and the coins going to the
  hold, and fired only once;
- a coin above the ceiling skipped, and one whose launch-bundle group sold skipped, with nothing sent for either;
- the buy confirmed from the program's event, and the position read back;
- the exits changed without a signature, never below the rule;
- a take-profit sold all at once, at no less than the floor, with the SOL to the user, even with the emergency stop
  on;
- the position closed once sold;
- no new snipes while stopped;
- cancelling and withdrawing, which only the user signs;
- the budget read back as cancelled;
- the migration market cap measured, and the ceiling it suggests;
- copies:
  - a followed wallet set to copy automatically;
  - a copy budget, which asks for its own ceiling and opens pump.fun's volume account too;
  - the wallet's buy checked and bought on pump.fun's curve with the copy budget only, the coins to the hold, fired
    once;
  - a signal over 90 seconds old skipped;
  - the buy confirmed;
  - the wallet's sale selling the copy on the curve, with native SOL to the user and never below the floor.
- checked ahead of time (`test/coinChecksAhead.test.js`):
  - two callers of one cached source share one fetch, and a failed fetch is tried again;
  - a coin check starts every read at once, still judges them in order (the first that fails is the reason), fails
    the coin when the bundle check throws, and keeps the symbol;
  - the trade service checks the coins followed wallets bought lately, most buyers first. It leaves out quote assets,
    old buys and chains with no open copy budget, does nothing while no copy budget is open, doesn't check a coin
    again before its refresh time, and keeps to its hourly runs. It tells the checks service the same coins, and a
    copy's coin at once;
  - the checks service takes hints only for chains and addresses it can check, keeps to its own hourly runs (a copy's
    one coin aside), and takes none while switched off.

The program side of every transaction is tested in `solana/programs/rektbull-orders/tests/budget_client.rs` and,
against PumpSwap's real program, `tests/pumpswap_js.rs`.

## Before switching it on

1. The order program, with budgets, audited and deployed (BUDGET_ORDERS.md, SOLANA_ORDERS.md).
2. RektBull's lookup table set (`SOLANA_ORDERS_LOOKUP_TABLE`). A buy is 1,204 bytes without one, too close to
   Solana's 1,232 for a priority fee and a Jito tip.
3. The Yellowstone stream live (the pump.fun stream): candidates and migrations come from it.
4. Watch a few days of graduations with the sniper on and no budgets. Each migration's market cap is measured only
   for checked candidates, so that means opening a test budget. Then set the defaults (`SNIPER_MIN_POOL_SOL`, the
   check thresholds) from what was seen.
