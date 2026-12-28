# Payments

Crypto only, and only fees: RektBull sells nothing (no plans, passes, credits or paid checks). Each fee is
taken from a result, a claim that works or an order that fills, inside the transaction or the fill itself, so
nothing is paid for work that wasn't delivered. The rates RektBull sets itself are the catalog
(`src/payments/catalog.js`), editable by an admin within its limits; the rest are settings.

| Rail | For | Account needed | Code |
|---|---|---|---|
| **Trade fee** | Each trade on the Trade desk, Launches and the budgets: `SWAP_FEE_BPS` (1%), inside the swap or in a transfer bundled with it (below) | No (yes for automatic trading) | `trade/` |
| **Aster fee** (Aster Code) | Each Aster perp order: 0.025% of what fills (0.05% to open and 0.10% to close at a profit for copies), taken by Aster on the fill | Yes (wallet sign-in) | `aster/` |
| **GMX UI fee** | Each GMX order: 0.025% of its size (0.05% for automatic orders), taken by GMX when it executes | Yes (wallet sign-in) | `gmx/` |
| **Polymarket profit share** | Winnings redeemed through `/predictions`: 10% of the profit, a pUSD transfer in the same batch | Yes (wallet sign-in) | `polymarket/wallets.js` (`profitShare`) |
| **AI builder fee** (Polymarket) | Orders from an AI proposal, an automatic entry or an automatic copy: 1% of what fills taking liquidity, 0.5% resting, charged by Polymarket on the fill. The forecasts themselves are free | Yes (wallet sign-in) | `polymarket/builders.js` |
| **Predictions fee** (a Polymarket builder code) | Each order prepared on `/predictions`: 0.1% of what fills, charged by Polymarket on the fill | Yes (wallet sign-in) | `polymarket/desk.js`, `polymarket/orders.js` |
| **Perps fee** (a Hyperliquid builder code) | Each perp order RektBull sends to Hyperliquid, placed by the user or by their agent: 0.025% of what fills, taken by Hyperliquid on the fill. A fix from a RektBull proposal (a stop-loss, reducing by half): 0.05% | Yes (wallet sign-in) | `hyperliquid/relay.js`, `routes/hyperliquid.js`, `hyperliquid/protect.js` |
| **Cross-chain swap fee** (Relay app fee, LI.FI integrator fee) | Each cross-chain swap: 0.5% of what's sent, on top of the provider's own, shown in the quote. Relay keeps it as a balance at Relay that the fee wallet claims (its own signature); LI.FI pays it onchain in the same transaction (docs/CROSSCHAIN.md) | Yes (wallet sign-in) | `trade/crosschain.js`, `trade/crosschainFees.js` |
| **Referral cash** (paid out, not charged) | Of each fee a referred user pays, for 12 months: 30% to the referrer and 10% to the referred user, withdrawn by them from RektBull's payout wallets (a float the owner tops up) to their own wallet, signed by that wallet (docs/REFERRALS.md) | Yes (wallet sign-in) | `rewards/referrals.js`, `rewards/payouts.js` |
| **CoW Swap partner fee** | Each filled CoW order: `SWAP_FEE_BPS` (1%) of the trade, a partner fee in the order's appData, taken by CoW at settlement only if it fills and shown in the quote. CoW pays it weekly in WETH on Ethereum, keeping CoW DAO's 25% (docs/COWSWAP.md) | Yes (wallet sign-in) | `trade/cow.js` |
| **Claim fee** | Airdrops and rewards claimed through RektBull: 5% of what arrives, in the claimed tokens | No | `services/claims.js` |

## Claim fees (Find money)

Checking a wallet for unclaimed airdrops and rewards is free. When RektBull
prepares a claim, the wallet is given the claim call(s) and, after them, a
plain ERC-20 `transfer` per token of **5% of what arrives** to
`CLAIM_FEE_WALLET_EVM`, one rate for everyone (catalog `airdrop_claim`; an admin can change it, from 0 to 10%). That's
the whole fee mechanism:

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
  cancelled, expires or is refused costs nothing.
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

## Polymarket AI fees

The AI forecasts and proposals are free to see and act on (docs/AI_PROPOSALS.md): RektBull is paid only by
the builder fee on what fills. Orders from an AI proposal or an automatic entry, and automatic copies of a
followed trader, carry RektBull's second builder code (`POLYMARKET_AI_BUILDER_CODE`): 1% of what fills taking
liquidity, 0.5% resting, charged by Polymarket on fills only. Until it's set they carry the main code. An admin
can switch the forecasts off (`forecasts` in the admin panel), which stops what they cost RektBull to run.

## Where fees are recorded

Each trading fee a signed-in account's confirmed trade paid is recorded once (`fee_credits`, by source and reference; claim fees, paid in the claimed tokens, are counted separately); the admin
dashboard's revenue is read from there, and RektBull Points' rebate is worked out from the same fee
(docs/POINTS.md). Nothing is refunded, because nothing is paid in advance: a claim that fails, or an order that
doesn't fill, pays no fee.
