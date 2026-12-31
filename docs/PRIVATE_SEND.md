# Private submission of order fills

Built 25 November 2026. Code: `src/trade/privateSend.js`, used by the order
services (`src/trade/memeOrders.js` on BNB Chain and Base,
`src/trade/solanaOrders.js` on Solana) and the budgets (`src/trade/sniper.js`
on Solana, `memeBudgets.js` and `dexBudgets.js` on EVM chains). Migration 044.
Solana's regions and Helius Sender: 21 December 2026, migration 095. Your own tip on the Trade desk's Solana trades:
21 December 2026, migration 098 ("Trades you sign", below).

## Why

RektBull's executor fills the orders users sign: stop-losses, take-profits,
Meme Watch exits and limit buys. Each fill carries the user's own minimum (their
floor or limit), which the Meme Router or the order program enforces. A fill
sent the usual way waits in a public mempool, where a bot can see it and trade
on both sides of it (a "sandwich"). That pushes the fill down to the user's
minimum. Nothing below the minimum can happen, but every order would fill at the
worst price the user allowed, not the market's.

A private route hands the signed fill to block builders or validators without
broadcasting it, so there's nothing to watch.

## Per chain

| Chain | Route | Default |
|---|---|---|
| BNB Chain | Privacy RPCs: the same signed transaction to each at once | 48 Club (`https://rpc.48.club`) and BlockRazor's full-privacy mode (`https://bsc.blockrazor.xyz/fullprivacy`) |
| Solana | Jito's `sendTransaction` with `bundleOnly=true`: a single-transaction bundle, to the region free soonest; and, at the same time, Helius Sender's staked route | Jito's 8 regional block engines; Sender off until `HELIUS_SENDER_URL` is set |
| Ethereum | Privacy RPCs: the same signed transaction to each at once, sent the usual way only after five blocks | Flashbots Protect sharing only the hash (`https://rpc.flashbots.net?hint=hash`) and MEV Blocker's full-privacy endpoint (`https://rpc.mevblocker.io/fullprivacy`) |
| Base, Arbitrum, Robinhood Chain | The usual way | None: their sequencers order transactions, and they have no public mempool to watch |

**Sources (read 25 November 2026):**
- BNB Chain's MEV user guide (docs.bnbchain.org, "BSC MEV, User Guide",
  dated 29 May 2026) lists 48 Club's, BlockRazor's, PancakeSwap's and Merkle's
  privacy RPCs as free. It gives the average time to inclusion through them as
  about 4 to 5 seconds.
- 48 Club's page (docs.48.club/privacy-rpc) says transactions go to its
  Puissant builder's private mempool without being broadcast publicly.
- BlockRazor's page (blockrazor.io/rpc/bsc) says its full-privacy mode needs
  no key, forwards transactions directly to builders, protects against
  reverts, and shares nothing with searchers. BlockRazor's other modes share
  transactions with searchers for backruns and refund part of the profit to
  the sender. Here that would be RektBull's executor, not the user, so they
  aren't used.
- Jito's low-latency send docs (docs.jito.wtf/lowlatencytxnsend) cover the
  send itself:
  - `bundleOnly=true` sends a transaction as a single-transaction bundle with
    revert protection.
  - Bundles must tip at least 1,000 lamports, in the same transaction as the
    work, and never to a tip account taken from a lookup table.
  - The limit is one request a second from an address.
  - There are 8 tip accounts (`getTipAccounts`; RektBull uses its pinned copy,
    `JITO_TIP_ACCOUNTS`, never a list read at the time), plus a tip floor
    (`bundles.jito.wtf/api/v1/bundles/tip_floor`) of what landed bundles paid.
  - The limit is per region (read again 21 December 2026: "1 request per
    second per IP per region"), across 8 regional block engines. The tip floor
    that day: 25th percentile 1,012 lamports, median 1,608, 75th 5,142, 95th
    199,815.
- Helius Sender's docs (helius.dev/docs/sending-transactions/sender,
  sender-swqos-only, mev-protect and the sendTransaction reference, read
  21 December 2026):
  - Endpoint `https://beta.helius-rpc.com/fast?api-key=…`, any Helius plan
    including the free one; Sender uses no API credits.
  - Its staked-only route (`swqos_only=true`) needs a tip of at least 0.000005
    SOL (5,000 lamports) to one of its 10 tip accounts, in the same transaction,
    and a compute-unit price instruction. Its full route (Jito and other
    pathways at once) needs 0.001 SOL a transaction.
  - `mev-protect=true` routes away from validators linked to sandwiching, with
    no change to tips; Helius says the effect on landing is negligible.
  - At most 5 transactions a second per project at first, rising with the tips
    paid in the last 7 days (25 a second from 3 SOL).
  - `maxRetries: 0`: the sender resends; a 200 doesn't mean it landed.

