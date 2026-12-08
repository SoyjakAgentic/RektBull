# Payments

Crypto only. Every paid run goes through the same payment gate
(`src/payments/gate.js`), which charges only for runs that succeed.

| Rail | For | Account needed | Code |
|---|---|---|---|
| **x402** | Runs up to about $1, bots, other agents | No | `payments/x402.js`, `payments/facilitator.js` |
| **Credits** | Everything; the main rail on the website | Yes (wallet sign-in) | `payments/credits.js`, `invoices.js`, `watcher.js` |
| **NOWPayments** | Credits or a pass, paid in any coin NOWPayments takes, on its own page; forwarded to RektBull's payout wallet. A fee per payment | Yes | `payments/nowpayments.js` |
| **Free points** | 30 a month per signed-in wallet (10 for a wallet with no transactions yet) | Yes | `payments/points.js` |
| **Safety Pro** (a pass) | Every Safety desk check for a fixed time | Yes | `payments/passes.js` |
| **Yield move fee** | Each yield move RektBull prepares: 0.1% of the amount moved, in the moved asset (exits to the wallet are free) | No (proposals need Safety Pro) | `yield/proposals.js` |
| **Polymarket profit share** | Winnings redeemed through `/predictions`: 10% of the profit, a pUSD transfer in the same batch | Yes (wallet sign-in) | `polymarket/wallets.js` (`profitShare`) |
| **AI builder fee** (Polymarket) | Orders from an AI proposal or an automatic entry: 1% of what fills taking liquidity, 0.5% resting, charged by Polymarket on the fill | Yes (wallet sign-in) | `polymarket/builders.js` |
| **AI proposal fee** | Acting on a Polymarket AI proposal: $0.25 of Safety Pro AI credits, once (seeing it is free). Meme coin picks are free (docs/MEME_PROPOSALS.md) | Yes (Safety Pro) | `forecasts/proposals.js` |
| **Automation fee** (Polymarket) | Each automatic entry RektBull's Session Key places that fills: 1% of what filled, at least $0.25, from Safety Pro AI credits, on top of the AI builder fee | Yes (wallet sign-in; Safety Pro) | `polymarket/auto.js` |
| **Predictions fee** (a Polymarket builder code) | Each order prepared on `/predictions`: 0.1% of what fills, charged by Polymarket on the fill | Yes (wallet sign-in) | `polymarket/desk.js`, `polymarket/orders.js` |
| **Agent key fee** (Hyperliquid automatic trading only) | Each automatic-trading approval (up to 30 days): $30 (`HL_AGENT_KEY_FEE_USD`) of Safety Pro AI credits, the allowance first, then a top-up, charged once, when Hyperliquid accepts the approval; not refunded if it ends early. It pays for the approval's own agent key in Cloud KMS (docs/HYPERLIQUID.md, "The agent key fee") | Yes (Safety Pro) | `hyperliquid/keyFee.js` |
| **Perps fee** (a Hyperliquid builder code) | Each perp order RektBull sends to Hyperliquid, placed by the user or by their agent: 0.025% of what fills, taken by Hyperliquid on the fill. A fix from a RektBull proposal (a stop-loss, reducing by half): 0.05% | Yes (wallet sign-in) | `hyperliquid/relay.js`, `routes/hyperliquid.js`, `hyperliquid/protect.js` |
| **Cross-chain swap fee** (Relay app fee, LI.FI integrator fee) | Each cross-chain swap: 0.5% of what's sent, on top of the provider's own, shown in the quote. Relay keeps it as a balance at Relay that the fee wallet claims (its own signature); LI.FI pays it onchain in the same transaction (docs/CROSSCHAIN.md) | Yes (wallet sign-in) | `trade/crosschain.js`, `trade/crosschainFees.js` |
| **Referral cash** (paid out, not charged) | Of each fee a referred user pays, for 12 months: 30% to the referrer and 10% to the referred user, withdrawn by them from RektBull's payout wallets (a float the owner tops up) to their own wallet, signed by that wallet (docs/REFERRALS.md) | Yes (wallet sign-in) | `rewards/referrals.js`, `rewards/payouts.js` |
| **CoW Swap partner fee** | Each filled CoW order: `SWAP_FEE_BPS` (1%) of the trade, a partner fee in the order's appData, taken by CoW at settlement only if it fills and shown in the quote. CoW pays it weekly in WETH on Ethereum, keeping CoW DAO's 25% (docs/COWSWAP.md) | Yes (wallet sign-in) | `trade/cow.js` |
| **Claim fee** | Airdrops and rewards claimed through RektBull: 5% of what arrives, in the claimed tokens | No | `services/claims.js` |

