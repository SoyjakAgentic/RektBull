# Budgets: automatic meme buys within limits the program enforces

*Status: built in the Solana order program (`solana/programs/rektbull-orders`,
28 November 2026) with its tests. **Not audited, not deployed, and nothing uses
it yet**: the graduation sniper and automatic copy buys (the trade service's
next step) will. Nothing may hold real funds through it until the external
audit covers it ([AUDIT_BRIEF.md](AUDIT_BRIEF.md)) and every finding is fixed
or explicitly accepted.*

An **order** ([SOLANA_ORDERS.md](SOLANA_ORDERS.md)) is one trade the user
chose: this coin, this size, at least this price. A **budget** lets RektBull
choose the trade. RektBull picks the coin and the moment, for automatic
sniping and copy buys, and the program holds every buy to limits the user
set. The owner approved this as the third exception to "the user signs every
trade" (CLAUDE.md), after Hyperliquid perps and Polymarket Session Keys.
Unlike those two, a budget's limits are enforced **onchain**, by the program
itself, not by RektBull's service.

## The promise

A hacked RektBull can spend a budget badly, but never more than the budget
allows, never at a price above the user's ceiling, and never anywhere but into
coins delivered to the user. **The most a user can lose is what the budget
allows**: its total (`total_max`), and no more than its period limit in any
period. The budget screen says so in SOL and in dollars before the user
signs.

## What RektBull's service decides, and what the program enforces

