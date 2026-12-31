# Perps on Hyperliquid (/perps)

Users trade Hyperliquid perpetuals from **their own Hyperliquid account**. The
money stays in that account, and the user's wallet keys stay in their wallet.
RektBull never receives a key and never relays a deposit, transfer or
withdrawal: those are made on Hyperliquid itself.

Everything is off until switched on: `HL_ENABLED` for the page's trading,
`HL_AUTO_ENABLED` for automatic trading. Viewing markets works either way.

Sources: Hyperliquid's API docs (hyperliquid.gitbook.io/hyperliquid-docs,
read 16 November 2026): exchange endpoint, info endpoint, signing, nonces and
API wallets, builder codes, rate limits. The signing code (`public/hl-core.js`)
is checked against the vectors in Hyperliquid's own Python SDK, by recovering
the signer, so no private key is in the repo. It was also checked against the
public testnet.

## The two kinds of signature

Hyperliquid's trading actions ("L1 actions": orders, cancels, leverage) are
signed for Hyperliquid's own chain id, 1337, which wallets such as MetaMask
refuse to sign. So, as in Hyperliquid's own app:

1. **The user's wallet signs approvals:**
   - `approveAgent` approves a trading key;
   - `approveBuilderFee` approves RektBull's fee.

   These are EIP-712 messages for the wallet's current chain.
2. **An approved agent key signs orders.** Hyperliquid lets an agent place and
   cancel orders and change leverage for the account. It **never** lets one
   withdraw or transfer.

## Manual trading

The Perps page makes a trading key in the browser and keeps it there
(localStorage). The user's wallet approves it for 30 days. The key signs
orders in the browser, and only the signature is sent. "End this trading key"
replaces it with an address whose key the browser throws away at once.

The relay (`src/hyperliquid/relay.js`) passes signed actions on, so the rules
hold on the server:

- **What it carries:**
  - orders: market as IOC with a slippage cap, limit, and reduce-only
    take-profit and stop-loss;
  - cancels;
  - leverage and isolated-margin changes;
  - the two approvals, and only when the signed-in wallet signed them.
- **What it refuses, whatever is signed:** every transfer, withdrawal,
  vault, subaccount, TWAP or referrer action, and actions for a vault or
  subaccount.
- **Trigger orders** (take-profit and stop-loss) must be reduce-only.

## Automatic trading

RektBull's AI agents can open and close positions for a user, within limits
the user sets.

| | Enforced by |
| --- | --- |
| The agent can trade, and can never withdraw or transfer | **Hyperliquid** |
| The approval ends at the expiry the user signed (at most 30 days), or when replaced | **Hyperliquid** |
| Per-trade amount, amount opened per 24 hours, leverage cap, allowed markets, the market risks the user chose: the **terms the user's wallet signs** | **RektBull's signing service, not onchain** |
| The market rules (below): mark against oracle, the outside price, depth, the book's share | RektBull's signing service |
| Immediate-or-cancel, within 0.5% of the mark price (`HL_AUTO_PRICE_BAND_BPS`) | RektBull's signing service |
| Isolated margin, at most `HL_AUTO_MAX_LEVERAGE` (10x by default) and the user's cap | RektBull's signing service |
| Stops and take-profits are reduce-only, and never fire at once | RektBull's signing service |

**The most a user can lose is the margin in their Hyperliquid account.** The
page says this, and that the limits are RektBull's, not onchain. This is the
one exception to CLAUDE.md's rule that session-key limits are enforced
onchain. The owner approved it, because Hyperliquid has no onchain spend
limits for agents.

**When the account's EVM wallet is unlinked** (`src/auth/walletChange.js`), the Hyperliquid grant ends with it, since it
acts in that wallet's own account and the account's next wallet isn't that one. The page first says what ends and asks;
then it ends in the unlink's own transaction, as a revoke ends it (queued orders that weren't sent are cancelled). Its
copy follows stop too. Positions and orders already on the venue stay in that wallet's account there. To remove
RektBull's key on the venue as well, the user stops automatic trading on its page before unlinking.

### The signing service (built 9 December 2026)

The trade service decides what to trade; it can't sign. Only the signing service (`SERVICE_ROLE=signer`, its own
private Cloud Run service, `src/signer/`) can sign with an agent key, and it signs only what the user's own terms and
the market rules allow, on its own reads. So a trade service that's broken or taken over can't trade an account past
what its owner signed.

- **The terms** (`public/hl-core.js` `termsTypedData`, `src/signer/terms.js`): EIP-712 typed data the user's wallet signs
  when they turn automatic trading on, for that grant's agent: the venue (`Hyperliquid Mainnet` or `Testnet`), the
  account, the agent, the end (no later than the approval's), the most per trade, the most opened per 24 hours, the
  leverage cap, the markets (any, or a list), the three market risks they chose (below), and when they signed. The
  domain is `RektBull automatic trading`, version 1, on the chain the wallet is on. Hyperliquid never sees them.
- **Delivery.** The API checks them (`POST /v1/hyperliquid/auto/grant`, or `POST /v1/hyperliquid/auto/terms` to sign
  new ones for an active grant), keeps a copy with the grant (migration 082) and sends them on
  (`POST /internal/signer/hl/terms`). The signing service checks them again (signed by the account's own wallet within
  the last 10 minutes; Hyperliquid shows that account approving the agent and the agent trading for it) and keeps the
  latest the user signed for that agent in its own records (`signer.hl_terms`, migrations in `migrations-signer/`); an
  older set is refused (`older_terms`), at the API too. The grant is marked delivered only by the answer for the terms
  it holds. If they don't arrive, the grant says so, nothing new opens, and the page asks the user to sign again.
- **Which terms are in force.** Every request to sign names when the trade service's terms for the grant were signed
  (`terms_issued_at`); anything that needs terms is refused unless those are the ones the signing service holds
  (`terms_not_current`). Ended terms stop opens and leverage changes (`terms_ended`), never a close, a stop-loss, a
  take-profit or a cancel. What was checked against the terms is signed only if they're still in force at that moment:
  the signature is made in a transaction that holds the terms' row (`termsStill`), so newer terms that arrived during
  the checks refuse it (`terms_not_current`), and newer terms arriving during the signature wait for it. The trade
  service likewise reads the grant's terms again just before asking for a signature: an open or leverage change checked
  against terms the user has since replaced isn't sent (`terms_changed`); new terms are written to the grant before
  they're sent to the signing service.
- **Every signature** (`POST /internal/signer/hl/sign`, `src/signer/policy.js`): the trade service sends the action, the
  account, the agent and its key (`key_id`, a key the signing service keeps sealed, or `key_version`, an HSM key in
  KMS: one of them). The signing service:
  - signs only an order, a cancel or a leverage change, with a nonce of now and `expiresAfter` at most a minute later,
    that passes the relay's rules (`relay.check`, `{ auto: true }`): no transfer, no withdrawal, RektBull's fees only;
  - reads Hyperliquid itself: the account's approved agents (`extraAgents`) and the agent's role (`userRole`);
  - an **open**: needs the stored terms, unended, re-checked as signed and the ones the trade service holds; one
    immediate-or-cancel order with a client id, priced
    within the band of the mark it reads itself; in the terms' markets; the market rules with the user's choices
    (below); at most the per-trade amount and the book's share (exactly; the trade service sizes to 90% of it on its
    own read, so a book that thinned a little between the two reads still passes); the account's leverage on that market read
    (`activeAssetData`) as isolated and no more than the cap; and, under a lock per account (advisory lock 727061),
    within the 24-hour amount by its own ledger (`signer.hl_opens`: each open's notional, then what filled, read back by
    client id once it expired). A client id is signed once;
  - a **close**: reduce-only, immediate-or-cancel within the band. It needs no terms: stopping is never blocked;
  - a **stop-loss or take-profit**: reduce-only market triggers (needing no terms) that don't fire at once, their limit within
    Hyperliquid's own 10% of the trigger;
  - a **leverage change**: isolated, at most the terms' cap and the market's;
  - a **cancel**: only of an order this service signed for that account, in that market: by its client id, as recorded
    when it was signed (`signer.hl_orders`; every automatic order carries one), or by Hyperliquid's order id only if
    Hyperliquid's record of that order names one of those client ids. Never an order the user placed themselves (their
    own stop-loss above all). Cancels need no terms. A client id signed before is signed again only in the same market
    (an exit sent again as it was), so the record always names the market a cancel by it may reach;
  - the leverage cap (the terms', `HL_AUTO_MAX_LEVERAGE` and the market's) applies when terms arrive and at every open
    and leverage change, so lowering `HL_AUTO_MAX_LEVERAGE` holds for terms signed before; closes, stops and cancels go
    on any listed market, so taking a dex off `HL_AUTO_HIP3_DEXES` never strands a position on it;
  - then checks the key is the agent's own and live (a sealed key: its row, not shredded, for this address; an HSM key:
    on the ring and enabled, and not a version recorded as ended, `signer.hl_key_ends`: the trade service records the
    end before it disables a version, and one seen disabled is recorded too, so enabling it again in KMS never brings it
    back), logs the signature (`signer.hl_signatures` and `key_signatures`, before signing) and
    signs: a sealed key is opened only then, with one KMS Decrypt, and dropped after ("The agent keys").