- Flashbots Protect's settings guide (docs.flashbots.net/flashbots-protect/settings-guide, updated 23 November 2026, read
  24 December 2026):
  - By default, transactions are "only forwarded to the Flashbots block builder", are "retried for 25 blocks", and
    "Reverted transactions are not included on chain".
  - The `hash` hint alone is full privacy: "To use full privacy mode, share this hint and this hint alone". Without it,
    the default shares the `hash` and `default_logs` hints with MEV-Share searchers and pays 90% of the refunds to
    `tx.origin`. Here that would be RektBull's executor, not the user, so only the hash is shared.
  - Its `/fast` mode shares with every registered builder and gives full transaction details to searchers inside TEEs,
    so it isn't used.
  - Its rate-limit page lists no limit for `eth_sendRawTransaction`, and none of its pages asks for a key.
- MEV Blocker's transaction endpoints (docs.mevblocker.io/reference/api/transaction-endpoints, updated 18 November
  2026, read 24 December 2026): `/fullprivacy` is "Maximum privacy, no rebates. Transactions are simulated in a pending
  block." Its other endpoints pay rebates (by default to `tx.origin`) or share for backruns, so they aren't used. Its
  docs moved there from docs.cow.fi after it was acquired.
- On Ethereum the grace before the usual way is `PRIVATE_SEND_GRACE_MS_ETHEREUM` (60 seconds, five blocks), not 12
  seconds. Each relay's builders win only some of the blocks, and the usual way is the public mempool the relays are
  there to avoid. It is on for DEX budgets, the only automatic trades RektBull sends on Ethereum. It is the wait for a
  relay holding the transaction: one sent only the usual way (no relay configured, so recorded as sent publicly) that
  has to be sent again waits the usual 12 seconds, as on any chain (#238 review).

PancakeSwap's and Merkle's pages didn't load when checked, so neither is a
default. Any privacy RPC can be added with `MEME_PRIVATE_SEND`.

## How a fill is sent

**BNB Chain:**
1. **Nonce.** The executor's nonce is the higher of two numbers:
   - the chain's own count;
   - one past the last fill still out there that this account signed (one a
     previous executor signed, still followed after a change of key, holds
     that account's nonce, not this one's).

   The chain's public RPC can't see transactions it was never sent, so the
   service counts them itself. Each nonce is recorded with its fill
   (`meme_order_fills.nonce`).
2. **Send.** The signed fill is recorded first, as before, with the signed
   transaction itself (`raw_tx`, which holds nothing secret). It then goes to
   every privacy RPC at once. The relays that took it are recorded (`relays`).
   It's one signed transaction, so only one copy can land.
3. **If every relay refuses,** it's sent the usual way at once (`public_at`).
   A budget buy isn't: not under RektBull's emergency stop (read again after
   the wait on the relays), nor a copy buy past its deadline. If every relay
   plainly refused it, it's marked failed (its nonce free again), unless the
   confirmation pass has already sent it or put a no-op at its nonce. If a
   relay didn't answer plainly, it may hold the buy: the buy stays tracked,
   and the confirmation pass puts a no-op at its nonce after the grace period.
   An order fill is held the same way under the stop, which holds every
   fill: failed if every relay plainly refused it, kept otherwise. If the
   usual way can't be reached here, the trade or fill stays tracked and due
   a retry (`public_retry`), as in the confirmation pass. A trade the usual
   way refuses is never failed while a no-op is out at its nonce. A DEX
   budget trade (Ethereum's private route among them) that no relay took but
   one didn't answer plainly about isn't sent the usual way here at all: that
   relay may hold it, and the public mempool is what the relays keep it from.
   It stays tracked, and the confirmation pass sends it the usual way after
   the grace period, or puts a no-op at its nonce (#238 review). A meme
   budget trade the usual way refuses here after a relay that didn't answer
   plainly isn't failed (that relay may hold it): a no-op is decided in its
   place (`noop_due`), signed and sent by the confirmation pass. Nor is a
   budget trade sent the usual way here once the confirmation pass has
   decided a no-op in its place meanwhile, nor by the confirmation pass
   once its sender has. "Already known" and "nonce too
   low" count wherever the node's reply puts them (ethers often reports it
   inside the error), and only the send's own error counts as a refusal: a
   database write after a send that worked never fails the trade.
4. **If it hasn't landed after `PRIVATE_SEND_GRACE_MS` (12 seconds; on Ethereum
   `PRIVATE_SEND_GRACE_MS_ETHEREUM`, 60 seconds),** the same
   signed transaction is sent the usual way as well. It has the same hash and
   nonce, so it still lands once at most. The trade service runs every 15
   seconds, so in practice that's the next pass.
5. **If the usual way refuses it too** (not "already known" or "nonce too
   low", which mean it's out there or it landed), it can't land. Nor can the
   executor's later fills on that chain, whose nonces come after it. They are
   all marked failed with the reason and filled again, with fresh nonces, in
   the same pass (only the same account's: another executor's fills have
   nonces of their own). A node or relay may still hold one of them and land
   it once the fill again at its nonce fills the gap. That can't harm anyone:
   the router never fills more than the order signed, and its read-back
   records what was filled. For 30 minutes each such fill's receipt is read
   again at every pass (`recheck_until`), and one that landed is recorded as
   any fill is: its delivery, the user's alert and its Points rebate, once.
   If the chain's RPC can't be reached at all (no reply, a timeout, a server
   error), that isn't a refusal: it says nothing about the transaction, which
   the relay may have landed. It stays sent, and is sent the usual way again
   at the next pass (`public_retry`) while it's under 30 minutes old, until
   its receipt, the node's own reply or the 30-minute limit settles it
   (`unreachable` in `src/trade/privateSend.js`; the same for Meme Budgets'
   and DEX Budgets' trades). Past 30 minutes it's never sent again. A
   receipt that can't be read (the RPC unreachable, or any other error in
   its place) settles nothing that pass: not landed, not unseen, and that chain's other trades wait for the
   next pass. Each pass reads up to 100 trades per chain, so a chain that
   can't be reached holds up no other. Each send the usual way, the first
   or a retry, is a new send (the relays may never have taken it), so
   RektBull's emergency stop (`auto_trading`), read at each send rather than
   once a pass, holds it: no buy and no order fill is sent the usual way
   while it's on (a budget's sale is, like every exit). Nor is a copy buy
   sent the usual way past its own deadline (`not_after`, the same one its
   sender keeps to), nor a fill that an earlier fill's refusal has just
   failed in the same pass. An attempt is claimed with `public_retry` set,
   cleared only once its outcome is recorded (a refusal's too: the failure,
   or the no-op in its place), so one cut short (the worker stopped
   mid-send, or mid-way through recording a refusal) is tried again at the
   next pass rather than taken as sent. A budget buy held that way gets a no-op in its place: a 0-value
   transfer from the executor to itself, at the buy's nonce, with a higher
   fee (`noOpFor` in `src/trade/privateSend.js`), sent the usual way at each
   pass while the buy is under 30 minutes old. A budget trade the usual way
   refuses (a first send or a retry) gets the same no-op rather than being
   failed at once: a relay may still hold it, and the executor's later
   trades may already be signed above its nonce. Once there's a no-op, it's
   sent again at each pass until it or the trade lands. One not mined 10
   minutes after it was signed is re-signed at the same nonce with a higher
   fee (30% up, and at least the network's own), recorded before it's sent,
   the one it replaces kept (`noop_prev`: either may be the one mined, so
   each is read for a receipt). Never above the chain's ceiling
   (`NOOP_MAX_FEE_GWEI_<CHAIN>`: 60 gwei on Ethereum, 10 on BNB Chain, 2 on
   Base, 1 on Arbitrum and Robinhood Chain by default; the executor's own trades
   have the same ceiling, below) and only when both fees
   rise the 10% a node needs; at the ceiling, the owners are told (at most
   once a day per chain and nonce) how many of the executor's trades wait
   behind it, and the last one is sent as it is. This goes on for up to 2 hours,
   and after that until the account's mined count is past its nonce: a
   signed no-op can still land, so its nonce stays held. Even then, the
   trade's receipt is read once more before it's failed, in case the trade
   itself landed between the two reads. A count that can't be read (any
   error) settles nothing that pass, like a receipt. A relay may still hold the
   buy, and only one of the two can land. Either way the nonce is used, so the
   executor's later trades, exits included, aren't held behind it. Once the
   no-op lands, the buy is failed and its position read back. A budget trade
   sent privately (or the usual way) that isn't seen in 30 minutes gets the
   same no-op rather than being failed with its nonce unused (a gap the
   executor's later trades would wait behind). The no-op is only ever
   signed by the account that signed the trade: with another executor now,
   there's none, and the trade is failed as before (a buy held by the stop or
   its deadline too, rather than left sent). One that can't be signed
   this time (KMS or the signature log didn't answer) keeps the trade, and the
   decision (`noop_due`): it's signed and sent at the next pass. Past 2 hours
   the rule is the same whether or not a no-op was ever signed: the trade is
   failed only once the account's mined count is past its nonce, and until
   then the no-op is signed (if it still couldn't be) and sent, so even KMS
   down for hours never leaves a gap that later trades already queued behind
   it wait on. A budget trade's nonce comes after every trade of its
   executor sent privately or the usual way and still out there, whether or
   not the chain's trades go to the relays now (one sent privately before,
   or its no-op, may be out at a nonce the node's own pending count can't
   see, and so may one sent the usual way that the node holds behind such a
   gap, queued and not counted). A trade sent only the usual way (no relays
   for its chain) gets `public_at` and `public_retry` just before it's
   broadcast, and `public_retry` is cleared once the outcome is recorded. The
   confirmation pass follows it as it does one sent privately: if the send
   was cut short (the worker stopped first, or the RPC couldn't be reached),
   it's sent again (the same signed bytes) while under 30 minutes old, or,
   for a buy past its deadline or under the stop, a no-op is put at its nonce
   instead; one not seen in 30 minutes gets a no-op at its nonce rather than
   being failed with that nonce perhaps still held. So its nonce is never
   left a gap that later trades and exits wait behind. One recorded but never
   marked (its sender stopped before that) leaves its nonce to the next. A no-op
   that lands fails its trade even if the position can't be read back that
   pass (it's read again later). It counts only
   its own trades still out there: one a previous executor signed holds that
   account's nonce, not this one's. `public_at` is set at the first attempt the
   usual way and never cleared, so it always means the transaction may be
   out there: a copy's sender that finds every relay refused it past its
   deadline marks it not sent only while `public_at` is empty and no no-op is
   out at its nonce (`noop_tx`): that no-op may still land.

**Solana** (order fills, and the budgets' buys and sales: copies, snipes and their exits):
1. **Tips.** The transaction gets a SOL transfer from the executor for each
   route it goes through, each to a tip account named in the transaction
   itself, never taken from a lookup table:
   - **Jito:** one of its 8 tip accounts, at random. The tip is what bundles
     that landed lately paid (Jito's tip floor, read at most once a minute):
     the 75th percentile for a stop-loss, a Meme Watch exit, and every budget
     buy or sale but a take-profit (copies and snipes are races, exits must
     land); the median for the rest. Always between Jito's minimum of 1,000
     lamports and `SOLANA_JITO_TIP_MAX_LAMPORTS` (200,000 lamports, 0.0002 SOL,
     by default).
   - **Helius Sender,** while `HELIUS_SENDER_URL` is set: one of its 10 tip
     accounts, at random, `SOLANA_SENDER_TIP_LAMPORTS` (5,000 lamports, Sender's
     minimum on its staked route, by default). The priority price is then at
     least 1 micro-lamport a unit, since Sender refuses a transaction with no
     compute-unit price instruction.
   - RektBull's executor pays them, like the network fee, and only if the
     transaction lands: a failed one reverts its tips. Both are paid when it
     lands, whichever route landed it.
2. **Send.** The same signed transaction goes to both at once:
   - **Jito,** as a single-transaction bundle, to the regional block engine
     free soonest (Jito allows one send a second from an address in each of
     its 8 regions), held for that send at once so sends at the same moment
     take different regions. A region that says it's rate limited is passed
     over for the next free one, once. If none is free within 300 ms, the
     transaction doesn't wait: it goes the other ways.
   - **Helius Sender's staked route** (`swqos_only=true`, `mev-protect=true`).
   - If the tips would make the transaction bigger than Solana's 1,232 bytes,
     it carries Jito's alone, else Sender's alone, else none (the usual way).
   - The tip goes only to one of Jito's 8 pinned tip accounts (`JITO_TIP_ACCOUNTS`), the same list as the
     trades users sign, never one a block engine names (trade service second audit, TS-6).
   - A tip account in a lookup table the transaction uses is masked in place
     (by the table's own address), never removed, so every other account
     keeps its index in that table: the chain reads the index.
3. **If neither takes it,** it's sent the usual way at once (`public_at`,
   noted once the RPC took it). Not a budget buy while RektBull's emergency
   stop (`auto_trading`) or the sniper's pause is on, nor an order fill while
   the stop is on, read again just before. Then, if a route was tried, it may
   have taken the transaction without saying so (no answer, a timeout), so
   it's kept to be confirmed until its blockhash expires, but its signed bytes
   are dropped (`raw_tx` emptied) and it's never sent the usual way; if none
   was tried, nothing went out and it's failed as not sent. A budget sale is
   sent all the same (exits run under them).
4. **If it hasn't landed after the grace period,** the same signed transaction
   (same signature, so it lands once at most) is sent the usual way as well.
   The budgets keep their signed transaction for this (`sol_budget_trades.raw_tx`)
   as order fills do. `public_at` is set only once the RPC took it, so a worker
   stopped first, or an RPC that can't be reached, leaves it to the next pass.
   A pass sends its resends all at once and waits on them at most 3 seconds,
   so a slow RPC never holds up the rest of the pass (its exits, the trade
   loop); one cut short is due again next pass. Not, ever:
   - a budget buy or an order fill seen under what holds it (above): its bytes
     are dropped then, so it isn't sent once that's lifted either. A row can't
     tell whether a relay ever had it (one the sender recorded and stopped
     before sending looks the same), and what the stop held isn't sent after
     it. It still lands if a relay had it.
   - a budget sale whose position has closed, or was opened again (the same
     row, a later `opened_at`), since the sale was decided: that exit was
     decided for the position before.

   The blockhash expiry still applies as before.

**Why both.** Jito reaches only Jito's validators (most of the stake, not all),
and a bundle waits for the next Jito leader. Sender's staked route reaches the
leader whoever it is, through staked connections, which is what keeps a
transaction from being dropped when Solana is busy. Jito's bundle has revert
protection (a fill that would fail doesn't land and costs nothing); through
Sender a fill that fails onchain still pays its network fee (about 0.00001 to
0.00002 SOL), never its tips. MEV Protect keeps it away from validators known
for sandwiching, and the user's floor or limit holds either way.

**What it costs** (the executor's SOL, only on transactions that land): Jito's
tip (about 1,600 lamports at the median and 5,100 at the 75th percentile on
21 December 2026) plus Sender's 5,000 lamports: about 0.00001 SOL a trade. At
1,000 trades a day that's about 0.3 SOL a month, $30 to $60 at a SOL price of
$100 to $200. Sender's full route (0.001 SOL a trade, $3,000 to $6,000 a month
at that volume) isn't used.

**Never a reason to wait.** A relay or Jito being down, refusing or slow
never holds an exit. The fallback is the usual way, which is what every fill
did before this. The user's floor or limit protects them the same either way.

**Every call is counted** (`usage.track`: `private-send:<host>`, `jito` and `helius-sender`), and a refusal in
Jito's or Sender's reply counts as an error there, so the Services screen shows a route that refuses every fill even
while another lands them. What's logged or kept from Sender's reply has its URL and key taken out (the key is in
`HELIUS_SENDER_URL`).
Jito's tip floor is cached (`lib/cache`); its tip accounts aren't read at all (pinned, above).

## The executor's fee ceiling (EVM)

The executor's own trades on EVM chains (budget buys and sales, meme order fills) never pay more per gas than the
chain's ceiling (`privateSend.capTradeFee`, trade service second audit, TS-5): `EXECUTOR_MAX_FEE_GWEI_<CHAIN>`, else
the no-op's (`NOOP_MAX_FEE_GWEI_<CHAIN>`, 60 gwei on Ethereum, 10 on BNB Chain, 2 on Base, 1 on Arbitrum and Robinhood
Chain). What the RPC filled in is lowered to it (a priority fee never above the most per gas), so a bad or lying
endpoint can't drain the executor's gas money. When the node's own price now (`eth_gasPrice`) is over it, nothing is
signed: the trade waits (budget exits included) and the owners are told, at most once a day a chain. If the fee is
real, raising the ceiling lets them pay it.

## Trades you sign (your tip, on Solana)

On the Trade desk, a Solana trade the user signs can carry a tip of the user's own (settings: *Solana tip for trades
you sign*, `send_tip_lamports` and `send_tip_route` in `trade_settings`). The user chooses whether to tip, how much,
and through which route; RektBull never tips for them and never takes any of it.

- **The tip.** Per route, 0 (none, the default) or 1,000 lamports (Jito's minimum) to 10,000,000 (0.01 SOL,
  `USER_TIP_MAX_LAMPORTS`); Helius Sender takes at least 5,000. Route: Jito, Helius Sender, or both (each paid; the
  page shows the total). It's a plain SOL transfer from the user's wallet, in the trade's own transaction, to one of the
  route's fixed tip accounts (`JITO_TIP_ACCOUNTS`, Jito's 8 from docs.jito.wtf/lowlatencytxnsend, read 21 December
  2026; `SENDER_TIP_ACCOUNTS`), never to RektBull and never through a lookup table. A transaction that fails is undone
  whole, the tip with it: it's paid only if the trade lands and succeeds (the network fee is paid either way, except
  through Jito, where a failing trade isn't included at all). With Sender, the transaction's compute unit price is at
  least 1, as Sender requires.
- **Only with a wallet that signs without sending** (Wallet Standard `solana:signTransaction`: Phantom, Solflare).
  The page then asks the wallet only to sign, after the signing guard checks the transaction (`public/guard.js`: a SOL
  transfer only to those tip accounts, at most 0.01 SOL each, one per route, and only for the Trade desk's trade with
  your tip (`RB.solSign(…, { tips })`): on any other page a tip account is just another wallet, refused). It posts the signed transaction to
  `POST /v1/trading/proposals/:id/send`. A wallet that can only sign and send gets no tip, and the preview says so.
- **Only the tip you saved in this browser.** When you save your settings on the Trade desk, the page keeps the tip as
  you typed it (`localStorage` `rb_tip`: amount and route), not as the server answers it. A trade whose tips aren't
  exactly that amount, on the route(s) you chose, isn't sent to the wallet: the trade is cancelled and the page asks
  whether to send it without a tip instead, the usual way (prepared again without `sign_only`, so the wallet sends it
  itself), so a trade, a sale included, is never stuck on a tip this browser doesn't know. That's checked before a
  first buy's exits setup too, so nothing is paid for a trade the page refuses (and again after it, in case the saved
  tip changed meanwhile). The guard checks the same (`tips` is that saved tip: each tip transfer must be its amount, to a route it names), so
  an API that slipped a tip in (another amount, a route you didn't choose) gets no further than the page. A tip set on
  another device needs saving once in this browser, and the settings say so until it is. And if your tip changed after
  the check you looked at (a settings change in another tab), the trade isn't sent to the wallet: the new tip is shown
  in the check, and you click again.
- **RektBull sends only what it prepared.** `/send` takes the signed transaction only for the account's own approved
  trade with a tip, only if its message is byte for byte the one RektBull checked and simulated
  (`solana.checkSigned`), signed by the trade's wallet (Ed25519, checked). A wallet that changed it (some add their own
  fees) gets a refusal, and nothing is sent. Then it goes to each route the trade tips (`privateSend.sendSolana`:
  Jito as a single-transaction bundle, Sender's staked route), and the usual way at once if every one refuses it.
  A route that gives no answer (a timeout, a dropped connection, after the request went out) may have taken it, so it
  isn't a refusal: the trade waits for the grace period (`via: 'waiting'`) as below, rather than going where everyone
  can see it. A refusal in the route's reply, an HTTP error, or a connection that never opened is a refusal.
- **Marked sent before it goes anywhere.** The trade is marked sent (`submitted`, with its signature) before RektBull
  sends it, so it can't be cancelled while it goes, and the confirmation worker follows it whatever happens next (it's
  marked failed if it isn't seen onchain within 30 minutes). Then `sent_via` (`jito`, `sender`, `jito+sender` or
  `public`) and `sent_at`. If the sending fails (no route and no node takes it), the answer says so and the trade stays
  sent: the page sends it again (up to 3 tries, then the error), and a repeated send goes to the routes again, the same
  transaction, which lands once. A repeat after a route took it never goes the usual way before the grace period, and
  its answer gives what's left of it. Nor does a repeat that no route takes when nothing recorded the first send's
  answer (it stopped after a route took it, before writing that down, or it's still on its way): a route may have it,
  so the repeat answers `via: 'waiting'` with what's left of the grace period from when it was marked sent, and goes the
  usual way only after it, and only if it hasn't landed. Only a trade's first send, when every route refused it, goes
  the usual way at once.
- **The usual way too, after the grace period.** If it hasn't landed after `PRIVATE_SEND_GRACE_MS`, the page sends the
  same signed transaction once more with `public: true`, and RektBull sends it the usual way (`sent_via` gains
  `+public`). The server checks both itself: before the grace period from `sent_at` it refuses (425), and if the
  signature is already onchain (`getSignatureStatuses`) it doesn't send it (`via: 'landed'`). The page tries again
  after a failure (up to 6 times, waiting 2 to 16 seconds) while the trade is still sent and not settled. It's the same
  signature, so it lands once at most. (The page holds the signed transaction, so a restart of the server loses
  nothing.)
- **Jito's rate limit is shared.** These sends use the same regions, one request a second each, as the executor's
  fills: a user's send waits at most `JITO_WAIT_MS` for a free region and otherwise goes through Sender or the usual
  way at once.
- **Too big with the tip:** with exits in the same transaction (Solana's 1,232 bytes), the tip is left out first,
  saying so, and the exits kept, whether it's too big as first built or once its compute unit price is set (which can
  add the price instruction).

## Settings

- **`MEME_PRIVATE_SEND`:** JSON, chain to privacy RPC URLs, e.g.
  `{"bsc":["https://rpc.48.club","https://bsc.blockrazor.xyz/fullprivacy"],"ethereum":["https://rpc.flashbots.net?hint=hash","https://rpc.mevblocker.io/fullprivacy"]}`
  (the default).
  Use `{}` for none. Only `https://` URLs count.
- **`SOLANA_JITO_URL`:** Jito's block engines, comma-separated. By default all
  8 regions, in this order: New York, Salt Lake City, London, Dublin, Amsterdam,
  Frankfurt, Tokyo, Singapore. Once the region is chosen (docs/DEPLOY.md,
  "Choosing the region"), set it with the nearest first. Use `off` for
  none.
- **`SOLANA_JITO_TIP_MAX_LAMPORTS`:** the most one fill tips Jito (default 200,000).
- **`HELIUS_SENDER_URL`:** Helius Sender's endpoint with RektBull's Helius key
  in it (`https://beta.helius-rpc.com/fast?api-key=…`). A secret: the
  environment's secret settings, never the repo or chat. Set on the trade
  service (fills, budget copies) and on the API (the Trade desk's tips, which
  the API prepares and sends). Unset (the default), Sender isn't used: on the
  API, a Trade desk tip on Sender is left out, and the preview says so.
- **`SOLANA_SENDER_TIP_LAMPORTS`:** Sender's tip (default 5,000, never less).
- **`PRIVATE_SEND_GRACE_MS`:** how long a private fill has to land before it's
  also sent the usual way (default 12,000).
- **`PRIVATE_SEND_GRACE_MS_ETHEREUM`:** the same on Ethereum (default 60,000).

Unset, they're on wherever real fills can be sent: production
(`NODE_ENV=production`, as the Dockerfile sets it), or a KMS executor key for
that chain (`KMS_MEME_EXECUTOR_KEY_VERSION` for BNB Chain,
`KMS_SOLANA_EXECUTOR_KEY_VERSION` for Solana), as a local Docker Compose run
with real fills would have (the budgets' executor key,
`KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION`, counts for BNB Chain too). Anywhere
else uses none, so tests and development never reach these services. Anyone
running real fills outside production who wants them sent the ordinary way
sets `MEME_PRIVATE_SEND` to `{}` and `SOLANA_JITO_URL` to `off`: otherwise the
signed fills go to 48 Club and BlockRazor (BNB Chain), Flashbots Protect and MEV Blocker (Ethereum), or to Jito, with a tip
of at most `SOLANA_JITO_TIP_MAX_LAMPORTS` (Solana), first.

None of these is a secret but `HELIUS_SENDER_URL`. No key is needed for the defaults.

## Tests

- **`test/solanaTrading.test.js`** (your tip): the transfers to Jito's and Sender's own tip accounts, at the amount
  chosen, in the transaction's own keys, with a compute unit price for Sender, shown in SOL and dollars; none for a
  wallet that can only sign and send, none when unset, a route that's off left out saying so, the tip counted in what
  the wallet needs, a sale's tip; a signed transaction sent only if it's exactly the one prepared, signed by the
  wallet; through the API: the setting's bounds, the trade marked sent before it goes to Jito and no longer
  cancellable, a repeated send to the same route with the record unchanged (and, within Jito's spacing, not the usual
  way before the grace period), the usual way refused before the grace period and skipped once it has landed, then
  sent once, the usual way at once when Jito refuses, not when Jito gives no answer (held for the grace period), a send
  no route or node takes kept as sent and sent again, a
  repeat no route takes after an unrecorded send held for the grace period (then skipped once it has landed, else sent
  the usual way once), a trade with no tip refused.
- **`test/signingGuard.test.js`**: on the Trade desk's tipped trade, a tip to a pinned tip account within the cap is let
  through, one per route, only at the amount and on the route(s) saved in this browser; over the cap, another amount,
  a route not chosen, no saved tip, two to the same route, or SOL to any other account is refused, and so is a tip on
  any other page's signature.
- **`test/browser/solanaTip.js`** (in Chromium): the tip set in the Trade desk's settings, shown in the preview,
  signed (only signed) by a stand-in wallet with a real test key, checked by the server, sent to Jito, then the usual
  way after the grace period, recorded as `jito+public`; then the tip changed elsewhere: shown again in the check, and
  on the next click the page asks first: declined, nothing signed or sent and the trade cancelled; agreed, the same
  trade prepared again without a tip and sent by the wallet itself.
- **`test/privateSend.test.js`**: a route that gives no answer is reported as maybe holding it (`unsure`); a refusal, an
  HTTP error, a connection that never opened, or RektBull's own limit is a plain no.

- **`test/memeOrders.test.js`, step 9** (BNB Chain):
  - each fill goes to both privacy RPCs and not the public mempool, with the
    same signed transaction to each;
  - the second fill's nonce comes after the first, which the chain's RPC
    can't see;
  - within the grace period nothing is sent the usual way; after it, the same
    transaction is;
  - when the usual way refuses the earlier fill, both fail and the later is
    filled again at once with a fresh nonce;
  - a fill failed that way that lands after all, within 30 minutes, is
    recorded once (its delivery, the router's filled amount, one alert); past
    the 30 minutes, or reverted, it's read no more;
  - when both relays refuse, the fill is sent the usual way at once.
- **`test/solanaOrders.test.js`, steps 3 and 7:**
  - a stop-loss goes to Jito as a bundle and to Helius Sender's staked route,
    the same signed transaction, tipping Jito's 75th percentile and Sender's
    5,000 lamports from the executor to tip accounts named in the transaction,
    with a compute-unit price;
  - after the grace period, the same transaction is sent the usual way;
  - when Jito refuses a limit buy (tipping the median), it's sent the usual way
    at once.
- **`test/privateSend.test.js`:** the module's own rules:
  - only `https://` relays count;
  - "already known" counts as accepted;
  - the tip's bounds;
  - Jito's 8 regions by default; sends at the same moment take different
    regions, none waits for a busy one, and a rate-limited region is passed
    over for the next;
  - Sender: off until set, https only, always staked-only with MEV Protect,
    never under its minimum tip;
  - both routes at once, either taking it enough;
  - a refusal is reported, not thrown.
- **`test/sniper.test.js`:** a budget trade keeps its signed transaction; one
  sent privately that hasn't landed is sent the usual way after the grace
  period, once.