## Order a run is paid in

For a signed-in wallet: an active **Safety Pro** pass that covers the
product, then the month's **free points**, then **credits**. An `X-PAYMENT`
header (x402) is used first whenever it's sent. If nothing applies, the
answer is `402 Payment Required` with every option, including x402 terms in
`accepts`, how many points it costs, and Safety Pro.

If the run fails, the pass use, the points or the credits are given back and
an x402 payment is never settled. Input is validated before anything is
charged.

| Run | Points | Price | Safety Pro |
|---|---|---|---|
| Token quick check | 1 | $0.25 | Included (fair use 200 a day) |
| Approval cleanup | 5 | $1 | Included (fair use 20 a day) |
| Proposal summary (AI, governance) | 5 | $1 (from 23 November 2026) | Included (fair use 50 a day) |
| Token report (AI) | — | **Free** (signed in, 10 a day); paused and hidden for now | — |

**Free runs.** An admin can set any run's price to $0. The owner made the token
report free on 22 November 2026, because competitors' scanners (GoPlus,
RugCheck, Token Sniffer) are free, and held it off for now: paused and hidden
(admin panel, Services).

- **Who:** signed-in accounts only, so the AI and data cost can't run away.
- **How many:** at most 10 a day per account and 20 a day per IP address
  (`FREE_RUNS` in `payments/gate.js`).
- **If it fails:** the day's use is given back.
- **No x402:** a free run offers none.
- **Shared reports:** a report on one token is reused for an hour, so popular
  tokens cost one AI call however many people check them.

**Free points** (`FREE_POINTS` in `payments/catalog.js`): 30 a month (UTC),
fixed when the month's first point is spent. A wallet with no transactions
and no code on the chains in `NEW_WALLET_CHECK_CHAINS` (default Ethereum and
Base) gets 10, so new wallets can't be farmed; if that check can't run, the
wallet gets 30. At most 20 point-paid runs a day come from one IP address.
Approval previews (counts and value at risk, no names) are free and don't
use points: 3 a day signed out, 10 signed in.

## x402

1. Unpaid request → `402` with `accepts: [{ scheme: "exact", network: "base",
   maxAmountRequired, payTo, asset: USDC, ... }]`.
2. The client signs a USDC transfer authorization (EIP-3009) and retries
   with it in `X-PAYMENT` (base64 JSON).
3. RektBull **verifies** with the Coinbase CDP facilitator, runs the work,
   then **settles**. The transaction comes back in `X-PAYMENT-RESPONSE`.

**The $1 question:** x402 client libraries default to refusing more than
about $1 a call unless the payer raises the limit. The $0.25 quick check
works with default clients. The $99 contract audit accepts x402 too, but
most callers will need to raise their limit or use credits; the catalog says
so in `x402_note`.

**Setup:** `X402_PAY_TO` (an address you control, ideally a hardware wallet
or Safe), `CDP_API_KEY_ID`, `CDP_API_KEY_SECRET` from the Coinbase Developer
Platform.

> ⚠️ The facilitator client is ported from soyjak-agentic, where it was
> written against CDP's documented API but **never run end to end against
> the live service**. Test it with a real payment on Base Sepolia (set
> `X402_NETWORK=base-sepolia` and `X402_ASSET_ADDRESS` to Sepolia USDC) before enabling it
> in production.

## Credits and top-ups