- **Making and shredding sealed keys** (`POST /internal/signer/hl/keys`, `/internal/signer/hl/keys/shred`): the trade
  service asks for a grant's key to be made (it gets back the address) and shredded when the grant ends.
- **Who can call it**: only the trade service's service account can ask for a signature, or for a key to be made or
  shredded (`SIGNER_CALLERS`, checked on
  the ID token Cloud Run verified: `X-Serverless-Authorization` when sent, `Authorization` otherwise, and a request with
  both is refused, since Cloud Run then checks only the first); the API's can only hand over terms a user just signed
  (`SIGNER_TERMS_CALLERS`).
  Production refuses every call while `SIGNER_CALLERS` is unset.
- **Who can sign**: only the signing service's service account can use the wrap key (`KMS_AGENT_WRAP_KEY`) or sign on
  the `hl-agents` ring. For HSM keys, the trade service keeps making, reading and disabling them (a custom role without
  sign or `setIamPolicy`); it has no role on the wrap key.

### Which markets automatic trading opens in

`src/hyperliquid/rules.js`, run by the trade service to size and queue an order, and again by the signing service before
it signs. Two kinds of rule:

**Protections, never waived:**
- the market isn't delisted; it's on Hyperliquid's own perps, or on a HIP-3 dex reviewed for automatic trading
  (`HL_AUTO_HIP3_DEXES`, default `xyz`);
- Hyperliquid's mark and oracle prices agree within the band (0.5%);
- where the same thing trades elsewhere, Hyperliquid's oracle agrees with that price within
  `HL_AUTO_OUTSIDE_PRICE_BPS` (0.5%): coins against Coinbase Exchange's ticker, then Kraken's (`src/providers/exchanges.js`;
  Hyperliquid's thousand-unit markets, kPEPE and the like, × 1,000); stocks on xyz against Kraken's tokenized stock
  (xStocks); xyz's euro against Kraken's EURUSD. However far off, a price that disagrees refuses the open: a listing
  that is another asset under the same ticker is left out only once reviewed (`rules.OTHER_ASSET`: Kraken's LIT is
  Litentry, not Lighter). An outside price that couldn't be read refuses the open too, whatever the user opted into:
  it isn't taken as "no outside price" (nor is a venue that lists the coin but gives no valid bid and ask);
- an order takes at most `HL_AUTO_BOOK_SHARE_PCT` (25%) of the book it would close into within the band (`l2Book`): a
  bigger one is sized down by the trade service (to 90% of that share, on its read), and the order says so; under $10
  it isn't sent.

**Market risks, each the user's own choice** (ticked on the page, each with its risk notice, confirmed once more, and
signed into the terms; `rules.OPT_INS`):

| Opt-in | The market | Its notice, in short |
| --- | --- | --- |
| Thin markets (`thinMarkets`) | Open interest under `HL_AUTO_MIN_OPEN_INTEREST_USD` ($5M; `HL_AUTO_NEW_MIN_OPEN_INTEREST_USD`, $2M, in a market's first week), or average daily volume under `HL_AUTO_MIN_DAY_VOLUME_USD` ($2M) over the days it's been listed, up to 7 | Prices move further on less money; a stop may fill well past its price |
| Markets priced only by their exchange (`exchangePriced`) | No outside price to check against: pre-launch tokens (hyperps), pre-IPO stocks, indexes, commodities, a coin no outside exchange lists | The price can jump, be set wrong, or be settled at a price the exchange chooses |
| Stocks outside market hours (`offHours`) | A stock on xyz while its US market is closed, by Pyth's feed list (`market_hours.is_open`, kept 5 minutes, but an open market counts as closed from the `next_close` it named), or when the hours couldn't be read (an open feed naming no close time included) | The price can jump to wherever the stock opens, past a stop-loss |

Without the choice, an open there is refused before it's queued (`needs_opt_in`), and again by the signing service.
Copy trading and Telegram follow the same terms: a trader's open in a market the user didn't choose isn't copied, and
says why.

**Listing dates.** Hyperliquid's API has no listing date, so a market's first day is its first daily candle
(`candleSnapshot`, `1d`) within the last 8 days; volume is each day's base volume × its typical price
((high + low + close) / 3), averaged over full days.

**Pyth.** Pyth's Hermes prices need a paid API key since 26 August 2026 (an unkeyed request gets 401), so RektBull reads
only Pyth's feed list there (keyless), for US market hours. The prices come from Coinbase and Kraken.

On 9 December 2026, read live: BTC, SUI, UNI, kPEPE and xyz:EUR passed every check; LIT, GRAM, xyz:SP500 and xyz:GOLD
needed the "priced only by their exchange" choice; xyz:NVDA needed "outside market hours" (its market was closed);
FET (mark 0.71% from oracle) and xyz:SKHX (1.24% from Kraken) were refused.

- **The key: one per grant** (see "The agent keys" below). Each grant approves
  an agent key RektBull made for that account alone: kept sealed under a KMS
  wrap key by the signing service (the default), or an HSM key in Google Cloud
  KMS. Only the signing service can use it. Every signature is logged first, in
  the signing service's own records, and matched daily against KMS's audit log.
- **Granting** (`POST /v1/hyperliquid/auto/agent-key`, then
  `POST /v1/hyperliquid/auto/grant`). The page asks for the account's key and
  waits the few seconds it takes to make it. The user's wallet then signs
  `approveAgent` for that key's address under the name "rektbull-auto" with an
  expiry. RektBull checks the address is this account's open key and the
  signature is the signed-in wallet's, sends it to Hyperliquid, and records the
  limits (`hl_auto_grants`) with the key. The plain relay refuses to approve any
  of RektBull's keys, or any agent named "rektbull-auto", so a grant always has
  its limits. A new grant cancels what the old one queued.
- **Orders** (`POST /v1/hyperliquid/auto/intents`) are queued and sent by the
  trade service (`src/hyperliquid/auto.js`). Just before signing, every check
  runs again against the market as it is then. Each signed action also passes
  `relay.check`, so automatic orders follow the same rules as the page. An
  order that waited over 2 minutes is refused rather than sent at a price
  nobody saw.
- **Hyperliquid must name this account as the one the key trades for.** An
  agent's order names no account: Hyperliquid trades it on the account that
  approved the agent. So before signing anything for an account, the trade
  service reads that account's approved agents (`extraAgents`, never cached)
  and the key's role (`userRole`, which names the one account an agent trades
  for). The role weighs 60 (three ordinary reads), so an answer that matches is
  reused for 10 minutes; any other answer is read again at once. If the grant's
  key isn't on the list, its approval has expired, or its role names another
  account or none, nothing is signed: the grant ends, its queued orders are
  cancelled, its key is disabled, and the user is told to approve again. If
  either can't be read, nothing is sent, and the grant stays.
- **The 24-hour limit holds under concurrency.** Queueing checks the limit and
  writes the order under a lock per account (advisory lock 727045), so copy
  trading, Telegram and the API can't each pass the check at once. Just before
  an open is signed, the limit is checked again against what was sent, filled
  or may have filled since.
- **An order whose answer is lost is "unknown", not "failed".** Every order
  carries its intent's id as its client order id (`cloid`). If Hyperliquid's
  answer never comes back after the order was sent, the order is recorded as
  `unknown` and counts against the 24-hour limit at its full amount. Two
  minutes later the trade service asks Hyperliquid for it by that id
  (`orderStatus`): it becomes `done` with what filled, or `failed` if
  Hyperliquid never saw it (every action expires 30 seconds after it's signed,
  `expiresAfter`). A rate limit or a refusal sent nothing, so those stay
  `failed`. The user is told to check their positions meanwhile. An order
  Hyperliquid answered but RektBull couldn't record (its database write
  failed) is `unknown` too, and read back the same way; the stop-loss and
  take-profit it placed are kept on it, so the copy's close still cancels them
  (what it filled comes only from Hyperliquid, never counted twice). A copy's close and the
  close of its rest (above) are recorded in one transaction: both or neither.
