# GMX perps (Arbitrum)

The GMX page (`/gmx`) shows GMX v2's perpetual markets on Arbitrum and lets a user trade them **from their own
wallet**. There is no account to deposit into and no key to approve: RektBull prepares each order, the user's wallet
sends it to GMX's own contracts, and GMX pays everything back to that wallet. RektBull earns through **GMX's UI fee**,
which GMX takes only when an order executes.

Manual trading only: the user decides every order. Automatic and copy trading on GMX would need the owner's exception
to the session-key rule (CLAUDE.md) and aren't built.

Sources, read 6 December 2026: GMX's interface (github.com/gmx-io/gmx-interface: `sdk/src/configs/contracts.ts` at commit
8970c002, `sdk/src/configs/oracleKeeper.ts`, and the Terms of Use in `landing/src/pages/TermsAndConditions`) and GMX's
contracts (github.com/gmx-io/gmx-synthetics, branch `2026-10-23-deployments`, commit 5891b295: `ExchangeRouter`,
`OrderUtils`, `GasUtils`, `FeeUtils`, `DecreasePositionUtils`, `Keys`).

## The contracts (`src/gmx/constants.js`)

| | Address |
|---|---|
| ExchangeRouter (orders are sent here) | `0x6776c2b52179BC737193DE3bc75262681006AA27` |
| Router (the USDC approval is for this) | `0x7452c558d45f8afC8c83dAe62C3f8A5BE19c71f6` |
| OrderVault | `0x31eF83a530Fde1B38EE9A18093A333D8Bbbc40D5` |
| DataStore | `0xFD70de6b91282D8017aA4E741e9Ae325CAb992d8` |
| Reader | `0xAda708aFf0f1D784D28cd8Ff4d6D977fF9599e5D` |
| RoleStore | `0x3c3d99FD298f679DBC2CEcd132b4eC4d0F5e6e72` |
| USDC (native, the collateral) | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` |

Checked onchain on 6 December 2026: the ExchangeRouter holds `CONTROLLER` and `ROUTER_PLUGIN` in GMX's RoleStore, and
its `router()` and `dataStore()` are the Router and DataStore above. **The addresses in gmx-synthetics' `main` branch
are older routers that no longer hold those roles**: GMX moves to new routers from time to time. Before going live, and
whenever GMX announces an upgrade, check the ExchangeRouter still holds both roles (`getRoleMembers` on the RoleStore)
and update `constants.js` if not; an order sent to a router that lost its roles reverts, and nothing is lost but gas.

## How it works

1. **Markets** come from GMX's API (`arbitrum-api.gmxinfra.io`, then GMX's two fallback hosts): every listed market
   whose short token is native USDC, with GMX's oracle price, open interest and the room left to open, long and short
   (`src/gmx/markets.js`). Funding and borrowing rates aren't shown here (the page links to GMX for them).
2. **An open** (`POST /v1/gmx/orders`, `action: "open"`) is one `ExchangeRouter.multicall` the wallet sends:
   `sendWnt` (the execution fee, in ETH, to GMX's OrderVault), `sendTokens` (the USDC collateral to the OrderVault), and
   `createOrder` (a `MarketIncrease`); with a take-profit (`LimitDecrease`) or stop-loss (`StopLossDecrease`), another
   `sendWnt` and `createOrder` for each, set to cancel when the position closes (`autoCancel`). Before it, when the
   wallet's USDC allowance for GMX's Router is short, **one approval for exactly that order's USDC** (never unlimited).
3. **A close** (all, or a part: the same part of the collateral comes back), a **take-profit or stop-loss** on an open
   position, and a **cancel** (`ExchangeRouter.cancelOrder`, which GMX lets only the order's own account call).
4. GMX's keepers execute each order at GMX's oracle price within seconds, or cancel it if the price is past its
   acceptable price, sending the collateral back.
5. **The account** (`GET /v1/gmx/account`): positions and open orders through GMX's Reader (`getAccountPositions`,
   `getAccountOrders`), and the wallet's USDC, ETH and USDC allowance. Profit or loss is at GMX's price now, before
   GMX's fees, borrowing and funding; GMX's own page shows the liquidation price.

## What every order carries (`src/gmx/orders.js`)

- **It pays only the user**: `receiver` and `cancellationReceiver` are the wallet itself; no callback contract, no
  swap path, empty `dataList`. Profit is swapped into USDC (`SwapPnlTokenToCollateralToken`; GMX keeps the profit token
  if that swap fails, it doesn't revert).
- **RektBull's referral code** only for a trader with none of their own, and only while GMX records it as RektBull's
  (below); otherwise none.
- **RektBull's UI fee receiver** (`GMX_UI_FEE_RECEIVER`), below.
- **An execution fee** from GMX's own formula (`GasUtils.adjustGasLimitForEstimate`) with GMX's settings read from its
  DataStore when the order is prepared: `ESTIMATED_GAS_FEE_BASE_AMOUNT_V2_1` + `ESTIMATED_GAS_FEE_PER_ORACLE_PRICE` × 3 +
  the order's gas limit (`INCREASE_ORDER_GAS_LIMIT`, or `DECREASE_ORDER_GAS_LIMIT` + one `SINGLE_SWAP_GAS_LIMIT`) ×
  `ESTIMATED_GAS_FEE_MULTIPLIER_FACTOR`, times Arbitrum's gas price now, **doubled** so a rise in gas price before the
  wallet sends doesn't make GMX refuse it. GMX refunds what the keeper doesn't use to the wallet.
- **An acceptable price**: GMX's max price plus the slippage for what buys (opening a long, closing a short), its min
  price less the slippage for what sells; for a take-profit or stop-loss, its trigger price less (or plus) the slippage.
  Slippage is 0.5% unless the user picks another, at most 3%.

RektBull refuses to prepare an open with leverage above 90% of GMX's own limit for the market (1 /
`MIN_COLLATERAL_FACTOR`) or `GMX_MAX_LEVERAGE` (50×), with collateral under twice GMX's `MIN_COLLATERAL_USD` (GMX checks
both after its fees come out of the collateral, so an order right at either would be cancelled and the user would pay
the keeper for nothing), below `MIN_POSITION_SIZE_USD`, larger than GMX's room
to open on that side, without the USDC or the ETH for the execution fee, on a GMX price more than five minutes old, or
with a take-profit or stop-loss on the wrong side of the price. GMX's limit can also tighten with open interest; an
order over it is cancelled by GMX and the collateral comes back.

## RektBull's fee: GMX's UI fee

GMX lets an interface name a **UI fee receiver** in each order. The receiver sets its own rate onchain
(`ExchangeRouter.setUiFeeFactor`, sent from the receiver's address), capped by GMX at `MAX_UI_FEE_FACTOR` (0.1%, read
live). GMX fixes the receiver's rate into the order **when it's created** and takes the fee from the order's size when
it **executes**; a cancelled order pays nothing. The receiver claims what's built up with `ExchangeRouter.claimUiFees`.

- The rate is meant to be **0.025%** (`GMX_UI_FEE_TENTHS_BPS=25`), the same as Hyperliquid's and Aster's manual fee, and
  in line with what trading terminals charge on Hyperliquid (Axiom 0.024%, measured by WatchCrypto from Hyperliquid's
  fills, 23 to 29 November 2026).
- Before preparing any order, the server reads the receiver's rate from GMX's DataStore (`UI_FEE_FACTOR` for the
  receiver, capped at `MAX_UI_FEE_FACTOR`, as GMX caps it) and **prepares nothing while it's above
  `GMX_UI_FEE_TENTHS_BPS`**, so a rate set too high onchain can't reach a user.
- It isn't a token approval and nothing recurring: the only approval is the order's own USDC, to GMX's Router, for
  trading. Each order states the rate it carries.
- Points and referral credit on GMX fees aren't counted yet (the fees build up in GMX and are claimed in bulk).

## GMX's referral program: RektBull's code

GMX gives part of its **own** position fee back on every trade made under a referral code: some of it to the trader as
a discount, the rest to the code's owner. The split is GMX's tier for the owner, set by GMX, read live from GMX's
`ReferralStorage` (`0xe6fab3F0c7199b0d34d7FbE83394fc0e0D06e99d`, the OrderHandler's `referralStorage()`). On
6 December 2026 a new code's tier (GMX's "Tier 1") gives back 10% of GMX's fee, half each: **5% off GMX's fee for the
trader, 5% of it to RektBull**. GMX's higher tiers (by its own review) give 10% off and 10% or 15% to the owner. GMX
pays it from its own fee: it costs the trader nothing, and lowers what they pay GMX. GMX says an owner's share from any
one trader on Arbitrum stops after 12 months or $20,000, whichever is first; the trader's discount doesn't.

- Orders carry `GMX_REFERRAL_CODE` **only when the trader's wallet has no code of its own**. GMX itself never replaces
  a trader's code from an order (`ReferralUtils.setTraderReferralCode` returns when they have one), and RektBull sends
  none then. The first order that carries it sets it on the trader's account at GMX; the trader can change it on GMX at
  any time.
- **Only while GMX records the code as `GMX_REFERRAL_OWNER`'s** (`codeOwners`, read before each order, cached ten
  minutes). An unregistered code, or one registered by someone else, is never sent: a trader must never be given a code
  whose rewards go elsewhere, or a dead one.
- The order's summary and the page say which: RektBull's code with its discount, or the trader's own code kept.
- The owner claims what's built up with `ExchangeRouter.claimAffiliateRewards`, from the owner's address. Points and
  referral credit on it aren't counted yet.

## Region blocks and the switch

The venue `gmx` (`src/compliance/regions.js`) defaults to GMX's own terms (gmx.io/terms-and-conditions, §1.1.4 to
1.1.6): places under US, UK or EU embargo or comprehensive sanctions, read as the OFAC list (Cuba, Iran, North Korea,
Syria, Crimea, Donetsk, Luhansk) plus Russia and Belarus. GMX's terms don't name the places, so the owner may widen the
list in the admin panel. The admin panel's Services tab has **GMX perps (Arbitrum)**. Either stops preparing opens
(with any take-profit or stop-loss sent with them); closing, take-profits and stop-losses on open positions,
cancelling and reading never stop.

## Setting it up

1. **The receiver.** Pick RektBull's UI fee receiver: a Ledger account is fine (it only sets its rate and claims).
   From it, on Arbitrum, call `ExchangeRouter.setUiFeeFactor(250000000000000000000000000)` (2.5e26 = 0.025%). Set
   `GMX_UI_FEE_RECEIVER` to its address and, if not 0.025%, `GMX_UI_FEE_TENTHS_BPS`.
2. Set `GMX_ENABLED=true`.
3. **The referral code (optional).** From an address the owner controls (a Ledger account is fine), on Arbitrum, call
   `registerCode` on GMX's ReferralStorage with the code as `bytes32` (`ethers.encodeBytes32String('rektbull')`; GMX
   allows letters, digits and `_`, at most 20). Check `codeOwners` returns that address, then set `GMX_REFERRAL_CODE` and
   `GMX_REFERRAL_OWNER`. Codes are first come, first served: `rektbull` was unregistered on 6 December 2026.
4. **Test it live with a small position** before telling anyone: open $10 at 2× with a stop-loss, check the order
   shows RektBull's receiver and rate on GMX (and, from a wallet with no code, RektBull's referral code), close it, and
   later claim the fees with `claimUiFees` and the referral share with `claimAffiliateRewards`.

## Checked live

On 6 December 2026 the code here built an open (5× long on ETH, 20 USDC, with a take-profit and a stop-loss) for a
stand-in wallet, and `eth_call` ran that exact multicall against GMX's live contracts on Arbitrum, with the wallet's
USDC and allowance given by state overrides, at twice the gas price the fee was worked out at: GMX created all three
orders. `node scripts/gmx-simulate.js [receiver]` repeats that check (it needs the network, so it isn't part of
`npm test`; run it before going live and after GMX announces an upgrade). The unit tests (`test/gmx.test.js`) and the
browser test (`test/browser/gmxPage.js`) check the same orders against stand-ins.

## Following traders (`src/gmx/rankings.js`, `src/gmx/copy.js`, built 7 December 2026)

The page's "Top GMX traders" card is RektBull's board of GMX accounts (docs/WALLET_TRACKER.md, "GMX traders"), and
"Traders you follow" follows any of them, or any address:

- **Reading.** The worker reads each followed trader's positions from GMX's Reader, 25 traders to one Multicall3 call
  with Arbitrum's block number (ArbSys): the moment GMX logs one of their positions changing (the live feed, below), and
  every `GMX_COPY_POLL_MS` (15 s), or every `GMX_COPY_BACKSTOP_MS` (60 s) once the feed has covered them since their
  last read (each trader from the pass that subscribed them, `lib/feedCoverage.js`). Only a read at the log's block or
  later counts as a check: one that never reached it doesn't put the backstop off. A position (market,
  collateral, side) that wasn't there at the last read is an open; one that's gone is a close. The first read is the
  starting point; adds, partial closes, and a close and reopen between two reads aren't signals. **A read that fails is
  never taken as a close**: the trader is left unread. **A read from an older block than the last is never compared**
  (two reads can reach nodes a block apart): it would show a closed position as an open, or the reverse.
- **The live feed** (`src/gmx/copyStream.js`, built 20 December 2026). GMX's EventEmitter
  (`0xc8ee91a54287db53897056e12d9819156d3822fb`, whose `roleStore()` is GMX's RoleStore) logs every position change as
  an `EventLog1` whose topics are the event's name (`PositionIncrease`, `PositionDecrease`) and the trader's account.
  Over `RPC_WS_ARBITRUM` (the provider's `wss://` URL, a secret; the Wallet Tracker's Arbitrum URL), the worker
  subscribes to those two events for the followed accounts only, 100 to a filter. A log only starts a read, at the
  log's block or later (read again every 0.4 s for up to 8 s while the node is behind; then the poll reads it): what's
  alerted is what GMX's Reader holds, never anything from the log, so a log can't make up a trade. Opens are alerted
  a few seconds after GMX executes them, instead of 0 to 15 seconds (plus up to 5 for the worker's pass): on a free
  public Arbitrum node (20 December 2026) logs arrived 3 to 5 seconds after their block's time and a read took 0.1 to
  0.35 s; the provider's node should be quicker, and the Health tab measures it. Reads are batched (traders due within
  0.3 s are one read), one at a time, at most `GMX_COPY_STREAM_READS_PER_MINUTE` (120); past
  `GMX_COPY_STREAM_DAILY_LOGS` pushed logs in a UTC day (50,000; each is a billed request) it closes until the next.
  The day's count is kept in the shared cache, and an instance that takes over the feed (a restart, or another
  instance) starts from it, read from the database itself, so the allowance isn't spent twice in a day, and a count that can't be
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
  Live means connected, every filter subscribed and the connection answering; off with `GMX_COPY_STREAM=false` or no
  URL. The Health tab shows its state (as the service that streams published it, so the web service needs no feed URL of
  its own) and, over 7 days, how soon the followed traders' opens were seen (median and 90th
  percentile, by feed and by poll; GMX times an open in whole seconds). Order events (`OrderCreated`, before GMX's keeper
  runs the order) aren't followed: an order can still be cancelled or fail, and its trader is in another topic.