There are two ways to top up with USDT or USDC, told apart by where the money goes:

| | Pay from this wallet (direct) | From an exchange or another wallet |
|---|---|---|
| Where it goes | One treasury (`TOPUP_TREASURY_EVM`, `TOPUP_TREASURY_SOLANA`) | The account's own deposit address |
| Matched by | The wallet it comes from (the one the account signs in with) and a tagged amount | The address it arrives at |
| Chains | Ethereum, BNB Chain, Base (USDT/USDC as below); Solana (USDC) | Ethereum, BNB Chain, Base |
| Sweeping | None: it's already in the treasury | Each address swept offline |

The card offers "Pay from this wallet" first and "Get a deposit address" for everything else. The treasury's
address is never shown to copy: it only appears inside the transfer the wallet signs, so nobody sends to it by hand
from an exchange (which couldn't be matched).

### Direct top-ups

`src/payments/directTopups.js`, `migrations/054_direct_topups.sql`.

1. `POST /v1/topups { chain, token, amount_cents }` makes a top-up and returns the transfer to sign: on EVM a plain
   `transfer(treasury, amount)` on the coin's own contract; on Solana one `transferChecked` from the user's USDC
   account to the treasury's, with the user paying the network fee, simulated first (a wallet without the USDC is
   told so before anything is signed).
2. The amount carries a **tag**: 1 to 9,999 millionths of a dollar on top (10 USDC is sent as 10.000137), unique among
   the top-ups waiting on that chain and coin (a database index), kept for `DIRECT_TOPUP_WATCH_HOURS` (24). The tag
   is under a cent, so the credit is exactly the dollars and cents asked for.
3. The page sends it from the connected wallet, which must be the account's own (the page checks, and the worker
   checks again onchain), then reports the transaction: `POST /v1/topups/:id/sent { tx_hash }`.
