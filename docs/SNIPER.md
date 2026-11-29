# The graduation sniper

*Status: built (28 November 2026), **off** (`SNIPER_ENABLED`). It runs on budgets in RektBull's order program
([BUDGET_ORDERS.md](BUDGET_ORDERS.md)), which isn't audited or deployed yet. It stays off until that's done.*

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
| Token check | No critical or high risk, and the check ran | RektBull's token check (`dueDiligence.quickCheck`) |
| Bundle and insider check | No risk at all, and the check ran | Launch Safety (`launches.forTrade`) |
| The mint | No mint or freeze authority | Solana RPC (the program refuses those too) |

A check that couldn't run fails the coin. The checks use free data plans, so at most `SNIPER_MAX_CHECKS_PER_HOUR`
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

   The executor signs it, and it goes through Jito when that's on, with its tip in the same transaction. The coins go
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
