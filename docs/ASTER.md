# Aster perps

The Aster page (`/aster`) shows Aster's perpetual markets and lets a user trade them from their **own Aster
account**. RektBull never holds the account's money or the user's keys: orders are signed by a **trading key made
and kept in the user's browser**, which the user's own wallet approves for perps trading only, never withdrawals.
RektBull earns through **Aster Code**, Aster's builder fee, taken by Aster from fills only.

Manual trading: the user decides every order. **Automatic and copy trading** (below) use RektBull's own key, the
owner's exception to the session-key rule of 30 November 2026 (CLAUDE.md).

Sources, read 30 November 2026: Aster's API docs (asterdex.github.io/aster-api-website: General Info, Futures
Account & Trading, Aster Code integration flow and endpoints) and Aster's own demo
(github.com/asterdex/api-docs, `demo/aster-code.py`), which the signing below follows.

## How it works

1. **Markets** come from Aster's public market data (`/fapi/v3/exchangeInfo`, `/fapi/v3/ticker/24hr`,
   `/fapi/v3/premiumIndex`): every perpetual trading now, with its lot size, tick, smallest order, mark price, funding
   and 24-hour volume (`src/aster/markets.js`).
2. **The trading key.** The page makes a key in the browser and keeps it in `localStorage` only. The user's wallet
   signs `ApproveAgent` for it: `canPerpTrade` true, `canSpotTrade` false, `canWithdraw` false, no IP list (the
   browser's address changes), 30 days (the relay refuses more than 180). "End the trading key" signs `DelAgent`.
3. **The fee.** The wallet signs `ApproveBuilder` once for RektBull's builder address at its rate
   (`ASTER_BUILDER_FEE_RATE`, 0.025% by default; Aster's cap is 0.1%). Every order through RektBull then names that
   builder and rate; Aster takes the fee when it fills, and only then. "Remove the fee approval" signs `DelBuilder`.
4. **Orders** (market, limit; stops and take-profits only to close), leverage, margin type, cancels and reading the
   account are signed in the browser by the trading key and passed on by RektBull's relay.

## Signing (`public/aster-core.js`, shared by the page and the server)

Both kinds are EIP-712 on the domain `AsterSignTransaction`, version `1`, zero verifying contract, as Aster's demo
builds them:

- **The user's wallet** signs account changes (`ApproveAgent`, `ApproveBuilder`, `DelAgent`, `DelBuilder`) on
  **chain id 56** (the page switches the wallet to BNB Chain first; nothing is sent onchain, no gas). The primary type
  is the action; its fields are the request's parameters in the order sent, first letter upper-cased
  (`agentName` → `AgentName`), typed `bool`, `uint256` (whole numbers) or `string`, then `AsterChain`, `User`,
  `Nonce`. The body is the parameters, `signature`, then `signatureChainId=56`.
- **The trading key** signs everything else: the parameters joined as `key=value&…` in the order sent, then
  `asterChain`, `user`, `signer`, `nonce`, signed as `Message { msg }` on **chain id 1666** (Aster's own; 714 on its
  test network). Sent with the signature last.
- Nonces are microseconds; Aster accepts them within 60 seconds of its clock.

## The relay (`src/aster/relay.js`)

It passes a request that is already signed on to Aster; it never signs and never receives a key. It carries:

- from the trading key: `order`, `cancel`, `leverage`, `marginType`, and the reads `balance`, `positions`,
  `openOrders`, `queryOrder` (one order, named by its id or client id), `agents`, `builders`;
- from the user's wallet: `approveAgent` (perps only, never spot or withdrawals, no IP list, at most 180 days),
  `approveBuilder` (only RektBull's builder at exactly its rate), `delAgent` and `delBuilder` (always).

Each must be for the wallet signed in here, and a user request's signature must recover to that wallet. It refuses
everything else, whatever is signed: withdrawals, transfers (spot, sub-accounts, anyone), updating an agent's
permissions, any other endpoint, unknown parameters, a parameter twice, and characters Aster's format doesn't carry.

Order rules: a listed perpetual; `MARKET`, `LIMIT`, `STOP_MARKET` or `TAKE_PROFIT_MARKET`; stops and take-profits must
be reduce-only or close the position (they can close one, never open one); RektBull's builder at exactly its rate, or
none on an order that can only close (so a position can always be closed, even without the fee approval).
`newOrderRespType` may be `ACK` or `RESULT` only.

## Region blocks and the switch

The venue `aster` (`src/compliance/regions.js`) defaults to Aster's own list (its Terms & Conditions,
docs.asterdex.com/resources/terms-and-conditions): the United States, Canada, the United Kingdom, China, North Korea,
Russia, Ukraine, Cuba, Iran, Venezuela and Syria. The admin panel's Services tab has **Aster perps**. Either stops
what opens or adds risk (opening orders, leverage and margin changes, approving a trading key or the fee); closing,
cancelling, revoking and reading never stop.

## Setting it up

1. **The builder.** Pick RektBull's builder address (the Ledger account used for fees is fine). Connect it on Aster
   once so it's registered, and keep at least **100 ASTER** in its Aster futures account (Aster's requirement for a
   futures builder). Set `ASTER_BUILDER_ADDRESS` and, if not 0.025%, `ASTER_BUILDER_FEE_RATE`.
   Aster's docs don't state a precision for rates (their own example is `0.00001`); check the first live order at
   `0.00025` is accepted.
2. Set `ASTER_ENABLED=true`. `ASTER_NETWORK=testnet` points at Aster's test network.
3. **Test it live with a small account** before telling anyone: Aster's docs don't publish the typed-data layouts
   for the account changes; RektBull follows Aster's own demo, and the tests check that format, but only Aster's
   server can confirm it. Approve a key, approve the fee, place and close a $10 order, end the key.
4. Check that Aster answers from the server's address: Aster's firewall answers some automated requests with 403.

## What users should know (the page says so)

- Aster needs a **first deposit** before an account can trade (`-5050`); deposits and withdrawals are made on Aster.
- Some wallets (Rabby) refuse to sign a builder-fee approval with a non-zero rate. The user can approve the fee from
  another wallet that owns the same account, or trade on Aster directly.
- The trading key lives in this browser; another browser needs its own.

## Automatic and copy trading (`src/aster/auto.js`, `src/aster/copy.js`)

The owner's exception of 30 November 2026 (CLAUDE.md): an Aster key RektBull made for the user's account alone places
orders for them, within the terms their wallet signed. The key is free.

- **The keys** (`src/aster/agentKeys.js`, as Hyperliquid's: docs/HYPERLIQUID.md, "The agent keys"). One key per grant,
  for one account for good. The page asks for one (`POST /v1/aster/auto/agent-key`); the trade service's next pass
  has the **signing service** make it (`src/signer/keystore.js`, venue `aster`): generated there and kept only sealed
  under its KMS wrap key (`KMS_AGENT_WRAP_KEY`), in its own schema, opened with one KMS Decrypt per signature. The trade
  service learns only its address (`aster_agent_keys`), which the page reads (`GET /v1/aster/auto/agent-key`). A key
  left unapproved for 24 hours, and a grant's key once the grant ends (revoked, expired, ended by a wallet change, or
  by the owner), is shredded there on the trade service's next pass, and signs nothing after.
  **Ended grants** (approved by the owner, 25 December 2026): a grant that ends while an order's outcome is unknown (its
  answer was lost), or while one is still being sent (a send a restart cut short is marked unknown after ten minutes),
  first tells the signing service it ended (`POST /internal/signer/aster/keys/end`,
  `signer.aster_key_ends`). From then the signing service signs only reads with that key (no order, close, cancel or
  margin setting), and only for an hour (`READS_AFTER_END_MS`), checked before signing and again just before sending,
  so the trade service can read back how those orders ended with the grant's own key. It's shredded as soon as none is
  left unknown or being sent, or when the hour is up (an order still unknown then stays unknown, counted at its full amount, and is
  read back only by a later grant of the same Aster account). If the signing service can't be told, the key is
  shredded instead, without the hour; if that fails too (the signing service unreachable), it's tried again on each
  pass until it succeeds, and until then the key is still held, sealed, by the signing service. While a later grant of the same Aster account is on, reads use its key first, which Aster
  still lists as the account's. At most
  `HL_AGENT_KEYS_PER_ACCOUNT_DAY` keys an account a day, and `HL_AGENT_KEYS_MAX` open at once, counted with
  Hyperliquid's. Every signature is logged first, in the signing service's record (`signer.aster_signatures`, which no other
  service's database user can write) and in `key_signatures`, and matched daily against KMS's audit log from the signing
  service's record (`src/hyperliquid/agentKeyAudit.js`: the wrap key's Decrypts). The owner's `node scripts/hl-agent-keys.js shred 0x…` and `reshred` cover Aster's keys too.
