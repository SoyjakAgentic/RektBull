# Budgets: automatic meme buys and exits within limits the program enforces

*Status: built in the Solana order program (`solana/programs/rektbull-orders`,
28 November 2026) with its tests; automatic exits (the exit rule, the hold and
positions) added the same day, after the owner chose exit rules in the budget. **Not audited, not deployed, and nothing uses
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
coins held for the user. It can sell those coins only for SOL paid to the user,
and never for less than the exit rule allows. **The most a user can lose is what
the budget allows**: its total (`total_max`), and no more than its period limit
in any period. The budget screen says so in SOL and in dollars before the user
signs.

The coins a budget buys are kept in the user's **hold**. That is an address of
the program derived from the user's key, like transit. RektBull controls no part
of it. The user can withdraw from it at any time, and nothing can stop that. The
coins are on chain under the user's own derived address, and RektBull never
holds them (CLAUDE.md, "Never hold user funds").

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
| The coins go only to the owner's hold; unused SOL back to the owner | The program (the same swap code as an order's fill; transit holds nothing afterwards) | An exchange paying anyone else fails the minimum |
| Only the owner withdraws from the hold, at any time; nothing can stop it | The program (`withdraw_position`; the hold's address comes from the signer's key) | Can't keep the user's coins from them |
| **Exits:** a position sells only through pump.fun's or PumpSwap's own sale instructions, for native SOL to the owner only, and never for less than what those coins cost less `max_loss_bps` (the exit rule) | The program (`budget_sell`; the cost is recorded at each buy, in the coin's position) | **Worst case: a position sold at the floor of the exit rule** |
| **When to sell:** the take-profit, the stop-loss inside the rule, a time limit, selling when the followed wallet sells | **RektBull's trade service, not the program** | Could sell at a bad moment, never below the floor |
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
| `valid_until` | When its buying ends: at most 30 days away. Its positions still sell by the rule, until the user withdraws them |
| `max_loss_bps` | The exit rule: a sale must bring back at least what the coins cost, less this. 0 sells only at cost or better; 5,000 (a 50% stop-loss) is the default; 10,000 sells at any price, the only way to always get out of a coin that crashes |

The program refuses a budget whose limits don't nest (`per_trade_max ≤
period_max ≤ total_max`).

**Stopping:**
- `cancel_budget` closes a budget at once, in the user's own transaction, and
  nothing can block it. That stops buying; its open positions still sell by
  their rule.
- `withdraw_position` takes a coin out of the hold to the user's own wallet,
  which stops its exits.
- Revoking the delegate on the wrapped-SOL account stops every budget and every
  limit buy at once.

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
   - the coins go to the owner's hold, unused SOL back to the owner;
   - at least `min_out` must reach the hold, and transit is left holding
     nothing.
5. The market-cap ceiling, on what was paid and delivered.
6. The buy is recorded (time and amount) for the rolling period. What was paid
   and delivered is added to the coin's **position** (`[POSITION_SEED, owner,
   mint]`), opened by the first buy. The executor pays the position's rent and
   the hold account's, and gets them back when the position closes. An event
   (`BudgetBought`) logs the buy.

Any failure undoes the whole transaction, so nothing counts against the budget
unless a buy went through. A coin the user holds under one budget can't be
bought by another of theirs (`PositionElsewhere`), so one position never mixes
two exit rules.

## How an exit works

The trade service's tick and its listener (a followed wallet's sale) can run an exit pass at the same moment; each
claims a position atomically before it sends a sale (`next_attempt_at`, only if no other pass holds it), so one
position sends one sale, on every chain (trade service second audit, TS-3).

`budget_sell(amount, min_out, venue_data)`, sent by the position's executor:

1. At most what the position holds. Coins anyone else sends to the hold don't
   count; the user can withdraw those.
2. The venue is pump.fun or PumpSwap, and `venue_data` is one of its sales.
3. **The same swap again:**
   - the hold moves the coins to transit (the hold signs only that);
   - the exchange is called with only transit's signature;
   - the SOL goes to the owner as native SOL (PumpSwap's wrapped SOL is
     unwrapped), 1% to the fee wallet;
   - what the exchange didn't use goes back to the hold.
4. **The exit rule**, on what was sold and what reached the owner:

       delivered ≥ cost of the coins sold × (1 − max_loss_bps / 10,000)

   The cost is the position's, pro rata.
5. The position keeps the rest of the coins at the rest of the cost. When it
   sells out, the position and the hold's emptied account close, and their rent
   goes back to the executor.

**Where the coins are kept, and what a buy counts** (second AI audit, F-1, F-2
and I-1):
- A buy delivers only to the hold's associated token account for the coin,
  never to another account the executor made (one whose close authority it kept
  could otherwise make a withdrawal fail).
- A withdrawal or a sale never depends on closing an account: one the token
  program won't let the hold close is left open.
- Only what the exchange pays into transit during the buy reaches the hold and
  counts for the minimum and the ceiling. Coins sent to transit's account
  beforehand (anyone can send to it) are neither forwarded nor counted, and
  block nothing: they stay in that account.
- On PumpSwap a buy goes only through the coin's canonical pool, the one
  pump.fun's migration made (`canonical_pool`, checked against a mainnet pool).
  A pool anyone opened for a coin of their own is refused. pump.fun's curve
  trades only pump.fun's own coins.

When to sell is the service's call: the take-profit, a stop-loss inside the
rule, a time limit, or the followed wallet selling. The program enforces only
the floor, so the stop-loss the service runs can never sell lower than the
rule. A cancelled or expired budget's positions still sell by their rule.

**What a hacked RektBull could do with a position:** sell it at exactly its
floor, into a price it pushed down, and keep everything above the floor
(second AI audit, I-2). A position keeps the executor it was bought with, so
after a key is replaced the old key can still sell old positions by their rule
(I-4). The page says so. After a compromise, users should withdraw their coins,
not only cancel.

**What the floor means in a crash:** a coin that falls through the floor before
the service sells it can't be sold automatically until it recovers. The user
can still withdraw it and sell it themselves. With `max_loss_bps` at 10,000 the
program allows any price, so exits never get stuck, but then a hacked RektBull
could sell a position for almost nothing. Either way, the most at stake is
still the budget.

## Withdrawing

`withdraw_position()`, signed by the owner only:
- everything in the hold's account for the coin that it's given (the coin's
  own, as the app passes it) goes to the owner's own account for it; coins in
  any other account of the hold come out with a second call;
- the coin's position closes if one is open, so none is left behind with a cost
  for coins no longer held;
- the hold account's rent and the position's go back to the executor who paid
  them, in one credit, or to the owner when the executor's address has become a
  program. Before the second Opus audit (SO2-5), a stolen executor key could
  deploy a program at its own address and make every withdrawal of a position it
  had opened fail; now nothing at that address can.

It needs no budget, no executor and no RektBull service, so a user can always
get their coins out, even if RektBull disappeared.

## Tests

`tests/budgets.rs` runs the compiled program on LiteSVM with the stand-in
exchange loaded at pump.fun's, PumpSwap's and Jupiter's addresses. Its 33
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
  - wrapped SOL, USDC and USDT are never the coin.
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
- **exits:**
  - a sale through PumpSwap (SOL to the user, 1% fee, the sold-out position
    and the hold's account closed, the rent back) and one on the curve;
  - never below the floor (just under refused, just over allowed);
  - a partial sale measured pro rata, the rest keeping its cost, and never
    more than the position;
  - the rule from "never at a loss" (0) to "any price" (10,000);
  - only sales, only on the two venues;
  - only the position's executor sells; the SOL reaches only the owner; the
    coins only from the hold;
  - stray coins in the hold can't be sold but can be withdrawn;
  - positions still sell after the budget is cancelled;
  - buys add up in one position, from one budget only.
- **withdrawals:**
  - only the owner, only to their own account;
  - an open position closes with the withdrawal and can't be left behind;
  - the rent goes back to who paid it.

Unit tests (in `src/lib.rs`):

- every buy and sale instruction id is checked against its name's hash;
- no sale is ever a budget's buy, and no buy its sale;
- the rolling window's edges, the slot reuse, the count limit and overflow.

**Against the real programs**, on copies of mainnet (ignored by default, like
the order program's other venue tests):

- `tests/pump_fun.rs`: a budget's buy on pump.fun's real curve, refused with a
  ceiling 10% under the curve's market cap and made with one 10% over it, into
  the hold. Then its exit back on the curve: 0.0946 SOL reached the user for the
  0.1 SOL buy, after pump.fun's fees both ways and RektBull's.
- `tests/venues.rs`: the same on a real PumpSwap pool (a Token-2022 coin with
  metadata, which the mint check allows). The buy took 494 bytes; the exit, in
  418 bytes, brought back 0.0964 SOL.

The order program's 28 break-it tests and its venue tests pass unchanged on
the shared swap code.

## The service's client (built 28 November 2026)

What the budget service will use to build its transactions. It is built, but no
service uses it yet.

- **`src/trade/solanaOrderProgram.js`** has:
  - the budget instructions (`placeBudget`, `cancelBudget`, `budgetBuy`,
    `budgetSell`, `withdrawPosition`);
  - the budget, hold and position addresses;
  - `decodeBudget` and `decodePosition`, and the BudgetBought and BudgetSold
    events;
  - `budgetRoom` (what a budget may still spend now, by the program's rolling
    window) and `sellFloor` (the exit rule's floor, rounded as the program
    rounds it).
- **`src/trade/solanaBudgetTx.js`** builds the transactions:
  - what the user signs to place a budget (wrap SOL, PumpSwap's volume account
    for their transit once, place, approve) and to cancel or withdraw;
  - what the executor signs to buy and to sell. The executor opens transit's
    accounts and the hold's account for the coin.
- **`src/trade/pumpSwap.js`** trades straight on PumpSwap with its v2
  instructions (`buy_exact_quote_in_v2`, `sell_v2`), with transit as the
  trader. A pool that has just migrated may not have a Jupiter route yet.
  - The 17 accounts are those of PumpSwap's published IDL and docs
    (pump-public-docs, read 28 November 2026). GlobalConfig and fee_config match
    the addresses the docs give.
  - The buyback fee recipient is read from GlobalConfig (byte 643, checked on a
    copy of mainnet's).
  - `canonicalPool` derives the pool PumpSwap's migration makes for a coin. It
    matches a real pool's address.
  - Cashback coins' pools don't take v2 trades (PumpSwap's error 6079), so they
    are skipped.
  - Prices count the signed virtual quote reserves, as PumpSwap's docs say.

**Tested against the program:**
- `tests/budget_client.rs` runs the service's own transactions, built and signed
  in Node by `scripts/budget_client_fixture.js`, against the compiled program
  with the stand-in exchange at PumpSwap's address. It covers:
  - placing a budget;
  - a buy above the ceiling, refused;
  - a buy into the hold;
  - a sale below the exit rule, refused;
  - a sale by the rule;
  - the withdrawal, then the cancel, after which the budget can't buy.
- `test/solanaBudgets.test.js` checks the committed fixture is today's code.

**Tested against PumpSwap's real program** (`tests/pumpswap_js.rs`, on copies of
mainnet; ignored by default, like the other venue tests):
- with the ceiling 10% under the pool's price, the JS-built v2 buy was refused;
- with it 10% over, 0.1 SOL bought 45.9 million units into the hold;
- most of them sold back by the exit rule, and 0.0928 SOL reached the user as
  native SOL;
- the user withdrew the rest.

**Transaction size:** the buy is 1,204 bytes without a lookup table, close to
Solana's 1,232. The service sends budget buys with its own lookup table for the
fixed accounts (as order fills do), so a priority fee and a Jito tip fit.

## BNB Chain and Base (built 29 November 2026)

Asked for by the owner on 29 November 2026, for both chains at once and before
launch: "Lets's build for all chains now and I will get the audits done",
because the contract can't be changed once deployed. Built as a contract of its
own, `contracts/contracts/RektBullMemeBudgets.sol`, beside the Meme Router.
The Meme Router fills only orders the user signed, and holds nothing between
transactions. A budget lets RektBull choose the coin and keeps the coins in a
hold, so it doesn't fit inside the router.

**Volume, measured before building (24 hours to 29 November 2026):**

| Launchpad | Launches | Graduations |
|---|---|---|
| four.meme (BNB Chain) | about 2,650 | 1 |
| Virtuals, BondingV5 (Base) | 3 | none in 30 days |
| Clanker (Base) | 204 | none: its coins trade on Uniswap v4 from launch |

So on these chains a budget is mostly for copy buys and for coins already
trading. The graduation sniper has far less to do there than on Solana.

**The same promise as on Solana, enforced by the contract:**

| | Enforced by |
|---|---|
| Only the owner opens or cancels a budget (`openBudget`, `cancelBudget`, from their own wallet); the budget can pull only from them | The contract (`owner = msg.sender`) |
| Only the executor the budget names buys, and only the position's executor sells | The contract |
| Per trade, per rolling period (amount and count, at most 32 buys), total, at most 30 days | The contract (the same rules as the program: `perTradeMax <= periodMax <= totalMax`, a period of 1 hour to 7 days) |
| A market-cap ceiling on what was paid: `paid × supply <= maxMcap × delivered`, with `paid` what left the owner (fee included) and `delivered` what reached the hold | The contract |
| Only the launchpads' own coins, on their own venues (below), with every venue call built by the contract | The contract (fixed at deployment) |
| The coins only to the user's hold | The contract |
| Exits: sold only on the same venues, for the budget's quote asset to the owner only, never below cost less `maxLossBps`, and only until `SELL_GRACE` (30 days) after the budget's end or until the owner ends the position (`endPosition`, which leaves the coins in the hold) | The contract |
| Withdrawing: the owner takes any coin out at any time, through the contract (`withdraw`) or straight from the hold (`send`), so even a broken budget contract can't keep them, unless the coin's own code refuses or taxes the transfer (below, "the launchpads' own controls") | The hold |
| A ceiling the check can multiply: `maxMcap` at most 2^128 − 1 (a "no ceiling" budget is that number) | The contract |
| The fee: at most 1% (`FEE_BPS`), only to the fee wallet, in the quote asset, on what a buy used and what a sale brought | The contract (immutable) |
| Which coins pass RektBull's checks, and when to sell | RektBull's trade service, not the contract; the budget screen must say so |

The contract takes no checker's signature, so the trade service's checks are the only ones a buy has: a coin passes
only if GoPlus, the explorer, the RPC's ownership read and 0x's sell-back probe all answered, with no critical or high
risk, and a coin one of them couldn't check is refused, as the checks service refuses it (`dueDiligence.buyCheck`;
trade service second audit, TS-4).

**The quote asset.** A budget is in one asset, the one the user approves the
contract for: WBNB on BNB Chain, and WETH or VIRTUAL on Base. Virtuals' curve
trades in VIRTUAL, and Clanker's pools in WETH. A user who wants both on Base opens two
budgets. The user wraps the native coin and approves the contract for the
budget's total. Only that budget's buys, within its limits, can use the
approval. Revoking the approval stops every budget on that asset at once.

**The hold** (`contracts/contracts/RektBullMemeHold.sol`) is the EVM version of
the program's hold. Each user gets a clone at an address derived from their own
address (CREATE2, with the address written into the clone's code), created when
they open their first budget. It does one thing: send a token. Its owner can send
only to themselves, and the budget contract only to the owner or to itself, to
sell by the exit rule. It never approves anyone. It refuses native coin and has no
way to send any, so native coin sent to its address before it exists (the
address is known in advance), or forced in, stays there for good.

**The venues, and which coins they take.** The contract checks each against the
launchpad's own contracts, on every buy and sale:

| Venue | Coins | How the contract knows it's the launchpad's coin |
|---|---|---|
| four.meme's curve (BNB Chain): `buyTokenAMAP(token, hold, …)` paid in BNB, `sellToken` | four.meme coins priced in BNB | four.meme's TokenManager2 lists the coin as its own (`_tokenInfos(token).base` is the coin; zero for any coin it didn't make, such as a stranger's clone of its token code: second AI audit, M-1), its code is an EIP-1167 clone of a four.meme token implementation fixed at deployment, and its `quote()` is WBNB |
| The coin's v2 pool with the quote asset: PancakeSwap v2 (BNB Chain, 0.25% fee), Uniswap v2 (Base, 0.3%) | Graduated four.meme coins; graduated Virtuals coins | The pool is the one the v2 factory records for the pair (never one the executor names), and the coin passes the check above (BNB Chain), or BondingV5 lists it as graduated (Base). The swap measures what reached the pool, as v2's fee-on-transfer swaps do, since four.meme coins charge their own fee on PancakeSwap trades (1% to buy and 3% to sell on the coin checked) |
| Virtuals' BondingV5 curve (Base), approving FRouterV3 | Virtuals coins on its curve, in VIRTUAL | BondingV5's `tokenInfo` lists the coin, trading, not yet on Uniswap |
| The coin's Uniswap v4 pool with WETH (Base) | Clanker coins | Clanker's factory lists the coin (`deploymentInfoForToken`), through one of the hooks fixed at deployment; the pool key (the coin and WETH, the dynamic-fee flag, tick spacing 200, that hook) is built by the contract, and the hook must record Clanker's locker for that very pool (`hook.locker(poolId)`, the factory's locker for the coin). Clanker lets anyone open another pool on its hook (`initializePoolOpen`), at any price: such a pool has no locker and is refused (second AI audit, M-2) |

**What isn't the same as on Solana: the launchpads' own controls.** The Solana
program buys only coins with no mint or freeze authority. These chains have no
such flags, so the contract buys only coins whose code or listing it can check:
- **Clanker's coin** (verified source): a fixed supply minted once. Its only
  other mint is the Superchain bridge, which burns the same amount on the
  other chain. There's no blacklist and no transfer control.
- **four.meme's coin** (an unverified implementation; its functions were read from its code): no
  `mint` function. Before graduation its owner is four.meme's TokenManager2 (an
  upgradeable proxy), which sets the coin's transfer mode. After graduation the
  owner is renounced and the mode is normal. A stranger calling its
  `sendToken` is refused ("Not allowed", checked on a copy of BNB Chain).
- **Virtuals' coin** (AgentTokenV4, and AgentTokenV3 for older coins; verified
  source, implementations `0x950f…9aa8` and `0x484f…100c` on Base): its owner and
  Virtuals' agent factory can, at any time, **before and after graduation**:
  - refuse transfers to any address (`addBlacklistAddress`; the coin checks only
    the recipient, and the call emits no event);
  - treat any contract as a "liquidity pool" (`addLiquidityPool`; a plain wallet
    can't be one) and set the tax on transfers from and to pools at any rate
    (`setProjectTaxRates`: its comment says "subject to only ever decreasing",
    but its code has no such check and no cap), then send the tax collected
    wherever they choose (`setProjectTaxRecipient`, `distributeTaxTokens`).

  Every Virtuals coin read on Base (graduated ones included, 24 and 25 December
  2026) has the same owner, `0xE220…2567`, an address with no contract code, and
  a 1% tax each way. This is what the coin's code allows its owner, not a claim
  that Virtuals has used it this way or would.

So four.meme, before graduation, and Virtuals, at any time, could stop the coins
moving. A hold is more exposed to Virtuals' controls than a wallet:
- it sends only to its owner, so a blacklist of the owner leaves the coins no way
  out of the hold (a wallet blacklisted the same way can still send its coins to
  another address, or sell them); RektBull's executor can still sell them, as the
  sale pays the quote asset, but only until `SELL_GRACE` after the budget's end
  and not after `endPosition`;
- it's a contract, so it can be made a "pool": with a 100% tax, a withdrawal
  delivers nothing and the coins go to the coin's tax (proved on a copy of Base:
  `contracts/test/memeBudgetsAudit2.test.js`, MB2-1).

The page must say so, for Virtuals coins at any time (the Base sniper buys only
graduated ones). A user's coins are only as transferable as the coin's own code
lets them be. Withdrawing works whenever the coin allows the transfer; nothing in
RektBull's contracts can stop it.

**Virtuals' early warning** (`src/trade/virtualsControls.js`). The trade service
reads those controls from the Virtuals coin's own contract (AgentTokenV3 and V4
have the same functions): whether it refuses transfers to the user's wallet or to
their hold (`blacklists`), whether the hold is one of its "liquidity pools"
(`isLiquidityPool`), and its taxes (`projectBuyTaxBasisPoints`,
`projectSellTaxBasisPoints`; 1% each way on every coin read):
- before a budget buys a Virtuals coin: a tax above 1% fails the coin's checks
  (the check `virtuals_controls`, naming the coin's contract as its source), and
  each budget's buy reads its hold's controls again, then and there (never from the
  cache): a blocked wallet or hold, a hold made a pool, or a tax above 1% stops that
  budget's buy. A read that fails stops the buy too. A graduation every budget
  skipped shows as skipped, never as bought (each budget's own reason is its
  owner's, not shown in the public feed); one whose reads failed before any buy
  was tried, or none bought because a provider's limit refused a budget's reads
  (nothing sent), is taken again at the next pass, while its checks are fresh;
- at every exit check of a Virtuals coin a budget holds (every pass, as the other
  exits; each reading kept at most 30 seconds): any of them, read again then to
  confirm it, sells the position now (`virtuals_controls`), while a sale still works
  (a sale pays VIRTUAL, which the coin doesn't control), never below the floor. The
  user is told what happened, once for each reading (a tax that changes again, back
  to an earlier value too, is a new notice): the sale sent (only once the chain has
  taken it, landed already or not), the sale refused (nothing sent) or failed after
  it was sent (it reverted), or the sale held at the floor. Their wallet blocked in
  the latest reading, they aren't told to withdraw, since they can't. A read that
  fails leaves the usual exit rules. The sale is of the position that was read: one
  changed since (a buy, another position in its place) is read again at the next
  pass. Each notice is stored, then queued to the user's alert channels; one whose
  queueing fails is queued again at the next pass, for a day. Reading positions back,
  confirming trades and exits are never refused by a provider's daily limit.

That watch is the trade service's rule, not the contract's, and the page says so:
a blacklist emits no event and Virtuals can act within one block, so it lowers
the risk, it doesn't remove it. Coins in the user's own wallet aren't watched.

**Upgradeable venues.** four.meme's TokenManager2 and Virtuals' BondingV5 and
FRouterV3 are proxies: their admins can change their code. The contract checks
every buy's result: the coins that reached the hold, the minimum, and the
ceiling. It checks every sale's: the floor on what reached the owner. An
upgrade can't take more than a budget allows. The trade service should still
stop using a venue whose code changed (as the Meme Router's service does for
Virtuals) until it's reviewed.

**Tests:**
- `contracts/test/memeBudgets.test.js` (20 tests, on stand-ins for every venue), each something a hacked
  executor or anyone else might try:
  - deploying with a fee over 1%, without a fee wallet, a wrapped coin or a
    launchpad, or with a v2 pool for both launchpads;
  - budgets with no ceiling, over 30 days, limits out of order, 0 or 33 buys,
    a period under an hour or over 7 days, a loss over 100%, or another quote;
  - the hold: at the derived address, naming its owner. Nobody else can send
    from it, and the owner sends only to themselves;
  - an honest buy: coins to the hold, 1% to the fee wallet, the position at
    what left the user, the contract left empty;
  - another executor;
  - after the budget ends, and after it's cancelled;
  - the per-trade, period amount and count (and the period rolling on) and
    total limits;
  - the ceiling on what was paid, the fee included;
  - the minimum;
  - the fee only on what the venue used, with the rest refunded;
  - coins the launchpad didn't make: a plain token, a clone of another
    implementation, a four.meme coin priced in something else;
  - the wrong venue for the chain or the quote;
  - a graduated coin only in the factory's pool, its own fee measured;
  - one position per coin;
  - an attacker's budget can't spend another user's approval;
  - the exit floor, with half sold and then the rest;
  - sales after the budget is cancelled or ends;
  - withdrawing through the contract and straight from the hold, the position
    following, and a position emptied from the hold freeing the coin for the
    owner's other budgets;
  - Virtuals' curve and a graduated coin's v2 pool;
  - a Clanker coin through a reviewed hook only;
  - a pool paying less than it should, stopped by the minimum, the ceiling and
    the floor;
  - Uniswap v4's callback run from anywhere else, or outside the contract's
    own swap.
- `contracts/test/MemeBudgets.invariant.t.sol`: random sequences of budgets,
  buys, sales at moving prices, an attacker's buys, sales and hold transfers,
  withdrawals and cancels (256 runs each). The invariants:
  - the contract holds nothing;
  - no budget passes its total;
  - no buy passes its period's amount or count;
  - no sale pays under its floor;
  - the fee is at most 1%;
  - nothing unauthorised succeeds;
  - a bystander who approved the contract loses nothing.
- Slither in CI: 15 findings on the new contract, all reviewed in
  `contracts/slither.triage.json`, 0 open.
- **On copies of the real chains**, with the deployment's own settings
  (`src/trade/memeBudgetParams.js`):
  - `contracts/scripts/memeBudgetsBscCheck.js` (29 November 2026):
    - a budget opened, its hold created;
    - 0.1 WBNB on four.meme's real curve gave 4.54M coins to the hold, with
      0.001 WBNB to the fee wallet;
    - another key, over the per-trade limit, CAKE (not four.meme's), a coin
      held under another budget, and a 1-wei ceiling were all refused;
    - half sold back on the curve;
    - a graduated coin bought in its PancakeSwap v2 pool and sold back for
      93.7% of the cost, after its own buy and sell fees, the pool's and
      RektBull's;
    - with no loss allowed, the same sale was refused (`BelowFloor`);
    - withdrawn straight from the hold and through the contract.
  - `contracts/scripts/memeBudgetsBaseCheck.js` (29 November 2026):
    - 0.01 WETH bought a Clanker coin through its real v4 pool (the key rebuilt
      by the contract) and sold back for 97.98% of the cost;
    - USDC as a Clanker coin was refused, and so was the Virtuals curve from a
      WETH budget;
    - 50 VIRTUAL on Virtuals' real curve, with 0.5 VIRTUAL to the fee wallet,
      sold back for 96.05% after Virtuals' taxes and RektBull's fee;
    - the contract kept nothing, and the hold sends only to its owner.

  Run both again before deploying:
  `npx hardhat run scripts/memeBudgetsBscCheck.js --network bscMainnetFork`, and the same for Base on
  `baseMainnetFork`, with `BASE_MAINNET_RPC_URL` set to an RPC that serves a fork.

**The trade service** (built 29 November 2026, `src/trade/memeBudgets.js`, [SNIPER.md](SNIPER.md) "BNB Chain and
Base"): the sniper and copy buys choosing coins and calling `buy`, exits calling `sell`, and the budget screen. `buy`
and `sell` return what they delivered, so the service prices a buy by simulating it. A sale is priced by simulating it
with an impossible minimum: it reverts with what would reach the user. A buy can't be priced that way, because the
executor's minimum also goes to four.meme and Virtuals as their own, and they refuse first.

## DEX pools (built 3 December 2026)

The owner's decision of 3 December 2026: automatic copy trading on ordinary DEX pools, not only launchpads, on
Ethereum, Arbitrum, Base and BNB Chain, built before the audit so it is audited in one go. A contract of its own,
`contracts/contracts/RektBullDexBudgets.sol`, beside `RektBullMemeBudgets` (which is unchanged: it was already
18.9 KB of the 24 KB a contract may be, and its launchpad checks are audit-ready). The same budget, hold and position
model; the user's coins sit in a hold (`RektBullMemeHold`, unchanged) that this contract creates for them.

**Venues** (`src/trade/dexBudgetParams.js`; every factory read onchain on 3 December 2026):

| Chain | Venues | Quote assets |
|---|---|---|
| Ethereum | Uniswap v2, SushiSwap v2, Uniswap v3, PancakeSwap v3, Uniswap v4 (no hook) | WETH, USDC, USDT |
| Arbitrum | Uniswap v2, SushiSwap v2, Camelot v2, Uniswap v3, PancakeSwap v3, Camelot v3, Uniswap v4 (no hook) | WETH, USDC, USDT |
| Base | Uniswap v2, Uniswap v3, PancakeSwap v3, Aerodrome (classic volatile pools), Aerodrome Slipstream (both factories), Uniswap v4 (no hook) | WETH, USDC |
| BNB Chain | PancakeSwap v2, Uniswap v2, PancakeSwap v3, Uniswap v3, Uniswap v4 (no hook) | WBNB, USDT, USDC |
| Robinhood Chain (added 6 December 2026) | Uniswap v2, Uniswap v3, SushiSwap v3, Uniswap v4 (no hook) | WETH, USDG |

Uniswap v4 pools paired with native ETH (or BNB) are supported: the contract unwraps for the swap and wraps what comes
back, and nothing native is left in it.

**Robinhood Chain** (the owner's choice, 6 December 2026: the same contract, per pool type, before any route through an
aggregator). Only venues whose code is the same as a deployment above, compared onchain on 6 December 2026 with each
contract's own address masked (Uniswap's factory and PoolManager keep their address in their code): Uniswap v2's factory
is Base's, Uniswap v3's and SushiSwap v3's are Uniswap v3's factory as on Arbitrum, and the PoolManager is Base's and
Arbitrum's. No new contract code: the same lookups and swaps. Its dollar is Paxos's USDG (6 decimals; no USDC there yet).
Most of its v4 pools pair a coin with USDG, and many have an unusual fee and tick spacing (0.8% and 80, say): the
service finds those from the copied wallet's own swap (SNIPER.md, "On Ethereum, Arbitrum, Base, BNB Chain and Robinhood
Chain"). Not included there yet:
- **Aero** (Slipstream-style pools) and **Ramses v3** (Uniswap v3-style): they swap as venues above do, but their
  factories' code is their own, and Aero's factory has an owner and names the pool implementation it clones. Each needs
  a review of its own (who can change what) before its factory is fixed in a deployment.
- **Metric** and the smaller venues (Alandale, Nami, Topaz, Up v3, Giga v3, Swaphood v3): another design, or too little
  in them to be worth a review now.

**Not included:** Zora and Flaunch coins on Base. Both trade only through their own v4 hooks and are priced in other
coins (Zora's content coins in their creator coin, creator coins in ZORA; Flaunch in flETH), so a buy is a route
through two pools, not one. They need a reviewed hook and a two-step buy of their own, decided separately.

**Why this is riskier than launchpads, and what stands in for the launchpad check.** A launchpad's price follows its
curve, so a stolen executor key can't make a budget overpay for a coin. On a DEX anyone can open a pool for any coin
at any price, and a key holder could set one up in advance and buy into it. The contract makes that hard, not
impossible:

| | Enforced by |
|---|---|
| Per trade, per rolling period (amount and count), total, at most 30 days; the market-cap ceiling on what was paid; the coins only to the user's hold; exits only to the user, never below cost less `maxLossBps` | The contract, as for launchpads |
| Only a pool a pinned factory records for the coin and the quote asset (a v4 pool: one with no hook, initialised); every call built by the contract, never a pool or calldata a caller names | The contract (fixed at deployment) |
| **A second key's signature on every buy and every sale, of that exact trade, once:** the budget names a `checker` (RektBull's checks key, KMS, in a service apart from the executor's), which signs an EIP-712 `Check` for this budget, coin, venue and pool, the side, the exact amount, the least it must deliver (which the checks service prices itself), and a sequence number (the budget's `totalUsed` for a buy; for a sale, the position's `trades`, a count of its buys and sales that only grows and outlives the position, and its amount), good for at most 15 minutes and used once (`checkUsed`; Opus 5.5 audit, OP-1; second audit, DB2-1). A signature with the most there is as its least out is a simulation's, which the checks service signs to price a trade: the contract never fills it (DB2-2). A stolen executor key alone can't buy a coin the checks didn't pass, reuse a published signature for another amount or a lower least out, or buy or sell in a pool someone set up at more than `CHECKS_POOL_PRICE_GAP_BPS` (3%) off the best price 0x finds across the chain's pools, or, for a sale 0x can't price, the best the same sale brings in the coin's pools on the contract's venues (the checks audit, CK2-1: before, any pool a listed factory records passed at up to 20% under DexScreener's price; #238). The position keeps its checker, so its sales still work after the budget is cancelled. The user's own withdrawal needs neither key | The contract (`ECDSA`, the checker the user's budget names; it must differ from the executor) |
| The pool's depth on the quote side, at its current price, at least the budget's `minLiquidity` (v4 and Slipstream pools that exist with nothing in them are refused) | The contract |
| At most `maxImpactBps` (at most 20%) between what the pool took and the coins' worth at the pool's price before the buy, the pool's own fee included. Not proof against manipulation: it reads the pool as it is, so a trade earlier in the same block moves its baseline (Opus 5.5 audit, OP-2); the signed least out is what holds the price | The contract, **on buys only** |
| A sale's price: no price-impact check. A sale is bounded only by its floor and the checker's signed least out, which the checks service prices (second audit, DB2-4) | The checks service's least out; the contract's floor |
| Which coins pass RektBull's checks, which wallets are copied, when to sell | The trade service, **not the contract**: the page must say so |

**The worst case,** which the page must state: with both RektBull keys, someone could spend a budget, within its
limits, in pools they set up, and sell positions at their floor. **The most a user can lose is the budget** (in the
quote asset and dollars). There is no owner, admin or upgrade path.

**What the checks don't do** (the Opus 5.5 audit, for the page and the service):
- The depth of a v3 or v4 pool is virtual (in-range liquidity at the current price), not the tokens in it, so the same
  `minLiquidity` means less there than in a v2 pool (OP-5).
- A signature made ahead of time works later only if the budget (or position) hasn't traded since: its sequence number
  is the state it was signed for, and it only grows, so a signature never works again once that state has passed, even
  when a position trades back to the amount it was signed at, or closes and reopens there (DB2-1). The checks service
  signs only for a trade it is asked for now (OP-3).
  Coins may be *checked* ahead of time (docs/SNIPER.md, "Checked ahead of time"): the trade service can tell the checks
  service which coins copies are likely to buy, so its sources are read early. It never signs ahead, and it signs a buy
  only on its own token scan of the coin at most `CHECKS_COIN_SCAN_TTL_SECONDS` (5 minutes) old, however recently a hint
  had it checked (CK2-4: a coin can turn into a honeypot after a clean scan). A signal's coin counts against runs of its
  own, as many an hour as hints get. A copy's followers are read while the coin is
  checked, and each is read again just before its own buy: one who switched copying off meanwhile isn't bought for.
- Cancelling a budget doesn't end its positions: they stay sellable (at the floor at worst) until 30 days after the
  budget's end. After a breach the user should end positions or withdraw (`endPosition`, `withdraw`) too (OP-7).
- Tokens sent to the contract itself stay there: nothing sweeps them (OP-8). Native coin forced in (SELFDESTRUCT) is
  never counted as a trade's (OP-4).
- Camelot v2 stable pairs are refused (priced by another curve than x*y=k; OP-9).

**A pool's age isn't checked.** Uniswap v3-style pools keep one price observation unless someone pays to keep more,
so an age read from them isn't reliable; the checker's signature, the depth and the price-impact checks stand in.

**Tests:** `contracts/test/dexBudgets.test.js`, on copies of all four chains (latest block): a buy and a sale in each
venue's real pool (PEPE on Ethereum, ARB on Arbitrum, AERO on Base, CAKE on BNB Chain; VIRTUAL and PEPE in native v4
pools, LINK in a WETH v4 pool; on Robinhood Chain, VIRTUAL in Uniswap v2 and v3, SUSHI in SushiSwap v3, and VIRTUAL/USDG in a
v4 pool, with USDG as the quote); no buy or sale without the checker's signature for that budget, coin, pool and side, before its
deadline (a buy's signature never works for a sale, nor the reverse), nor another amount or least out, nor twice; a thin pool, too big a price move, and the ceiling refused; the limits, quote assets and what can't be a
coin; the hold's withdrawal; the callbacks and `receive()` answering only the pool in use; an attacker's own coin in
a pool they opened through Uniswap v2's factory, refused without the checker. `contracts/test/dexBudgetsOpus.test.js`: the
Opus 5.5 audit's proofs, now refused (a published signature reused to sell at the floor or to buy at 4x, a front-run
buy, a signature made days ahead, native coin forced in).

**The service** (`src/trade/dexBudgets.js`, routes `/v1/dex/budgets`, migration 068): automatic copies of followed
wallets, in the pool the wallet bought in (found through `poolOf`), each trade signed by the checks service; exits by
the same rules as the other budgets. It is off until `DEX_BUDGETS_ENABLED=true`, `DEX_BUDGETS` and
`DEX_BUDGETS_CHECKER` are set. See [SNIPER.md](SNIPER.md), "On Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain".

### Through 0x (built 6 December 2026)

The owner's decision of 6 December 2026: a copied wallet may follow any coin on these chains, and many coins have no
pool on the venues above (a smaller DEX, or a pool in another quote asset). For those only, the contract trades through
0x, as its venue `ZEROEX` (255), instead of adding a venue at a time:

- **Only when no listed venue has a pool at least the budget's depth** of the coin with the budget's quote asset
  (`pick`, `src/trade/dexBudgets.js`), and only when `ZEROEX_API_KEY` is set (on the trade service and the checks
  service). A coin with such a pool is always bought there; a thinner pool doesn't keep it from 0x (the contract would
  refuse a buy there anyway). The pools are found by `src/trade/dexBudgetPools.js`, at any fee tier or tick spacing: the
  venues' usual settings, and every pair DexScreener lists for the coin in the quote asset, read onchain (a pool's
  factory and its own fee or tick spacing; a Uniswap v4 pool's key from Uniswap's PositionManager, checked against its
  id), each confirmed by the contract's own `poolOf` and its depth measured as the contract measures it. A pool or a
  pair that can't be read (an RPC error, DexScreener down or giving no list, pairs past the 40 deepest it lists) is
  never taken for no pool: the copy is skipped. Another DEX's pairs are dropped by their factory, and a v4 pool the
  PositionManager doesn't know is read from its id alone: under the budget's depth whatever its key, it doesn't count
  (CK2-5: before, 13 dust pairs or one empty v4 pool kept a coin off 0x). Every fee tier a v3 factory may have enabled
  is looked up, and every tick spacing a Slipstream factory lists (CK2-7); a v4 pool at an unusual setting that
  DexScreener doesn't list still isn't seen, and there the checks service's own depth and price checks still apply. The checks service enforces the rule on its own, on its own connection, before it
  signs a 0x buy. A position bought through 0x sells through 0x, and only such a position does: the checks service signs
  a 0x sale only of a position whose opening time a 0x buy it signed for that budget and coin falls in, between its signing and the deadline it was signed with (its own record,
  `check_decisions`; a 0x buy isn't signed unless that record is written). It records what it signed, not what was
  mined, and it's in the database the trade service shares (until the checks service has a database role of its own,
  docs/DEPLOY.md; CK2-6), so it narrows what goes through 0x rather than guarding it:
  what guards a 0x sale is that its calldata and price are the checks service's own. A position bought in a listed pool
  isn't added to through 0x (the trade service skips that copy), so it keeps selling in its pool; and one bought through
  0x isn't added to in a pool opened since (a buy sets the route the whole holding sells by, and that pool's depth was
  checked for the buy, not the holding), so it keeps selling through 0x. Its sale isn't refused for a pool opened since (anyone can open one, and that mustn't
  keep a position from selling); the floor and the price gaps still hold.
- **What the contract calls:** only 0x's **AllowanceHolder** (`0x0000000000001ff3684f28c67538d4d072c22734`, the same on all
  five chains), fixed at deployment, approved for exactly the trade's amount (a buy: the amount less the fee; a sale: the
  coins that reached the contract) and set back to 0 after. AllowanceHolder lends that amount, for that one call, to the
  **Settler** 0x's own registry (`0x00000000000004533Fe15556B1E086BB1A72cEae`, fixed at deployment) names at that moment
  (`ownerOf(2)`): never a Settler address written down, as 0x asks integrators. While 0x moves to a new Settler, its API
  may quote the old one for a while: that quote isn't used, and the next pass tries again. A paused registry reverts,
  so 0x trades stop and pool trades don't.
- **The calldata is the checks service's own, and signed.** The trade service sends no calldata: the checks service
  asks 0x itself for exactly the trade (`src/trade/dexBudgetZeroEx.js`, `quoteTrade`), reads it back, signs it and
  returns it with the signature, which the trade service then sends. The `Check` the checker signs names `data`, the
  keccak256 of the calldata (a pool trade signs the hash of empty calldata), so neither a stolen executor key nor the
  trade service can change where 0x routes or who it pays.
- **Who is paid.** A buy's calldata pays the coins to the user's hold; a sale's pays the quote asset to the contract,
  which takes the fee and pays the user. The contract measures what reached the hold (a buy) or itself (a sale), and
  refuses less than the least out. That alone doesn't stop calldata from paying *part* of a trade elsewhere: the 0x
  audit (ZX-1) showed calldata whose Settler actions hand about a fifth of a trade to another address, with its
  recipient and token still the hold's, passing a least out 20% under DexScreener's price. So the calldata is now 0x's
  own answer to the checks service, and the least out must be within `CHECKS_ZEROEX_PRICE_GAP_BPS` (1.5%) of that
  quote.
- **What the contract no longer checks there:** a buy's pool depth and price impact (it can't see where 0x routes; a
  sale's price impact it never checks, on any venue).
  **The checks service checks them instead**, and the page says so: a buy needs DexScreener's liquidity for the coin,
  summed across all its pairs (not only the pool 0x routes through), the quote side (half of it), at least the budget's
  depth, and its least out within the budget's `maxImpactBps` of DexScreener's price (as well as within
  `CHECKS_MAX_PRICE_GAP_BPS`); a buy and a sale, a least out within `CHECKS_ZEROEX_PRICE_GAP_BPS` of the checks
  service's own 0x quote, moments before it signs (and the contract's floor on a sale). The trade service asks for half
  the smallest of those below what it simulated, so a quote that moved a little since still passes. Everything else is
  the contract's as before: the limits, the market-cap ceiling on what was paid, the coins only to the hold, exits only
  to the user and never below cost less `maxLossBps`.
- **The worst case is unchanged:** someone with both RektBull keys could spend a budget, within its limits, at a bad
  price through 0x, as in pools they set up. **The most a user can lose is the budget.**
- **Coins that tax transfers** aren't bought through 0x (0x reports the tax in its quote): the contract lends 0x only what
  reached it, less than the quoted amount, so a sale could fail. A sale still tries; each is simulated before it's sent.
- **Size.** The contract is compiled at 1 optimizer run (`contracts/hardhat.config.js`, an override for this file only)
  to stay under the 24,576-byte limit on contract code; the other contracts are unchanged at 200.

**Tests:** `contracts/test/dexBudgetsZeroEx.test.js`, on a copy of Base: a buy and a sale of AERO through the real
AllowanceHolder, registry and Settler (a Uniswap v3 path), the fee, no approval or WETH left behind, the calldata and
the signature good once and for nothing else; the limits, the ceiling and the least out through 0x; and with a
stand-in Settler, calldata paying someone else, pulling more than lent, leaving funds unspent (refunded, fee only on
what was used), a sale paying only the owner, a paused registry, a deployment without 0x, half a 0x configuration.
`test/dexBudgetZeroEx.test.js` and `test/checks.test.js`: the quote read back and the checks service's own checks,
with the 0x audit's proofs (ZX-1, ZX-2) now refused; `test/dexBudgetPools.test.js`: pools found at any fee tier or tick
spacing, their depth, and where a budget buys (ZX-3); `test/dexBudgets.test.js`: a copy bought and sold through 0x end
to end.

**Needs the audit** before any deployment, like the rest of the contract ([AUDIT_BRIEF.md](AUDIT_BRIEF.md), item 11).

## Solana DEX pools and launchpads (built 3 December 2026)

The same decision on Solana: a budget's automatic copy trades on DEX pools and launchpads beyond pump.fun, in the
order program itself (`solana/programs/rektbull-orders`), so it is audited with the rest. Two new instructions,
`dex_buy` and `dex_sell`, run the same buy and sale as `budget_buy` and `budget_sell` (one body: the limits, the hold,
the market-cap ceiling, the fee and the floor are the same code) after checks of their own. `budget_buy` and
`budget_sell` take no second key: only pump.fun's curve and the coin's canonical PumpSwap pool. A PumpSwap sale through
`budget_sell` must name the canonical pool first, as a buy must (Opus 5.5 audit, OS-1: before, any PumpSwap pool did,
so a stolen executor key alone could sell a DEX-bought position at its floor in a pool it opened). A coin that isn't
pump.fun's has neither, so a position bought on a DEX venue sells only through `dex_sell`, with the checker.

**Venues** (the program's `DEX_VENUES`; each pool layout was read from live pools on 3 December 2026, and
`tests/dex_pools.json` holds a real one from each, from `solana/scripts/dex_pool_fixtures.py`):

| Venue | Its swaps a budget may send (never anything else) | Kind |
|---|---|---|
| Raydium AMM v4 | swap_base_in, swap_base_out and their v2 forms | DEX pool |
| Raydium CPMM | swap_base_input, swap_base_output | DEX pool |
| Raydium CLMM | swap, swap_v2 (not the multi-pool router) | DEX pool |
| Raydium LaunchLab (bonk.fun and the other launchpads on it) | buy_exact_in, buy_exact_out, sell_exact_in, sell_exact_out | launchpad curve |
| Orca Whirlpools | swap, swap_v2 (not two_hop_swap) | DEX pool |
| Meteora DLMM | swap, swap2, swap_exact_out(2), swap_with_price_impact(2) | DEX pool |
| Meteora DAMM v2 | swap, swap2 | DEX pool |
| Meteora Dynamic Bonding Curve | swap, swap2 | launchpad curve |

Always against wrapped SOL: a budget spends wrapped SOL and its sales pay native SOL.

| | Enforced by |
|---|---|
| Everything a pump.fun budget has: per trade, per rolling period (amount and count), total, at most 30 days; only coins with no mint or freeze authority and no Token-2022 extension but metadata; the market-cap ceiling on what was paid; the coins only to the user's hold; sales only for SOL to the user, never below cost less `max_loss_bps` | The program, the same code as `budget_buy` and `budget_sell` |
| Only one of the venue's own single-pool swaps (the table above), with transit as the trader and transit's signature only | The program |
| Only a pool account owned by the venue's program, of its pool type (its discriminator; Raydium AMM v4's by size), recording the coin and wrapped SOL (on a launchpad: the coin as its base, wrapped SOL as the quote; Meteora DBC's pools don't record the quote coin, so the quote vault's own coin is checked), at the place in the swap's accounts where that venue takes its pool. The venue itself checks that the vaults it's given are that pool's | The program |
| For a buy, a DEX pool's wrapped-SOL vault (one of the swap's accounts, a token account of wrapped SOL) holds at least the budget's `min_liquidity`. A launchpad's curve sets its own price, so it has no minimum. A sale has no minimum, so a position can always be sold; the checker's least out bounds its price (second Opus audit, SO2-3) | The program |
| **A second key's signature on every trade:** the budget names a `checker` (RektBull's checks key, KMS, never the executor's or the owner's; the program refuses either), and the instruction just before must be Solana's Ed25519 program checking the checker's signature of this exact trade: the program, the budget (a buy) or the position (a sale), the coin, the venue, the pool, the side, the amount, the least out, and a sequence number (the budget's spend so far, or the position's coins); good for at most 15 minutes. It doesn't sign the venue's instruction data or its other accounts: where the output goes is the program's own check (only what the venue pays into transit counts, and it goes only to the user's hold or the user; SO2-1). The trade also creates a record at the SHA-256 of the signed message (`CheckUsed`, rent paid by the executor), so the same signature fails a second time even if the sequence number comes round again (Opus 5.5 audit, OS-2, OS-3); anyone may close the record after its deadline (`close_check`, the rent back to the executor), which the trade service does. The signature, key and message must all be inside that instruction. A position keeps its checker, so its sales still work after the budget is cancelled. A budget with no checker can't use these venues | The program (`verify_check`), and Solana, which refuses a transaction whose Ed25519 signature doesn't verify before any program runs |
| Which coins pass RektBull's checks, which wallets are copied, when to sell | The trade service, **not the program**: the page must say so |

**The worst case,** which the page must state: someone with both RektBull keys could spend a budget, within its
limits, in pools they set up, and sell positions at their floor. **The most a user can lose is the budget** (in SOL
and dollars). Withdrawing from the hold, and cancelling, need no RektBull key and are never blocked.

**Price impact isn't measured onchain** here (unlike the EVM contract): each venue keeps its price differently (two
constant-product layouts, three concentrated-liquidity ones, bins, two curves), and reading them all would be most of
a venue's own code. The checker signs the trade's least out, from its own quote moments before, so the price is
vouched for by the second key; the market-cap ceiling still bounds it onchain.

**What the program doesn't check** (the Opus 5.5 audit): `min_liquidity` reads the pool's wrapped-SOL vault, which
anyone can add to, and on a concentrated-liquidity pool what's in the vault isn't depth at the price (OS-4): it is a
rough guard, and the checker's priced least out is what holds. The venues' own programs are trusted to check that the
vaults they're given are the pool's, and that their account order is as the program reads it (OS-6, reasoned from
their public source); all eight can be upgraded by their teams, so the program's table of swaps, pool places and pool
layouts must be checked again on any venue upgrade. A position's executor can sell it for as long as it's open (no end date, unlike the EVM
contracts' 30 days after the budget): withdrawing is the user's way to end it.

**Tests:** `tests/dex.rs`, in CI, with each venue's real pool account from mainnet at its own address and the
stand-in exchange at each venue's address: a buy and a sale on every venue; wrapped SOL on either side of a DEX pool;
a sale after the budget is cancelled; no trade without the checker's signature of exactly that trade (none, the
executor's, someone else's, another amount, pool or side, expired, too far ahead, pointing at another instruction, not
just before, a signature that doesn't verify), a signature used twice, a buy's used for a sale; no checker, or the
executor or owner as checker; someone's own copy of a pool, another venue's pool, another coin, no wrapped SOL, the
vault missing or of another coin, a launchpad's quote that isn't wrapped SOL; a thin pool refused, a thin curve not;
a route or a non-swap instruction, PumpSwap through `dex_buy`, a DEX venue through `budget_buy`; the limits, the
ceiling and the floor. `tests/opus_dex.rs`: the Opus 5.5 audit's proofs, now refused (a DEX position sold through
`budget_sell` in a pool someone opened, a sale's signature used again after a buy restores the position or after it
reopens, a buy's on a re-placed budget), the record's closing, and coins parked in transit not failing a sale.
`tests/budget_client.rs` compares the service's `dex_buy`, `dex_sell` and `close_check` with the program's own account
lists and argument encoding.

## The checks service (built 3 December 2026)

The second key on DEX trades lives in a service of its own, so a stolen trade-service key isn't enough:

| | |
|---|---|
| Where | Cloud Run `rektbull-checks` (`SERVICE_ROLE=checks`; `src/checks/service.js`, `src/routes/checks.js`) |
| Keys | `KMS_SOLANA_CHECKER_KEY_VERSION` (Ed25519, Solana) and `KMS_CHECKER_KEY_VERSION` (secp256k1, EVM), in KMS; only its service account `rektbull-checks` may sign with them. Their addresses are `SOLANA_BUDGETS_CHECKER` and `DEX_BUDGETS_CHECKER`, which users' budgets name. It refuses to start signing with a key that is the executor's (or another RektBull trading key) |
| Callers | Only the trade service: Cloud Run checks the ID token (the trade service is its only invoker), and the service checks that the one token Cloud Run checked names `CHECKS_CALLER`: `X-Serverless-Authorization` when it's sent, `Authorization` otherwise, and a request with both is refused (CK2-3, as the signing service). With none set, it answers no one in production |
| What it checks itself | The budget or position names its key; the amount is within the per-buy limit or the position; the coin's checks (refused when GoPlus, the explorer, the RPC's ownership read or 0x's sell-back probe didn't run, CK2-2; when GoPlus didn't answer, RektBull's own read of the largest holders stands in for it, docs/TOKEN_CHECKS.md); the pool (owned by the venue, of this coin, deep enough; on EVM, a pool the contract's factories record, via `poolOf`); the least out against its own price for the same trade: on Solana no more than `CHECKS_POOL_PRICE_GAP_BPS` (3%) under Jupiter's quote; on EVM in a pool, no more than 3% under its own 0x price (the best across the chain's pools, CK2-1; 0x saying "too many requests" is asked again twice, after the wait it names, at most 2 seconds), or, for a sale 0x still can't price (#238), no more than 3% under the best the same sale brings in the coin's pools on the contract's venues, every one found (the sale's own route among them) simulated by the contract from the position's executor with this service's signature for a least out no trade meets, so a pool someone adds can only raise that, never push a better one out; a pool that can't be read, or a simulation the node doesn't answer, refuses the sale, since the one left out could be the best (it sees no split route and no other DEX, so it can sit a little under 0x's price), while a buy waits for 0x; and no more than `CHECKS_MAX_PRICE_GAP_BPS` (20%) under DexScreener's price of the coin against the quote asset's (a stablecoin at $1, WETH or WBNB from RektBull's prices); through 0x, also its own 0x quote for the trade (`CHECKS_ZEROEX_PRICE_GAP_BPS`, 1.5%), whose calldata is the only calldata it signs, returned to the trade service with the signature; a 0x buy only while no listed pool holds the budget's depth, a 0x sale only of a position it bought through 0x; the sequence number from the chain |
| What it signs | Solana: the program's check message (program, budget or position, coin, venue, pool, side, amount, least out, sequence, deadline). EVM: the contract's EIP-712 `Check` ("RektBull DEX Budgets", version 1: budget, coin, route, side, amount, least out, sequence, deadline), the digest computed by `src/checks/evmCheck.js` and checked against the contract's own `checkDigest` in its tests. On EVM the trade service prices a trade first by simulating it with a signature whose least out is the most there is (`simulate: true`): it can never fill, so it needs neither the coin's checks nor the price |
| Records | Each decision in `check_decisions` (signed or refused, with its checks); each signature in `key_signatures` before it's made |

A refusal comes back with its reason and the checks it ran (422); a check that couldn't run is a 503, and the trade
is skipped, never sent without it. In local development and tests one process runs every role, and the trade service
calls it in the same process.

## What's next

1. **The audit** covers budgets with the rest of the program (AUDIT_BRIEF.md,
   section 8), `RektBullMemeBudgets.sol` and `RektBullMemeHold.sol` on BNB Chain and Base, and
   `RektBullDexBudgets.sol` on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain, and the Solana program's DEX venues
   (`dex_buy`, `dex_sell`).
2. **The trade service:**
   - the graduation sniper: built (28 November 2026, [SNIPER.md](SNIPER.md)),
     off until the program is deployed;
   - automatic copy buys of coins that passed the checks: built, on pump.fun and PumpSwap (28 November 2026) and on
     the Solana DEX pools and launchpads above, with the checks service, and in EVM DEX pools (3 December 2026);
   - exits by the user's take-profit and stop-loss (inside the rule), and
     selling when a followed wallet sells;
   - the budget screen, with the worst case in SOL and dollars, and the hold's
     coins with a withdraw button.