| | Enforced by | If RektBull is hacked |
|---|---|---|
| Only the owner places or cancels a budget; cancelling is never blocked | The program (the budget's address comes from the owner's key; the owner signs) | Can't invent, change or keep a budget alive |
| Only the executor the user named can buy with it | The program | A leaked budget is useless to anyone else |
| At most `per_trade_max` a buy, the fee included | The program | |
| At most `period_max`, and at most `max_buys` buys, in **any** `period_secs` (a rolling window: a buy counts until a full period has passed, so no span of the period ever holds more) | The program (the last 32 buys are remembered in the budget) | **Worst case: `period_max` spent each period** |
| At most `total_max` over the budget's life, which is at most 30 days | The program | **Worst case: `total_max` spent in all** |
| Never more than the user approved on their wrapped SOL | The token program (the delegate's approved amount) | |
| Only buys, only on pump.fun's curve and PumpSwap | The program (a fixed list of those two programs' buy instructions; no sale, no Jupiter, nothing else) | |
| The coins go only to the owner's own account for that coin; unused SOL back to the owner | The program (the same swap code as an order's fill; transit holds nothing afterwards) | An exchange paying anyone else fails the minimum |
| **A price ceiling:** what the buy paid (the fee included) for what reached the user must imply a market cap of at most `max_mcap_lamports` | The program, on what actually happened, not on a quote | A sandwich or a hacked RektBull can't buy above the ceiling |
| Only coins nobody can print or freeze: no mint authority, no freeze authority, no Token-2022 extension but metadata (no transfer hook, permanent delegate, transfer fee, default frozen state, …) | The program (reads the coin's mint) | Can't buy a coin whose creator can take or freeze the user's coins |
| Fee at most 1% (`FEE_BPS`), only to `FEE_WALLET` | The program (constants) | |
| **Which coins and when:** only coins that passed RektBull's checks (graduation snipes, copy buys of coins that passed) | **RektBull's trade service, not the program** | **Could be bypassed: a hacked RektBull could buy bad coins, inside every limit above** |

That last row is the honest limit of any automatic trading: no program can
know whether a coin is a good buy. The program bounds the damage; the service
decides the trades. The page says it the same way: "Automatic buys only buy
coins that passed RektBull's checks. That rule is RektBull's service, not the
contract. The contract enforces your limits, so even if RektBull were hacked,
the most you could lose is your budget: X SOL (about $Y) in all, at most Z SOL
a day."

### Why a market-cap ceiling and not a price check against the pool

The program could read the curve's or the pool's reserves and require a price
close to them, but that only protects against a bad quote. Whoever moves the
price first (a sandwich bot, or a hacked RektBull buying ahead in the same
block) also moves the reserves the program would read. A ceiling the user set,
checked on what the buy actually paid and delivered, can't be moved. A market
cap is the number meme traders already think in ("buy below 60 SOL market
cap"). The program checks:

    paid × supply ≤ max_mcap_lamports × delivered

Here `paid` is what left the user (what the exchange used plus the fee),
`delivered` is what reached them, and `supply` is the coin's supply, read
before the buy. The mint has no mint authority, so the supply can only shrink,
which would only make the check stricter.

On pump.fun's real program, a 0.1 SOL buy on a curve at a 30.8 SOL market cap
paid an effective 31.9 SOL after pump.fun's fees, RektBull's 1% and the buy's
own price impact. The trade service sets the user's ceiling with that headroom
in mind (tests/pump_fun.rs prints both).

## How a user sets one up

In one transaction the user signs:

1. **Place the budget.** `place_budget(nonce, params)` creates an account (about
   0.006 SOL of rent, returned on cancel) at an address derived from the user's
   key.
2. **Wrap SOL and approve the delegate** on that wrapped-SOL account, for at
   most the budget's total. The same delegate serves the user's orders, so the
   service approves the sum of what the user's budgets and limit buys need.

| Budget field | Meaning |
|---|---|
| `executor` | The only key that may buy with it: RektBull's trade key |
| `per_trade_max` | The most one buy may take, in lamports of wrapped SOL, the fee included |
| `period_max`, `period_secs` | The most all buys may take in any period (an hour to a week; a day by default) |
| `max_buys` | The most buys in any period (1 to 32) |
| `total_max` | The most all buys may take over the budget's life |
| `max_mcap_lamports` | The highest market cap a buy's price may imply. A budget with none is refused |
| `valid_until` | When it ends: at most 30 days away |

The program refuses a budget whose limits don't nest (`per_trade_max ≤
period_max ≤ total_max`).

**Stopping:** `cancel_budget` closes it at once (the user's own transaction;
nothing can block it). Revoking the delegate on the wrapped-SOL account stops
every budget and every limit buy at once.

**Exits are not automatic yet.** A coin a budget bought sits in the user's own
token account for it. Only the user can approve the delegate on that account,
and it doesn't exist before the buy. So the program can't sell it until the
user signs a stop-loss or take-profit order (one tap, from the buy's alert).
Selling automatically too needs a decision ("What's next").

## How a buy works

`budget_buy(amount_in, min_out, unwrap_in, venue_data)`, sent by the executor:

1. The budget's checks: not expired; `amount_in` within the per-trade limit,
   the rolling period, the buy count and the total; `min_out` above zero.
2. The venue is pump.fun or PumpSwap, and `venue_data` is one of its buys.
3. The coin's mint passes the checks above; it isn't wrapped SOL.
4. **The same swap as an order's fill** (one function, `swap`, used by both):
   - the wrapped SOL moves from the owner to their transit (unwrapped for
     pump.fun's curve, which takes native SOL);
   - the exchange is called with only transit's signature;
   - 1% of what it used goes to the fee wallet;
   - the coins go to the owner, unused SOL back to them;
   - at least `min_out` must reach the owner, and transit is left holding
     nothing.
5. The market-cap ceiling, on what was paid and delivered.
6. The buy is recorded (time and amount) for the rolling period, and an event
   (`BudgetBought`) logs it.

Any failure undoes the whole transaction, so nothing counts against the budget
unless a buy went through.

## Tests

`tests/budgets.rs` runs the compiled program on LiteSVM with the stand-in
exchange loaded at pump.fun's, PumpSwap's and Jupiter's addresses. Its 22
break-it tests:

- **honest buys:**
  - a PumpSwap buy (the fee in wrapped SOL, exactly 0.1 SOL taken);
  - a curve buy paid in native SOL (unused SOL back, the fee on what was used).
- **the limits:**
  - per trade;
  - the rolling period: still counted exactly a period later, gone a second
    after, never reset early;
  - the buy count;
  - the total over several days;
  - expiry;
  - the approval caps it again, and revoking stops it.
- **the ceiling:**
  - a buy above it is refused, and one exactly at it is allowed;
  - a sandwiched buy that delivers fewer coins is refused on what happened;
  - a minimum is required and must be met.
- **the coins:**
  - mints with a mint or freeze authority are refused;
  - five dangerous Token-2022 extensions are refused;
  - wrapped SOL is never the coin.
- **only buys on the two venues:**
  - a PumpSwap sale, Jupiter and any other program are refused.
- **who:**
  - only the named executor;
  - the coins only to the owner (a thief's account is refused, and an exchange
    paying elsewhere fails the minimum);
  - the input only from the owner's wrapped SOL (not someone else's approved
    account, not the owner's coins);
  - only the owner cancels, and the rent comes back;
  - a budget placed by the executor can't take the user's funds;
  - ten kinds of bad budget are refused;
  - an exchange that takes more than the buy moved, or leaves no room for the
    fee, is refused.

Unit tests (in `src/lib.rs`):

- every buy instruction id is checked against its name's hash;
- no sale is ever a budget's;
- the rolling window's edges, the slot reuse, the count limit and overflow.

**Against the real programs**, on copies of mainnet (ignored by default, like
the order program's other venue tests):

- `tests/pump_fun.rs`: a budget's buy on pump.fun's real curve, refused with a
  ceiling 10% under the curve's market cap and made with one 10% over it.
- `tests/venues.rs`: the same on a real PumpSwap pool (a Token-2022 coin with
  metadata, which the mint check allows), in a 460-byte transaction.

The order program's 28 break-it tests and its venue tests pass unchanged on
the shared swap code.

## What's next

1. **The audit** covers budgets with the rest of the program (AUDIT_BRIEF.md,
   section 8).
2. **The trade service:**
   - the graduation sniper: coins checked while still on the curve, bought on
     PumpSwap at migration, once insider sells and liquidity are checked again;
   - automatic copy buys of coins that passed the checks;
   - the budget screen, with the worst case in SOL and dollars.
3. **A decision for the owner: automatic exits.** Snipers sell on their own
   (take-profit, stop-loss), and right now a budget's coins wait for the user
   to sign an exit. There are two ways to close the gap:
   - **One tap:** the buy's alert carries the exit order to sign. Nothing
     changes in the program, but it's not automatic.
   - **Exit rules in the budget:** a stop-loss and a take-profit set when the
     budget is placed. The coins a budget buys stay in a program account of
     the user's (an address derived from their key, as transit is), which only
     the user can withdraw from at any time. The program sells them only by
     those rules, and the SOL goes only to the user. This means more program
     code and a larger audit, and the coins sit outside the user's wallet
     until they withdraw them or a rule sells them.