- **Alerts.** Each open or close goes to the follower's alert channels (`gmx_copy`), linking to it on the page. An open
  from before the user followed isn't sent, listed as copyable or copied. A change read while GMX's markets can't be
  read isn't recorded (it would look like an untraded market): it's recorded on the next read. A signal recorded but not yet alerted (the worker stopped between the two)
  is alerted on the next read, for an hour; each alert is sent once.
- **One-tap copies** (`POST /v1/gmx/copy/signals/:id/order`). The same orders as the page's own (above): they pay only
  the user's wallet, ask an approval of exactly their USDC to GMX's Router, and carry the same UI fee (0.025%); the
  user's wallet sends them. Before a copied open is prepared, the trader's positions are read again from GMX's Reader:
  it's the same market and side, with the follow's collateral, at the trader's leverage now (their size over their
  collateral at GMX's prices; refused when that can't be worked out, never taken as the cap) up to the follow's cap
  (and lowered to what GMX and RektBull allow), with the follow's stop-loss (a price move, under 100 / the follow's
  leverage cap less 1%, for GMX's minimum collateral and fees; and brought in, for that market at the leverage the copy
  opens at (once lowered to the market's), to trigger before GMX would liquidate it: under 100 / leverage less GMX's
  minimum collateral factor there less 0.5% for its fees, `orders.stopRoomPct`; a copy whose stop-loss can't come before
  liquidation at all is refused; the order builder checks the stop-loss again on its own read of GMX's settings, and
  refuses one GMX's liquidation would now come before). It's refused once the price has moved past the follow's limit (1% by default) in the trader's favour since
  their entry (the copier's entry would be that much worse), once the trader no longer holds it (or their positions
  can't be read just then), after an hour, and for a market the page doesn't trade. A copied close closes the user's own position in
  that market and side, within a day.
- **One tap each, or automatic.** Nothing is copied without the user's wallet sending it, unless the user chose to
  copy that trader automatically (`automatic: true`, the follow's "make automatic"), and then only under the account's
  automatic GMX approval while it's on ("Automatic trading" below).
- **Region and switch.** Copying an open is refused in a blocked region and while `gmx` or `gmx_copy` is paused (new
  follows too); alerts, copying a close and stopping a follow never are.

Tests: `test/gmxCopy.test.js` and `test/browser/gmxCopy.js`.

## Automatic trading (`src/signer/gmx.js`, `src/gmx/auto.js`, `src/gmx/hlCopy.js`, `public/gmx-auto.js`; OPEN_ITEMS 8)

Approved by the owner on 13 December 2026 (docs/OPEN_ITEMS.md, item 8). The permission is GMX's own subaccounts: the
user's wallet adds a key RektBull made for that grant alone as a subaccount on GMX's `SubaccountRouter`
(`0x63e3ffcf0bbc43f2ed253134eba534e31a268509`, the one router GMX's RoleStore gives CONTROLLER for subaccount orders,
read live 22 December 2026; `src/gmx/subaccount.js`), with an expiry and a most number of order actions, and signs
**terms** for it (EIP-712, `public/gmx-auto-core.js`: per trade, 24 hours, leverage, markets, thin markets, until when).

**What GMX enforces** (SubaccountUtils, read in GMX's verified source): only a key in the account's list, before its
expiry, within its action count (creates, updates and cancels count); every order's receiver is the account and its
cancellation receiver the account or none; collateral comes only from the account, through its approval to GMX's
Router; gas is topped up from the account's WETH to the key, at most the amount the user set, only while that WETH is
approved to the Router; the account removes the key at any time (`removeSubaccount`), which also resets its limits.

**What the signing service enforces, not GMX** (and the page must say so): the market, the per-trade and 24-hour
amounts, the leverage, thin markets, the price band, the UI fee receiver, no callback and no swap. The key is kept the
way Hyperliquid's are (sealed under the signing service's KMS wrap key, `signer/keystore.js`, venue `gmx`), used only
by the signing service, which builds every transaction itself from what the trade service asks for, and signs only:

- an **open**: `multicall([sendWnt(OrderVault, fee), createOrder(account, MarketIncrease)])` to the SubaccountRouter,
  with the account as receiver and cancellation receiver, no callback, no swap path, USDC collateral,
  `GMX_AUTO_UI_FEE_RECEIVER` (whose onchain rate must be at most `GMX_AUTO_UI_FEE_TENTHS_BPS`), an acceptable price
  within `GMX_AUTO_PRICE_BAND_BPS` of GMX's price, inside the terms in force, and only while GMX lists the key;
- a **close**: the same with a `MarketDecrease` of at most the account's position, needing no terms in force (stopping is
  never blocked);
- a **stop-loss**: a `StopLossDecrease` of at most the position, with a trigger above zero, only on its losing side of
  GMX's price, filling at most 3% past its trigger, with `autoCancel` (GMX cancels it once the position closes, so it
  can never close a later one), needing no terms in force either;
- a close or a stop-loss only on the position the trade service sized it against: the trade service names the
  position's last increase (GMX's `increasedAtTime`) from the read it sized on, and the signing service refuses it
  (`position_changed`) when the position it reads has a different one, as when the user closed it and opened it again
  or added to it since. GMX cancels a stop-loss when its position closes, but not one created after it reopens. The
  trade service then sizes it again on a new read. The check is the signing service's, at signing: GMX's order carries
  no condition on the position, so a stop-loss signed and then mined after the user closed and reopened that same
  position in the seconds between (by hand, or on another site) rests on the new one, at the copy's size, until the
  trade service's next read finds the copy closed and cancels it (a fill before that is the one gap left): each placed
  stop-loss is read back against its copy once, at its own block at least, on the pass it's recorded and each pass after
  until a read can tell, and with nothing of the copy left its cancel is queued, with what that read counted as the
  copy's kept as a close keeps it, so no other copy counts the same cut and cancels its own (#265 review 11, review 12);
  one adopted by its creation log is read from that log's block, with no receipt needed (#265 review 12);