4. The worker (the watcher's pass) checks it. A top-up is credited only when a transfer **from the account's own
   wallet, of exactly the tagged amount, to the treasury, in that coin** is onchain:
   - EVM: the reported receipt is read; the worker also scans the treasury's incoming `Transfer` logs, so a closed
     tab or a sped-up transaction (a new hash) still lands. After the chain's confirmations (as below) the receipt
     is read again (a reorg sends it back to waiting), then credited.
   - Solana: the transaction is read at `finalized` (it can't be rolled back), and the USDC balance changes must show
     the treasury up and the user's wallet down by the tagged amount. The treasury's USDC account's recent
     transactions are scanned the same way.
5. Each transfer is credited **once**: the ledger ref is `topup:<chain>:<tx>:<log>`, and a database index ties each
   transfer to one top-up.

What is never credited by itself:

- **Every other transfer to the treasury** (an x402 payment, a fee, anything sent by hand): it isn't a waiting
  top-up's tagged amount, so it's ignored. That's why the treasury can be the x402 wallet (`TOPUP_TREASURY_EVM`
  falls back to `X402_PAY_TO`).
- **A waiting top-up's tagged amount from another wallet**, or a reported transaction that pays the treasury from the
  account's wallet but not the amount asked: it goes to the admin panel's **Unmatched top-ups** list
  (`treasury_unmatched`), where it can be credited to the account the top-up was made for (once: the same ledger
  ref) or dismissed. Someone reporting another account's transfer gets nothing: it isn't from their wallet.

Costs: nothing is read while no top-up is waiting. While one is, each pass reads the block number, the treasury's
logs for that coin and the reported receipt (Solana: the transaction and the treasury's recent signatures).

A top-up nobody pays expires after `DIRECT_TOPUP_WATCH_HOURS`. Up to 10 can wait per account. Largest:
`MAX_TOP_UP_CENTS` ($10,000).

### Deposit addresses (from an exchange or another wallet)

- Each account gets **one deposit address**, the same on every EVM chain:
  child *n* of `CRYPTO_DEPOSIT_XPUB` (`m/44'/60'/0'/0/n`). The server only
  ever has the public key.
- `POST /v1/invoices { chain, token, amount_cents }` (or `{ chain, token,
  product: "pro_30d" }`) returns the address, the token contract and the
  exact amount to send.
- The **watcher** (worker role) scans USDT/USDC `Transfer` logs to watched
  deposit addresses, waits for confirmations (Ethereum 12, BNB Chain 15,
  Base 12), re-reads the receipt to rule out reorgs, then credits the
  amount at $1 per token, rounded down to the cent.
- **Every confirmed deposit is credited**, whether or not it matches an
  invoice: a late, short or extra payment is never lost. Deposits are
  counted toward the oldest open invoice; when one is covered, it's marked
  paid and its product (a pass) is bought from the credits.
- Ledger entries are append-only and each has a unique ref, so a deposit,
  run or refund can't be written twice.

Accepted: USDT and USDC on Ethereum and BNB Chain; USDC on Base. Minimum
top-up `MIN_TOP_UP_CENTS` (default $5).

### Making the deposit keys (offline, once)

On an offline machine, generate a 24-word mnemonic in a wallet or with
soyjak-agentic's `npm run deposit:keys -- --generate` tool, store the words
offline, and copy only the **xpub at `m/44'/60'/0'/0`** into
`CRYPTO_DEPOSIT_XPUB`. RektBull refuses to start deposits with an xprv, or
with a key at the wrong path.

You can reuse Soyjak's mnemonic, but a **separate one for RektBull** keeps the
two projects' funds and records apart, which is the point of the split.

### Moving funds out

Direct top-ups are already in the treasury. RektBull has no code that sends funds. Deposits stay on their addresses until
you sweep them offline with the mnemonic (soyjak-agentic's sweeper pattern
can be adapted as an offline script later). Gas for the sweep comes from you,
not the user.

## Passes

Crypto can't safely pull a payment every month, so time is prepaid:
**Safety Pro**, `pro_30d` ($9) and `pro_365d` ($79), covers every Safety
desk check (fair use), an AI allowance, the risk monitor (up to 3
wallets, checked daily; paused while no pass is active), and (until 23 November 2026) a 3% claim fee instead of 5%: the claim fee is now 5% for everyone, though an admin can set a lower Safety Pro rate. Buying again while active extends from the current end date.

**The AI allowance** (`src/payments/aiAllowance.js`, decided 7 November 2026):
- Runs that use AI (full token reports, proposal summaries, and later the
  AI write-ups of other agents) are counted at **what each one actually cost
  RektBull in Claude usage**, measured from the tokens of every Claude call
  the run made, at list prices (`src/ai/claude.js`).
- Each 30 days of a pass (counted from its start, so a 365-day pass gets a
  fresh allowance every 30 days) includes **$2** of AI. At Opus 5.5 that is
  about 20 reports (a report is capped at 4,000 output tokens, at most about
  $0.11).
- An answer already cached (a report for an hour, a summary for 30 days)
  costs nothing, so it uses nothing. A failed or refused run is never counted.
- Once used up, AI runs are paid like any other run (credits, x402, points
  where a product takes them) until the allowance resets. The check is made
  before a run, so the last run of a period can go over by one run's cost.
- **Users see a percentage**, not dollars: "AI allowance: 65% left · resets
  5 Dec", with a bar, like an AI subscription's usage meter (Safety page).
- Each run's AI cost is stored (`runs.ai_cost_usd`), so the margin per
  product can be read rather than guessed.
What a pass costs us to serve (AI reports, data plans, hosting) and when
it breaks even is worked out in the PR that introduced it (#10); the real
AI cost per report is recorded (`GET /v1/admin/provider-usage`, `ai`).
Renewal reminders by email are planned for when alert emails exist.

## Claim fees (Find money)

Checking a wallet for unclaimed airdrops and rewards is free. When RektBull
prepares a claim, the wallet is given the claim call(s) and, after them, a
plain ERC-20 `transfer` per token of **5% of what arrives** to
`CLAIM_FEE_WALLET_EVM`, for everyone (the owner, 23 November 2026; an admin
can set a lower Safety Pro rate, and the pages name it only while it's lower). That's the whole fee
mechanism:

- **No approval, nothing held.** It's the user's own transfer, shown in the
  wallet before signing. RektBull never touches the claimed tokens.
- **Paid only for a claim that works.** The claim and the fee go out as one
  EIP-5792 bundle with `atomicRequired: true` where the wallet supports it.
  Other wallets send the claim first, then the fee (which the user can
  decline; we accept that rather than ask for an approval).
- **A share of what arrives**, from a simulation of the claim from the
  user's wallet, not of what the claim says (fee-on-transfer tokens, or a
  claim set to pay another address, show up there).
- **No fee** when the token can't be transferred yet (the fee transfer
  fails in simulation: points before launch, vesting), when the fee is
  worth less than the gas to send it, or when no fee wallet is set.
- **No price needed.** Tokens are often claimable before any exchange lists
  them, so the fee is a share of the tokens, not dollars, and has no cap.
- Each prepared claim is recorded (`claims`), and `POST /v1/claims/:id/confirm`
  reads the receipts for what arrived and what fee was paid.

The fee wallet fills with many different tokens: keep it cold and
receive-only (a Safe or hardware wallet); only the owner sells from it.
Tokens received as fees are likely income when they arrive in many places:
ask an accountant.

## Yield move fees

Yield proposals are part of Safety Pro; the free check shows a wallet's
positions, its idle money and how much more it could earn. Each move
RektBull prepares (withdraw, then deposit elsewhere, or a deposit from the
wallet) carries **0.1% of the amount moved**, in that asset, as a plain
`transfer` to `YIELD_FEE_WALLET_EVM` (the claim fee wallet when unset),
after the withdrawal and before the deposit. The same rules as the claim
fee: no approval, nothing held, bundled with the move (`atomicRequired`)
where the wallet can, skipped when worth less than its gas. The rules count
the fee: a move must earn back its gas and fee within 30 days. Withdrawals to
the wallet are free and never refused.

When automatic rebalancing is switched on (built, off), its fee is the same
0.1%, enforced onchain by the Yield Router: a constant cap in the contract,
paid only to the fixed fee wallet.

## Trade fees

Every trade carries RektBull's 1% (`SWAP_FEE_BPS`, at most 1%), taken inside
the trade wherever the trade has a place for it:

- **Through 0x** (most trades): 0x takes it inside the swap, in the base
  asset, and pays `SWAP_FEE_WALLET_EVM`.
- **Selling on four.meme's curve** (BNB Chain): four.meme's `sellToken`
  pays it as an integrator fee from the sale, in the same call.
- **Buying on four.meme's curve with BNB**: there's no swap to carry it, so
  the buy spends 99% of the BNB and the other 1% is a plain BNB transfer to
  the fee wallet, after the buy. The same rules as the claim fee: no
  approval, nothing held, one EIP-5792 batch with `atomicRequired` where the
  wallet can (so it's paid only if the buy works); other wallets send the buy
  first, then the fee, which the user can decline.
- **On Solana** (trade/solana.js, through Jupiter's Router, which charges no
  fee of its own): a plain SOL transfer to `SWAP_FEE_WALLET_SOLANA`, the last
  instruction of the one transaction the user signs, so it's paid only if the
  swap works. A buy spends 99% of the SOL on the swap and sends the other 1%;
  a sale sends 1% of the least the sale is sure to bring (Jupiter's minimum),
  from the sale. No approval, nothing held. With no fee wallet set, or one
  holding less than Solana's rent-exempt minimum (0.00089 SOL, which an empty
  account needs before it can take a small transfer), trades go ahead without
  the fee.

No fee can be forced onchain: anyone can call 0x, four.meme or Jupiter directly. The
fee is what RektBull's checks and the prepared trade cost.

## Perps fees (Hyperliquid builder code)

Perp orders sent through RektBull ([HYPERLIQUID.md](HYPERLIQUID.md)) carry a
**builder code**: `builder: { b, f }` in the order, where `b` is RektBull's
builder address (`HL_BUILDER_ADDRESS`, a public address only) and `f` the fee
in tenths of a basis point (`HL_BUILDER_FEE_TENTHS_BPS`, default 25 = 0.025%: the owner, 6 December 2026).
The default is level with what trading terminals charge on Hyperliquid: Axiom
0.024% and Based about 0.025%, against Insilico 0.01%, Phantom 0.05% and
MetaMask 0.1% (WatchCrypto, measured from Hyperliquid's fills 23 to 29 November
2026; Proliquid, from the apps' docs, 3 November 2026). It was 0.01% before.

- **The user approves it once.** Their wallet signs Hyperliquid's
  `approveBuilderFee` for RektBull's builder address with a **maximum rate**
  (the same 0.025%). Hyperliquid refuses any order whose fee is above what the
  user approved, and caps builder fees on perps at 0.1% whatever is approved.
  It is not a token approval (no token can be pulled with it) and not a
  recurring pull.
- **Paid only on fills.** Hyperliquid takes the fee from the user's account
  when an order fills, and pays it to the builder address. An order that is
  cancelled, expires or is refused costs nothing: "charge only for work
  delivered" holds without the payment gate.
- **Manual and automatic orders alike.** The relay refuses an order that can
  open a position unless it names RektBull's builder at exactly RektBull's
  rate, and refuses any other builder address. Orders that can only close a
  position (reduce-only) may go without it, so a position can always be closed.
- **Trades RektBull decides: 0.05% to open, 0.10% to close at a profit,
  nothing at a loss** (`HL_AUTO_FEE_TENTHS_BPS`,
  `HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS`, the owner, 26 November 2026). These are
  the AI's and copy trading's trades, not the user's
  ([HYPERLIQUID.md](HYPERLIQUID.md)).
  - A performance fee without holding funds or credits: Hyperliquid takes it
    from the closing fill, so it needs no credit balance.
  - The user approves 0.10% once, when switching on a feature where RektBull
    decides the trades.
  - The relay accepts these rates only on the trade service's own orders,
    never from the page.
  - Orders the user decides, signed or queued for the agent, still carry 0.025%,
    even when a proposal guided them.
- **Orders from a RektBull proposal: 0.05%** (`HL_PROPOSAL_FEE_TENTHS_BPS`,
  the owner, 23 November 2026). This is a fix for a position the user holds:
  a stop-loss, or reducing by half ([HYPERLIQUID.md](HYPERLIQUID.md#protecting-positions-proposals-phase-1)).
  - Seeing proposals and market alerts, and Perps Guard's alerts, is free; the
    fee is only on what fills.
  - Hyperliquid sets the builder fee per order, so it's the same builder
    address. The user approves the higher rate once, and their own orders
    still carry 0.025%.
  - The relay accepts 0.05% only on a live proposal's reduce-only orders, in
    its market, for the account it was made for.
- **Unset address, no fee.** With `HL_BUILDER_ADDRESS` unset, orders are sent
  with no builder field, and `GET /v1/hyperliquid/config` says so.
- **The user can take it back** at any time: on the Perps page (an approval
  for 0%), or on Hyperliquid itself.
- **What the builder address needs.** Hyperliquid requires a builder to hold
  at least **100 USDC in perps account value** before it can collect; fees
  are claimed through Hyperliquid's referral reward claim. Keep that address
  in a hardware wallet or a Safe: RektBull's servers never hold its key.
  A user can have at most 10 builder approvals at once.
- Fees collected show in Hyperliquid's `referral` info for the builder
  address, and each fill's `builderFee` in the user's fills.

## Aster perps fees (Aster Code)

Orders through RektBull on Aster ([ASTER.md](ASTER.md)) carry **Aster Code**, Aster's builder fee: each order names
RektBull's builder address (`ASTER_BUILDER_ADDRESS`, a public address registered on Aster) and its rate
(`ASTER_BUILDER_FEE_RATE`, 0.025% by default, the same as Hyperliquid's; Aster's cap is 0.1%).

- **The user approves it once**: their wallet signs Aster's `ApproveBuilder` for RektBull's builder with a most-per-fill
  rate. Aster refuses an order whose rate is above it. It isn't a token approval and can't be raised without a new
  signature; "Remove the fee approval" (`DelBuilder`) ends it.
- **Taken on fills only**, by Aster, from the user's Aster account. Nothing is taken unless an order fills.
- **Closing never needs it**: an order that can only close may go without the fee, so a position can always be closed.
- The relay (`src/aster/relay.js`) carries an order only with RektBull's builder at exactly its rate (or none on a
  close), and a fee approval only for that builder at that rate.
- **Trades RektBull decides** (copy trading onto Aster, [ASTER.md](ASTER.md)) carry `ASTER_AUTO_FEE_RATE` (0.05%) to open
  and `ASTER_AUTO_PROFIT_CLOSE_FEE_RATE` (0.10%) to close at a profit, nothing at a loss, the same as Hyperliquid's; the
  user approves up to 0.10% once to use them. Orders the user queues carry their own 0.025%. The relay accepts the higher
  rates only from the trade service.
- Aster requires the builder to hold at least 100 ASTER in its futures account. Points on Aster fills aren't credited yet.

## GMX perps fees (UI fee)

Orders prepared on `/gmx` ([GMX.md](GMX.md)), which the user's own wallet sends to GMX's contracts on Arbitrum, name
RektBull's **UI fee receiver** (`GMX_UI_FEE_RECEIVER`, a public address). GMX fixes the receiver's rate into each order
when it's created and takes the fee from the order's size **only when it executes**; a cancelled order pays nothing.

- **The rate is set onchain by the receiver** (`ExchangeRouter.setUiFeeFactor`), capped by GMX at 0.1%; it's meant to
  be 0.025%. The server reads it before preparing any order and prepares nothing while it's above
  `GMX_UI_FEE_TENTHS_BPS` (25 = 0.025%).
- **No approval for the fee**: the only approval is the order's own USDC, exactly, to GMX's Router, for trading.
- The receiver claims what's built up with `ExchangeRouter.claimUiFees`. Points and referral credit on GMX fees aren't
  counted yet.
- **GMX's referral program** (`GMX_REFERRAL_CODE`, [GMX.md](GMX.md#gmxs-referral-program-rektbulls-code)): for a trader
  with no code of their own, orders carry RektBull's code, so GMX gives back part of **its own** position fee: on GMX's
  first tier, 5% off for the trader and 5% to RektBull. It's paid from GMX's fee, never charged to the trader; GMX keeps
  any code a trader already has.

## Polymarket fees (builder code)

Orders prepared on `/predictions` ([POLYMARKET.md](POLYMARKET.md)) carry
RektBull's **builder code** (`POLYMARKET_BUILDER_CODE`) in the order the user's
wallet signs. Polymarket charges the **builder fee** on fills only, at the rates
set on RektBull's builder profile (0.1% taker and maker by default; Polymarket
caps them at 1% and 0.5%), and pays it out daily to the profile's wallet. An
order that doesn't fill, or is cancelled, costs nothing. No approval is asked
for billing, and RektBull never touches the user's money. Fills with the code
are public at `clob.polymarket.com/builder/trades`.

## Polymarket profit share (redemptions)

When a user redeems Polymarket winnings through `/predictions`, the batch
their wallet signs ends with a pUSD transfer to RektBull
(`POLYMARKET_FEE_WALLET`, a public address). The transfer is **10% of the
profit** (catalog `polymarket_profit`, editable in the admin panel up to 10%).
Profit is what the redeemed shares pay out, minus what they cost (average price
times shares), both from Polymarket's Data API. A CTF redemption redeems every
outcome of the market held, so all of them count.

- It's in the same transaction as the redemption, so it's paid only if the
  redemption goes through.
- Nothing is taken on a loss, under a cent, or with no fee wallet set.
- The wallet shows the amount and how it was worked out before signing.
- Redeeming on polymarket.com is free, and so is selling before resolution.
  The share applies only to redemptions RektBull prepares.

## Safety Pro AI top-ups

Safety Pro includes $2 of AI usage every 30 days (`payments/aiAllowance.js`),
counted at what each AI run actually costs RektBull. When it runs out before
it resets, a user can top it up from the Safety page (`payments/aiTopups.js`,
`POST /v1/ai/topups`):

- **Sizes:** $5, $20 or $50, dollar for dollar: a $5 top-up adds $5 of AI
  usage, counted the same way as the allowance.
- **Paid with:** credits (USDT/USDC or the crypto checkout) or RektBull Points
  at the point's value.
- **When it's used:** only once the 30-day allowance is used up, and only with
  an active Safety Pro pass. What's left never expires.
- **Failed and cached runs:** a failed run is never counted, and a cached
  answer costs nothing.

## Polymarket AI fees

Trades from the AI pay more than trades users make themselves:

- **AI builder fee.** Orders from an AI proposal or an automatic entry carry
  RektBull's second builder code (`POLYMARKET_AI_BUILDER_CODE`): 1% of what
  fills taking liquidity, 0.5% resting, charged by Polymarket on fills only.
- **AI proposal fee.** Acting on a proposal costs $0.25 of AI credits, once.
  Seeing one is free.
- **Automation fee** (below).

## Polymarket automation fee

Automatic entries placed through RektBull's Polymarket Session Key
(docs/POLYMARKET.md) cost `auto_fee_pct` (1%) of what fills, at least
`auto_fee_min_usd` ($0.25), charged to Safety Pro AI credits (the allowance,
then a top-up) only when an entry fills. Nothing is taken from the user's
Polymarket wallet for it, and nothing is charged for an order that doesn't
fill. No entry is placed while the user has no AI credits left.

## NOWPayments (a second checkout)

RektBull's own top-ups (USDT/USDC to a deposit address) cost nothing, but a
deposit address holding USDT needs gas sent to it before it can be swept,
and only the payment chains' stablecoins are taken. NOWPayments' hosted
invoice takes whatever coins and networks are enabled in its dashboard and
forwards each payment to the payout wallet set there (RektBull's Safe). It
charges a fee per payment (shown in its dashboard); USDT/USDC top-ups stay
the no-fee option, shown first.

- `POST /v1/checkout/nowpayments` with `{ amount_cents }` (credits) or
  `{ product }` (a pass, at its price) returns NOWPayments' `invoice_url`.
- **Nothing is credited on a notification's word.** The notification to
  `/v1/nowpayments/ipn` must carry a valid `x-nowpayments-sig` (HMAC-SHA512
  of the body with its keys sorted, with the IPN secret); then the payment is
  read back from NOWPayments' API; it must be this order's (and this
  NOWPayments invoice's), priced at least the invoice in USD, and `finished`.
  The credit is one ledger entry (`nowpayments:<id>`), so it can't happen twice.
- The worker re-reads payments under way every 5 minutes, so a lost
  notification is caught up. `partially_paid` is never credited
  automatically: it shows as underpaid, and admins see it at
  `GET /v1/admin/hosted-invoices?status=underpaid`.
- Setup: a NOWPayments merchant account; enable only crypto (no card or fiat
  options, per CLAUDE.md); set the payout wallet to RektBull's Safe; set the
  IPN callback secret; secrets `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET`,
  then `NOWPAYMENTS_ENABLED=true`. Test against the sandbox first
  (`NOWPAYMENTS_API_BASE=https://api-sandbox.nowpayments.io/v1`). Check the
  API's field names against NOWPayments' current documentation.

## Renewal reminders

Passes never renew by themselves, so the worker reminds (hourly check,
`payments/reminders.js`): 7 days before a pass ends, 1 day before, and when
it has ended, once each per end date, and not while a later pass extends it.
Each is a risk monitor alert (`pass_renewal`), so it goes to the account's
Telegram, email and push channels, with a link to renew.

## Refunds

Refunds are credits, never onchain transfers.