- **An open's stop-loss and take-profit are placed even when they weren't at
  first.** Each carries its own client id (`exitCloid`: the first 32 hex
  characters of sha256 of the intent's id and `sl` or `tp`). When an open fills
  but one of them isn't placed (its answer was lost, or the signing service or
  Hyperliquid refused it), the order is marked (`exits_missing_since`) and the
  user is told RektBull is placing it. From 90 seconds later (past the
  first send's `expiresAfter`), each trade-service pass (`restoreExits`, up to
  10 at a time) first asks Hyperliquid for each one by its client id: one it
  has resting, triggered or filled is recorded, never sent twice; one it
  rejected or cancelled isn't sent again under that client id (the user is
  told). The rest are placed, at the size the open filled less what a copy's
  closes took (never more than the position now), from its fill price. A
  stop-loss at or past 90% of the way from the fill price to the liquidation
  price Hyperliquid shows for the position (on isolated margin it's liquidated
  before its loss reaches the whole margin, so a stop near 100 / leverage
  percent may never fire, and one in the last tenth before the liquidation,
  triggered on the mark and closing at the market, may not close it first: a
  buffer) is brought in to that 90% point (`src/lib/liqStop.js`), the user told
  which of the two it was, here and when an open's exits are first placed
  (unless the mark is already past that point while the stop asked for still
  waits: then it's placed as asked, so the position keeps a stop, and the user
  is told so: #264 review 8),
  rounded towards the entry (the other way if that lands on the entry), and
  only strictly between the liquidation and the entry, and the user is told (only once Hyperliquid confirms that
  stop-loss, kept though a take-profit after it fails, and kept when only the take-profit is placed later); with no price tick between them, or that price
  unread (when an open's exits are first placed, it's read for at most 3
  seconds, and only for a stop-loss), it's placed as asked.
  RektBull's pause doesn't hold this up: it only protects a position. Nothing
  is placed, and the user is told why and to set it on the Perps page, when the
  position is gone or on the other side (none is needed), something in that
  market was sold back (bought back, for a short) since the open filled (from
  its own first fill, not from when it was queued) other than a
  copy's own closes (the position held now may not be the one opened: its
  exits, at the old fill price, wouldn't match it), the price has already
  passed the trigger (it would fire at once: close or protect the position),
  the grant or the agent key has ended, the signing service refuses it, or 30
  minutes have passed. Before it stops for any of those, it looks for each by its
  client id once more (a read, nothing signed): one Hyperliquid holds is recorded
  and the user is told it's there and to check it still matches the position,
  not to set it again; one it can't read, the user is told its state is unknown
  and to check (and set it if it isn't there). A copy's are placed until its close has filled in full:
  while a close is queued, being sent or read back they wait (its close cancels
  what's resting), and after a close that failed they're still placed. A
  copy's close cancels its exits by the order ids recorded and, for one not
  recorded (placed late, its answer lost), by its client id: while that can't
  be read the close waits (or, once it has filled, the next passes look again
  and cancel it). A
  read that fails, or no answer, is tried again on the next pass.
- **Pauses.** Pausing Perps (or, for copies, Perps copy trading) in the admin
  panel stops queued opens that haven't been sent yet, as well as new ones.
  Closes are never paused.
- **A close the user asks for directly** (the API's side `close`, Telegram's
  `/close`; not a copy's) that closes the whole position also cancels the
  stop-losses and take-profits still resting of the automatic opens it closed
  (the user's own and the ones RektBull decided, copies' too, for that wallet,
  on that coin and side, filled before the position was read): left resting at
  those opens' sizes and prices, they could close part of a position the user
  opens later. They're found in one read of the account's open orders
  (`frontendOpenOrders`), by order id and, for one placed with its answer lost,
  by client id. What the close covers is recorded on it before it's sent, so a
  close whose answer is lost, or that the service stopped while sending, does
  the same once it's read back as filled in full; one that can't be read or
  cancelled is tried again by the passes below for up to 30 minutes, the user
  told, as for a copy's close. It covers every automatic open on that side
  before it, however long ago it filled, however many there are; they're
  cancelled 20 to an action (the relay's limit), each batch recorded on its
  own. A close that takes only part of the
  position leaves them: they protect what's left (HL2-1).
- **Stopping.** "Stop automatic trading" ends the grant at once, cancels
  queued orders, and has the wallet sign a replacement agent under the same
  name, so Hyperliquid drops RektBull's agent too. An open already being sent
  holds the grant (and a copy's follow) from its last read until its leverage
  change and the open itself are answered: a stop, a follow stopped or a wallet
  change that lands meanwhile waits for that one opening (seconds), and nothing
  is signed once it has, and nothing signed is sent once the hold is lost
  (it's checked again after each signature, just before posting) (HL2-2, as on
  Aster). Its stop-loss and take-profit,
  once it's placed, still are: they only protect it. The admin panel's
  "Automatic trading" emergency stop cancels every queued order and refuses
  new ones. Open positions stay open in every case: the user closes them on
  the page.

**What a stolen KMS key could still do.** It could trade a user's account
badly within Hyperliquid's rules: it could not withdraw or transfer. That's why
the key stays in KMS behind the signing service's account, and why the most a
user can lose is what they keep in that Hyperliquid account. Whoever takes over
the trade service gets no more than the signing service allows: trades within
each user's signed terms and the market rules.

## The agent keys

Hyperliquid trades an agent's orders on the one account that approved it, so
each grant has its own agent address: a key RektBull makes for it alone
(`src/hyperliquid/agentKeys.js`, migrations 079 and 086). Hyperliquid also
"strongly suggests" never reusing an agent address, because signed actions can
be replayed once an old agent's nonces are pruned. Every automatic action also
carries `expiresAfter` 30 seconds out, so none can be replayed later anyway.

**Where the keys are kept** (the owner's call, 13 December 2026: `HL_AGENT_KEY_STORAGE`, fixed per key when it's asked
for; a key keeps its storage after the setting changes):

- **`envelope`, the default.** The signing service generates the key and keeps it only sealed: KMS Encrypt under one
  symmetric HSM key, the **wrap key** (`KMS_AGENT_WRAP_KEY`), which only the signing service's account may use
  (`src/signer/keystore.js`, its own schema: `signer.agent_keys`, migrations-signer/002). Each sealed key is bound (KMS's
  additional authenticated data) to its venue, id and address, so one copied onto another row doesn't open. To sign, it
  is opened with one KMS Decrypt, after the signature is logged, checked against its address, used once and dropped:
  never cached, never written anywhere else. The trade service asks for a key to be made (it learns only the address)
  and shredded; it never sees a key or a sealed copy, and has no role on the wrap key. Taking a key takes both the
  signing service's database and its KMS role.
- **`hsm`, built and idle.** The trade service makes the key in Cloud KMS on the key ring `KMS_HL_AGENT_KEY_RING` (say
  `hl-agents`), as an HSM key (`EC_SIGN_SECP256K1_SHA256`), where the private key never leaves; the signing service
  signs with it in KMS. The owner plans to move Hyperliquid onto it about a month after launch: set
  `HL_AGENT_KEY_STORAGE=hsm` with the ring set up (docs/DEPLOY.md). Keys made before keep working, sealed, until their
  grants end.

What changes between the two: a sealed key exists, for the moment of each signature, in the signing service's memory,
and its sealed copy can be opened by anyone who holds both the signing service's database and its role on the wrap key.
An HSM key never exists outside KMS. Either way only the signing service signs, under the user's terms; the most a user
can lose is the margin in their Hyperliquid account; and an agent key can never withdraw or transfer.

| Rule | Where it holds |
| --- | --- |
| Sealed keys: generated in the signing service, sealed at once under the wrap key, which must be an HSM key; only the sealed copy is kept; every KMS call is checked end to end (CRC32C) | The signing service (`keystore.make`): it refuses a wrap key KMS shows as anything but HSM, and a sealing KMS didn't confirm it received intact |
| Sealed keys: only the signing service's account can use the wrap key (Encrypt and Decrypt); no one else has any role on it; only the signing service's database role reaches `signer.agent_keys` | IAM and the database's roles (docs/DEPLOY.md) |
| Sealed keys: a key opens only on its own row, for its own address, and is opened once per signature, after the signature is logged | KMS (the bound data) and the signing service (`keystore.open`, `signer/policy.js`) |
| HSM keys: made only on the key ring, as HSM keys generated in KMS | KMS; the trade service refuses a version KMS shows as imported, or as anything but an enabled HSM secp256k1 key |
| HSM keys: only the signing service's account can sign with a key on the ring; the trade service's can create, read and disable keys, never sign or change who may; the API and the worker have no role | IAM (docs/DEPLOY.md) |
| No key is ever imported | IAM: no one is given the right to import (`cloudkms.importJobs.create`); the check above refuses a version KMS shows as imported; the daily check alerts on any import on the agent ring or the wrap key's ring. Google has no org policy that blocks import itself; the org policies that exist hold keys to HSM, destruction to disabled keys, and the destroy wait to at least 30 days |
| Only a signed-in account with at least $10 on Hyperliquid gets a key | The API (`POST /v1/hyperliquid/auto/agent-key`) |
| An unapproved key is offered again for 24 hours, not remade (not with under a minute left: granting with it would be refused); at most `HL_AGENT_KEYS_PER_ACCOUNT_DAY` (3) a day per account; at most `HL_AGENT_KEYS_MAX` (500) open at once | The API, under a lock per account and one for the overall cap; the signing service also makes at most `HL_AGENT_KEYS_MAX` sealed keys in 24 hours, whoever asks (one make at a time; a key made counts for the day even once it's shredded, and so does each empty row: an id shredded before it was made, which is refused past the limit, or one `reshred` leaves after a restore, dated when the trade service recorded its key made) |
| A key belongs to one account for good and to one grant: never offered to another account, never approved twice | The database (one address, one grant), checked when granting and before every send; a sealed key's id belongs to the account it was made for |
| Before every send, Hyperliquid must show this account approving the grant's key, and the key trading for this account | The trade service and, before every signature, the signing service (`extraAgents`, `userRole`) |
| A key ends once its grant ends (revoked, replaced, expired or refused by the check above, before an order or when an order is read back), or after 24 hours unapproved: a sealed key is shredded (its sealed copy deleted, its id never made again), an HSM key's version disabled (in KMS, and recorded as ended by the signing service, each whatever the other does: KMS disables it even while the signing service can't be reached, and it counts as done only once both have it). A key shredded or disabled ends its grant. A shred waits for a signature already opening that key (it's opened and signed with while its row is held), so once a shred returns, nothing more is signed with it | The trade service (`retire`), on its next pass, even while automatic trading is off, sealed and HSM keys in their own batches (one service down doesn't hold up the other's), keys made first; one that fails is retried, after the ones not tried yet (so an id never made, refused while the signing service's day is full, never holds up shredding a key that was made). A key shredded or disabled is refused by the signing service (`agent_key_disabled`), and the trade service ends the grant on that answer |
| HSM keys are destroyed only by the owner, with KMS's 30-day wait (restorable until then) | IAM: only the owner has the destroy permission; `scripts/hl-agent-keys.js` |
| Every signature is logged first, by the signing service in its own records (`signer.hl_signatures`, with an HSM key's version, `signer.aster_signatures`, `signer.gmx_signatures`: no other service's database user can write them), and each UTC day is matched against KMS's Data Access audit log, counted from the first key on (so a signature logged just before midnight and signed just after is counted once, not flagged, while a request logged but never signed is no cover for a use KMS logs later): for sealed keys, the wrap key's successful Decrypts against the signatures logged for all sealed keys; for HSM keys, each key's signatures against its own. More uses than signatures, a key on the ring RektBull doesn't know, a key import or a key version enabled again on either ring (Admin Activity log), or a day with signatures on sealed keys (logged before its last 5 minutes, which may be opened after midnight) but no Decrypt in the log, not even a refused one, alerts the owners, as does a day that couldn't be checked. A day that couldn't be checked is checked again on the next pass (up to 7 days a pass, oldest first); checks start from yesterday even before any agent key is made (a stray key or an import during setup is found); a day with more than 50,000 log entries, more than the check reads, is reported as unmatched rather than holding up the days after it (its alert says nothing counted showed signing RektBull didn't ask for, and asks the owners to look rather than stop signing), and since its counts are short, the next day is counted afresh, as a first day is; each day gets its own alert, and one that couldn't be sent is sent again | The worker (`src/hyperliquid/agentKeyAudit.js`), which reads the audit log and has no KMS role, whether or not automatic trading is on, through its own database user (`KMS_AUDIT_DATABASE_URL`): it reads only the signing service's two views of its signatures and writes only its own results (`kms_audit.runs`), which no other service can write, so none can mark a day checked |

**What it costs.** Sealed keys: one HSM symmetric key version for all of them (about $1 to $2.50 a month), and $0.03
per 10,000 Encrypts and Decrypts: next to nothing per account. HSM keys (once Hyperliquid moves onto them): an active
HSM key version costs about $2.50 a month (about $1.00 past 2,000 in an account), billed by the hour, and $0.03 per
10,000 signatures. Google's documentation says only that *destroyed* versions aren't billed, so count a key as billed
until it's destroyed: up to about 31 days in use, then until the owner schedules its destruction, then KMS's 30-day
wait. That's roughly $2.50 a month per account trading automatically, plus about $2.50 per grant for the wait. Run the
clean-up weekly while there are HSM keys:

```bash
node scripts/hl-agent-keys.js projects/$PROJECT_ID/locations/$REGION/keyRings/hl-agents        # what it would destroy
node scripts/hl-agent-keys.js projects/$PROJECT_ID/locations/$REGION/keyRings/hl-agents --yes  # schedule it
```

It runs with the owner's own credentials and schedules destruction of every
agent key whose version is disabled, or still enabled more than 32 days after
it was made (a grant lasts at most 30 days, after at most a day unapproved).

**Shredding, and backups.** Shredding deletes a sealed key from the signing service's live table. Copies of the old row
can stay in the database's backups and logs until they expire (Cloud SQL keeps backups and point-in-time logs for 7 days
by default); someone holding one of those and the signing service's role on the wrap key could open it. Such a key can
trade only an account still approving it on Hyperliquid, until that approval expires (at most 30 days), and never
withdraw or transfer. Stopping automatic trading on the Perps page also replaces RektBull's agent on Hyperliquid with
one nobody holds, once the user signs the replacement (`POST /v1/hyperliquid/auto/revoke`); until they do, the page says
the agent is still approved there. **Restoring the signing service's database** (a backup or a point in time) can bring
back keys shredded since the point it restores to, and lose keys made since, and the trade service doesn't ask again for
a key it has recorded ended. So after any restore, before the signing service serves again, the owner runs
`node scripts/hl-agent-keys.js reshred --yes` (approvals are refused while it runs, never kept waiting: it holds a lock
every approval checks before anything goes to Hyperliquid and again when it's recorded, so none claims a key the
restore lost, nor is charged for one), with their own connections to both databases (`DATABASE_URL` and
`SIGNER_DATABASE_URL`): it shreds again every sealed key the trade service's ledger has ended (the owner's own stops
included, which `shred` records there too), and marks every key the ledger shows made but the restore lost as shredded,
so its id is never made again and its grant ends (the account approves a new key); each such empty row is dated when
the trade service recorded its key made, so it counts against the signing service's day only if that key was made in it.

**No charge for the key.** Approving automatic trading costs nothing beyond the fees on fills above. Each approval's key is kept sealed under the signing service's wrap key (`envelope`), which costs
RektBull nothing per key, so the $3 agent-key fee that paid for an HSM key per approval was removed (the owner's call,
21 December 2026; migration 099 drops its table and columns). Keys stay `envelope` for now. If Hyperliquid moves
onto HSM keys (docs/OPEN_ITEMS.md), each key is a billed KMS key version again, and the owner's plan is a fee with the
move: $3 a month for each approval, paid in RektBull Points, shown before the user approves.

**If a key may be misused.** An agent key can only trade the one account that
approved it: never withdraw or transfer. To stop all automatic signing at once,
remove the signing service's role on the wrap key (sealed keys) and on the
`hl-agents` ring (HSM keys), or disable the wrap key's versions. To stop one
account, shred its sealed key (`node scripts/hl-agent-keys.js shred 0xAGENT --yes`,
with the owner's own connections to both databases: it records the stop in the trade
service's ledger, revoking the grant, before it shreds the key) or disable its
HSM key version in KMS: its next order fails, nothing is sent, and the grant ends
(the order is failed with that reason). The signing service records that version as ended when it finds it disabled,
and never signs with it again, even if it's enabled later.

## From Telegram

The owner's call, 26 November 2026: Telegram commands can open and close
positions, within the user's automatic-trading limits. Code:
`src/telegram/perps.js`, through the bot's webhook (`src/alerts/channels.js`).

| Command | Does |
|---|---|
| `/perps` | The grant, its limits and what's used, and the positions (Hyperliquid's info API) |
| `/long BTC 100 3x sl 5 tp 10` | A long of $100 at 3x, with a 5% stop-loss and a 10% take-profit (both optional) |
| `/short ETH 50 2x` | A short |
| `/close BTC` | Closes the position |
| `/stopauto` | RektBull stops using its agent at once (no signature needed) |

- **Off until switched on.** "Trade from Telegram", in the Automatic trading
  section of the Perps page (`PUT /v1/hyperliquid/telegram`), needs:
  - a Telegram chat linked for alerts;
  - automatic trading on;
  - a signature from the user's wallet in the last 15 minutes (switching it off
    never needs one).

  Before it's switched on, the page says that anyone who gets into the user's
  Telegram could trade within those limits, though never withdraw.
- **Only the chats it was switched on for.** It trades from the chats linked
  when it was switched on (`telegram_trading.chats`, migration 119), while
  they stay linked. A chat linked since gets alerts, and trades only once the
  user switches it on again, as does a chat removed or stopped (`/stop`) and
  then linked again; the Perps page lists which chats trade. Linking a
  chat (like any alert channel) also needs a fresh signature, and tells the
  owner in the inbox and on every channel (web audit 2, WA-1).
- **Every open asks for a tap on Confirm.** It's good for 60 seconds and used
  once (`telegram_pending`, migration 049). It's checked again on the tap.
  Closing needs no confirmation: it's a way out.
- **Through automatic trading.** Each order is an automatic order
  (`hl_auto_intents`, `notify_chat` set). It goes through every limit and every
  check above, and its result comes back to the chat. So does a cancellation, however it happens (the user's stop
  or a new approval, a grant ending, RektBull's pause, the owner's `shred` or `reshred`): a job of the trade service's
  own (`hl_telegram_cancelled`, beside the trade pass, so a slow Telegram never holds up orders) tells the chat once
  (`cancel_notified_at`, migration 089), within the hour; one Telegram doesn't take is tried again on the next run. Results and cancellations go only to a chat still linked to
  the account.
- **The fee.** The user decided the trade, so it carries their own 0.025%, not
  the rates on trades RektBull decides.
- **Regions.** Telegram doesn't say where a user is. So the place recorded on
  their last visit to the Perps page is checked against both region lists
  (`placeBlocked`), as for any automatic order. A pause of Perps in the admin
  panel stops opens; closes still go.

## Copy trading

A user follows any Hyperliquid trader's address. When the trader opens a
position, RektBull opens the same side for the user; when the trader closes
it, RektBull closes the user's copy. Code: `src/hyperliquid/copy.js`, the
Perps page's "Copy a trader" card. The owner approved it on 26 November 2026,
under the same exception as automatic trading.

**It runs on automatic trading.** It uses the same agent approval, and the same
limits enforced by RektBull's trade service, not onchain: per trade, per 24
hours, leverage and markets. Every copy is an automatic order
(`hl_auto_intents`, `follow_id` set) and passes every check above before it's
signed. The most a user can lose is still the margin in their Hyperliquid
account. It starts **off**: `HL_COPY_ENABLED`, plus automatic trading itself.

| The trader | The follower's copy |
|---|---|
| Opens a position in a market they didn't hold, or flips to the other side | Opened at the follower's trade size, up to their leverage cap (never more than the trader's), with their own stop-loss (required) and take-profit (optional) |
| Closes it (or flips) | Closed, but only what the copy filled: never the follower's own added size, and nothing if the copy's own stop-loss or take-profit already closed it (the other, if it still rests, is cancelled). What else reduced the position since the copy filled (from its own first fill, not when it was queued; the follower's own closes, a liquidation; read from the account's fills on the venue: `userFillsByTime` on Hyperliquid, `userTrades` on Aster) counts as closing the copy first, so the follower's own position is never closed. If those fills can't all be read, the close waits |
| Adds to it, or reduces it partly | Nothing |
| Held it before the follow began | Nothing, ever |

- **Not copied, and recorded with why:**
  - a market where the follower holds a position copying didn't open;
  - an open once the price has moved more than `HL_COPY_MAX_DRIFT_BPS` (1%)
    against the follower since the trader's entry (it isn't chased);
  - anything the automatic-trading limits refuse, such as a market that isn't
    deep enough.
- **How the trader is watched.** Their positions are read from Hyperliquid's
  info API (`clearinghouseState`, weight 2). What starts a read:
  - **The trades feed** (`hyperliquid/copyStream.js`, on unless
    `HL_COPY_STREAM=false`). Hyperliquid's public WebSocket pushes every trade
    in a market, each naming its buyer and seller (`users`). The trade service
    subscribes to `trades` in every market copying can open (Hyperliquid's own
    perps that aren't delisted, and the HIP-3 dexes in `HL_AUTO_HIP3_DEXES`,
    from Hyperliquid's own market list every 5 minutes; a dex whose list
    can't be read keeps the markets it had; at most 900
    subscriptions of the 1,000 allowed per IP). When a followed trader is one
    of the two, they're read at once (`copy.readNow`), and the copies' orders
    are sent at once (`auto.sendNow` on Hyperliquid and on Aster) rather than at
    the next trade pass: a copy goes out about a second or two after the
    trader's trade. Tried live on mainnet (19 December 2026): a followed
    address's trade started its read 0.6 seconds after Hyperliquid's own trade
    time, 0.3 seconds of it the wait for the rest of a burst of fills. The
    subscriptions name markets, never traders, so Hyperliquid isn't told whom
    RektBull follows (its per-user feeds would be, and allow only 10 users per
    IP). A subscription's first message, a snapshot of recent trades, is
    skipped, as is any trade over 10 seconds old. Reads are spaced: one trader
    at most every `HL_COPY_STREAM_GAP_MS` (2 seconds; a burst of fills is one
    read, 0.3 seconds after the first), and `HL_COPY_STREAM_READS_PER_MINUTE`
    (60) in all; past that a read waits its turn. One instance streams (a
    Postgres advisory lock); its state is in the shared cache.
  - **The poll**, as the backstop: each trader is read on the trade pass every
    `HL_COPY_POLL_MS` (15 seconds), or every `HL_COPY_BACKSTOP_MS` (30 seconds)
    once the feed has covered them since their last read (each trader from
    the pass that subscribed them, `lib/feedCoverage.js`: one followed since
    is at the poll's pace until it has). The feed is live once
    every market's subscription is confirmed, and stops being live the moment
    the connection drops or goes a minute without a message (it's then opened
    again): every trader is read at the poll's pace until the feed has been
    live since their next read. A copy found by the poll is placed 15 to 30
    seconds after the trader's trade.

  One read of a trader at a time (a lease on the trader's row, `lib/readLease.js`,
  that lapses after 60 seconds if its holder stops; not a lock that would keep a
  database connection for the whole read): the feed's read
  waits for a poll's under way (which may have started before the trade), then
  reads again. A read whose lease lapsed while it ran (its process paused past
  the 60 seconds) writes nothing more: each copy's order and its record are
  queued in one transaction that must still hold the lease (and holds the
  trader's row until it commits), as are the trader's snapshot and a copy
  closed without an order (one closed outside copying, or one whose open never
  filled; only while it's still open), so a later read that took the lease never
  sees a copy queued twice, a copy it opened marked closed, or its snapshot
  overwritten. A read that fails is never taken as a close: the follower's
  stop-loss covers the gap.
- **The copy delay, measured.** Each change seen in a trader's positions is
  recorded (`hl_copy_seen`): how it was seen (`stream` or `poll`), when the
  trader's trade was (the feed's own time), and when RektBull saw it; each copy
  (or skip) names it (`hl_copy_trades.open_seen`, `close_seen`). The admin
  panel's Health tab shows, over 7 days, the median and 90th percentile from
  the trader's trade to the exchange answering the copy's order
  (`copy.delays()`; only orders the exchange answered, done or failed, never
  one cancelled before it was sent), and how many changes the poll found rather than the feed
  (each one the feed missed).
- **The fees.** Copies are trades RektBull decides (`source = 'agent'`): 0.05%
  to open, 0.10% to close at a profit, nothing at a loss (above, "The fees on
  trades RektBull decides"). Following asks for the 0.10% approval first. The
  trader being copied is paid nothing and is told nothing.
- **Sizing a close.** A copy's close names the open it closes (`close_of`).
  The trade service closes at most what that open filled, on its side, less
  what earlier closes of it took. It first asks Hyperliquid whether the copy's
  stop-loss or take-profit filled; if one did, nothing is sent. One that has
  only triggered (an order now, not yet filled: it may fill in part, or not at
  all) isn't taken as a close: nothing is sent, the other still rests, and the
  close waits in the queue until it settles. If anything else sold back (for a
  short, bought back) in that market since the copy opened (the user, or a
  liquidation: any fill but the copy's own closes and exits), nothing is sent:
  what's held now may be the user's own, opened since, and the user is told to
  close it on the Perps page if they want to; the copy's exits still resting are
  cancelled. If the open's
  own outcome is still `unknown` (or an earlier close's is), it's read from
  Hyperliquid first; while Hyperliquid can't say yet (or can't be read at
  all), or the signing service can't be reached, nothing is sent and the close
  waits in the queue, tried again each pass behind orders not yet tried
  (`tried_at`), for up to 30 minutes
  (`COPY_CLOSE_WAIT_MS`); then it fails and the user is told to close the copy
  on the Perps page. An immediate-or-cancel close can fill only part of the
  copy: the rest is queued as a new close at once, up to 5 closes in all
  (`COPY_CLOSE_TRIES`), after which the user is told to close the rest. Once
  the copy is fully closed, its own stop-loss and take-profit are cancelled
  (after the close, so a close that doesn't go through, or goes through only
  in part, leaves the copy protected): left resting at the copy's size, they
  could close part of a position the user holds themselves. A copy's close that
  finds nothing held (the copy already closed, by an exit or outside copying)
  sends nothing, and still looks for and cancels them the same way. A close whose
  answer was lost does the same once it's read back as filled (in both, that cancel is
  recorded with the close, in the same write, so a trade service that stops
  between the two leaves it to the passes below, which look for the copy's
  exits again and cancel any still resting; until the cancel goes through,
  the close tells the user it's under way and to cancel them on the Perps
  page if that note stays, and it becomes the warning below if RektBull stops
  trying; an exit whose
  state Hyperliquid can't give then is taken as still resting and cancelled;
  as before any order, nothing is signed unless the account still lists
  RektBull's agent, and nothing at all once the user has stopped automatic
  trading or while RektBull has paused it). If one can't be cancelled, or
  isn't for those reasons, the close says so and tells the user to cancel it
  on the Perps page, and the trade service's passes (`restoreExits`, from 90
  seconds on) send the cancel again, under the same conditions (while paused
  it waits; once the grant or its agent has ended it stops), for up to 30
  minutes; once it goes through the user is told it was done.
- **A trader's close that can't be queued** for a follower for a passing reason
  (a read or the database; not a refusal, which the copy tells the user about)
  isn't lost: that copy is marked, and each later read of the trader tries its
  close again (that copy, of the side the trader closed, on Hyperliquid, Aster
  and GMX alike) before it copies anything new, until it's queued; the copy says
  why it's still open meanwhile. The trader's snapshot is saved as the read
  found it, so every other follower copies the trader's next moves as usual
  (#271 review). Should the trader hold that coin again by then (a flip, or the
  same side reopened), nothing is opened there for that follower until the old
  copy is closed: no close of it on its way or of unknown outcome (the rest of
  one that filled in part included; on GMX, one waiting for the copy's own
  open to execute: if GMX cancels or fails that open, or it fills nothing, the
  copy is closed, as nothing opened), and the trader's positions there read (a HIP-3 dex that
  couldn't be read waits). Then what the trader holds there is copied, with
  every check an open has. The wait is recorded before the close is queued,
  and ends only once the open is queued or refused: an error in between leaves
  it for the next read. Queueing a close reads nothing of the market (HL2-3).
- **Stopping** (`POST /v1/hyperliquid/copy/follows/:id/stop`) is never blocked.
  Opens the follow queued and hasn't sent are cancelled; one already being sent
  is held to, as above.
  Open copies stay open with their stop-loss, or are closed too if the user
  asks: those closes are the user's decision, so they carry the user's own
  0.025%. When the automatic-trading approval ends, copying stops.
- **Pausing** "Perps copy trading" (or Perps) in the admin panel stops new
  copies and new follows. A trader's closes are still copied. The automatic
  trading emergency stop stops everything, as above.
- **Region blocks** are checked when the user starts copying.
- **No vetting.** RektBull doesn't vet traders. The page shows the trader's
  results from Hyperliquid's `portfolio` figures (perps profit and loss over a
  day, week, month and all time) and what they hold, with the source, and
  says past results don't predict future ones.
- **Limits:** up to 3 traders per account, and at most `HL_COPY_MAX_LEADERS`
  (30) traders watched in all (docs/COST_LIMITS.md).

## Protecting positions (proposals, phase 1)

Decided by the owner on 23 November 2026. RektBull checks the positions a user
already holds against stated rules, and says what's happening in the deep
markets. It never predicts a price or proposes opening a position. Entry
proposals, if ever, come later, after a shadow period with a public scorecard.
The code is `src/hyperliquid/protect.js`.

**Proposals for a position** (`GET /v1/hyperliquid/protect`, the "Protect your
positions" card):

| Rule | Proposed |
| --- | --- |
| The liquidation price is within 5%, or within a typical day's range (the last 24 hourly candles, high to low), whichever is wider. Critical within half of that. | Reduce by half: a reduce-only IOC at no worse than 1% from the mark |
| No stop-loss on the book that would close the position before its liquidation price | A stop-loss for the whole position (reduce-only, at the market when it triggers), 3 typical hourly moves from the mark and never more than 60% of the way to the liquidation price. With no candles: 5%. |
| Funding against the position at 25% a year or more | Facts only: what it costs a day, and since it opened |

- **Every fix is reduce-only.** It can close, never open or add, so region
  blocks and a paused Perps service never stop it.
- **The user signs.** The trading key in the browser signs the proposal's
  orders, as for any order on the page.
- **A proposal is good for 10 minutes and is used once.** Then it's made again
  from the prices then (`hl_proposals`). It's claimed, in one write, before its
  order is relayed, so two requests naming it at once (a double tap, two tabs)
  can't both carry its fee; one refused or failed before anything was placed (a
  check, the relay's rules, RektBull's own Hyperliquid request budget spent just
  then, Hyperliquid's exchange switched off in the admin panel, or Hyperliquid
  refusing or rate-limiting the whole action) gives it back
  (HL2-4). One sent with no answer back stays used: it may have been placed.
- **No AI.** Each proposal's words are written from its facts, and every fact
  names its source. If the candles or open orders can't be read, the proposal
  says so. With open orders unread, it doesn't propose a second stop-loss.

**The fees on trades RektBull decides** (the owner, 26 November 2026). Some
automatic trades are decided by RektBull itself, not the user: the AI's, and
copy trading's (`hl_auto_intents.source = 'agent'`). They carry:

| Order | Fee | Setting |
|---|---|---|
| Opening (or adding) | 0.05% | `HL_AUTO_FEE_TENTHS_BPS` (50) |
| Closing at a profit | 0.10% | `HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS` (100) |
| Closing at a loss | nothing | |

- **Why:** RektBull decides these trades, which is the service the fee pays
  for, and it earns more only when the trade made money.
- **Not on trades the user decides.** An order the user queued for the agent
  to send (`source = 'user'`, from the page or the API), and every order the
  user signs, carry the user's own 0.025%, even when a proposal guided them.
  Trailing stops and limit orders the user set are the user's own.
- **At a profit or a loss:** by Hyperliquid's own unrealized profit and loss
  on the position when the close is sent. A take-profit trigger on a decided
  entry carries 0.10% (it fills only at a profit); its stop-loss carries
  nothing.
- **The approval:** the user's wallet approves 0.10% once, as the most
  RektBull may charge per fill, when they switch on a feature where RektBull
  decides the trades (copy trading asks for it).
  - A decided trade doesn't open without it, and says why.
  - A close never waits for it: it carries the highest of RektBull's rates
    the account has approved, or none. A position can always be closed.
- **Where they may be carried:** the relay accepts the 0.05% only, and the
  0.10% only on reduce-only orders, from the trade service itself
  (`relay.check(…, { auto: true })`). A request from the Perps page can't
  carry them, whatever it's signed with.
- **Points:** decided fills earn their rebate at the rate charged.

**The proposal fee.** An order from a proposal carries RektBull's proposal fee,
`HL_PROPOSAL_FEE_TENTHS_BPS` (50 = 0.05%), instead of the 0.025% on the user's
own orders. Hyperliquid sets the builder fee per order, so this needs no
second builder address.
- **The approval:** the user's wallet approves the higher rate once, as a
  most-per-fill rate. The relay relays a fee approval up to the higher of the
  two rates and no more.
- **Where it may be carried:** the relay accepts 0.05% only on a request that
  names a live proposal of the signed-in account (`proposal_id`), and only when
  every order in it is reduce-only, in that proposal's market. Anything else
  at 0.05% is refused (`wrong_fee`).
- **Opting out:** the page says the user can place the same order themselves
  in the order form, at 0.025%.

**Market alerts** (`GET /v1/hyperliquid/alerts`, open to everyone, the "Market
alerts" card) cover the deep markets only (open interest and 24-hour volume of
$5M or more each):
- funding of 100% a year or more, either way (high at 200%);
- the mark price 0.5% or more from the oracle price;
- open interest up 10% or more in an hour while the price moved under 1%;
- open interest down 10% or more in an hour.

Open interest is compared with RektBull's own snapshots, taken every 5 minutes
by the `hl_markets` job (`hl_market_snapshots`, kept 48 hours). The alerts are
facts, not a call on direction.

**Perps Guard** (the AI agents page, free, every 5 minutes, off until the user
switches it on) runs the same review and alerts each risk once per position.
It alerts again if the risk gets worse (high to critical). Each alert links the
fix on the Perps page. It never trades.

**Capacity.** Perps Guard has its own job (`agents_fast`, every minute, up to
20 accounts a minute), so it doesn't wait behind the other agents.
- **Cost per check:** each account's check reads about 22 weight of
  Hyperliquid's free allowance (its positions and open orders). The market list
  is shared across accounts for a few seconds, and each market's candles for
  5 minutes.
- **What fits:** about 100 accounts at a 5-minute cadence from one server IP,
  alongside page traffic, inside `HL_WEIGHT_PER_MINUTE`.
- **Beyond that,** checks run later rather than failing. A check refused for
  being over the allowance is retried in 5 minutes.
- **To grow past it:** more server IPs, or a paid Hyperliquid info endpoint.

## Entry proposals (phase 2: scored in public before anyone is offered them)

Decided by the owner on 23 November 2026. Phase 1 protects positions users
already hold. This phase proposes opening one, so it's held to a stricter
test: stated rules, scored in public, offered only once the record justifies
it. The code is `src/hyperliquid/entries.js`. No AI is used.

**The rules** run on the 20 busiest deep markets (open interest and 24-hour
volume of $5M or more each), once an hour, after the hourly candle closes:

| Rule | When | Side |
| --- | --- | --- |
| `breakout` | The hour closed beyond the previous 24 hours' high or low, on 1.5 times their average volume or more | The way it broke |
| `funding_fade` | Funding of 100% a year or more one way, and the last 4 hours moved against that crowd | Against the crowd |
| `flush_reversal` | Open interest down 10% or more in about an hour (RektBull's snapshots), on a price move of 3% or more | Against the move |

**Each signal is a full bracket:**
- **Entry:** at the mark price.
- **Stop-loss:** 2 typical hourly moves away, at least 0.5% and at most 5%.
  That distance is 1R.
- **Take-profit:** at 2R.
- **Acting on it:** possible for 15 minutes, while the price stays within
  0.5% of the entry. There's one open signal per market and rule at a time.

**Scoring** (every 15 minutes, from 15-minute candles):
- **What's recorded:** each signal is marked in R at 1, 4 and 24 hours. Its
  final result is the take-profit, the stop, or the close at 24 hours.
- **Which comes first:** scoring starts from the first candle that opens after
  the entry. When one candle reaches both levels, the stop counts.
- **Net of costs:**
  - Hyperliquid's base taker fee (0.045%) and RektBull's proposal fee (0.05%),
    both ways;
  - funding at the rate when entered, times the hours held. This is an
    estimate, and the page says so.
- **Public:** the scorecard is at `GET /v1/hyperliquid/entries` and on the
  Perps page's "Entry proposals" card, by rule, with the latest 20 signals.

**The switches** (admin panel, AI forecasts; both off by default):
- `hyperliquid`: run and score the rules. This is shadow mode: nobody is
  offered anything.
- `hyperliquid_proposals`: offer them, only to users who ask for Hyperliquid
  proposals (the switch on the card).
- **When to offer them:** only once the average R, net of costs, is positive
  over many signals. At 2R it takes winning more than a third of the time,
  before costs, just to break even.

**Offered, a signal becomes a proposal sized for one account**
(`POST /v1/hyperliquid/entries/:id/bracket`):
- **Size:** 1% of the account value at risk at the stop, no more than the free
  margin allows, and at least Hyperliquid's $10.
- **Margin:** isolated, at a leverage that keeps liquidation about twice as far
  as the stop, capped at 10x and at the market's maximum.
- **Refused** when the price has left the band, or when the account already
  holds that market.
- **The orders:** an IOC entry, then a reduce-only stop-loss and take-profit
  (`normalTpsl`), saved for 2 minutes.
- **Signing:** the page sets the leverage, then sends the bracket, signed by
  the trading key in the browser.
- **The fee:** it carries the proposal fee (0.05%), which the relay accepts
  only on exactly those orders. Anything bigger, smaller, or without its stop
  is refused, and each proposal is used once.
- **Opening a position** means region blocks and a paused Perps desk refuse it.

## HIP-3 markets (built 30 November 2026)

The owner agreed on 30 November 2026 to "finish dexes and chains" before referrals, starting with this. HIP-3 markets are
perps that someone other than Hyperliquid deploys on Hyperliquid's own order books: stocks (TSLA, NVDA), gold,
indices, currencies. On 30 November 2026 Hyperliquid listed 10 HIP-3 dexes; the largest, XYZ, had 150 markets.

**What's different about them** (Hyperliquid's docs: HIP-3, asset IDs, fees):
- **Who runs them:** each dex is run by its deployer, who sets its prices (its oracle), not Hyperliquid's validators.
  The deployer stakes HYPE that can be taken if it misbehaves.
- **Margin:** each dex has its own margin, apart from the main Hyperliquid account. It can be in another token.
  XYZ, ABCDEx, Paragon, Markets by Kinetiq and EntropyIO use USDC. Felix, Ventuals and the other Kinetiq dex use USDH,
  HyENA uses USDe, and dreamcash uses USDT0.
- **Fees:** each market carries its deployer's share. Hyperliquid's formula gives the multiple of the usual fee:
  `scale + 1` when the deployer's `deployerFeeScale` is under 1, and `scale × 2` from 1 up. Growth mode
  (`growthMode`) cuts it by 90%. RektBull's builder fee comes on top, as on every perp.
- **Asset ids:** an order names a HIP-3 market as `100000 + dex index × 10000 + its index in the dex`.

**Our builder fee works there.** On 30 November 2026, 824 of 13,962 recent fills sampled on `xyz:` markets carried a
builder fee, read from Hyperliquid's own fill data (`userFills`, `builderFee`).

**What RektBull does:**
- **Which dexes:** only those listed in `HL_HIP3_DEXES`, after review (default `xyz`), and only those margined in USDC.
  A listed dex margined in anything else shows why it isn't traded.
- **Markets** (`markets.hip3`) come from `perpDexs` and each dex's `metaAndAssetCtxs`, kept 10 seconds. They join
  the Perps page's list with a "HIP-3 · XYZ" tag and their facts: the deployer, the fee multiple, growth mode, and
  that the deployer sets the prices.
- **The account:** positions and open orders on each listed dex are read (`clearinghouseState` and
  `frontendOpenOrders` with `dex`) and join the lists. Each dex's margin is shown on its own.
- **Moving margin:** "Margin on HIP-3 exchanges" moves the user's own USDC between their main account and a dex, both
  ways, with `sendAsset`, which the user's wallet signs. The relay carries a `sendAsset` only when:
  - its destination is the signed-in wallet's own address;
  - both ends are Hyperliquid's own perps (`""`) or a listed dex, never spot;
  - the token is USDC;
  - it isn't from a subaccount;
  - it's signed by that wallet.

  It's the one money move the relay carries. The trade service never sends one.
- **Orders, cancels and leverage** may name a HIP-3 market only on a listed dex (the relay's `checkAsset`).
- **Automatic trading on HIP-3 markets** (the owner's call, 9 December 2026): only on a dex reviewed for it
  (`HL_AUTO_HIP3_DEXES`, default `xyz`), under the market rules above. A stock is checked against its tokenized price on
  Kraken and its market hours; an index, a commodity or a pre-IPO stock has no outside price, so it needs the
  "priced only by their exchange" choice. xyz markets are isolated only, and margined in xyz's own margin: the user moves
  USDC there first. Copy trading reads the followed trader's positions on each reviewed dex.
  - Each trader's snapshot records which dexes it covers (`hl_copy_leaders.read_dexes`). A dex read for the first time
    (newly reviewed, or a trader followed before dexes were read) is a starting point, as at a follow: what the trader
    already holds there isn't copied. A dex that couldn't be read (its markets or its positions) is left out of the
    read, never taken as empty: it keeps its last snapshot (no closes, no opens there) while Hyperliquid's own perps
    and the other dexes are still copied. A dex's metadata without its markets and margin token is a failed read,
    never "margined in another token". A follower's own positions on the dex must be read before a copy opens there.
    A follow that starts a trader's first snapshot while a dex can't be read starts without it (the dex isn't in
    `read_dexes`), so the first read of that dex is its starting point; the user is told.
    A follow of a trader whose snapshot already covers a dex that can't be read waits (503): what the trader opened
    there meanwhile would otherwise be copied to the new follower once it's read. Each follow records what the trader
    held when it started (`hl_copy_follows.baseline`), and none of those is copied to it as new. Each stays in the
    baseline until a read that started after the follow has covered its market and been saved (a read started before
    the follow but saved after it doesn't count, nor one that couldn't read that dex); from then on the snapshot holds
    it, and a later reopen there is copied. A dex the follow's read couldn't cover (allowed while the snapshot doesn't
    cover it either) is in the baseline whole (`* dex`): nothing held there is copied to that follow until a read started
    after it covers that dex.
  - The relay refuses a HIP-3 order from the trade service on any other dex (`hip3_not_automatic`).
  - Position checks (proposals) cover Hyperliquid's own markets, and say so for a HIP-3 position.

**Tests:**
- `test/hyperliquid.test.js`:
  - the listed dexes and only those read;
  - a dex margined in another token not traded;
  - the asset ids and the fee multiple;
  - automatic trading only on a reviewed dex;
  - `market()` finding a HIP-3 coin;
  - the account reading each dex's positions, orders and margin.
- `test/hlCopyDexes.test.js`: malformed dex metadata as a failed read; a dex read for the first time not copied; a dex
  that couldn't be read keeping its snapshot while Hyperliquid's own perps are still copied, and copied again once it's
  read.
- `test/hyperliquidApi.test.js`:
  - HIP-3 orders, cancels and leverage on a listed dex only, and from the trade service only on a reviewed one;
  - `sendAsset` signed as Hyperliquid's SDK signs it (`SEND_ASSET_SIGN_TYPES`);
  - carried between the user's own accounts both ways;
  - refused to anyone else, to or from spot, to an unlisted dex, in another token, from a subaccount, signed by
    someone else, or from the trade service.

## The fee

This is a Hyperliquid builder code: 0.025% of each fill by default, level
with Axiom's. Orders from a RektBull proposal carry 0.05% instead (see
above). It's taken by Hyperliquid on fills only, after the user approves it
once. See [PAYMENTS.md](PAYMENTS.md#perps-fees-hyperliquid-builder-code).

## Region blocks

These are set in the admin panel ([ADMIN.md](ADMIN.md#region-blocks)), as
two lists: manual trading, and automatic and copy trading. Both start with
Hyperliquid's own list: the United States and Ontario (its Terms of Use),
plus the places under comprehensive US sanctions.

- **What they stop:** opening positions, leverage changes and new approvals.
- **Automatic and copy trading** needs both lists to allow it, when it's
  switched on, when an order is queued, and before each automatic open: the
  user's place is recorded when it's switched on and on each visit to the
  Perps page (`hl_auto_grants.country`, migration 048). RektBull's servers
  send these orders, so Hyperliquid never sees where the user is.
- **What they never stop:** viewing, cancelling, closing, revoking.

`GEO_COUNTRY_HEADER` must be set before trading is switched on. Without it,
the blocks refuse everyone.

## Settings

| Setting | |
| --- | --- |
| `HL_ENABLED` | Trading on the page (viewing works either way) |
| `HL_NETWORK` | `mainnet` or `testnet` |
| `HL_BUILDER_ADDRESS`, `HL_BUILDER_FEE_TENTHS_BPS` | The fee (PAYMENTS.md) |
| `HL_PROPOSAL_FEE_TENTHS_BPS` | The fee on an order from a RektBull proposal (50 = 0.05%) |
| `HL_AUTO_FEE_TENTHS_BPS` | The fee to open a trade RektBull decides (the AI's, copy trading's): 50 = 0.05% |
| `HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS` | The fee to close a trade RektBull decided, at a profit: 100 = 0.10% (nothing at a loss) |
| `HL_AUTO_ENABLED` | Automatic trading |
| `HL_AGENT_KEY_STORAGE` | Where new agent keys are kept: `envelope` (the default: sealed by the signing service) or `hsm` (in KMS on the ring); a key keeps its storage |
| `KMS_AGENT_WRAP_KEY` | The wrap key sealed agent keys are kept under (an HSM symmetric key; the signing service uses it, the API, trade service and worker only need its name) |
| `KMS_HL_AGENT_KEY_RING` | The key ring HSM agent keys are made on, one per grant (trade service; the worker reads its audit log) |
| `HL_AGENT_KEYS_PER_ACCOUNT_DAY`, `HL_AGENT_KEYS_MAX` | Agent keys an account may ask for in 24 hours (3, on each venue), and open at once across RektBull (500, Hyperliquid's and Aster's together; the signing service's day counts every sealed key it makes, GMX's too) |
| `HL_AUTO_MAX_LEVERAGE`, `HL_AUTO_PRICE_BAND_BPS` | Leverage cap (10), price band (50 = 0.5%) |
| `HL_AUTO_MIN_OPEN_INTEREST_USD`, `HL_AUTO_NEW_MIN_OPEN_INTEREST_USD`, `HL_AUTO_MIN_DAY_VOLUME_USD` | Below these a market is thin, open only to users who chose it: open interest ($5M; $2M in a market's first week), average daily volume ($2M) |
| `HL_AUTO_OUTSIDE_PRICE_BPS`, `HL_AUTO_BOOK_SHARE_PCT` | How far Hyperliquid's oracle may be from the outside price (50 = 0.5%); the most of the closing side's book an order may take (25%) |
| `HL_AUTO_HIP3_DEXES` | The HIP-3 dexes reviewed for automatic trading (`xyz`; each must also be in `HL_HIP3_DEXES`) |
| `SIGNER_SERVICE_URL` | The signing service's URL (trade service and API) |
| `SIGNER_CALLERS`, `SIGNER_TERMS_CALLERS` | On the signing service: the accounts it signs for (the trade service's), and those that may only hand over a user's terms (the API's) |
| `SIGNER_DATABASE_URL` | The signing service's own database role, for its schema `signer` (signing service) |
| `HL_WEIGHT_PER_MINUTE` | RektBull's share of Hyperliquid's 1,200 request weight a minute per IP |
| `HL_COPY_ENABLED` | Copy trading (also needs automatic trading on) |
| `HL_COPY_POLL_MS`, `HL_COPY_MAX_LEADERS`, `HL_COPY_MAX_DRIFT_BPS` | How often a followed trader is read (15000), how many traders are watched in all (30), how far the price may have moved against the follower since the trader's entry (100 = 1%) |
| `HL_COPY_STREAM`, `HL_COPY_BACKSTOP_MS`, `HL_COPY_STREAM_READS_PER_MINUTE`, `HL_COPY_STREAM_GAP_MS` | The trades feed (on unless `false`); how often a trader the feed covers is still read (30000); the feed's reads a minute in all (60); the least time between two of its reads of one trader (2000) |
| `GEO_COUNTRY_HEADER`, `GEO_SUBDIVISION_HEADER` | The load balancer's country and region headers, for region blocks |

## Before switching automatic trading on

1. Create the wrap key, its role, the import-blocking org policy and the
   audit logs (docs/DEPLOY.md, "Hyperliquid agent keys"). Set
   `KMS_AGENT_WRAP_KEY` on the signing service, the trade service, the API and
   the worker. (Moving onto HSM keys later: the `hl-agents` ring and
   `KMS_HL_AGENT_KEY_RING` too, then `HL_AGENT_KEY_STORAGE=hsm`.)
2. Deploy the signing service (docs/DEPLOY.md, "The signing service"), and
   set `SIGNER_SERVICE_URL` on the trade service. Until it's there, the trade
   service signs nothing automatic.
3. Try it end to end on Hyperliquid's testnet first (`HL_NETWORK=testnet`).
4. Fund the builder address with at least 100 USDC on Hyperliquid, so it can
   collect fees.

## Tests

- `test/hyperliquid.test.js`: signing, against Hyperliquid's SDK vectors, plus
  tick and lot rules.
- `test/hyperliquidApi.test.js`: the relay's rules, the fee and region blocks
  through the app.
- `test/hyperliquidAuto.test.js`: grants (with terms: none, another wallet's,
  running past the approval), limits, opting in and out, the price band, the
  fee check, isolated margin, closing, region blocks, the emergency stop and
  revoking.
- `test/hlRules.test.js`: the market rules: protections no choice waives, thin
  markets (and the first-week floor), markets priced only by their exchange,
  stocks outside market hours, the book's share; each check's source.
- `test/hlSignerPolicy.test.js`: the signing service: the terms (whose, how
  fresh, the latest kept), closes signed without terms, every open rule,
  the 24-hour ledger, client ids signed once, triggers, leverage, actions it
  never signs, an agent Hyperliquid doesn't show, a key disabled in KMS.
- `test/hlAutoLimits.test.js`: the 24-hour limit under concurrency, and orders
  sized down to the book's share; an open's missing stop-loss and take-profit
  placed on the next pass (with the same client ids, even while RektBull has
  paused), read back and never sent twice when Hyperliquid took them, and left
  to the user (who's told) once the position is gone, the price has passed the
  trigger, automatic trading has ended, or 30 minutes have passed; one
  Hyperliquid rejected not counted as placed, none on a position reduced since
  the open; a copy's
  waiting while its close is under way, and its close cancelling one that
  landed though its answer was lost (found by client id), waiting while that
  can't be read; a copy's close that closes nothing once something else reduced
  the position since the copy opened; a read-back close keeping its order id.
- `test/hlAutoLimits.test.js` (audit B's findings, against Postgres):
  concurrent queues held to the 24-hour limit, and re-checked at send; a lost
  answer recorded as `unknown`, counted in full and read back by its client id
  at what its fills paid (not its limit price; it stays `unknown` until its
  fills are there), or failed once Hyperliquid shows it was never placed; nothing signed, and the
  grant ended, for an account whose agent list lacks RektBull's; a copy's close
  sized to what the copy filled (a lost copy read back first, the close waiting
  in the queue while it can't be, failed after 30 minutes), a close that fills
  only part of the copy queueing the rest and keeping its stop-loss, its
  stop-loss cancelled once it's fully closed, and nothing once its stop-loss
  closed it (nothing, and nothing cancelled, while it has only triggered); a
  read-back that signs no cancel once the user stopped automatic trading or
  while RektBull has paused it, nor once the agent is gone (the grant ends), the
  cancel then sent again by the next pass once the pause ends (never once the
  grant has ended); a copy's close that couldn't reach the signing service
  waiting in the queue and going out once it can; and stopping a follow cancels
  its queued opens.
- `test/hlAgentKeys.test.js` (one agent key per grant, against Postgres and a
  stand-in KMS that signs with real secp256k1 keys in DER, as KMS does): who
  may ask for a key, the per-account and overall caps, and one key offered at a
  time; keys made as HSM keys, a pending one read later, an imported or
  software one refused and disabled; a key bound to one account and one grant;
  nothing signed unless Hyperliquid's `userRole` names the account (and the
  grant kept when it can't be read); keys disabled when their grant ends or
  after 24 hours unapproved; the overall
  cap held for accounts asking at once; a key disabled in KMS ending its grant;
  a key with under a minute left not granted; and the daily audit-log check
  (each day once, a signature across midnight not flagged, run while automatic
  trading is off, failed days caught up, alerts sent again).
- `test/hlCopy.test.js`: following (the grant, the fee approval, the
  settings), a trader's results, copying opens and closes with their fees, a
  failed read never taken as a close, the price limit, the follower's own
  positions left alone, a flip, pausing, and stopping with and without closing.
- `test/hlProtect.test.js`: the protection rules, the proposal fee only on a
  live proposal's reduce-only orders, the market alerts and Perps Guard.
- `test/hlEntries.test.js`: the three entry rules and their brackets; scoring
  (first to the stop or take-profit, both in one candle counting as the stop,
  nothing before the entry, the 24-hour close, costs in R); shadow, then
  offered; sizing for an account; and the proposal fee on exactly the
  proposed orders, once.
- `test/browser/perps.js`: the page in Chromium, manual and automatic.