- a **cancel** of one of the account's open automatic stop-losses (never the user's own; the order is looked for page
  by page until found), and only one that a stop-loss this service signed for that account created (with any of its keys for it, so a grant that replaced another cancels its
  predecessor's): the cancel names that transaction (`order_tx`), which must be one of its own signatures and whose
  receipt (or, with none served, that transaction's own block's logs) must show GMX creating that order for the account;
  one not seen mined yet is asked for again later. GMX lets whoever places an
  order name its UI fee receiver, so a user could name the automatic one on another site; the receiver alone isn't
  proof, and isn't needed: a cancel is signed whatever receiver the order names, so a stop-loss placed before a change of
  `GMX_AUTO_UI_FEE_RECEIVER` is still cancelled (#265 review 7). Every new order (an open, close or stop-loss) names
  `GMX_AUTO_UI_FEE_RECEIVER`, so none is signed while that's the same as `GMX_UI_FEE_RECEIVER` (a misconfiguration:
  automatic trading is shown off): set them apart, and the queued work resumes. Queued cancels of the copies' own
  stop-losses are still sent meanwhile (or with the automatic receiver unset), so a copy closed just before never leaves
  its stop-loss resting on the user's position (#265 review 9);
- a **sweep** of the key's own ETH back to the account whose wallet signed its terms, and nowhere else.

Each within `GMX_AUTO_MAX_EXECUTION_FEE_WEI`, `GMX_AUTO_MAX_GAS_PRICE_WEI` and `GMX_AUTO_MAX_GAS_LIMIT`, and only at the
key's next nonce, read by the signing service (a signed transaction has no expiry of its own, so none can be kept back
to send later behind newer ones); an open only while GMX's expiry for the key ends with the terms. Every signature
is logged before it's made (`signer.gmx_signatures`, which the daily KMS audit counts against the wrap key's Decrypts
with Hyperliquid's, and `key_signatures` as `gmx:…`).

