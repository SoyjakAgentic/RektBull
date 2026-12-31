# Wallet Tracker (Trade desk, stage 3)

Follow any wallets on the Trade desk's EVM chains (Base, Ethereum, Arbitrum and
BNB Chain; Robinhood Chain, Polygon, HyperEVM, Avalanche, Monad, Arc, Optimism
and Unichain once RektBull reads them) and on Solana. When one buys or
sells a token, an alert arrives within seconds (Telegram, email or browser
notification), with RektBull's token check (and, for a token under a week old,
the bundle check) already run, and the buy ready on the Trade desk for the
user's own wallet to sign. RektBull never trades from an alert.

- **Where:** the "Wallets you follow" card on `/launches#follow-card`; the
  agent's page is `/agents/wallet-tracker`; its switch is on `/agents`.
- **Price:** following up to 5 wallets is free for any signed-in wallet; Safety
  Pro follows up to 25 (`SAFETY_PRO.follow.wallets`). Trades carry the usual 1%.
- **Code:** `src/services/walletTracker.js`, the worker job `wallet_tracker`
  (every 5 seconds, reading the chains that are due; the `alerts` job now also
  runs every 5 seconds), `src/services/walletStream.js` (the trades pushed),
  `public/follow.js`, migration `025_wallet_tracker.sql`.
- **API:** `GET /v1/wallet-tracker`, `POST /v1/wallet-tracker/wallets`
  `{ address, label }`, `DELETE /v1/wallet-tracker/wallets/:id`,
  `PUT /v1/wallet-tracker/wallets/:id/copy` `{ usd, stop_pct, take_pct?, sell_with }`
  (signed in; `{ usd: null }` removes the copy button).

## How a trade is seen

**Pushed, where the chain's WebSocket URL is set** (`src/services/walletStream.js`,
built 4 December 2026). The chain pushes each followed wallet's `Transfer`
events as they happen, over subscriptions (`eth_subscribe` "logs") on
RektBull's own node, instead of the tracker asking every few seconds:

- **The URLs:** `RPC_WS_<CHAIN>` (`RPC_WS_BASE`, `RPC_WS_ROBINHOOD`, …), the
  provider's `wss://` URL. Its key is in it, so it's a secret: the
  environment's secret settings, never the repo or chat. A plain `ws://` URL
  is ignored (it would send the key in the clear), except to a node on the
  same machine. Only these: the order triggers' `MEME_STREAM_WS_BASE` and
  `MEME_STREAM_WS_BSC` are never used, so the tracker sends the followed
  wallets to (and is billed on) a provider account only once the owner sets
  its own URL (`RPC_WS_BASE` may be the same URL, if that's the account
  wanted).
- **The subscriptions:** two per 100 followed wallets (Transfers from them,
  Transfers to them), every followed wallet with alerts on, kept equal to the
  list every 15 seconds. One worker instance streams (a database lock).
