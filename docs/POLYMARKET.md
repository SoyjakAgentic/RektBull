# Prediction markets on Polymarket (/predictions)

Users browse Polymarket's markets and trade them from **their own Polymarket
wallet**. The user's wallet signs every order and every set-up step.

- **Orders** go from the user's browser straight to Polymarket's order book.
- **API credentials.** Polymarket's credentials are derived in the browser from
  a wallet signature and kept in that tab only (sessionStorage).
- **What the server does and doesn't do.** RektBull's server prepares orders
  and set-up for signing. It never signs, never holds funds or keys, and never
  sees the credentials or an order's signature.

Trading is off until `POLYMARKET_ENABLED` and a builder code are set. Browsing
works either way.

Sources: Polymarket's docs (docs.polymarket.com, read 16 and 17 November
2026):

| Topic | Doc pages |
| --- | --- |
| pUSD and contracts | concepts/pusd, resources/contracts |
| Wallets and authentication | trading/wallets-auth, getting-started/api |
| Orders | trading/place-orders, api-reference/trade/post-a-new-order and cancel-single-order |
| Builder fees | programs/builders/fees, api-reference/trade/get-builder-trades |
| Fees | trading/fees |
| Session keys | trading/session-keys |
| Geoblocking | api-reference/geoblock |
| Trades, positions, leaderboard (Data API v2; v1 retired 2 November 2026) | api-reference/data-api/overview, migrate/data-api-v1-to-v2, data-api.polymarket.com/v2/openapi.json (read 3 December 2026) |

## What a user does

1. **Sign in** with the wallet that owns the Polymarket wallet.
2. **Create the Polymarket wallet** (a Deposit Wallet). This is Polymarket's
   default smart wallet since 4 May 2026. It belongs to the user's key, and
   Polymarket's relayer pays its gas. RektBull asks the relayer with its own
   Builder API key; that is RektBull's secret, never a user's.
3. **Approve Polymarket's exchange.** There are eight trading approvals,
   pUSD and outcome shares, to Polymarket's exchange contracts. The page
   explains each one. They're trading approvals, not billing, and give
   RektBull nothing. The wallet signs one batch, and Polymarket's relayer
   sends it.
4. **Add money.** The user wraps their own Polygon USDC.e into pUSD (Polymarket's
   collateral), credited to their Polymarket wallet. That's two transactions
   from their own wallet: an approval of exactly the amount, then the wrap.
5. **Trade:**
   - Pick an outcome and an order type: market (fill what you can, or all or
     nothing) or limit.
   - RektBull prepares the order from the live book. It checks the tick size,
     the minimum order and how far a market order would move the price, and
     shows the fees.
   - The wallet signs the order (EIP-712, wrapped for the Deposit Wallet as
     ERC-7739).
   - The browser asks Polymarket's geoblock check first. It then sends the order
     to `clob.polymarket.com/order` with L2 headers: an HMAC of timestamp,
     method, path and body, made with the user's own API secret.
6. **Positions and PnL** are Polymarket's own figures, from its Data API.
   **Redeeming winnings** is one batch the wallet signs.

Legacy Proxy and Safe wallets can have orders prepared. Their set-up and
redemptions stay on polymarket.com, because Polymarket documents no way for
another app to send them.

## RektBull's fee

This is a Polymarket **builder fee**. RektBull's builder code
(`POLYMARKET_BUILDER_CODE`) is signed into every order.

- **When it's charged.** Polymarket charges the fee only when an order fills,
  and pays it daily to RektBull's builder profile. An order that doesn't fill,
  or is cancelled, costs nothing.
- **The rate.** It's set on the builder profile, not in the order: 0.1% by
  default, taker and maker (`POLYMARKET_BUILDER_TAKER_FEE_BPS`,
  `POLYMARKET_BUILDER_MAKER_FEE_BPS`). These settings must match the profile;
  they're what the page shows. Polymarket's caps are 1% taker and 0.5% maker.
- **On top of Polymarket's own fee.** It's added to Polymarket's taker fee on
  the markets that have one. Geopolitics markets are fee-free on Polymarket's
  side.