**The signing service sends what it signs.** Each transaction is sent by the signing service itself, at once, and kept
there; the trade service gets only its hash, never the signed transaction, so nothing it holds can be sent later. It
can ask for one to be sent again (`/internal/signer/gmx/rebroadcast`), and the signing service sends only what it
signed: an open only within 10 minutes of signing, under the terms it was signed for, while they're in force (a close,
a stop-loss, a cancel or a sweep at any time). Each order, stop-loss and cancel names the trade service's intent it's
for, and the signing service signs one transaction per intent: asked again for one (its answer lost on the way back,
or the trade service stopped before it recorded it), it answers with the transaction it signed, never a second one at
the key's next nonce, and the trade service reads it back as sent (`/internal/signer/gmx/intent`). A retry that
arrives while the first request is still signing waits on the account's lock and looks the intent up again there,
before the 24-hour limit, so it's answered with that transaction, never refused for counting the same open twice. When the user's
newer terms arrive, an open signed under older ones and still not mined is replaced at its nonce by a transfer of
nothing to the account's own wallet, at a higher fee. That is best effort, not a guarantee: when the key's ETH can't
pay for the replacement, or the open's fee is already at the service's cap, it's logged for the owner and the open may
still land, as it was signed, under the terms the user had signed when it was sent; it is never sent again from here.
A sweep may also take the nonce of a transaction stuck unmined (the key's last mined nonce), replacing it; when the
key's ETH can't pay for that at the fee cap, the key is kept (its ETH is the user's) and tried again each pass, until
what's stuck lands or drops.

**The most a user can lose** is the margin in their GMX positions
plus the USDC and WETH they approved to GMX's Router.

### The trade service's half (`src/gmx/auto.js`)

**The grant.** `POST /v1/gmx/auto/prepare` (refused in a region blocked for `gmx` or `gmx_auto`, or while `gmx` or
`gmx_auto` is paused) has the signing service make a key (`gmx-sub-…`) and returns the terms to sign; once they're
signed, `POST /v1/gmx/auto/terms` returns the one transaction the user's wallet sends to the SubaccountRouter (never
before: it sends the key ETH that only signed terms let the signing service send back): `multicall([sendNativeToken(key, float),
addSubaccount(key), setSubaccountExpiresAt(key, ORDER_ACTION, the terms' end), setMaxAllowedSubaccountActionCount(key,
ORDER_ACTION, most orders), setSubaccountAutoTopUpAmount(key, top-up)])`, with the float (0.0005 to 0.05 ETH, 0.003 by
default) as its value: the key's gas and GMX's execution fees, which GMX refunds to the account as an order executes.
`POST /v1/gmx/auto/terms` checks the signature is the linked wallet's, of these terms, then sends them to the signing
service (and returns the approval); `POST /v1/gmx/auto/activate` turns the grant on once GMX's DataStore lists the key with an expiry no later
than the terms' (with an hour's leeway) and orders left. `POST /v1/gmx/auto/stop` is never refused: no new copy is
opened or closed, and it returns `removeSubaccount(key)` for the wallet to end the key on GMX at once. A grant ends when
stopped, at its end date, when the account's wallet changes, or a day after it was prepared and never approved; no new
open or close is sent under it then (those queued and never claimed are failed, a close then counting as closing
nothing of its copy, so the copy's stop-loss is still placed), and copies already open stay open in
the user's wallet with their stop-losses on GMX, which GMX's keepers execute without the key. What follows from an
order still in flight goes out all the same: a copy that executes after the grant ended gets its stop-loss, and a copy
closed after it has its stop-loss cancelled, with the account's grant now on (in the same wallet), or else with the
ended grant's key while it's kept (not shredded, its ETH not yet being sent back) and GMX still lists it; a stop-loss
waiting on that key, or the cancel of one, gives up after 30 minutes, so the key can be retired (the user is told to
set or cancel it on the GMX page; GMX cancels a stop-loss itself once its position is closed). A row claimed before (its nonce read) may
already be signed and on its way: it's never failed as unsent by the grant ending, the trader closing or the follow
stopping; the signing service is asked first (`/internal/signer/gmx/intent`). A close of a copy opened under an
earlier grant is sent with the key of the grant now on. A row claimed under the ended grant's key stays with that key
(a close too, while it's kept and GMX lists it): the signing service signs one transaction per intent for each key,
and a request on the old key may still be signing after the trade service stopped waiting for it, so under another key
it could be signed twice.

**Copies.** A follow of a GMX trader (`gmx/copy.js`) with `automatic: true` is copied under the account's active grant.
Each pass that reads the trader queues, from their signals of the last hour (each once, so a pass that stops partway
loses none):

- an **open** of a new position, only within 2 minutes of its signal, only in markets RektBull lists, not while paused
  or in a blocked region (where the grant was last seen): the follow's collateral in USDC at the trader's leverage,
  capped by the follow's, the terms' and `GMX_AUTO_MAX_LEVERAGE`, and at most the per-trade amount (never copied when
  the trader's leverage couldn't be read, rather than at the user's cap). Not sent while `gmx_copy` (or, for a copy of a
  Hyperliquid trader, `perps_copy`) is paused, checked again just before it's signed, nor while an earlier copy's
  stop-loss of the account has waited over 5 minutes to be placed, is being placed again (queued, at any age, or on its
  way), or was given up on in the last 24 hours (that state and the hold one write), each only while copying hasn't
  closed that copy: its close executed or found nothing left (a position closed by hand on GMX counts once copying's
  close finds it gone, when the trader closes; below; no new copy without the last one's protection), nor
  with a stop-loss GMX's liquidation would always come before at the copy's leverage in that market (within a 0.1%
  move). Not sent once the trader has closed that
  position (as recorded, and as read from GMX's Reader just before it's sent, as a one-tap copy is: unread, it waits,
  within those 2 minutes), once the price has moved more than the follow's `max_drift_pct` against the user since the trader's entry,
  or without the USDC in the wallet and approved to GMX's Router (GMX would refuse it too). Each is estimated with `eth_estimateGas` from
  the key before it's signed (with 30% headroom, at most `GMX_AUTO_MAX_GAS_LIMIT`), so what GMX would refuse is never
  signed.
- once an open executes, its **stop-loss** at the follow's `stop_loss_pct` from GMX's price then (brought in, if it
  would trigger after GMX liquidates the copy at its leverage, to just before: `orders.stopRoomPct`), sized as a close
  is (below): of what's left of the copy, so never of a position the user opened of their own after closing it by
  hand. It keeps trying while the grant is on (it's never given up while the copy is open, nor when GMX has since raised
  the market's minimum collateral so its liquidation comes first: it waits; once the position is closed, it's failed as
  not needed). One whose transaction can never place it (refused onchain, or another transaction of the key took its
  nonce: neither created an order) is built and signed again. A taken nonce first establishes which transaction used
  it, so a stop-loss is never placed twice: one whose own receipt was read before (its order's key recorded, the write
  after that interrupted) is placed with that key, and one seen mined without one waits for its receipt; otherwise its
  receipt is read again after the nonce; then GMX's own orders for the account (every page of them, up to a thousand),
  at one block whose transaction count already shows the nonce used, where a stop-loss of that market, USDC and side
  that no row tracks, last changed since the row was made (whatever receiver it names, one set before a change
  included, and one naming what's also the manual receiver while the two are set the same: #265 review 10), and that
  GMX's OrderCreated log shows created by the key's own
  transaction at this one's nonce (not the user's, even naming the automatic receiver, nor the key's at another nonce;
  each such order is looked up, so the user's own beside it doesn't hide it; looked for back to before the row's first
  signing; a log that can't be read, or isn't found, leaves it unresolved this pass: never signed again without proof
  another made each), is this one's, landed, and recorded as placed, with
  its key and that transaction (what its cancel names) in the same write that marks it done (with another stop-loss of the account there whose order isn't known, being
  signed or sent, still being read back, mined with no order logged, or given up on unresolved (below, for as long as
  it's so, not just its day's hold), or GMX unread or behind, it waits: which is whose
  can't be told, and one is never taken for another's); with none, it's signed again only once that has held for 15
  minutes of reads that all agree (`nonce_gone_at`, started over by any read that doesn't: a receipt or count read that
  fails, or a count that shows the nonce free again; a node behind would show its receipt by then). A wait that hasn't
  resolved an hour after it was sent ends: the user is told RektBull doesn't know whether it was placed, to check the GMX
  page (set one if there's none, cancel it on closing if there is), it's recorded as unresolved
  (`stop_unresolved`), and the 24-hour hold above starts, so copies aren't held up for good. One whose nonce is still
  free can still be mined, so it's never forgotten: an hour after it was sent the user is told so (and to set one if GMX
  shows none), it's still read back (and recorded as placed if it lands), and a retry of it holds new copies for a day
  after that, no longer. A stop-loss is signed again up to 3 more times, each as its own intent at the signing
  service (`gmx:<id>:<attempt>`, migration 116); one mined with no order logged isn't, as GMX might hold it after all.
  After that the user is told to set one on the GMX page, and the 24-hour hold starts, but only while something of the
  copy is left to protect: closed meanwhile (by hand), it's failed without the hold; a position that can't be read
  leaves it for the next pass (#265 review 7). One left `sending` when the trade service stopped, with nothing signed
  for it, is queued again under the same intent, not dropped (#265 review 7). A decrease made by an order no row knows,
  while another copy's stop-loss is given up on unresolved, is that copy's, not counted against this one's close, only
  when the transaction that created it is that copy's stop-loss's own (the account's key at that stop-loss's nonce); at
  this copy's own nonce it's this copy's, and at a nonce no copy's stop-loss has, the close waits rather than guess
  (#265 review 7, review 8). That holds when this copy's own stop-loss is unresolved too (#265 review 9), and for a
  stop-loss of the position being signed or sent, or mined with no order logged, as well as one given up on unresolved;
  the creation log is looked for back to before the first of them was made, so a decrease not found there (older than all
  of them) is none of theirs (#265 review 11). The creation log is read back in spans of 10,000 blocks, newest first, and a span the
  configured endpoint refuses is asked of the endpoints that answer log queries (#265 review 8);
- a **close** of a copy at the first close signal after its open signal for that market, collateral and side (a trader
  holds one position there, so a later close is of a later position): never more than what the copy opened less
  whatever else reduced that USDC position since the copy executed (the user's own closes, its stop-loss, a
  liquidation: each executed decrease's actual size, from GMX's indexer, `positionChanges`, up to the block it has
  read, and from the EventEmitter's own `PositionDecrease` events after it, the position and its decreases both read at
  one block, so neither has a decrease the other misses (a node that hasn't reached that block is waited for);
  while the indexer is more than 40 blocks behind the chain, or can't be read, a copy executed within the last 10,000
  blocks (about 40 minutes) is read from the chain's `PositionDecrease` events alone; an older one waits; and a
  position read at a block before the copy executed, a node behind the one that gave its receipt, waits too), but not the account's other automatic copies'
  closes and stop-losses, told apart by their GMX order keys (while one is still being placed, it waits), and never more
  than the position. A reduction that isn't a copy's own order counts against copies at most once in all: each close
  (and each read-back that cancelled a placed stop-loss) records how much of each decrease (by its order key) it counted
  as its copy's, and no other copy counts that again
  (so two copies cut by hand once never each take the whole cut and leave copied exposure open). Then the copy's
  stop-loss is **cancelled** if GMX still holds it, and a stop-loss still being placed when its copy closed is cancelled
  as soon as it's recorded. A copy has one close: another close of it already on its way (or done) leaves a second
  nothing to close, never a second of the copy's whole size. A close keeps trying for 30 minutes, then says to close it
  on the GMX page.

**Sending and reading back.** The trade service's pass (one at a time, and an account's orders under its own lock,
which stopping takes too) asks the signing service to sign each at the key's next pending nonce, and the signing service
sends it; it never signs again at the same nonce (but a sweep replacing one stuck unmined), and a transaction is only
ever sent again by the signing service, as it was signed (above). The node's pending count doesn't take in a
transaction the node hasn't got (the signing service answered `sent: false`, keeping it): so before each order, the
key's own rows are checked too, and one of them signed and unmined at that nonce or after (or claimed and not yet read
back) is sent again first while this one waits. A row the signing service refused outright gives its claim back, unless
an earlier request for it went unanswered within the last 5 minutes (that one may still be signing). Past that, with
nothing signed for it, the claim is given back too, as for a row left mid-signing. So no order holds the key's other
orders behind it for good, and after Stop a close whose request went unanswered is never signed afresh: it waits out
those minutes and is then failed as unsent. Those minutes are safe because the signing service enforces them: each
request names when it was claimed (`requested_at`, on the database's clock), and the signing service keeps (and so
sends) nothing signed more than a minute after that (`request_expired`), so a request held up there can't sign once its
claim may have been given back, or the order moved to another key; and one whose record was held up past two minutes
(its commit stalled, unseen by the trade service's lookup meanwhile) is kept but never sent by that request, nor by
another request for the same order that was itself held up that long. Nor is such a row failed as unsent meanwhile (by
Stop, a stale signal or its copy closing): a row failed then would never be read back, so it waits until its request
can't be signing any more, and is decided then. Only an open no longer pushed (its signal stale, or its grant ended) may
be replaced at its nonce, as above. The receipt gives GMX's
order key (the EventEmitter's `OrderCreated` for the account); then `OrderExecuted` or `OrderCancelled` (GMX's keepers
execute a market order in full or cancel it, with its reason). An executed order and what follows from it (the copy's
stop-loss, or the cancel of it) are recorded in one transaction. Nothing that can still land is failed: a transaction
not mined stays in flight (sent again as signed, except an open once its grant has ended or its signal is stale) until
it's mined or another of the key's transactions takes its nonce, and one mined but not executed stays in flight while
GMX still holds the order (asked after a day). Each pass reads back the 50 rows read least recently, so ones still
waiting on the chain never keep newer ones from being read. A row left mid-signing by a restart is failed, never signed afresh.

**The key retired.** Once an ended grant has nothing in flight (a transaction unmined for 15 minutes doesn't count:
the sweep, at the key's next nonce, lands after it or takes its place; a row claimed and back in the queue does, and so
does a stop-loss or the cancel of one still to be sent with its key, for the 30 minutes those keep trying), its key's leftover ETH (less the gas, from
Arbitrum's own estimate, which carries the L1 data cost) is sent back to the account's wallet (the signing service
signs a sweep only to it). The signed sweep is kept before it's sent, sent again as signed until it's mined, and signed
afresh (to the same wallet) only once its nonce is taken or it's unmined for 15 minutes. Once it's mined, what's left is
read at its block (a sweep pays less than its fee cap): more than dust, and it's swept again if that's worth a sweep;
then the key is shredded. A key holding only dust is shredded straight away, with no gas estimate (a key that can't pay
for a transfer can't be estimated for one), and each pass tries the grants it tried least recently first, so one that
keeps failing never holds the others up. A sweep refused onchain keeps the key (it still holds the ETH), is logged for the owner, and isn't tried again
by itself. So is a key holding more than dust whose grant never had terms signed (an approval sent without them): the
signing service sends a key's ETH only to the account its signed terms name, so it's kept for the owner, never shredded
with the user's ETH on it. Deleting the account's data (once automatic GMX trading is stopped) deletes its follows and, from its ended grants, where the user was last
seen; its automatic copies stay as trades, and the data export lists the grants and their orders.

### Copying Hyperliquid traders onto GMX (`src/gmx/hlCopy.js`)

As Aster does (Aster and GMX don't publish other traders' activity in a way that can be followed the same way;
Hyperliquid's is public), a Hyperliquid trader can be copied onto GMX under the same approval and terms:
`POST /v1/gmx/hl-copy` (refused in a region blocked for `gmx` or `gmx_auto`, while `gmx`, `gmx_auto` or `perps_copy` is
paused, without an active, unexpired grant whose wallet is the account's, and with a take-profit: GMX copies carry the
follow's stop-loss only), `GET /v1/gmx/hl-copy`, `POST /v1/gmx/hl-copy/:id/stop` (never refused; with `close: true` it
also closes the follow's open copies). Follows are `hl_copy_follows` rows with venue `gmx`, read by Hyperliquid's copy
watcher (`hyperliquid/copy.js`) with the others; what the trader held when followed is never copied.

- **The market:** the trader's coin as a GMX market with USDC collateral (WETH counts as ETH; WBTC and BTC.b as BTC),
  the deepest on the copy's side when GMX has several, in the terms' markets; none, and it isn't copied. HIP-3 coins
  aren't copied.
- **An open:** the follow's size, at the trader's leverage capped by the follow's, the terms' and
  `GMX_AUTO_MAX_LEVERAGE`, at most the per-trade amount; not sent once GMX's price has moved more than
  `HL_COPY_MAX_DRIFT_BPS` against the user since the trader's entry, nor once Hyperliquid, read live just before it's
  signed, shows the trader no longer holding that side of that coin (unread, it waits); then its stop-loss, as for a
  GMX trader's copy. Nothing is added to a position the user holds in that market that copying didn't open (a copy
  of the other side still being closed in that same market, as the trader flips, doesn't count). An earlier copy of
  the coin is looked for in the market it was opened in, which may not be the one chosen now (the terms' markets or
  GMX's depth changed since): still open there, nothing is opened; never marked closed without a close.
- **A close:** the trader's close closes the copy (sized as above, never the user's own position); a close seen while
  the open is still queued and never claimed cancels it; one seen while the open is claimed or in flight is kept
  (`close_wanted_at`) and queued the moment the open executes. That's decided under a lock on the open, which reading
  it back as executed takes too, so the two never miss each other; executed meanwhile, the close is queued at once.
  Stopping with `close: true` closes a copy only while it's still open, in the same transaction as its close, so a
  close the watcher copied at the same moment is its one close.
- **Ended:** stopping the follow cancels its queued opens that were never claimed (one claimed may be on its way:
  the signing service is asked, and it's failed only if nothing was signed); the follow stops by itself once the account has no active GMX
  grant ("Stopped: your automatic-trading approval on GMX ended.").

Tests: `test/gmxHlCopy.test.js`; the second audit's regression tests (GX2-1 to GX2-10), `test/gmxAudit2-*.test.js`; a copy's stop-loss signed again when its transaction couldn't place it, `test/gmxStopRetry.test.js`.

### The page (`public/gmx.html`, `public/gmx-auto.js`)

The "Automatic trading" card shows, from `status()`: how it works, **what GMX enforces**, **what RektBull enforces, not
onchain and not by GMX**, **the most you can lose** (the margin in your GMX positions plus the USDC and WETH you
approved to GMX's Router), the fee and the gas. Approving takes the limits (per trade, 24 hours, leverage, days, most
orders, markets by coin, turned into GMX market addresses, the gas float and the top-up) and **thin markets**, off
unless ticked, and then only after the risk notice is shown and confirmed (`accept_risks`, refused without it). The
wallet signs the terms for the key named in them (the signing guard accepts the terms and the approval only for that key,
`public/guard.js`, kind `gmx_subaccount`: one key, the ETH the transaction carries all to it and within the cap, an
expiry within 30 days, a count and top-up within the caps, `src/gmx/subaccount.js` `GRANT_CAPS`), then sends the one
transaction to the SubaccountRouter; the page turns the grant on once GMX lists the key. **The key's gas is paid from
the user's own wallet** (the float, the transaction's value) **and WETH** (GMX's top-ups), never from a RektBull wallet,
and what's left goes back to the wallet when the grant ends. `POST /v1/gmx/auto/allowances` prepares exact approvals
to GMX's Router (USDC for collateral, up to 10,000,000; WETH for top-ups, up to 1; 0 takes one away; never unlimited).
A manual order on the page sets the USDC approval to that order's amount, so the card says to approve again after one.
Stopping is never refused, and the card then offers the wallet's `removeSubaccount`. The GMX follows table makes a
follow automatic or one tap again; a second card copies Hyperliquid traders onto GMX while the grant is on.

Tests: `test/browser/gmxAuto.js`, and the guard's in `test/signingGuard.test.js`.

## Not yet

- Limit opens; collateral other than USDC; GMX on Avalanche.
- Points and referral credit on GMX UI fees and referral rewards.