- **A pushed Transfer names a transaction.** Its receipt (one request) gives
  every Transfer in it, so a swap is never read from half its logs. A
  transaction's pushed logs (a block's come at once) are gathered for 250 ms on
  Base, Arbitrum and BNB Chain, whose blocks come 0.2 to 0.45 seconds apart
  (measured 20 December 2026), and 750 ms elsewhere, then read together. The same
  rules as below tell a trade from a transfer, and the trade is recorded and
  alerted once: a trade both pushed and read by the backstop is acted on once
  (`wallet_trades`' unique key). A log the chain undid (a reorg) is ignored; the
  backstop reads what's final. A pushed transaction more than 50 blocks
  and more than two minutes behind the chain's newest block isn't a signal (a
  subscription pushes only new blocks, so it's a provider replaying an old one),
  and is left out. These are the limits the tracker's own reads use, but
  applied to each pushed transaction: the reads apply them to where they start,
  so a read that fell that far behind starts again from the newest block and
  skips every block in between, recent ones included (a trade pushed then is
  still taken; one whose push was lost too is missed, with no alert). If its age can't be checked
  (the node doesn't answer, or answers with something that isn't a block
  number or a block time), it's asked again on the next plans, for two
  minutes from when it was first asked, as a receipt not read yet is. A check
  that answers after the stream stopped changes nothing: what it was asking is
  left to the backstop, and a new stream's own retries stay as they are. Alerts stay at most 20 every 5 seconds, shared
  by every chain and the pushed trades (the rest are recorded and shown). A
  receipt the node doesn't have yet is asked for
  again at once, then on each plan (every 15 seconds) for two minutes, besides
  the backstop.
- **The backstop:** while a chain's subscriptions are all up, the tracker still
  reads it itself every `backstop_s` (60) seconds from where it left off, so a
  pushed log that was lost is caught within a minute. Right after a connection
  opens or comes back, it reads at once, to catch up on what happened while it
  was down.
- **Polling, as before,** on a chain with no URL, while its connection is
  down, or once the day's budget is used: every `poll_s` (5) seconds.
- **The budget:** `daily_budget` pushed logs a day across all chains (300,000,
  about 9 million a month), counted in the shared cache, so switching the
  stream off and on, a restart or another worker taking over doesn't give the
  day's budget back (a worker taking the lock reads it from the database, and
  doesn't stream if it can't; a write of the count to the database is tried
  every 5 seconds while it leads, whatever a plan is doing, so an abrupt exit
  loses what was counted since the last write that went through: about 5
  seconds while the database answers, more while writes fail or are slow;
  it's never lowered; and one letting go after streaming, with more counted than
  it last saved or read from the database, keeps the lock, so no other worker streams, until the count
  is saved, trying again and again (a write with no answer in 10 seconds
  counts as failed; the timer's writes go through the pool, whose connection is
  then closed, so writes that hang never take its connections from everything
  else; the final ones go through the lock's own connection, one after another),
  unless the lock's own database connection is lost, which lets the lock go
  with it, or doesn't answer within 10 seconds (then the lock is let go, or that
  connection closed, which lets it go too), or the
  worker is shutting down). Since the final write goes through the lock's own
  connection, the lock goes only once that write has ended, committed or not,
  even when the worker gives up on it: the database ends a connection's session,
  and so its lock, only after the statement under way, so a next leader never
  reads a lower count that a late write then raises under it. It's checked on every pushed log: at it, the
  connections are closed until the next UTC day (closing ends every
  subscription at the provider, which an unsubscribe can't promise) and every
  chain is polled.
  It's RektBull's own threshold, so a few logs already on their way still
  arrive (and count): the provider's plan is the hard cap.
- **The saved setting** is read from the database on each plan, so a worker
  that just started never streams (sending the followed wallets to the
  provider) while the owner has it switched off. A plan still opening
  connections 5 seconds after it read the setting (a node slow to answer)
  reads it again before the next one, and a budget lowered meanwhile applies
  from there; the budget is checked again right before each connection. If it can't be read, the stream stops
  (its permission can't be checked) and every chain is polled until it can.
- **One plan at a time:** plans run in order, never overlapping (one still
  running when the next is due is skipped); on each connection, one change of
  its subscriptions at a time (a plan's and a reconnect's never both subscribe
  the same filter, which would leave one the provider bills for and RektBull
  has no id to end); and a plan the stream was stopped
  under (switched off, the setting unreadable, the lock lost, the worker
  shutting down) opens nothing more.
- **The admin panel:** Controls, "Wallet Tracker over WebSocket" (on, the
  budget, `backstop_s`, `poll_s`); its health is on the Health tab. A change
  sends only the fields changed on the form, merged with the saved setting
  under a lock per setting (taken even before the setting is first saved),
  so changing the budget never switches back on a stream someone switched
  off meanwhile. Which
  chains have a URL comes from the worker's own state (the URLs are its
  secrets, never copied to the web role that shows the panel).

**What it costs** (Chainstack bills 1 request unit for each call and each
pushed log, worked out 4 December 2026):

| | Polling every 5 seconds | Pushed, with the 1-minute backstop |
|---|---|---|
| 12 chains, up to 100 followed wallets | about 18.7 million a month | about 1.6 million a month for the backstop, plus the trades |
| 12 chains, 1,000 followed wallets | about 131 million a month (about $1,660 over the $49 Growth plan's 20 million) | about 10.9 million for the backstop, plus about 1.2 million for the trades (20 transfers a day each: one pushed log and about one receipt) |
| 12 chains, 5,000 followed wallets | about 627 million a month (about $9,100 over) | about 52 million for the backstop (about $480 over), plus about 6 million for the trades |

A read is one `eth_blockNumber` and two `eth_getLogs` per 100 wallets, so the
backstop costs a twelfth of polling every 5 seconds; the trades cost what's
traded. Polling costs grow with the chains and the followed wallets whether or
not anyone trades. `backstop_s` goes up to 60 seconds at most: past two
minutes behind, the tracker starts again from the newest block and skips what
it missed (including a followed wallet's sale that a copy's stop-loss sells
with), so a backstop read that fails keeps a minute of retries, every 5
seconds, before anything is skipped. The keyless endpoints
(`TOPIC_LOGS_RPC`) cost nothing but rate-limit, which is why production needs
its own endpoints.

**The chains:** every EVM chain the Trade desk trades on. Base, Ethereum,
Arbitrum and BNB Chain are always read (keyless endpoints answer their log
queries). Robinhood Chain, Polygon, HyperEVM, Avalanche, Monad, Arc, Optimism
and Unichain are read once `RPC_URLS_<CHAIN>` is set (no keyless endpoint
answers a log query by topics alone there); following wallets on them needs no
change, since an EVM address is the same on every chain. That URL is the same
one the Trade desk and the rest of RektBull use there, so setting it for them
also starts the tracker's reads on that chain: the followed wallets go to that
provider in the reads' filters, and the reads are billed on that account,
whether the stream is on or not (switching the Wallet Tracker agent off stops
them). On those chains, what
trades are paid in is the Trade desk's own bases (`trade/chains.js`): the
wrapped native coin (WPOL, WHYPE, WAVAX, WMON, WETH) and the dollars (USDC,
USDT, USDT0, USDG). Arc's native coin is USDC, with no wrapped form, so a sale
there for native USDC isn't seen (a swap for its ERC-20 USDC is).

**A read** (the backstop, or polling): for each chain, two `eth_getLogs` calls
ask for the ERC-20 `Transfer` events from and to any followed wallet
(everyone's wallets in the same calls, 100 to a call) in the blocks since the
last read. Per transaction and wallet, pushed or read:

| What the logs show | Counted as | Extra lookup |
| --- | --- | --- |
| A token in and something out (a swap) | A buy of what came in, a sale of what went out, only if the wallet sent the transaction itself: anyone can move a wallet's approved tokens out and send it a coin in one transaction, so a swap it didn't send is no signal (trade service second audit, TS-1). A receipt that can't be read fails the read, which tries the block again: a sale is never dropped for it | The receipt (its sender; the stream has it already) |
| Only a token in | A buy, only if the wallet sent the transaction and paid ETH or BNB with it | The transaction |
| Only a token out | A sale, only if the wallet sent it and ETH or BNB came back: the router unwrapping WETH or WBNB (its `Withdrawal`, which also gives the amount), or four.meme's curve paying out | The receipt |
| A token minted to the wallet or burnt from it | Not a trade (liquidity, vault or pool shares, a loan or its repayment) | None |

ETH, WETH, BNB, WBNB, the main stablecoins and VIRTUAL (on the other chains, the
Trade desk's bases) are what trades are paid in (`QUOTE`), never reported as the thing traded. Each trade's worth is worked
out from what was paid or received (DefiLlama prices), or else from the token's
own price; "not priced" is shown as no dollar figure, never a guess.

**Not seen:** a trade paid in ETH from a smart-contract wallet (sent by a
bundler); a sale into a pool that pays native ETH without WETH (some Uniswap v4
pools).

**Falling behind:** a read that starts more than 50 blocks behind the newest
block estimates how old those blocks are, and if that's more than two minutes it
starts again from the newest block. The estimate comes from the chain's pace (its
average time per block over its last 1,000 blocks, from their own block times,
kept for an hour; Base makes one about every 0.2 seconds now), not from the missed
blocks' own times, so the cutoff isn't exact: if the pace has changed within the
hour, a read can skip blocks a little under two minutes old, or read on through
some a little older. A read 50 blocks behind or less reads on from where it was,
without that check. If the node doesn't give block times, the time of the last
read that moved the cursor is used instead: the database's clock just before that
read asked for the newest block (not when it finished; a read that finds no new
block moves neither the cursor nor this time). If that was under two minutes ago,
counting the wait for the block times, the read goes on from where it was (a sale
or an alert in those blocks isn't lost). That time doesn't bound the blocks' age:
a node can give a newest block that's minutes old, and the blocks after it, read
once it catches up, can be as old. So on that read the trades are recorded and
alerted and a sale fires the copies' exits, but no buy starts an automatic copy.
If it was longer ago, how old the missed blocks are can't be told, so they're
treated as too old (a trade in them could start a copy at today's prices) and the
read starts again from the newest block too. Blocks skipped either way aren't
read: a sale in them that the stream didn't push doesn't fire the copies' exits
(each copy's own take-profit, stop-loss and time limit still apply). A chain
that can't be read keeps its place, so the next read picks up what was missed,
subject to the same check: if by then it's more than 50 blocks and two minutes
behind, it starts again from the newest block, and the missed blocks' trades,
sales included, aren't read.

**Automatic copies only of fresh buys:** whatever the read, a buy starts an
automatic copy (a copy budget's: Meme Budgets on BNB Chain and Base, DEX Budgets
on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain) only if
its own block is at most two minutes old by that block's time. The newest
block's number isn't enough (a node can give one that's minutes old), and
neither is how far behind the read was (a read 50 blocks behind or less isn't
dated at all). A buy whose block time can't be read isn't copied. The copy
signal carries the buy's deadline (its block's time plus two minutes), and the
signal is written only if the database's clock is still before it then, after
every lookup on the way, so a buy checked just in time can't start a copy late.
The signal keeps its deadline (`not_after`), and the copy services check it
again when they take the signal, once their checks are done, once each buy is
simulated, and last inside the database transaction that records the signed
buy and its position, just before it commits (past it, rolled back: nothing
recorded, the position as it was, nothing sent; a commit that ends after the
deadline still stands, so a buy can be sent a moment late, within its least
out): a signal taken late buys nothing, and a deadline that passes partway
stops the buys still to come. A buy the copied wallet has sold since isn't
copied (checked when the signal is taken, and again before each budget's buy):
a sale in the buy's block or a later one, by block rather than by when
each was recorded (a sale whose receipt was read late is recorded after later
buys); a sale in the buy's own block counts, as two trades in one block can't
be ordered. A sale that comes while a copy is prepared still reaches the
position: it opens, or stays, with the sale requested, and one recorded while
the buy itself is being recorded (when the sale's own signal finds no position
yet) is requested just after that commits. And every pass of the copy
services looks again for such a sale on each open copy (its position keeps the
copied buy's transaction and block, migration 074; the block because the tracker's
own record of the buy goes after 35 days and a copy can stay open longer), so one
whose moment was missed (a restart just after the commit, say) is still requested.
It's checked on the position as it is when it's written, so a newer copy recorded
on it meanwhile is judged by its own buy. When another followed wallet's buy is copied into a position whose sale is already
requested (two wallets, one budget, one coin), the request stays; it's dropped
only when the same wallet buys again.
A buy that every private relay plainly refuses (an error answer or an HTTP 4xx)
is sent publicly only while its deadline still holds; past it, it's marked failed
and not sent, unless the confirmation worker has already sent it publicly. A relay
that times out, drops the connection or answers with a 5xx may hold the buy all
the same, so then it's sent publicly as before, even past its deadline (still
within its least out), and stays tracked: marking it failed would free its nonce
for another trade while it could still land. A public send that errs doesn't mark a
trade failed when the node says it already has it or its nonce is used (most
likely by this very trade): it stays sent, and the confirmation worker follows
it. Any other error fails it, even after a relay timed out: keeping it would hold
its nonce, and every later trade and exit behind it, for up to 30 minutes.
A buy sent in time can still land later (a private send then sent publicly, or
a slow block), and so can a buy whose worker stopped between recording it and
sending it, when private relays are set up: the confirmation worker sends every
recorded private buy once the relays' grace is over, because it can't tell one
never sent from one a relay already holds, and leaving its nonce unused would
hold up every later transaction from that key, exits included. Without private
relays, a buy recorded but never sent stays unsent: its nonce came from the
node's own pending count, so the next transaction takes it, and the buy is
marked failed once it's gone 30 minutes unseen. What such a buy pays is bounded by
its least out, simulated in time, and on DEX Budgets by the checks service's
own deadline. Every buy is still recorded and
alerted (within the alert budget, like every trade: past it, recorded and shown,
not alerted), and every sale still fires the copies' exits. Block times are asked for only for buys that could start a copy (a copy
service is on, and someone copies that wallet automatically and has a copy
budget open on that chain), each block once
in a batch, a failure too, four at a time, and all within 10 seconds (a time
not in by then: not copied; no lookup starts after it). The alerts don't wait for them: a batch's copies and its alerts go
at once.

## Solana (built 23 November 2026, with the Yellowstone stream)

`src/services/solanaTracker.js`.
- **Only what the wallet signed.** A followed wallet's trade counts only in a
  transaction it signed: anyone can send a coin to a wallet's token account
  (it needn't sign to receive), so a transaction it didn't sign is never its
  buy or sale, nor a signal to copy (trade service second audit, TS-1).
- **Two streams.** Followed Solana wallets have a Yellowstone subscription of
  their own (`wallets`, filters of 200, up to 20), at "processed" commitment: a
  trade is seen as soon as the provider's node has executed it, about half a
  second before "confirmed". They also ride the shared subscription
  ([LAUNCHES.md](LAUNCHES.md), at "confirmed", which pump.fun's events, the
  rankings and the sniper need) as filters of 200, ahead of Meme Watch's
  insider wallets, which get the room left: the backup. A trade both bring is
  recorded, alerted and copied once (`wallet_trades`' unique key), from the
  first. A block seen at "processed" is now and then dropped before it's
  confirmed, and its trades never happen: an alert or a copied buy made from
  one is the user's own trade all the same, within their copy budget's limits.
  A **sale** seen at "processed" sells nothing until its block is confirmed:
  the copies that sell with that wallet (one-tap copies' sell-with-wallet
  orders, copy budgets' positions) fire once Solana's RPC
  (`getSignatureStatuses`, every half second for up to 15 seconds) or the
  shared stream at "confirmed" shows it, whichever is first. The sale is kept
  in `solana_pending_sales` (not only in memory), so one confirmed after those
  15 seconds, or after a restart, still fires its exits, once: the leading
  worker sweeps the rest every 3 seconds (one `getSignatureStatuses` call for
  up to 256 of them), and drops one that failed or isn't confirmed within 5
  minutes (its block dropped: nothing sells with it, logged). Its exits are
  the copies that were open when the sale arrived (by the database's clock,
  read as it arrives, before its symbols and price are looked up, or, if that
  read fails, the trade service's clock at that moment, never a later one): a copy
  opened after that isn't sold for it, nor a copy budget's position closed and
  reopened under the same row meanwhile (each is kept with its `opened_at`,
  which every buy sets afresh: a buy is made only while the program has no
  account for the position, read again just before its row is written, even if
  its row still reads open, and never over a buy of it still in flight, one
  sent and not read back or a row opened in the last two minutes, so two copy
  signals for the same coin at once never give a sold-with position a new
  `opened_at`; the read-back never deletes such a row as never bought either,
  and closes or deletes only the lifetime it read). The sale is
  recorded with its pending row in one transaction, and marked fired in the
  same transaction as both exits' requests, so a failure leaves it pending for
  the next sweep, never fired with an exit missing. The health view counts a wallet
  as watched only on a stream that's live: while their own is down or
  retrying, only what the shared one has room for (`backup`).
  Chainstack's $49 Yellowstone tier allows two streams (since 10 June 2026); if
  the provider refuses the second, it's tried again each minute and the shared
  one carries the wallets meanwhile. The leading worker runs both, and a worker
  that loses its lock while either is opening closes it as soon as it opens.
- **Only with the stream.** There's no affordable way
  to poll Solana wallets, so while the stream isn't set up
  (`YELLOWSTONE_GRPC_URL`), following one is refused, saying why. Followed
  wallets beyond what the stream takes aren't followed, and the health view
  says how many.
- **How a trade is seen,** per transaction and followed wallet, from the
  transaction's own balances before and after: its token balances, its SOL
  and its wrapped SOL.
  - **A buy:** a token came in, and SOL, a stablecoin (USDC, USDT) or another
    token went out.
  - **A sale:** a token went out, and one of those came back.
  - **Not a trade:** a token that only came in (an airdrop) or only went out
    (a transfer).
  - **Payment threshold:** the fee is added back when the wallet paid it, and
    SOL moves under 0.001 SOL don't count as a payment. What a buy paid
    includes a new token account's rent (about 0.002 SOL), so it says "about".
- **The rest is the EVM tracker's:**
  - the `wallet_trades` record (once per transaction, wallet, token and side);
  - the token check and, for a young token, the bundle check, on a buy alert;
  - the alert, with Solscan's link and the buy ready on the Trade desk;
  - at most 60 alerts a minute, the rest recorded and shown, not alerted.

## Copying a buy (one tap, built 26 November 2026)

The owner's call, 26 November 2026: copying a followed wallet's meme coin buys
is one tap that the user signs, never an automatic buy. Meme coins have no
reference price, and anyone can launch one in seconds. A permission to "buy
whatever this wallet buys" would let a stolen key, a bug or a faked signal
spend the user's budget on a coin an attacker made. So RektBull never buys
from an alert.

- **The settings,** per followed wallet ("Add a copy button" on the follow
  card; `followed_wallets.copy_*`, migration 047):
  - a preset amount ($5 to $10,000);
  - a stop-loss (required, 1 to 90% below what the buy cost);
  - an optional take-profit;
  - whether the stop-loss also sells when the wallet sells (on by default).
- **The alert.** A buy by that wallet carries "Copy it ($25): review and sign".
  This opens the Trade desk with the buy prefilled (`?copy=&amount=&stop=&take=&sell_with=`):
  - a banner names the wallet;
  - the button reads "Copy: buy $25";
  - the exits are ticked.

  Every Trade desk check runs on it as on any buy: the token check, the bundle
  check, selling straight back, and the user's per-trade amount. The user's
  wallet signs it. On Solana, the buy and its exits are one transaction. On BNB
  Chain and Base, the exits are signatures right after the buy.
- **Selling when they sell** is a second trigger on the copy's stop-loss
  (`solana_orders.copy_wallet`, `meme_orders.copy_wallet`), not another order.
  - **When the wallet sells the coin:** the tracker sees the sale and fires the
    stop-loss (`copySellSignal`). It sells at the market, never below the
    stop's own floor, which is the order the user signed. The order program and
    the Meme Router check that floor on every fill, so nothing in the contracts
    changed.
  - **Why it shares the stop-loss order:** on Solana, two orders don't fit in
    the buy's transaction (1,234 bytes; Solana allows 1,232).
  - **Which sales count:** the first sale of any size. Partial sales by the
    wallet aren't followed in proportion.
  - **Only while the wallet is followed:** only followed wallets are read, so a
    copy's stop-loss sells with the wallet while the user follows it with the
    tracker on. Otherwise it's a plain stop-loss. Only a wallet the account
    follows can be named (`walletTracker.followed`); anything else is dropped,
    and the plan says so.
  - **Where:** Solana, BNB Chain and Base, where the orders are. On Ethereum and
    Arbitrum a copy is the prefilled buy alone.
- **The fee:** the usual 1% on the buy, and 1% of what an exit brings, as for
  any order. Copying costs nothing more.
- **Tests:**
  - `test/walletTracker.test.js`: the settings, the copy link and its action,
    and a sale firing the stop-losses.
  - `test/evmBuyWithExits.test.js` and `test/buyWithExits.test.js`: the
    copy's stop-loss recorded with its wallet; only it fires, once; a wallet
    not followed is refused.
  - `test/browser/buyWithExits.js` and `test/browser/followWallets.js`: the
    prefilled page and the settings.

## Endpoints

These log queries name no contract, so most free endpoints refuse them:
publicnode answers "Please specify an address", and Base's and BNB Chain's own
endpoints rate-limit them. They go to your own `RPC_URLS_<CHAIN>` first, then
the keyless endpoints that answered them on 13 November 2026
(`TOPIC_LOGS_RPC` in `src/providers/chains.js`): dRPC on all four chains,
1RPC (Base, BNB Chain), POKT/Nodies (Base, Ethereum), MEV Blocker (Ethereum),
Arbitrum's own, and blockrazor (BNB Chain, 10 wallets a query at most).

**For production, set `RPC_URLS_BSC` (and ideally the others) to your own
endpoint.** In a 50-second run against the real chains, the keyless BNB Chain
endpoints refused two reads in a row (dRPC rate limits, blockrazor's 10-wallet
cap); nothing was lost, but those alerts came 10 seconds late. A free QuickNode
or Alchemy plan covers it.

## Checked against the real chains (13 November 2026)

- The first 100 transaction senders in a few recent blocks on each chain,
  treated as followed wallets: plausible buys and sells on all four (for example
  a MARSBASE buy on Base for 0.0109 ETH, about $20.94; a GANG sale on BNB Chain
  for 1.17 BNB, the amount from the WBNB unwrap). The first version also called
  an Aave repayment a "sale"; the mint/burn and receipt rules above came from that.
- The worker's loop, run for a minute on 6 Base and 12 BNB Chain wallets that had
  just traded, against a real Postgres: about 30 trades recorded and alerted,
  each read taking 1–2 seconds, with the token check's result in each buy alert.

## Alerts

`monitor_alerts` rows of kind `wallet_trade`, one per follower (deduplicated by
chain, transaction, wallet, token and side), sent by `src/alerts/dispatch.js`.
Severity is medium (a signal, not a risk), or high when the token check found a
critical risk in what was bought. An account that switched the agent off isn't
alerted, and its wallets aren't read unless someone else follows them. At most
20 alerts go out per read; the rest are recorded and shown on the card.

## Data

`followed_wallets` is the user's own (in "Download my data", deleted with
"Delete my data"). `wallet_trades` are public onchain facts, stored without an
account and deleted after 35 days (`src/privacy/retention.js`); they're kept that
long so a followed wallet's recent trades can be shown and checked. (The top
wallets below come from the pump.fun stream instead: they're found among
everyone, not just wallets someone already follows.)

## Top wallets on pump.fun (built 24 November 2026)

Asked for by the owner on 24 November 2026: wallets worth following, found by
stated rules instead of brought by the user. `src/services/walletRankings.js`,
the "Top wallets on pump.fun" card on `/launches`, `GET /v1/wallet-tracker/top?window=7d|30d`.

**The source:** every buy and sell on pump.fun's bonding curves, from the
Yellowstone stream RektBull already reads for the launch feed
([LAUNCHES.md](LAUNCHES.md)). It needs no extra data plan, and it is empty until
the stream is switched on. Each trade event gives:
- the wallet and the coin;
- the SOL and tokens moved;
- pump.fun's fee and the creator's fee;
- the coin's creator.

**The rules** (shown with the ranking):
- **Realised profit only:** the SOL a wallet got back from selling a coin, less
  what that part cost at its average cost, after pump.fun's and the creator's
  fees. Coins still held don't count.
- **Only what RektBull saw:** positions bought on the curve while the stream
  ran, and their sales there or, once the coin moves, on PumpSwap. A coin bought
  before RektBull watched, or bought first on PumpSwap, isn't counted.
- **PumpSwap (added 25 November 2026):** watching all of PumpSwap would be much
  more data, so the stream follows only the pools of graduated coins with a
  position still open.
  - **Which pools:** each pool comes from pump.fun's migration event and goes
    in one filter of its own on the same subscription. At most
    `max_amm_pools` (200) pools are followed, those graduated last first, and
    each is dropped once no position on its coin is open.
  - **Over the cap:** a coin whose pool doesn't fit has its positions dropped,
    since they can't close where RektBull sees them. The Health tab says how
    many.
  - **What's decoded:** PumpSwap's BuyEvent and SellEvent, read with the
    layouts in its published IDL (`idl/pump_amm.json` in
    github.com/pump-fun/pump-public-docs, read 25 November 2026), from its own
    self-CPI events.
  - **Amounts:** a sale counts what the user got after every fee
    (`user_quote_amount_out`); a buy adds what they paid with every fee in
    (`user_quote_amount_in`) to a position already open. A buy on PumpSwap
    never starts one.
- **A coin counts as closed** once 99% of what was bought is sold: a win if
  the position made money.
- **Marked:** a position still open after 7 days, or on a coin RektBull stops
  following (its PumpSwap pool didn't fit in the filter, or memory is full), is
  closed at the last price RektBull saw for the coin, nothing if it saw none.
  A wallet that never sells its losers doesn't look like a winner.
- **Left out:**
  - a coin's creator trading it;
  - positions that started with a buy under 0.05 SOL;
  - buys within 2 seconds of a coin's creation (snipes, counted apart).
- **Windows, what a copier would have made, and badges:** see "Windows, copier
  profit and badges" below.

**Kept:**
- Per wallet and UTC hour (`wallet_pnl_hourly`, 2 days, for the 24-hour board)
  and per wallet and UTC day (`wallet_pnl_daily`, 100 days), the sums, written
  once a minute by the worker that streams. These are public onchain facts,
  not tied to an account (`src/privacy/retention.js`).
- Open positions stay in that worker's memory: at most 400,000, the least
  recently traded marked first. A restart starts them afresh, so sales of coins
  bought before it aren't counted.

**Follow** fills in the Wallet Tracker's form for the wallet, so the user gets
an alert within seconds of its next trade. Past profit says nothing sure about
the next trade: copying a wallet buys after it, at a worse price, and some
wallets trade to be copied. The card says so.


## Windows, copier profit and badges (built 3 December 2026)

The owner's plan of 3 December 2026 (with the defaults the owner didn't change:
100 days of history, and the minimum coins below). Both chains, the same rules;
`GET /v1/wallet-tracker/top?window=24h|7d|30d|90d&sort=copy|profit&chain=…`.

- **Windows:** the last 24 hours (from the hourly sums: "hot right now", the
  noisiest), 7, 30 and 90 days.
- **To be ranked:** a profit, and at least 3 coins closed in 24 hours, 5 in 7
  days, 10 in 30 days or 20 in 90 days (`RULES.min_coins`), so one lucky coin
  can't top a board.
- **What a copier would have made** (`copy_*` columns), the default order:
  - the same money as the wallet, bought 3 seconds after its buy
    (`RULES.copy_delay_s`) at the coin's price then: the last trade on the
    coin by then, by anyone (the wallet's own, if nobody traded since), with
    the same fees;
  - sold in the same shares as the wallet sells (all of it when the wallet
    closes), 3 seconds after each sale, the same way;
  - worked out when the coin next trades after those 3 seconds, or, for a
    closed position, after 2 minutes at the coin's last price
    (`RULES.settle_s`);
  - a marked position: what's still held, at the coin's last price.

  So a wallet that wins by being first, and leaves copiers a worse price, ranks
  low. `sort=profit` ranks by the wallet's own profit instead. The prices come
  from the same stream: trades by anyone on the coin.
- **Also left out:** an average hold (first buy to close) under 60 seconds
  (`RULES.min_hold_s`): too fast to copy. That catches most MEV and
  bundle-flipping bots. A wallet with no closed position yet has no hold time,
  and isn't judged on it.
- **Shown with each wallet:** its own profit and return, a copier's profit and
  return (over the coins worked out), coins and win rate, the profit factor
  (what its winning coins made over what its losing ones lost), its average
  hold, how many coins were marked, its best coin and that coin's share.
- **Badges:**
  - "Consistent": on the 7-, 30- and 90-day boards at once (the same order);
  - "One big win": one coin made over 50% of its profit.
- **Not yet caught,** and the rules say so: wallets a coin's creator funded
  (bundles), and wash trading between someone's own wallets. Both need a
  wallet's funding history, which the stream doesn't give.

Tests: `test/walletRankings.test.js` (the copier's prices, marked positions,
the hold rule, a rebuy while a copier settles, the hourly and daily sums, each
window's minimum, the badges, the sort, retention at 2 and 100 days).

## DEX pools (built 3 December 2026)

Boards for the busiest DEX pools on Base, BNB Chain and Solana, in US dollars (`src/services/dexRankings.js`; the top
card's "DEX pools: Base · BNB Chain · Solana"; `GET /v1/wallet-tracker/top?chain=dex_base|dex_bsc|dex_solana`). They
cover Clanker's coins and Virtuals' graduated coins on Base, which trade in Uniswap pools, and any other coin busy
enough.

**Where the trades come from.** GeckoTerminal's free API: a pool's latest 300 trades (within 24 hours), each with the
wallet that sent it, its side, amounts and dollar value. There are no RPC calls and no paid plan (the owner's choice:
"busiest pools", not a paid feed).

**Which pools.** Each hour, GeckoTerminal's top 60 pools by 24-hour dollar volume on each chain, keeping:

- a coin traded against a base asset (WETH, WBNB, SOL, USDC, USDT, VIRTUAL and the like), not a base asset itself
  (ETH, BNB, SOL, Bitcoin, stablecoins, staked ETH or SOL);
- at least $100,000 and 500 trades in 24 hours;
- an average trade under $25,000 (not a handful of giant trades);
- not PumpSwap (pump.fun's own board covers it).

**How often each is read.**

- Each pool is read often enough that about half of its 300 listed trades are new at each read, at most every 10
  minutes.
- A pool that would need reading more than once a minute is left out. Its trades are mostly bots, and they can't be
  read whole.
- Pools are added, the most volume first and a chain at a time, until the reads reach the admin setting
  `calls_per_minute` (6 by default). GeckoTerminal's free plan allows about 30 a minute, shared with the token page.
- There are at most `max_pools` pools a chain (12 by default).

**Missed trades.** When a read shows trades were missed (300 new, the oldest after the last one seen), the pool is
read more often, and the gap is counted in the health view.

**What's counted.**

- Each trade is a buy or sell of the pool's coin at its dollar value. The pool's fee is in the price.
- Trades go through the same ranker as pump.fun's, with the same rules, the copier, marks and badges, and positions
  from $20.
- Only trades from when RektBull started reading a pool count, so a restart never counts one twice.
- A pool that drops out of the busiest has its coin's open positions counted as sold at the last price.

**Running.**

- One worker reads: a Postgres advisory lock (727040), held while it leads.
- The worker's `dex_rankings` job runs every minute.
- On by default; the admin panel can switch it off or change the budget (`GET`/`PUT /v1/admin/dex-rankings`, the
  `dex_rankings` setting).
- Its health is listed with the streams.

**Not caught:** a wallet that buys in one pool and sells in another that isn't read. Its position is marked after 7
days at the last price.

Tests: `test/dexRankings.test.js` (the pool rules, the read budget, trades counted once, missed trades, a dropped
pool, a worker's turn end to end) and the DEX part of `test/browser/topWallets.js`.

## All venues (built 3 December 2026)

The top card's "All venues" (`GET /v1/wallet-tracker/top?chain=all&window=…`, `src/services/allVenues.js`) puts each
venue's board in one list of 50, in US dollars, by the wallet's own profit:

- pump.fun and four.meme at SOL's and BNB's price now;
- the busiest DEX pools on Base, BNB Chain and Solana, already in dollars;
- Polymarket's board (docs/POLYMARKET.md, "Top traders, ranked by RektBull") in pUSD, when Polymarket is on;
- GMX's board ("GMX traders", below), after GMX's fees, when GMX is on.

**How it ranks:**

- By own profit, because what a copier would have made is worked out only on the meme venues. It's shown where there
  is one.
- Who is on it is each venue's own rules.
- A wallet on two venues appears once for each.

**When a venue is missing:** a venue whose board can't be read, or whose coin has no price now, is left out, and the
card names it with why.

**Buttons:** Follow (meme venues) fills in the follow form. Look (Polymarket) opens the trader on the Predictions page's
copy card (`/predictions?copy=0x…`). Follow on GMX opens the GMX page's copy card with the trader filled in
(`/gmx?trader=0x…`).

**Base's launchpads aren't on it yet.**

- **Virtuals' curve:** BondingV5 emits no event for a trade, and its curve is quiet. Checked onchain on 3 December
  2026: 7 launches in 7 days, and the newest had no trade since. A board from it would stay empty.
- **Clanker's coins and Virtuals' graduated coins:** they trade in Uniswap pools (v4 with Clanker's hook, and v2), and
  are ranked with the busiest DEX pools (above) when they're busy enough.

Tests: `test/allVenues.test.js` and the All venues part of `test/browser/topWallets.js`.

## Top wallets on four.meme (BNB Chain, built 25 November 2026)

The same rules on four.meme's bonding curves, chosen by the owner on
25 November 2026 with a daily budget of its own (option A; the limits are in
[COST_LIMITS.md](COST_LIMITS.md)). The card on `/launches` switches between
Solana and BNB Chain; `GET /v1/wallet-tracker/top?chain=bsc`.

- **The source:** four.meme's TokenManager2
  (`0x5c952063c7fc8610ffdb798152d69f0b9550762b`), on the trade service's
  WebSocket stream for BNB Chain (`trade/memeStream.js`).
  - **Events:** `TokenPurchase` and `TokenSale` (`token, account, price,
    amount, cost, fee, offers, funds`) and `TokenCreate`, which names the
    coin's creator.
  - **Verified:** each signature was matched, hash for hash, against
    TokenManager2's own logs on BNB Chain on 25 November 2026.
  - **Fees:** in the same logs, `fee` was 1% of `cost`. A buyer pays
    `cost + fee`, and a seller gets `cost - fee`.
- **Only coins priced in BNB** (each coin's quote read once a day from
  four.meme's helper contract, `launchpads.identify`). Others, such as USD1
  coins, are left out, as Solana leaves out curves not priced in SOL.
- **A budget of its own:** `rankings_daily_budget`, 50,000 events a day (admin
  panel), counted apart from the order triggers' budget.
  - When measured, four.meme sent about 10,000 trades and creations a day.
  - At the budget, the filter is dropped until the next UTC day. The ranking
    is partial on such a day, and its rules say so.
  - BNB Chain is streamed for this even before the Meme Router is deployed.
  - 0 switches it off.
- **The same rules otherwise:**
  - profit from what was sold (and what's marked after 7 days);
  - the coin's creator left out;
  - a first buy under 0.01 BNB left out (about the 0.05 SOL Solana uses);
  - buys within 2 seconds of a coin's creation counted apart as snipes;
  - the same windows, minimums, copier's prices, marks and badges;
  - bots, snipers and too-fast wallets left out.
- **Kept:** in BNB, as gwei (nine decimals, like lamports), in the same
  `wallet_pnl_daily` and `wallet_pnl_hourly` tables with `chain = 'bsc'`. Positions are held in the
  trade service's memory, as Solana's are in the worker's.
- **Events in order:** the stream's events are handled one at a time, in the
  order the chain pushed them, so a coin's sale is never counted before its
  buy.
- **Not yet:**
  - Base (Virtuals' trade events come from a pair contract for each coin,
    with no published layout);
  - four.meme coins after they move to PancakeSwap.

  Both are listed in [COST_LIMITS.md](COST_LIMITS.md).

Test: `test/fourMemeRankings.test.js`, end to end with the order service off:
- the filter on the three verified topics;
- the creator's trade, a USD1 coin and a snipe all left out;
- five coins ranked at 2.375 BNB;
- the budget dropping the filter without touching the triggers' budget;
- the health note, and off at 0.

## Copying automatically (built 28 November 2026)

On a followed **Solana** wallet, "Copy automatically" buys each of its buys that passes RektBull's checks with the
user's copy budget, a budget in RektBull's order program whose limits the program enforces. It then sells by the
budget's exits, or when that wallet sells. The user places the budget on the Launches page's Graduation sniper card
("For: Copying wallets I follow"). The design, the checks and the worst case are in [SNIPER.md](SNIPER.md), "Copy buys".
It is off until the order program, with budgets, is audited and deployed.

On BNB Chain and Base (built 29 November 2026), "Copy automatically" works the same on a followed EVM wallet, with a
copy budget in RektBull's Meme Budgets contract (the Launches page's "BNB Chain and Base" card). Each buy the tracker
sees there is handed to the budget service (`memeBudgets.onFollowedBuy`), and each sale sells the copies
(`memeBudgets.copySellSignal`). See [SNIPER.md](SNIPER.md), "BNB Chain and Base". It is off until that contract is
audited and deployed.

On Solana's DEX pools and launchpads (built 3 December 2026): a followed wallet's buy on Raydium, Orca or Meteora (or
a LaunchLab or Meteora curve) is copied too, by reusing that wallet's own swap with the budget's accounts, and each
trade is checked and signed by RektBull's checks service. See [SNIPER.md](SNIPER.md), "Copy buys on any venue".

On Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (built 3 December 2026; Robinhood Chain 6 December): a
followed wallet's buy in an ordinary DEX pool
(Uniswap, SushiSwap, PancakeSwap, Camelot, Aerodrome) is copied with a copy budget in RektBull's DEX Budgets contract,
in the same pool where the contract has it. A copy is refused when it would pay more than the budget's limit over that
wallet's price. See [SNIPER.md](SNIPER.md), "Copy buys on any venue".

## GMX traders (built 7 December 2026)

RektBull's board of GMX v2 accounts on Arbitrum (`GET /v1/gmx/traders?window=24h|7d|30d|90d`, `src/gmx/rankings.js`),
on the GMX page and in All venues.

**Where the figures come from.** GMX's own indexer, the one GMX's leaderboard reads: each account's stats over the
window (`periodAccountStats`) and the positions open now, combined exactly as GMX's leaderboard combines them
(gmx-interface, `leaderboardSelectors.ts`, read 7 December 2026): realised profit, plus open positions' profit now less
their profit at the window's start, after GMX's fees, price impact and funding. The return is that over the most the
account had in at once. A losing position still open counts.

**Windows.** GMX's indexer counts from 00:00 UTC and allows under 90 days, so a window starts at 00:00 UTC yesterday,
7 or 30 days ago, or 89 days ago for 90 days, and includes today so far.

**Who is ranked.** A profit, at least $1,000 in at once, and at least 2, 5, 10 or 20 positions closed in the window;
the top 50 by profit. "Consistent": on the 7-, 30- and 90-day boards at once. What a copier would have made isn't
worked out. Read again every 15 minutes; a board that can't be read says so (nothing is estimated).

**Following and copying.** On the GMX page (docs/GMX.md, "Following traders"): alerts when a followed trader opens or
closes a position, read from GMX's contracts, and one-tap copies the user's own wallet sends. Never automatic (the
owner's rule for one-tap copies: one tap the user signs, never an automatic trade from an alert).

**Data.** Followed traders' opens and closes are public facts, stored without an account and deleted after 35 days
(`src/privacy/retention.js`); a follow is the user's own data (export and delete, `src/privacy/myData.js`).

Tests: `test/gmxCopy.test.js`, `test/browser/gmxCopy.js`.