- **Records.** Fills carrying the builder code are listed publicly at
  `clob.polymarket.com/builder/trades?builder_code=…`. RektBull Points (and
  referral cash) for a fill go to an account only by what proves its own key
  is behind it: the hash of the order RektBull prepared (a TAKER fill of that
  order's wallet; automatic entries keep theirs), or a wallet derived from
  the account's key (the key itself, or its Deposit Wallet). A Proxy, Safe or
  older Deposit Wallet address an account only typed in is never enough.

### The AI builder code

The owner decided on 21 November 2026 that trades from the AI pay more than
trades users make themselves. Polymarket sets one rate per builder profile, so
this is a **second builder profile** with its own code
(`POLYMARKET_AI_BUILDER_CODE`, `src/polymarket/builders.js`):

- **Used on:** orders prepared from an approved AI proposal (they name it,
  `rule_id`), every automatic entry, and every automatic copy of a followed
  trader, buys and sales ("Copy trading" below). Never on orders users make
  themselves, one-tap copies included.
- **Its rates:** Polymarket's highest by default, **1%** of what fills when the
  order takes liquidity and **0.5%** when it rests in the book
  (`POLYMARKET_AI_BUILDER_TAKER_FEE_BPS`, `…_MAKER_FEE_BPS`; they must match
  that profile). An automatic entry always takes liquidity, so it pays 1%.
- **Charged by Polymarket on fills only**, like the main code, and rebated in
  RektBull Points the same way (`polymarket/fills.js` reads both codes' feeds).
- **A proposal's limit:** an order from a proposal can't pay more than the
  proposal's limit price; RektBull refuses to prepare it.
- **Unset:** the AI's orders carry the main code at its rates. This is the
  owner's choice for now (22 November 2026): one profile at 0.1% for every
  order, with the AI-credit fees on AI trades. One order carries one builder
  code, so the AI code, once set, replaces the 0.1% on AI trades; it doesn't
  add to it.
- **Before switching it on:** Polymarket's docs neither allow nor forbid two
  profiles for one app, and Polymarket can revoke a builder's fees at its
  discretion. Confirm with Polymarket's builder support first.

### Profit share on redemptions

Winnings redeemed through the page carry **10% of the profit**: the payout
minus what the shares cost, from Polymarket's Data API. It's a pUSD transfer
to `POLYMARKET_FEE_WALLET` in the same batch as the redemption, so it's paid
only if the redemption goes through. Nothing is taken on a loss. The rate is
the `polymarket_profit` price in the admin panel (at most 10%). Redeeming on
polymarket.com, or selling before the market resolves, skips it.

## Region blocks

Polymarket blocks, or allows only closing positions from, many countries
itself. These include the US, the UK, France, Germany, Italy, Poland,
Australia, Singapore and Taiwan (api-reference/geoblock), checked on the IP
that sends the order. Here that's the user's own browser. The page asks
Polymarket's geoblock check before it offers to send.

RektBull's region blocks for Polymarket **start with that same list**:
blocked and close-only alike, plus the places Polymarket's own site limits.
There are two lists, both starting with it, set in the admin panel
([ADMIN.md](ADMIN.md#region-blocks)): manual trading, and automatic entries.
Automatic entries are sent from RektBull's servers, so Polymarket never sees
where the user is: switching them on, and each entry, need both lists to
allow it.

- **What they stop:** buying, wallet set-up and approvals.
- **What they never stop:** selling, redeeming, withdrawing, or sending what
  was already prepared.

## Automatic trading (Session Keys)

The owner approved this on 21 November 2026, as a second exception next to
Hyperliquid (CLAUDE.md), with every limit disclosed before the user signs.
Code: `src/polymarket/auto.js`, routes `/v1/polymarket/auto`, the page's
"Automatic AI trading" card. It starts **off** twice over: `POLYMARKET_AUTO_ENABLED`
on the server, and "Place automated Polymarket entries" in the admin panel.

**The permission** (docs.polymarket.com/trading/session-keys):

- The user's own key signs one Deposit Wallet batch,
  `authorizeSessionSigner(RektBull's key, validUntil)`, sent through
  Polymarket's relayer (`POST /v1/session-signers/authorizations`, scope `CLOB`).
- **Duration:** Polymarket fixes the term at **180 days**; it can't be
  shorter. The key's `validUntil` is now + 4,315 hours (179 days and 19 hours), as in Polymarket's own example, so
  it ends a few hours before 180 days. RektBull stops at the user's own earlier date (1 to 179 days), and
  the user can end the key at any time.
- **What Polymarket enforces:** the key can place orders for the wallet; it
  can't withdraw. Revoking it (`revokeSessionSigner`, signed by the user's own
  key) cancels the orders it placed.
- **What Polymarket doesn't enforce:** per-order and 24-hour limits, the stop
  date and the markets. **RektBull's servers keep them, not onchain.** The page
  says so, and that the most a user can lose is what's in their Polymarket
  wallet.
- **RektBull's key:** `KMS_POLYMARKET_SESSION_KEY_VERSION` (Cloud KMS),
  public address `POLYMARKET_SESSION_ADDRESS`. It derives its own CLOB API
  credentials (L1 ClobAuth), held in memory only. No user key or user
  credential reaches the server. Polymarket has no test network, so a
  plaintext `DEV_POLYMARKET_SESSION_KEY` is taken only when `NODE_ENV=test`;
  any other server refuses it and sends nothing.

**What it places**, from the AI's researched forecasts (docs/AI_PROPOSALS.md), unless the user turned the AI's
entries off (`ai_entries`, set when turning it on and changed any time on the page; a user can use the key for
copying only). Copies are described under "Copy trading" below.

- **Who places them.** The worker researches a forecast and writes its plan on the forecast (`auto_plan`); the trade
  service, the only service that holds RektBull's key, places it on its next tick (`auto.placePending`), each plan
  once, and drops a plan over an hour old.
- **Only buys.** The AI's entries are never sold for the user; positions are held to resolution or sold by the user
  on the page.
- **When:** medium or high confidence, and the AI's probability beats the price
  by `auto_edge_pct` points (10 by default, stricter than proposals' 8).
- **How:** a fill-and-kill order at no worse than the forecast's price limit
  (the AI's probability minus the edge) and within 3% of the best ask. If the
  price has moved past the limit, nothing is sent.
- **Size:** the user's per-order limit, cut to what's left of their 24-hour
  limit (the AI's entries and copied buys together); never under `auto_min_order_usd` ($25). One entry per forecast
  per user.
- **Before each order:** the key is active, before the user's stop date and an
  hour inside Polymarket's term, the user has AI credits for the fee, the
  user's last-seen country isn't on Polymarket's region list, and neither the
  Predictions pause nor the automatic-trading emergency stop is on.
- **The 24-hour limit holds under concurrency.** The AI's entries and copied buys
  for one key check the limit and write the order under the same lock (advisory
  lock 727047), so two buys can't both pass it.
- **An answer that isn't final is "unknown".** Polymarket's `matched`, with what it paid and got (`makingAmount` and
  `takingAmount`), is final, and so is `unmatched` (kept, though Polymarket documents `live`, `matched` and
  `delayed` for a posted order, and answers a fill-and-kill with no match as an error). `delayed` (a market's matching
  delay), `live` and a `matched` that doesn't say what filled aren't. Only Polymarket's own refusal is taken as one:
  a 4xx answer, or one that says `success: false`. No answer at all after the order was sent isn't final, nor is a 5xx
  (a gateway's 502, 504 or 524 among them), an answer that can't be read, or one whose result couldn't be recorded.
  Such an order is
  `unknown` and counts at its full amount. A minute later the trade service reads
  it from Polymarket by its hash (GET `/data/order/{hash}`, signed with the key's
  own credentials): it becomes `filled` with what matched, or `unfilled`, or
  `failed` if Polymarket still has no record of it an hour on. Only a 404 (Polymarket's
  documented "order not found") means no record; an answer that can't be read, or a
  state it doesn't list as over, leaves the order `unknown` and counted. A
  buy's filled amount is counted at its limit price, never less than it paid. The automation
  fee isn't charged on an entry that filled after a delay.

**Region blocks.** These orders are sent from RektBull's servers, so
Polymarket's own IP check sees RektBull, not the user. RektBull therefore
checks the user's country (from `GEO_COUNTRY_HEADER` and
`GEO_SUBDIVISION_HEADER`) when they turn it on, records it each time they
open the page, and places nothing while that country is on the Polymarket list,
or unknown while the list is set. Stopping is never blocked.

**The fees**, both only when an entry fills:

- the **AI builder fee**, 1% of what fills, charged by Polymarket (above);
- the **automation fee**, `auto_fee_pct` (1%) of what fills, at least
  `auto_fee_min_usd` ($0.25), from Safety Pro AI credits (the 30-day
  allowance, then a top-up). No entry is placed without AI credits for it.

Nothing is charged for an order that doesn't fill. The profit share on
redemptions applies as usual.

**Turning it off** marks the key revoked at once, so RektBull places nothing
more, then gives the user the revocation to sign so Polymarket ends the key too.
The worker ends keys past their stop date every 15 minutes (`polymarket_auto`).

**To check on the first real trade:**

- The relayer accepts the authorization as documented (`validUntil` exactly
  now + 4,315 hours, per the docs' example).
- An order signed by RektBull's key with the Deposit Wallet as maker and signer,
  wrapped (ERC-7739) and in the session envelope, is accepted.
- `makingAmount` in the answer to a matched FAK buy is the pUSD paid (Polymarket's POST /order reference documents
  `makingAmount` and `takingAmount` as base-unit strings, which is how they're read: this is left only to see live).

**When the account's EVM wallet is unlinked** (`src/auth/walletChange.js`), the Session Key ends with it, since it
acts in that wallet's own account and the account's next wallet isn't that one. The page first says what ends and asks
(the answer names that wallet and that list; if either has changed by the time it arrives, the page asks again); then it
ends in the unlink's own transaction, as a revoke ends it (queued orders that weren't sent are cancelled, and so are
copied sales queued to try again, for good: below). Its follows
stop copying automatically (copying by hand, which the user's own wallet signs, carries on). Positions and orders already on the venue stay in that wallet's account there. To remove
RektBull's key on the venue as well, the user stops automatic trading on its page before unlinking. A Session Key being
recorded at that moment (`auto.start`) checks, in its own transaction and with the account row locked as the unlink
locks it, that the wallet is still linked, and records nothing if it isn't (409 `wallet_changed`); the Hyperliquid and
Aster grants check the same.

## Copy trading

The owner approved this on 3 December 2026, widening the Session Key exception (CLAUDE.md) to copy trading,
including sales to follow a trader's exits. Code: `src/polymarket/copy.js`, routes `/v1/polymarket/copy…`, the page's
"Copy traders" card. Following (and one-tap copies) starts **off** (`POLYMARKET_COPY_ENABLED`); automatic copies also
need automatic trading (above).

**Finding traders.** The card shows Polymarket's own leaderboard (GET `/v2/leaderboard`, day, week, month or all
time; the finite windows count the change in marked holdings net of deposits, all time counts realized profit
only) and any wallet's results on it, open positions and trades from the last 7 days. RektBull doesn't vet traders:
any wallet can be followed, and the page says past results don't predict future ones.

**Following.** A user follows up to 10 traders by their Polymarket wallet (or a polymarket.com/profile link with it).
Only what a trader does after the follow counts. Each follow has the user's settings: the amount of each copy (at
least $5), how many cents past the trader's price a copy may pay (0 to 20, 3 by default; for a sale, how far under),
the smallest trader buy worth copying ($20), how soon a market may close (24 hours), alerts, automatic copies, and
whether to follow sales.

**Reading.** The trade service reads each followed trader's trades (GET `/v2/trades?user=…&taker_only=false`, so a
trader's resting orders count too) every `POLYMARKET_COPY_POLL_MS` (15 seconds), at most
`POLYMARKET_COPY_MAX_LEADERS` (200) traders, from where it left off less two minutes (a trade Polymarket indexes late
is still caught). One transaction's fills in one outcome and side make one signal (`polymarket_copy_signals`, public
facts, deleted after 35 days). A failed read is never taken as anything. Polymarket's Data API sits behind a CDN that
keeps each URL's answer for 5 minutes (`cache-control: max-age=300`, seen 19 December 2026; a `Cache-Control: no-cache`
request header doesn't get past it), so every read of a trader's trades, and of their positions before a copied sale,
carries a query of its own (`_`) and always reaches Polymarket.

**The live feed** (`polymarket/copyStream.js`). Polymarket's exchange contracts log
`OrderFilled(bytes32 orderHash, address maker, address taker, uint8 side, uint256 tokenId, …)` for each order a trade
fills, with the order's owner (`maker`: the trader's Polymarket wallet, whether their order rested or crossed) indexed.
The trade service subscribes to those logs on Polygon over `POLYMARKET_COPY_STREAM_WS` (`eth_subscribe`, through
`providers/evmStream.js`), filtered to the exchanges RektBull's orders are signed for (`polymarket/contracts.js`) and
the followed traders' wallets, 100 to a filter: only their fills are pushed. A log from a block that's undone is
ignored. Measured on 19 December 2026: a fill's log arrived 0.1 to 0.7 seconds after its block, 0.4 to 0.8 seconds
before Polymarket's own real-time site feed showed the same trade.
- **Copied from the fill** (`copy.readNow`, `fromFills`). The log's data says what filled: the order's `side` (0 a buy:
  it gave `makerAmountFilled` pUSD for `takerAmountFilled` shares; 1 a sale: shares for pUSD; both 6 decimals) and
  the outcome's `tokenId`. Every order a match fills logs its own OrderFilled, its owner as `maker` (the taker's order
  too, with the exchange as its `taker`), so a trader's fills in one transaction, outcome and side, added up, are the
  trade the Data API records: on 20 December 2026, live fills on Polygon gave the same side, token, shares and price
  as the Data API for each trader checked, the fee logged apart (`fee`, not taken from the amounts). That trade is
  recorded at once with `via` = `fill` (deduplicated with the Data API's on the same key: transaction, outcome, side),
  its market named by its token through Gamma (`markets?clob_token_ids=`, cached an hour; only a market whose own
  token list holds it), and copied as any signal is. Not before the trader's first read (it sets where copying
  starts), and not a trade whose market Gamma can't name or whose log can't be read: the Data API's read records those.
  A fill's time is the block's when the node gives it in the log (`blockTimestamp`), else when the log arrived.
- **The Data API checks each fill.** The trader is then read from the Data API as before, a second after the fill and
  again each second until it shows every one of those transactions, for up to 20 seconds (the poll after that). When it
  shows a trade recorded from its fill, that's the fill's check: `confirmed_at` is set and the Data API's block time
  kept; a gap between the two (shares off by over 1%, or price by over half a cent) is logged, and a transaction the Data
  API shows as another outcome or side of a market its fills named is recorded but never copied a second time (logged
  too); another market traded in the same transaction is another trade, copied as usual. The copy has already
  been made from the fill: like every onchain copy, it trusts the provider's node to report the exchanges' logs as
  they are. A fill the Data API hasn't shown 10 minutes on is counted in the copy delays (`unconfirmed`) and named on
  the admin panel's Health tab, which says apart how many of them had copy orders sent (`unconfirmed_sent`: signed, its `signed_at`
  set just before it's posted, and so maybe sent, including one the service stopped before posting; one recorded and
  never signed, or whose signing failed, isn't counted, though its hash is kept before signing, to read it back): the
  first is about the trader's trade, the second about what was done for followers. A trade the Data API shows that no fill named is recorded with `via` = `stream`, and
  copied then. `POLYMARKET_COPY_FROM_FILLS` = `false` copies only what the Data API shows (the log just starts the
  read).
- **Why logs, not Polymarket's feed.** Polymarket's real-time feed (RTDS, `ws-live-data.polymarket.com`) also pushes
  every trade with the trader's wallet, free, but its trades topic isn't in Polymarket's documentation, and RTDS is
  being moved to PolyBolt, which carries only prices (its comments stream is retired with no replacement). The logs are
  the exchange's own record, and as fast.
- **The provider sees which wallets are followed** (as it does the Wallet Tracker's); Polymarket isn't told.
- **Spacing.** One read of a trader at a time (a lease on the trader's row, shared with the poll, `lib/readLease.js`; it
  lapses after 60 seconds if its holder stops, and keeps no database connection while the read runs), a burst of fills one
  read (300 ms after the first; each trade is copied once whatever reads it). A read whose lease lapsed while it ran (a
  paused process) and is now another read's writes nothing more (#206 review): each trade it records, each copy order it
  records before sending, and its read point are written only while the lease is still its own (`lease.fence`), and
  the lease is checked again, and renewed for its 60 seconds, just before each copy is signed, and the order is posted
  only if that check started under 45 seconds before (`lease.held`, by both the process's monotonic clock and the wall
  clock, which keeps counting while the machine is suspended), so with at least 15
  seconds of the lease left no other read can have taken the trader: it can't copy a trade after a later read has
  copied the trader's next one, even if it paused between signing and posting (a copy recorded but not sent is
  skipped, saying why). A trade it recorded but hadn't copied yet is
  never copied late: the copy is recorded as skipped, saying why (the next read doesn't take it as new), one trader at most every `POLYMARKET_COPY_STREAM_GAP_MS` unless the read copies from
  its fills, `POLYMARKET_COPY_STREAM_READS_PER_MINUTE` in all, four at once.
- **The backstop.** The poll stays: while the feed is live (connected, every filter subscribed, the node answering its
  checks every 4 minutes), a trader it has covered since their last read (from the pass that subscribed them, `lib/feedCoverage.js`) is read every `POLYMARKET_COPY_BACKSTOP_MS`
  (30 seconds) instead of every 15. Once it drops, goes quiet for 5½ minutes (it's opened again) or reaches
  `POLYMARKET_COPY_STREAM_DAILY_LOGS` in a UTC day (it closes until the next), every trader is read every 15 seconds
  until the feed has been live since their next read. The day's count is kept in the shared cache, and an instance that
  takes over the feed (a restart, or another instance) starts from it, read from the database itself, so the allowance isn't spent twice in a day, and a count that can't be
  read opens nothing until it is. The shared count is kept ahead of the logs (#206 review): a block of them (1% of the
  day's limit, at least 50) is added to it before they're counted, the next block once half is used, and with no block
  left (the count's writes failing) the feed closes until one is added. An instance that stops without saving (a crash)
  so leaves a count that already holds all it used, and at most a block more: however often the feed changes hands,
  the day's limit is never exceeded. One that gives up the feed cleanly sets the count back to what it used, on its
  lock's connection before the lock, once any count write still under way has finished (so a block written as it
  stops is given back too). The next day's first block is added too, as soon as the day's own is (from the
  start of each day, not left to its last minutes: a process held up across midnight finds the new day's block already
  counted; a block written as midnight passes is the new day's own, never kept as the next day's), and in the day's
  last minute the feed is open only once that block is (closed over midnight otherwise, by a timer of its own set for that
  minute, so a slow pass or a quiet minute never leaves it open; a process held up past midnight closes it when it runs
  again, unless the new day has a block, and a log counted with no block for it closes the feed and is saved to the
  shared count at once).
- One trade service instance streams (a Postgres advisory lock); its state is in the shared cache for the others and
  the admin panel's Health tab, which shows how long copies took over 7 days (`copy.delays()`: from the trade's block
  time to the signal, by how it was found, and to the automatic copy). With no follows, there's no connection.

**Alerts and one-tap copies.** Each signal goes to the user's alert channels (Telegram, email, push), linking to the
page. There, any signal from the last 24 hours can be copied with a tap: an order the user's own wallet signs and
the browser sends, like any other on the page (`POST /v1/polymarket/copy/signals/:id/order`), with the main builder
code. A buy is refused if it would pay more than the trader's price plus the user's limit; a sale (of shares the user
chooses) if it would sell for less than the trader's price minus it. A buy passes the region and pause checks; a sale
never waits.

**Automatic copies**, through the user's Session Key:

- **A buy** when the trader buys at least the user's minimum: fill-and-kill, the follow's amount cut to the key's
  per-order limit and what's left of its 24-hour limit (shared with the AI's entries), at least $5, at no more than
  the trader's price plus the user's limit. Not chased: if the book has moved past it, nothing is sent. Not in a
  market closing within the user's minimum hours.
- **Not in a thin market, unless the user opts in.** A copy is priced from the trader's own fill, so in a thin market
  a trader could rest orders far from fair value and trade with themselves to set it. A copy (buy or sale) is sent
  only where the best bid and ask are at most `POLYMARKET_COPY_MAX_SPREAD_CENTS` (5¢) apart and the market's liquidity
  is at least `POLYMARKET_COPY_MIN_LIQUIDITY_USD` ($5,000), and fills at most `POLYMARKET_COPY_MAX_SLIPPAGE_PCT` (5%)
  past the best price. Otherwise it's refused with the reason, and nothing is sent.
  **Thin books** are a market risk the user may opt into, per followed trader (`thin_books` on
  `polymarket_copy_follows`; `optIns()` in `src/polymarket/copy.js`): the page shows its risk notice (the trader can
  set the price their copiers pay, or get, in a thin book) and asks once more, and turning it on is refused without
  `accept_risks: true`. It waives only the spread and liquidity checks. Never waived: a book with no bid or no ask, the
  trader's price plus (or, on a sale, minus) the user's limit, the slippage cap, the stop date, and on a buy the
  per-order and 24-hour limits and the region (a sale, an exit, is never stopped by the region, as above). The choice is
  read again just before each copy, so turning it off holds for the next copy, and turning it on is accepted against
  the follow as it's saved.
- **Each trade is copied with the follow as it is then**: a pass that reads several of the trader's trades reads the
  follow again before each, so a stop or a change saved during the pass holds from the next trade. A save is written
  only over the settings it read (one it leaves out is kept as read): if another save changed the follow since, it's
  refused (`changed`) and nothing of it is written. The page also sends the follow as it showed it (`seen`), so a page
  older than another save is refused too, and can't put older settings back. Thin books are turned on only in a
  session the wallet that authorised the Session Key signed in to (`other_wallet` otherwise); turning them off is
  never refused. The choice is kept as that wallet's (`thin_books_by`), and the waiver holds only while the key
  copying trades with was authorised by that same wallet: after a key from another wallet, thin books must be turned
  on again with it. While they stay on, only that wallet can make the follow copy more (automatic turned on, a larger
  order or price limit, a shorter time left or a smaller trade from the trader, sales followed; `other_wallet`
  otherwise); copying less, and turning thin books off, are open to any wallet signed in to the account. A copied sale
  into a thin book whose thin-books choice can't be read sells nothing yet and says so (it's tried again, below).
- **The key is read again just before each copy is signed**: one stopped (or past its stop date) since the copy was
  planned signs nothing (`Not sent: the key isn't active`). If the key can't be read then, nothing is sent either (a stop
  may have just landed): a copied sale says so, and that it's tried again (below).
- **Each trade is copied with the follow as it is then**, read again per trade, so a stop or a change saved during a
  pass applies to the pass's next trade. If that read fails, the trade (already recorded, so no later pass reads it
  again) is handled with the follow as the pass read it: its alert is sent, and, for a follow that would have copied it,
  it's a failed copy on the page; a sale says nothing was sold yet and that it's tried again (below).
- **A copied sale that failed on a read is tried again** (`retrySales` in `src/polymarket/copy.js`): one that failed
  because the follow, the key, the user's positions or trades, or the thin-books choice couldn't be read, or whose hold
  couldn't be started or was lost, before anything was signed. So is one whose settings changed while it was priced, and
  one sized more than 5 seconds before it would go out (a sale the user made by hand meanwhile might not be counted):
  checked after its hold is taken and again after the hold's checks, before anything is signed, and it's sized again
  from a fresh read. Found that late once it's signed, it's never posted, and it isn't tried again (as for a hold lost
  then). It's tried again every 30 seconds, under the trader's lease like a read, with every check of a
  first try (copyOne), for as long as the trader's sale is recent enough to copy (`POLYMARKET_COPY_MAX_AGE_S`) and the
  trader hasn't traded that outcome since, by when the trades were made, not when RektBull found them: a later trade
  of theirs there is copied in its own order, never after a sale that came before it. A sale that can't be tried again
  for that reason doesn't take a place in the pass's batch of traders to try. The try takes over the same copy order, so a trade is still copied at most once. A try that
  fails on a read again is tried again; one with nothing left to sell, or a follow no longer active, stops the trying.
  So does a revoke: a try belongs to the automatic trading it was recorded under, so once the account's key was revoked
  after it (automatic trading stopped, or the wallet unlinked), it's never made, even under a key authorized since
  (#240 review). The page says so, and that the user can sell it themselves to get out now. Under each such sale the page shows
  whether another try is coming (about when, and the last moment one is made) or that there are no more tries, by the
  same rule the pass goes by (`retry` in the overview's copy orders): a try due only once the trader's sale is too old
  to copy is never made, so it isn't announced (#228 review).
- **A copied sale a stopped service left mid-send is tried again too** (#220 review): one still `sending` with no hash
  kept and nothing signed, more than one lease (`LEASE_S`, 60 seconds) after it was recorded, found by the pass while
  it holds the trader's lease. Its sender held that lease to record it, so that lease has lapsed, and a sender whose
  lease lapsed never posts (its next check of the lease fails, and the last one before posting refuses once most of a
  lease has passed since it was renewed). With no hash kept nothing was signed, so it was never sent: it's marked failed
  and tried again at once, within the same time and rules. One with its hash kept may have gone out, and is read back
  instead (`auto.reconcile`). Each try of a copy order has its own `attempt` (migration 105), set when it's recorded,
  when it's taken over, and again in the same write that marks a stopped one failed and due (#228 review); a sender
  writes its hash, its signing, its size and its result (a lost lease's `skipped` included) only on its own try, so a
  stopped sender that ever got going again, even before the try again starts, signs nothing (its hash isn't kept),
  changes nothing, and can't end the try again. `auto.reconcile`'s own sweep of rows left `sending` ten minutes on,
  which runs before the pass, does the same with a sale never signed: marked failed and due, its stopped try retired,
  so with a copy window longer than ten minutes it's still tried again while the trader's sale is recent. A read that
  stalled records a trade it didn't get to copy as skipped only if the trade has no copy order yet: one the recovery
  queued to try again stays due (#240 review).
- **Unknown outcomes** are handled as for the AI's entries (above): a `delayed` or lost answer counts in full until
  it's read back.
- **A sale** when the trader sells, if the user follows sales: only what copying bought for that trader in this
  Deposit Wallet (and still in the wallet), less what the user sold of that outcome by hand since. The wallet's history
  in the outcome is replayed in order from copying's first buy there (`claims` in `src/polymarket/copy.js`; a copied
  order at when it was signed, just before it was posted, since it can't be matched earlier): a copied
  buy adds to its follow's claim, a copied sale Polymarket answered as filled takes off it (and the wallet's sale it shows
  up as isn't the user's), and any other sale by the wallet is the user's, taken off the claims copying has at that
  moment, shared between the follows in proportion. So a hand sale counts once, against copying's shares first, and
  only against those copying held then; buying it again by hand never makes shares copying's to sell. A copied sale
  still unresolved counts as the user's, so it can only lower a claim. This runs whatever Polymarket's positions show
  (they can lag, or leave the outcome out). It's sold in the same share as the trader sold of their position (all of it when they sold out, or when
  what would be left is under the market's minimum order). What the trader has left is the lower of Polygon's own
  figure (`balanceOf` on the contract holding that market's shares, at the latest block) and the Data API's positions,
  which can lag a sale seen first in its fill; the Data API's alone when Polygon can't be read. Fill-and-kill at no less than the trader's price minus
  the user's limit. If the bids are lower, nothing is sold and the page says so. It never sells anything else the
  user holds, and the money stays in their Polymarket wallet. A sale whose outcome is still `unknown` counts as sold
  in full until it's read back (one left `sending` when the service stopped mid-send is read back too, ten minutes
  on: as never sent if it was never signed, and then tried again, above), so the next sale is never sized against shares it may already have sold. If a copied
  buy is still being read back when the trader sells (and copying holds nothing confirmed), nothing is sold and the
  page says so, for the user to sell by hand; the sale isn't tried again once the buy is read back.
- **Before each order:** the key is active, before the user's stop date and an hour inside Polymarket's term; for a
  buy, the region check (as for the AI's entries), no pause and no automatic-trading emergency stop (checked before
  it's priced and again under the key's hold, just before signing). A sale is never stopped by a pause, the emergency
  stop or the region: it only ever sells what copying bought, so stopping it would only keep the user in.
- **Not copied:** a trade read more than `POLYMARKET_COPY_MAX_AGE_S` (5 minutes) after it happened, or made before
  the follow. If the key has ended, the follow's automatic copies are turned off and the user is told.
- **The fee:** the AI builder code on every automatic copy, buys and sales (1% when it takes liquidity, which a
  fill-and-kill order always does), charged by Polymarket on fills only and rebated in Points like other fills. No
  AI credits. One-tap copies carry the main code (0.1%).
- **Records:** `polymarket_copy_orders`, each with its reason when nothing was sent. The order's hash is kept before
  it's sent, so its fills are matched to the account (`polymarket/fills.js`).

**What Polymarket enforces, and what RektBull does:** Polymarket enforces only that the key can trade and never
withdraw. Which trades are copied, the limits, the stop date and the region are RektBull's trade service's rules,
not onchain, and the page says so; the most a user can lose is what's in their Polymarket wallet.

**Stopping** a follow is never blocked; what copying bought stays in the wallet. Each order the Session Key signs
(a copy, or one of the AI's entries) reads the key, and a copy reads its follow too, just before it's signed. Both
rows are held (`FOR SHARE`, `withKeyHeld` in `src/polymarket/auto.js`) until Polymarket answers. A stop, a follow
stopped or a wallet change that lands meanwhile waits for that one order (its signing and Polymarket's post, which times
out at 15 seconds; the key's API credentials are loaded before anything is held), and nothing is signed after it. The
hold's connection is checked before the order's hash is kept, again once it's kept (just before signing) and just
before it's posted: lost, its rows are no longer held (a stop may have gone through), so nothing is signed or sent after.
Each check waits at most 2 seconds for an answer (no answer counts as lost), and the database itself ends a hold left
idle for 90 seconds, so a connection that died unseen can't keep a stop waiting. A copy's read lease is checked last,
after that check, just before the post. A copy is sent only with the settings it was priced by: a change saved meanwhile
(a smaller order, a tighter price limit, sales no longer followed) refuses it; a sale is refused only for the settings
a sale uses (copying on, sales followed, the price limit, thin books), not a buy's amount or market filters, and a sale
refused so is tried again with the settings as they are then (below). The admin panel's
`predictions_copy` switch pauses new follows and automatic copies of buys, never sales or stopping.

## Up or Down

Polymarket's short crypto markets ask whether a coin ends a window at or above where it began. The Predictions page has
a card for them (`public/predictions-updown.js`, `src/polymarket/updown.js`, `GET /v1/polymarket/updown?coin=&interval=`):

- **Coins and windows:** Bitcoin, Ethereum, Solana, XRP, Dogecoin, BNB and HYPE; 5 minutes, 15 minutes, 1 hour, 4 hours
  and 1 day. Polymarket opens one market per coin and window, back to back. The card shows the open window and the next
  one, with a countdown.
- **Found by slug:** Polymarket names each window's event `{coin}-updown-{5m|15m|1h|4h|1d}-{start in unix seconds}`.
  5-minute, 15-minute and hourly windows start on the clock (UTC). 4-hour windows start at midnight, 4, 8, 12, 16 and 20
  o'clock New York time; daily ones at noon New York time. For those two the reader also tries an hour either side, for
  the days the clocks change. (Read live from Gamma on 22 December 2026; Gamma's `end_date_min` filter was failing that
  day, and without it a series lists old windows, so the reader asks by slug.)
- **How a window resolves:** "Up" if Chainlink's 60-second average price (TWAP) of the coin at the end is at least the
  one at the start, otherwise "Down". Polymarket's own rules text and resolution source (a Chainlink data stream) are
  shown with each window, and they decide.
- **Prices** are the live order book's best bid and ask for Up and for Down (2-second cache); the next window shows
  Gamma's last prices. The card reads again every 5 seconds while it's on screen, and not for a minute after the API's
  per-visitor limit (`API_RATE_LIMIT_PER_MINUTE`, 120 by default and at least 60, shared with the rest of the page)
  refused a read. Sales, cancels, stops and result reports count in a per-visitor bucket of their own, so the card's
  reads never use up what they need, and a provider's daily limit keeps room for them (docs/FREE_TIER.md, "Room for
  exits"). A read or a prepared order for a coin or interval no longer chosen is dropped, and nothing can be bet
  until the chosen one's own read arrives (#217 review).
- **Coinbase, for reference only:** the coin's price on Coinbase Exchange now, and the open of Coinbase's 1-minute
  candle when the window began, each named. The card says that Chainlink's average decides, and it can differ from
  Coinbase's, so a window can be decided the other way from what Coinbase shows. Gamma gives no "price to beat".
- **Fees:** these markets carry Polymarket's own taker fee, `shares × rate × price × (1 − price)` from the market's
  `feeSchedule` (5% for Bitcoin's 5- and 15-minute windows and 1% for the rest, on 22 December 2026; read from each
  market, never assumed). The card shows it as a share of what's paid at today's price, with RektBull's main builder
  fee on top. Makers pay no Polymarket fee.
- **A bet** is an ordinary market order (fill what can fill, cancel the rest; `FAK`) for Up or Down: prepared by
  `desk.prepare` for the user's own Polymarket wallet, with the main builder code and the usual price-impact check,
  signed by their wallet and sent from their browser, like any order on the page. The same region blocks and
  Predictions pause apply. RektBull never picks Up or Down, and the card says a losing share pays nothing. After
  sending, the card keeps Polymarket's answer: a position shows only for what filled.
- **Sending, on every order the page sends** (the order form, an Up or Down bet, a one-tap copy; `sendOrder` in
  `public/predictions.js`): a prepared order is sent at most once. It's cleared as it's sent, so a send that fails
  after Polymarket may have it (the connection drops, say) needs a new preparation, never a second click. Polymarket's
  answer is shown first, then reported to RektBull (`POST /v1/polymarket/orders/:id/result`, safe to repeat: an order
  already recorded is returned as recorded), tried three times; a fill whose report never gets through is still shown
  as a fill, with a note that RektBull couldn't record it yet, never as an error. Each message names its order, and an
  order's progress ("Sending to Polymarket…") stops showing once the user prepares another or opens another market;
  its result always shows, named (#217 review).

## Top traders, ranked by RektBull

Part of the wallet rankings plan (the owner's messages of 3 December 2026). Code: `src/polymarket/rankings.js`, GET
`/v1/polymarket/rankings?window=24h|7d|30d|90d` (public; an unknown window gets a 400), the "Top traders, ranked by
RektBull" table in the copy card. It sits above Polymarket's own leaderboard, which ranks by marked holdings and so
counts what's still open at today's price.

**Who is read.** The worker's `polymarket_rankings` job (every 30 minutes; a refresh every 6 hours, one worker at a
time, only with `POLYMARKET_ENABLED`) takes the top 100 traders by profit on each of Polymarket's four boards (a day, a
week, a month, all time) and every trader followed on RektBull, at most 400. For each it reads `/v2/positions` twice:
CLOSED from 90 days ago and OPEN (which includes markets resolved but not yet redeemed), up to 4 pages of 500 each.
Only the wallet asked for is counted. A trader whose positions can't be read is left out of that refresh, and the
board says how many were.

**The rules** (`score()`, shown on the page):

- A market counts in a window when the trader sold out of it in the window (Polymarket's `realized_pnl`), or it
  resolved in the window while they held it (its `total_pnl`, at the end of its end date, no later than now).
- A losing position still held in an unresolved market counts its loss (`unrealized_pnl`) in every window; a winning
  one counts only once sold or resolved. Holding losers doesn't hide them.
- Ranked: a profit, and at least 3 markets in 24 hours, 5 in 7 days, 10 in 30 days, 20 in 90 days. Top 50 by profit.
- Left out:
  - over half the markets entered at 95¢ or more (farming near-certain outcomes);
  - both outcomes held in over 30% of markets (market making).
- Shown: profit and return, markets, win rate, profit factor (or "no losses"), the losses still held, the best market
  and its share of the profit.
- Badges: "Consistent" (on the 7-, 30- and 90-day boards at once) and "One big win" (one market made over half the
  profit).
- Not counted: combo positions. Not worked out: what a copier would have made, since RektBull doesn't follow every
  trader's fills as they happen. The page says so.

**What's kept.** `polymarket_rank_runs` and `polymarket_rank_rows` (migration `071_polymarket_rankings.sql`): only the
latest refresh. Public facts about public traders, not about RektBull's users.

## What to check on the first real trade

- **`POLY_ADDRESS` on L2 requests is the owner's own address.** The docs'
  examples imply this; they don't state it for Deposit Wallets.
- **`owner` in the order body is the API key.** The docs' examples show this.

## Settings

| Setting | |
| --- | --- |
| `POLYMARKET_ENABLED` | Trading on `/predictions` |
| `POLYMARKET_BUILDER_CODE` | RektBull's public builder code (bytes32), from polymarket.com > Settings > Builders |
| `POLYMARKET_BUILDER_TAKER_FEE_BPS`, `POLYMARKET_BUILDER_MAKER_FEE_BPS` | The profile's rates, shown to users (10 = 0.1%, the owner's choice on 22 November 2026) |
| `POLYMARKET_FEE_WALLET` | Public address for the profit share on redemptions (unset: none) |
| `POLYMARKET_BUILDER_API_KEY`, `…_SECRET`, `…_PASSPHRASE` | RektBull's Builder API key for the relayer (Secret Manager) |
| `POLYMARKET_AI_BUILDER_CODE`, `POLYMARKET_AI_BUILDER_TAKER_FEE_BPS`, `…_MAKER_FEE_BPS` | The AI builder profile's code and rates (100 and 50 by default), for orders from the AI |
| `POLYMARKET_AUTO_ENABLED` | Automatic trading through Session Keys (also switched on in the admin panel) |
| `POLYMARKET_SESSION_ADDRESS`, `KMS_POLYMARKET_SESSION_KEY_VERSION` | RektBull's Session Key: its public address, and its KMS key (trade service only) |
| `POLYMARKET_COPY_ENABLED` | Following traders, their alerts and one-tap copies; automatic copies also need automatic trading |
| `POLYMARKET_COPY_POLL_MS`, `POLYMARKET_COPY_MAX_LEADERS`, `POLYMARKET_COPY_MAX_AGE_S` | How often each trader is read (15,000), how many at most (200), and how late a trade may be read and still be copied automatically (300 seconds) |
| `POLYMARKET_COPY_STREAM_WS` | The live feed: the provider's wss:// URL for Polygon (Chainstack's; its key is in it, so it goes in the environment's secret settings). Unset: no feed, each trader read every 15 seconds |
| `POLYMARKET_COPY_STREAM`, `POLYMARKET_COPY_STREAM_DAILY_LOGS` | `false` switches the feed off with the URL set; pushed logs a UTC day before it closes until the next (100,000) |
| `POLYMARKET_COPY_BACKSTOP_MS`, `POLYMARKET_COPY_STREAM_READS_PER_MINUTE`, `POLYMARKET_COPY_STREAM_GAP_MS` | While the feed is live, how often each trader is still read (30,000); the feed's reads a minute in all (120); and how often it reads one trader at most (2,000) |
| `POLYMARKET_COPY_MAX_SPREAD_CENTS`, `POLYMARKET_COPY_MIN_LIQUIDITY_USD`, `POLYMARKET_COPY_MAX_SLIPPAGE_PCT` | Automatic copies only where the best bid and ask are at most this far apart (5¢) and the market has at least this liquidity ($5,000), filling at most this far past the best price (5%) |

## Tests

- `test/polymarketRankings.test.js`: the windows (sold, resolved while held, losers held, winners held), each rule that
  leaves a trader out, the badges, and a refresh end to end (Polymarket's boards and followed traders read, one that
  can't be read left out, the boards replaced, the route).
- `test/polymarketCopy.test.js`: following, reading a trader's trades into signals, one-tap copies with their
  price bounds, automatic copies (buys within the limits and the price limit, sales of only what copying bought, in
  proportion), the fee code, and the AI's entries planned by the worker and placed by the trade service; a thin book
  or wide spread refused; a `delayed` answer counted in full, read back by its hash, or failed when never placed.
- `test/polymarketAuto.test.js`: the disclosures, turning it on and off, the AI's entries within the limits, the fee
  on fills only, region blocks, stopping; a `delayed` or lost answer counted in full and reconciled; the Predictions
  pause; and the plaintext key refused outside the tests.
- `test/polymarketUpdown.test.js`: Up or Down windows' start times (on the clock, New York's 4-hour and noon windows,
  winter and summer), the open and next window read by slug with their books, Coinbase's reference prices, and what's
  said when a window, a book or Coinbase can't be read.
- `test/polymarket.test.js`: market data, order building and signing against
  Polymarket's documented formats, wallet set-up and orders end to end, and
  region blocks.
- `test/browser/polymarketRanks.js`: the top traders table in Chromium (both badges, the windows, Look, phone width).
- `test/browser/predictions.js`: the page in Chromium. It covers credentials
  from a ClobAuth signature, an order signed by the wallet and sent from the
  browser with correct L2 headers, and checks the server never stored the
  credentials. Up or Down: the open window with its fee and Coinbase's reference prices, and a bet on Up signed by the
  wallet with the main builder code, sent once even when its answer can't be recorded.