- **The approval.** The user's wallet signs `ApproveAgent` for that key (name `rektbull-auto`): `canPerpTrade` true,
  `canSpotTrade` and `canWithdraw` false, **`ipWhitelist` set to RektBull's own outbound address**, shared by the trade
  and signing services (`ASTER_AGENT_IP_WHITELIST`; docs/DEPLOY.md, "A fixed outbound address"), for up to 30 days.
  Aster enforces all of that: the key can't withdraw or trade spot, and Aster accepts it from nowhere but that address,
  so a leaked key would be useless elsewhere. The relay accepts this approval only through the grant
  (`POST /v1/aster/auto/grant`, with the terms), only for the account's own open key, never from the manual page; the
  page's signing guard (public/guard.js) accepts it only for the key the page was given. Automatic trading stays off
  until the IP list is set.
- **The terms** (EIP-712, `termsTypedData` in `public/aster-core.js`, domain "RektBull Aster automatic trading"): the
  account, the key, until when, per trade, per 24 hours, leverage, markets and thin markets, signed by the user's wallet
  with the approval and delivered to the signing service (`src/signer/aster.js`), which stores them only if the account's
  own wallet signed them, just now, for a key it holds. The terms go to the signing service **before** the approval goes
  to Aster: if it can't take them, nothing is sent to Aster and the grant already on stays as it was, so a key is never
  approved without terms in place. New terms (`POST /v1/aster/auto/terms`) are signed again by the
  wallet; nothing new is opened until the signing service has them. Terms that narrow the markets narrow only what's
  opened: a position opened before can still be closed there, a copy's close included (a close needs no terms). The signing service signs and **sends** every
  request with the key itself (Aster accepts it only from RektBull's outbound address), so the trade service never sees
  the key or holds a signed request.
- **What the signing service signs**, on its own reads, never on the trade service's word: nothing until Aster lists
  the key among the account's agents (`GET /fapi/v3/agent`) as approved (perps only, no spot or withdrawals, RektBull's
  address, ending at most an hour after the terms; opens still stop when the terms end); reads of the account; isolated margin and leverage within the terms' cap;
  an open only as a limit order, immediate-or-cancel, within the band of the mark (the mark and index agreeing), in a
  market the terms cover (thin ones only if they say so), within the per-trade amount and the 24 hours exactly (a
  buy counted at its limit price, the most it can pay; a short, which fills at its limit or higher, at its limit over
  1 - band and the band above that: the highest the mark can be for that limit to pass, plus the band. A short filled
  higher still, only against bids over that, sold above the market: its dollar size at that fill can then be over the
  amount, never its size at the mark. Counted in its own record of what it signed, `signer.aster_opens`, exactly,
  never rounded to the cent, where an open Aster refuses stops counting), with the terms the trade service holds being the latest, never twice for one client order
  id, and never against a position the other way; closes reduce-only (`reduceOnly=true`: a limit, immediate-or-cancel within the band, or a stop-loss or take-profit
  triggered by the mark price, `workingType=MARK_PRICE`, on the side where it doesn't fire at once), which need no terms
  in force: stopping is never blocked; never `closePosition`, which would close whatever the account holds in the
  market, the user's own position too; and cancels only of orders it placed. Every
  order names its client order id, used once per market, and the signing service records it (`signer.aster_orders`,
  with what it signed) before signing; the record is removed if the order isn't signed or sent, or Aster refuses it.
  **Aster never sees the trade service's client id**: the signing service sends each order, and each read or cancel
  by client id, under an id of its own made from it (`rb` and 32 hex digits of a SHA-256 of the account and that id,
  `wireId`), and gives the trade service's id back in Aster's answer. So no caller can name a client id one of the
  user's own orders holds (that would take finding a SHA-256 preimage), and every order Aster holds under such an id is
  one this service signed. A cancel goes by Aster's own id for the order, so Aster acts on that order alone; for an
  order whose answer was lost (no id recorded), the signing service first reads it from Aster by its own id and
  cancels it only if it's the one it signed: the same market, side, type, size and prices. A cancel naming both ids needs both to be that same order's, and a read-back settles an open only from
  Aster's answer for that very order. Each request carries the time the trade service waits for it (`send_by`, 15
  seconds); the signing service checks it last, after every read it makes, and sends nothing after it (at most 15
  seconds after it got the request, whatever it was told), so it never sends what the trade service has already given
  up on; and it sends no open once the user's terms have ended, checked at that same last moment (a refused open is
  let go as never placed). **An open goes in two steps** (#247 review): the signing service checks it, signs it and
  holds it unsent (`hold`, `signer.aster_held`); the trade service then checks its own hold on the grant and the copy's
  follow once more, and only if that hold is still alive asks for that same signed open to be sent
  (`POST /internal/signer/aster/send-held`, with every check at sending above applied again); otherwise it's dropped.
  Each held open is sent at most once, and one not sent by its `send_by` is dropped. A dropped open was never sent, so it
  stops counting against the 24 hours. Its held record is saved in the same transaction as its reservation against the
  24 hours (both or neither), and a drop removes the record and the reservation together, so one cut short stays held,
  still counted, for the next sweep; an open taken to be sent counts in full until Aster's answer or a read-back says
  what it filled. A read-back of the open itself (in its own market, by its client id alone) that Aster answers with no such order (-2013) 15 minutes after the open was signed means
  it was never placed (Aster takes a signed request only within 60 seconds of its nonce, set when it's signed), so it
  stops counting then and leaves the record of the key's orders; sooner, it still counts (#247 review). So a hold lost while the signing service checked, and so maybe a revoke or a
  stop gone through meanwhile, sends nothing. Closes, cancels and margin settings go in one step: stopping never
  blocks an exit. A close or a cancel is never blocked by the terms' end date: Aster's approval may run up
  to an hour past the terms for an open, and is held to that only for opens. Closes and cancels, and the reads the
  trade service makes for a close (it says so), are protective in the signing service as in the trade service
  (`usage.protective`, docs/FREE_TIER.md): a provider's daily limit never refuses them. Whether an order is a close is
  read from what's sent (`reduceOnly`), never from a flag; an automatic order never carries `closePosition` (the relay
  and the signing service refuse it), and the user's own orders carry it only on a stop-loss or take-profit. Aster allows 2,400 request weight a
  minute per address, and the trade and signing services share one: unset, `ASTER_WEIGHT_PER_MINUTE` is 1,000 in the
  trade service and 650 in each of the signing service's two instances at most. Never a market order, a transfer or a withdrawal (the relay's rules, `relay.check` with `{ auto: true }`).
- **The terms are enforced by the signing service, not onchain and not by Aster.** The page says so, and that the most a
  user can lose is the margin in their Aster account.
- **Every order** is checked just before it's signed, against prices read then: only markets Aster lists now, deep
  ones only (24-hour volume of at least `ASTER_AUTO_MIN_DAY_VOLUME_USD`, $5M) unless the user opted into thin markets
  (below); a limit order, immediate-or-cancel, within `ASTER_AUTO_PRICE_BAND_BPS`
  (0.5%) of the mark (its limit rounded to the tick toward the mark, so rounding never widens the band), and refused
  when the mark and index disagree by more; isolated margin, at most
  `ASTER_AUTO_MAX_LEVERAGE` (10) and the user's cap; not into a position on the other side or a cross-margin one; not
  from a place on the `aster` or `aster_auto` region lists (where the user was last seen: RektBull's servers send it).
  Stops and take-profits are reduce-only, triggered by the mark price, and only on the side where they don't fire at
  once. A stop-loss at or past 90% of the way from the fill price to the liquidation price Aster shows for the position
  (on isolated margin it's liquidated before its loss reaches the whole margin, so a stop near 100 / leverage percent
  may never fire, and one in the last tenth before the liquidation, triggered on the mark and closing at the market, may
  not close it first: a buffer) is brought in to that 90% point (`src/lib/liqStop.js`), the user told which of the two
  it was (unless the mark is already past that point while the stop asked for still waits: then it's placed as asked,
  so the position keeps a stop, and the user is told so: #264 review 8), rounded to the market's
  tick towards the entry (the other way if that lands on the entry) and only strictly between the liquidation and the
  entry, and the user is told (once that stop-loss is placed, kept though a take-profit after it fails, and recorded on
  it so the message when the take-profit is placed later keeps it); with no
  tick between them, or that price unread (when an open's exits are first placed, it's read for at most 3 seconds, and
  only for a stop-loss), it's placed as asked (with no tick, the user is told the liquidation comes first). Every signature is written to the signing service's own record (`signer.aster_signatures`) and to
  `key_signatures` first.
- **Market risks the user opts into** (`optIns()` in `src/aster/auto.js`, as on Hyperliquid). One so far: **thin
  markets**, 24-hour volume under `ASTER_AUTO_MIN_DAY_VOLUME_USD`. Off unless the user ticks it when they approve the
  key: the page shows its risk notice (a few trades can move the price; partial fills; an exit or stop-loss far past
  its price, or not at all) and asks once more, and it's then in the terms the wallet signs (`thinMarkets`). It's
  stored on the grant (`aster_auto_grants.opt_ins`, from the terms), applies to copy trading too, and is checked when
  an order is queued, again against the grant as it is then before the symbol's margin and leverage are set and just
  before the order is sent, and by the signing service against the terms it holds. While the key is on, the user
  changes it without approving the key again: the wallet signs new terms (`POST /v1/aster/auto/terms`, so copy trading
  and its queued exits carry on). The terms' signature, not the session, is what's checked: only the wallet that
  approved the key changes them, and only to terms newer than the grant's.
  An opening is queued only for the wallet that approved the key, and a copy's opening only while its follow is on
  (checked again before it's sent). Never waived, opted in or not: only markets Aster lists, the price band of the mark, the mark and index
  agreeing, isolated margin, the leverage caps, the user's limits and region, and the relay's rules (no transfer or
  withdrawal). The price band and the mark and index check apply to the orders RektBull sends: a stop-loss or
  take-profit, once triggered, is filled by Aster at market, and the notice says so.
- **What filled is read from Aster's final answer.** Aster answers a new order with `ACK` (the order as accepted,
  before matching: nothing filled) unless `RESULT` is asked for. Every automatic order asks for `RESULT` and carries its
  intent's id as its client order id (`newClientOrderId`). If the answer still isn't final, the order is read back by
  that id (`queryOrder`). What filled counts against the 24-hour limit, and the stop-loss and take-profit are placed
  for it, each with its own client order id (`sl` or `tp` and the intent's id), recorded with the open even if Aster's
  answer is lost: when the copy closes, they're read back and cancelled by that id.
- **The 24-hour limit holds under concurrency.** Queueing checks the limit and writes the order under a lock per
  account (advisory lock 727046), and an open is checked again just before it's signed. Pausing Aster (or, for copies,
  Perps copy trading) stops queued opens too; closes are never paused.
- **A lost answer is "unknown", not "failed".** If Aster gives no clear answer after the order was sent (a timeout, or
  a 5xx), the order is `unknown` and counts at its full amount. Two minutes later it's read back by its client id: it
  becomes `done` with what filled (its stop-loss and take-profit, placed only once an open's answer comes, are then
  placed by the next passes: below),
  or `failed` once Aster still has no such order 15 minutes on. An answer with Aster's own error code sent nothing, so
  it stays `failed`. An order Aster answered but RektBull couldn't record (its database write failed) is `unknown` too,
  read back the same way, keeping its stop-loss and take-profit. A copy's close and the close of its rest are recorded in
  one transaction: both or neither.
- **A copy's close takes only the copy.** It's sent only in the Aster account the copy was opened in (a copy opened under
  an earlier grant for another wallet is never closed, sized or read back through the new one: the user closes it there),
  and closes at most what the copy filled, on its side, less what earlier closes
  of it took, less what its own stop-loss or take-profit already filled of it (one can fill in part), and less what
  else reduced the position since the copy filled (from its own first fill, not from when it was queued): the user's
  own closes, or a liquidation. Those are read from the account's trades (`userTrades`, one market, 7 days and 1000 trades a read) and count as closing the copy first, so a
  trader's exit never closes a position the user opened themselves. Nothing is closed
  once either filled in full (or together they used it up): then nothing is sent, and what still rests of them is
  cancelled, so it can't close the user's own position later. A copy whose outcome is still `unknown`
  (or an earlier close of it) is read from Aster first; while Aster can't say what it filled (or can't be read at all),
  nothing is sent and the close waits in the queue, tried again each pass behind orders not yet tried (`tried_at`), for
  up to 30 minutes (`COPY_CLOSE_WAIT_MS`); then it fails and the
  user is told to close the copy on the Aster page. An immediate-or-cancel close can fill only part of the copy: the
  rest is queued as a new close at once, up to 5 closes in all (`COPY_CLOSE_TRIES`), after which the user is told to
  close the rest. Once the copy is fully closed, its own stop-loss and take-profit are cancelled (after the close, so
  one that doesn't go through, or goes through only in part, leaves the copy protected): left resting at the copy's
  size, they could close part of the user's own position. A close whose answer was lost does the same once it's read
  back as filled (an exit whose state Aster can't give then is taken as still resting and cancelled; nothing is signed
  once the user has stopped automatic trading or while RektBull has paused it); one that can't be cancelled, or isn't
  for those reasons, is written on the close for the user, to cancel on the Aster page, and the close is marked
  (`exits_missing_since`): each pass from a minute later sends the cancel again (one already gone is harmless), waiting
  while RektBull has paused automatic trading, for up to 30 minutes, and tells the user once it's done. Once the user
  has stopped automatic trading it isn't sent again.
- **A close the user asks for directly** (`POST /v1/aster/auto/orders` with `side: close`, never a copy's) closes the
  whole position, and once it has, the stop-losses and take-profits of the automatic opens it closed are cancelled, as
  a copy's close cancels its copy's: the user's own automatic opens and the ones RektBull decided alike, left resting
  they could close part of a position the user opens later. Those are the account's automatic opens in that market, on
  that side, for the same wallet, recorded as filled before the close read the position (one filled after it may be on
  a position of its own: its exits stay), since the last direct close for that wallet that swept them (at most 50, the
  latest of those with an exit recorded: one that filled nothing placed none, and doesn't count). What it covers is recorded on the close before it's sent, so a close whose answer is lost, or that the
  service stopped while sending, says so and does the same once it's read back as filled in full. The close is recorded
  first, marked to sweep (`exits_missing_since`, with a `sweep` entry); the sweep itself runs in the pass's recovery,
  after its queued closes, never ahead of them. A pass's recovery takes on no row after 30 seconds (`RECOVERY_MS`), and
  neither a sweep nor an open's exits being placed again starts a read, cancel or exit after that (a sweep run on its
  own: 20 seconds, `SWEEP_MS`). Once a sweep has found one still resting, its reads stop at half the time left, so its
  cancels get the rest: each pass cancels some rather than spending its time on reads. What's left waits for the next pass, which skips the exits already found gone,
  cancelled or placed, within the same 30 minutes (a request under way runs to its own timeout). So a close queued behind recovery never goes stale (#268 review).
  The cancels go as a copy's do: read first
  (one Aster can't give is taken as still resting), only with the grant held, never once the user has stopped
  automatic trading (and none while RektBull has paused it, a pause that lands while they go out included), tried again
  each pass for 30 minutes while one gets no answer, and the user is told what's left; once a later pass cancels them,
  that warning is replaced by saying so.
  A direct close that takes only part of the position leaves them: they protect what's left. Opens' exits in other
  markets, or on the other side, are never touched.
- **Queued closes come first in each pass**: a trade-service pass sends the queued closes (a copy's, or one asked for
  directly) before it places or cancels any account's missing exits, so that recovery never holds a close up past its
  two minutes (#264 review 8). A copy's close whose outcome isn't known (its answer lost, or the service stopped while
  sending it) tells the user that the copy's stop-loss or take-profit may still rest: it's cancelled once the close is
  read back, which needs a key of that Aster account, and if automatic trading has ended there, the user cancels it on
  the Aster page.
- **An open's stop-loss and take-profit are placed even when they weren't at first.** When an open fills but one of
  them isn't placed (Aster or the signing service didn't answer or refused, or the open's own answer was lost and read
  back later), the open is marked (`exits_missing_since`) and the user is told RektBull is placing it. From a minute
  later, each trade-service pass (`restoreExits`, up to 10 at a time) first reads each from Aster by every client order
  id it was sent under: one Aster holds (resting or filled) is recorded, never sent twice; one it cancelled, expired or
  rejected isn't sent again (the user is told); a retry recorded under 2 minutes ago that Aster doesn't show yet is
  waited for (the signing service may still send it), never sent again beside it under another id. The rest are placed
  under a new client order id (the signing service
  signs each id once: a retry's carries its attempt's number, `sl1` and on, up to 9 retries; each is recorded on the
  open just before its own hand-off to the signing service, after the reads, so if the service stops first the next
  pass reads it back and a copy's close cancels it, and its 2 minutes to settle cover all the time the signing service
  may still send it: #264 review 8), at
  what the open filled less what a copy's closes and its own exits already took (each exit counted once, though it may
  be recorded under its client and Aster's order ids; never more than the position now, and nothing once they used it
  up, so a new exit never reduces the user's own position; what's left under Aster's lot size can't be protected, and
  the user is told so, #264 review 8), from its fill price, with the stop-loss checked against
  the liquidation price as above. It's signed only while the grant, read again then, is still on, held (`FOR SHARE`)
  until it's placed, so a revoke meanwhile waits for it, and the hold is checked again just before each request (lost,
  nothing more is sent: the next pass goes on); the position and the market's trades are read again inside that hold
  before each exit (the second one too), so none is placed on a position closed and opened again since, even while the
  first was being placed (that one stays, and the user is told to check it: #264 review 8), and then its exits once
  more just before each one is
  placed (those placed in that pass included), so one that filled more since (even during those reads, or as the one
  before it was placed) is subtracted, and none is placed once nothing of the copy is left (a fill in the moment after
  that read is the one gap left). A read there that fails, even one Aster refuses, refused no exit: the pass is tried
  again, and only an exit's own send that Aster or RektBull refuses is told to the user as not placed (#264 review 9).
  A cancel sent again is
  held the same way. A copy's close also cancels a retry recorded under 2 minutes ago that Aster doesn't show yet (the
  signing service may still send it: within 15 seconds, never after `send_by`), and keeps cancelling it until then;
  after that, Aster's unknown-order answer, or the signing service's `no_order`, means it's gone. The signing service
  answers `no_order` for an exit whose Aster id it didn't record only when Aster's own read of its client id says
  "Order does not exist" (-2013); any other refusal of that read is `not_verified`: kept to cancel again, and the user
  warned. A copy's close read back as filled in full is marked (`exits_missing_since`, with a `sweep` entry) in the
  same write that records it, so if the service stops before its copy's exits are cancelled, the next pass does it
  (within the same 30 minutes as any cancel of a copy's exits, checked again just before each cancel is handed over:
  after them, or with no key left to read them with for that long, nothing is sent and the user is told to check the
  Aster page; #264 review 8). So is a copy's close
  that ends without closing anything (nothing left of the copy, no position at all, or the position now on the other
  side: what still rests of its exits, one a later pass placed too, is cancelled), in the write that fails it, and a
  copy's close answered as filled in full, in the write that records it, before its exits are cancelled. Those cancels
  are sent only with the grant held, as a recovery's are. Its reads and sends
  are protective (`usage.protective`), as closes are. RektBull's pause doesn't hold this up: it only protects a position. Nothing is
  placed, and the user is told why and to set it on the Aster page, when the position is gone or on the other side
  (none is needed), something in that market was sold back (bought back, for a short) since the open filled (from its
  own first fill, as a copy's close counts, not from when it was queued) other than a copy's own closes and exits (the position held now may not be the one opened), the price has already passed the
  trigger (it would fire at once), the grant has ended, Aster or the signing service refuses it, or 30 minutes have
  passed; before it stops, each is looked for once more by its client order ids (a read), so the user is told when
  Aster holds one, or when its state couldn't be read. A copy's wait while its close is queued, being sent or read back
  (the close cancels what's resting), and none is placed once its closes took all of it.
- **The fees.** Orders the user queues carry their own rate (0.025%). Trades RektBull decides (copy trading) carry
  `ASTER_AUTO_FEE_RATE` (0.05%) to open and `ASTER_AUTO_PROFIT_CLOSE_FEE_RATE` (0.10%) to close at a profit (a
  take-profit included), nothing at a loss; the user approves up to 0.10% once (`ApproveBuilder`, or `UpdateBuilder` to
  raise an earlier approval). The relay accepts those rates only from the trade service.
- **Stopping** is never blocked: "Stop automatic trading" ends it at once (queued orders cancelled), and with the
  wallet's `DelAgent` Aster removes the key too. Copies stop with it. Each automatic opening reads the grant, and a
  copy reads its follow too, just before it's sent. Both rows are held (`FOR SHARE`, `withGrantHeld` in
  `src/aster/auto.js`) until the order and its stop-loss and take-profit are placed. A revoke, a follow stopped or a
  wallet change that lands meanwhile waits for that one opening, and nothing opens after it. The grant is held before
  the follow, the order a wallet change ends them in, so neither waits for the other. The hold's connection is checked
  just before the opening is signed (after its key is read and its signature logged) and again just before it's sent:
  lost, the rows are no longer held, so nothing is signed or placed after. Each check waits at most 2 seconds (no
  answer counts as lost), and the database ends a hold left idle for 90 seconds. The opening's stop-loss
  and take-profit stay, protecting it. Closes are never held up.
- **Copy trading.** Aster doesn't publish other traders' positions or fills, so the traders copied are Hyperliquid's:
  a follow with venue `aster` (`POST /v1/aster/copy`) is watched by the same watcher as Hyperliquid copies
  (`src/hyperliquid/copy.js`), and its copies are placed in the user's Aster account: the trader's coin as its USDT
  perpetual (BTC to BTCUSDT) when Aster lists it and it's deep enough; HIP-3 markets aren't copied. The same rules as
  on Hyperliquid: new positions and their closes only, never added to a position copying didn't open, not chased past
  `HL_COPY_MAX_DRIFT_BPS` (measured on Aster's price), and every copy carries the user's own stop-loss. A copy's
  close names the open it closes (`close_of`) and closes at most what that open filled, never the user's own added
  size, and nothing once the copy's own stop-loss or take-profit has filled. Stopping a follow cancels the opens it
  queued and hasn't sent.

### Setting it up

1. **The signing service and its wrap key** (docs/DEPLOY.md, "The signing service"): the same as Hyperliquid's; no
   Aster key is made in KMS by hand. The keys are made per account, as the page asks for them.
2. **A fixed outbound address shared by the trade and signing services** (docs/DEPLOY.md, "A fixed outbound
   address"): about $5 a month. The signing service runs on the trade service's network and its NAT, so both leave
   from the one reserved address. Set it as `ASTER_AGENT_IP_WHITELIST` in `deploy/public-settings.json` (the pages'
   signing guard approves RektBull's Aster keys only locked to it, and a service whose own value differs won't start),
   and on the API, the trade service and the signing service.
3. `ASTER_AUTO_ENABLED=true` and `HL_COPY_ENABLED=true` (the copy watcher), on the API, the trade service and the
   signing service.
4. Test with a small account: approve, queue a $10 order through `POST /v1/aster/auto/orders`, copy a trader with a
   $10 size, stop. Check Aster refuses the key from any other address, and that the key is shredded after the stop
   (the signing service's `signer.agent_keys` row has no sealed copy).

**When the account's EVM wallet is unlinked** (`src/auth/walletChange.js`), the Aster grant ends with it, since it
acts in that wallet's own account and the account's next wallet isn't that one. The page first says what ends and asks;
then it ends in the unlink's own transaction, as a revoke ends it (queued orders that weren't sent are cancelled). Its
copy follows stop too. Positions and orders already on the venue stay in that wallet's account there. To remove
the account's key on the venue as well, the user stops automatic trading on its page before unlinking (the key is
shredded either way).

## Tests

- `test/asterAuto.test.js`: grants on the account's own key with signed terms, the terms' checks, limits, the price
  band, the fees, region blocks and stopping (the key shredded after).
- `test/asterAgentKeys.test.js`: the keys (who may ask, how often, how many open, sealed only in the signing service,
  shredded when done, a shred that waits for room, the owner's `shred` and `reshred`), and what the signing service
  signs for Aster (each refusal above, every signature logged first, one Decrypt per signature).
- `test/asterAutoResult.test.js` (audit B's findings, against Postgres): every order asks for `RESULT` with its client
  id; what filled counts against the day, and every filled open gets its stop-loss; an `ACK` answer is read back by the
  client id; a lost answer is `unknown`, counted in full, reconciled, or failed once Aster has no such order; and a
  copy's close is sent when the trader closes, sized to what the copy filled (a lost copy read back from Aster first,
  the close waiting in the queue while it can't be), a close that fills only part of the copy queues the rest and keeps
  the copy's stop-loss, and the stop-loss is cancelled once the copy is fully closed (but not by a read-back once the
  user stopped automatic trading or while RektBull has paused it).
- `test/asterAudit2.test.js` (the second audit's findings, AS2-1 to AS2-4, each failing before its fix): a stop-loss
  that wasn't placed (no answer, its answer lost, or the open's) is placed by the next pass, read back first and never
  sent twice, and handed back to the user when it can't be (refused, the position reduced since, 30 minutes, the grant
  ended), or not needed once a copy's close took it all; a copy's stop-loss that couldn't be cancelled is cancelled by
  the next pass (not while RektBull has paused automatic trading); a position is closed in a market new terms no
  longer cover; a stop-loss past the liquidation price, or in the buffer before it, is brought in, on Aster and on
  Hyperliquid, and the note says which (#264 review 7). Each request a recovery pass sends checks the grant's hold
  after its key and terms are read, just before it's handed to the signing service (#264 review 7).

## Not yet

- RektBull Points on Aster fills (needs reading the builder's fills).
- Take-profit and stop-loss orders from the page (the relay already carries them, close-only).
- Telegram commands for Aster.
