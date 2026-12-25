# RektBull: working rules

- **Crypto payments only.** No card processors (no Stripe). Rails: x402 (USDC on
  Base), USDT/USDC credit top-ups, NOWPayments' hosted crypto checkout (no card
  or fiat options), prepaid passes, and in-kind fees on claims,
  yield moves, four.meme curve buys paid in BNB and Solana trades paid in SOL
  (a share of what's claimed, moved, spent or sold, in a plain transfer the
  user signs next to it; see docs/PAYMENTS.md), and a Hyperliquid builder
  code on perps (docs/HYPERLIQUID.md): the user signs `approveBuilderFee`
  once, a most-per-fill rate for RektBull's builder address, and Hyperliquid
  takes the fee (`HL_BUILDER_FEE_TENTHS_BPS`, 0.025% by default) from fills
  only; a fix from a RektBull proposal (a reduce-only stop-loss or reduction,
  docs/HYPERLIQUID.md) carries `HL_PROPOSAL_FEE_TENTHS_BPS` (0.05%) instead,
  accepted by the relay only on a live proposal's orders, and a trade RektBull decides (the AI's, copy trading's;
  not one the user decides or queues) carries `HL_AUTO_FEE_TENTHS_BPS` (0.05%) to open and
  `HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS` (0.10%) to close at a profit, nothing at a loss, accepted only from the
  trade service itself. That is a capped fee-on-fill permission, not a token approval and not
  a recurring pull: nothing is taken unless an order the user or their agent
  placed fills. Approving Hyperliquid automatic trading costs nothing more: no AI credits for its agent key
  (docs/HYPERLIQUID.md, "No charge for the key"). Aster perps carry Aster Code the same way (docs/ASTER.md): the user's wallet signs `ApproveBuilder`
  once for RektBull's builder at `ASTER_BUILDER_FEE_RATE` (0.025% by default), taken by Aster from fills only; the
  manual trading key lives in the user's browser (never withdrawals). A trade RektBull decides on Aster (copy trading)
  carries `ASTER_AUTO_FEE_RATE` (0.05%) to open and `ASTER_AUTO_PROFIT_CLOSE_FEE_RATE` (0.10%) to close at a profit,
  nothing at a loss, accepted only from the trade service. GMX v2 perps on Arbitrum (docs/GMX.md) carry GMX's UI fee:
  every order the user's own wallet sends to GMX's contracts names RektBull's receiver (`GMX_UI_FEE_RECEIVER`), whose
  rate (0.025%, set onchain by the receiver; GMX's cap is 0.1%) GMX fixes into the order when it's created and takes from
  its size only when it executes; no order is prepared while that rate is above `GMX_UI_FEE_TENTHS_BPS`. For a trader with
  no GMX referral code of their own, orders also carry RektBull's (`GMX_REFERRAL_CODE`, only while GMX records it as
  `GMX_REFERRAL_OWNER`'s): GMX gives the trader a discount on its own fee and RektBull a share of it. Each order pays
  only the user's own wallet, and the only approval is for exactly the order's USDC, to GMX's Router. One-tap copies of
  a followed GMX trader (docs/GMX.md, "Following traders") are the same orders, sent by the user's wallet. Automatic
  orders on GMX (the exception below) name a second receiver instead, `GMX_AUTO_UI_FEE_RECEIVER`, at
  `GMX_AUTO_UI_FEE_TENTHS_BPS` (0.05%), opens and closes alike, at a loss too (GMX fixes one rate per receiver, so it
  can't depend on profit), with the user's own exact approvals to GMX's Router of the USDC and WETH automatic trading may
  use. A Polymarket builder code works the same way
  (docs/POLYMARKET.md): `POLYMARKET_BUILDER_CODE` is signed into every order the
  user's wallet signs, and Polymarket charges the builder fee (0.1% by
  default, the rates set on RektBull's builder profile) on fills only and pays
  it out. Polymarket winnings redeemed through RektBull carry a 10% share of
  the profit (payout minus what the shares cost; nothing on a loss), a pUSD
  transfer in the same batch the user signs. Orders from the AI (an approved proposal or an automatic
  entry) and automatic copies of a followed Polymarket trader (docs/POLYMARKET.md, "Copy trading"; buys and sales)
  carry a second builder code instead once it's set, `POLYMARKET_AI_BUILDER_CODE` (1% taker, 0.5%
  maker by default), charged by Polymarket on fills only; until then they carry the main code. One-tap copies the
  user's wallet signs carry the main code. Acting on a Polymarket AI proposal costs $0.25 of
  Safety Pro AI credits; automatic entries also cost 1% of what fills (at least $0.25) in AI credits; copies cost no
  AI credits. Meme coin picks
  are free (docs/MEME_PROPOSALS.md): the trade's 1% fee pays for them. Cross-chain swaps (docs/CROSSCHAIN.md) carry
  `CROSSCHAIN_FEE_BPS` (0.5%) on top of the provider's own, shown in every quote (a quote without it is refused):
  through Relay (first) an app fee, a balance at Relay that only the fee wallet's own signature claims, to itself;
  through LI.FI (when Relay can't, or gives over `CROSSCHAIN_LIFI_MARGIN_BPS` less) an integrator fee paid onchain in
  the same transaction. Each quote goes only to the provider's own pinned contracts, delivers only to the user's own
  wallet, uses only reviewed bridges, and is simulated before the user signs. CoW Swap orders (docs/COWSWAP.md), which the user's wallet signs
  as a message, carry the Trade desk's `SWAP_FEE_BPS` (1%) as a CoW partner fee in the order's appData, taken by CoW
  only on a fill and paid out weekly in WETH on Ethereum (CoW DAO keeps 25%); the order pays only the user's own wallet,
  and the only approval is to CoW's vault relayer, for exactly what's sold. RektBull Points (docs/POINTS.md),
  a rebate of trading fees capped at 600,000,000 points (60% of the 1,000,000,000 total supply), can buy prepaid
  passes. Referrals (docs/REFERRALS.md): for 12 months after a sign-up, of each fee RektBull earns
  from the referred user, the referrer gets 30% in cash and 10% in Points and the referred user 10% in cash and 20% in
  Points (instead of the usual rebate); one level only; never more than the fee RektBull earned. No recurring pulls and no token approvals asked of users for billing.
- **Never hold user funds or user keys.** Agents may prepare transactions; the
  user signs. Deposit addresses derive from `CRYPTO_DEPOSIT_XPUB` (public); the
  server must never receive an xprv or mnemonic.
- **Automatic trading uses session keys only** (docs/SESSION_KEYS.md): a
  limited, expiring, revocable permission the user signs. Its limits must be
  enforced onchain; no permission may allow transfers to any address but the
  user's own, except to the audited Trade Router contract, which must return
  the result to the user in the same transaction (Coinbase spend permissions),
  or the audited Meme Router, which fills only orders the user signed, at the
  user's own price, and returns the result in the same transaction
  (docs/MEME_ROUTER.md; on Solana, its twin the order program,
  docs/SOLANA_ORDERS.md).
  Never to any address RektBull controls. RektBull's own keys live in Google Cloud KMS, used only by the
  trade service, except the Hyperliquid and Aster agent keys and the GMX subaccount keys, which only the signing service uses: kept sealed under its KMS
  wrap key, or (Hyperliquid's) in KMS itself once the owner moves them there (below).
  **The one exception, approved by the owner: Hyperliquid perps** (docs/HYPERLIQUID.md). Hyperliquid
  has no onchain spend limits for agents, so the permission is the user's `approveAgent` of an agent wallet
  RektBull made for that grant alone ("rektbull-auto", at most 30 days, revocable): one key per grant
  (docs/HYPERLIQUID.md, "The agent keys"), never imported, bound to that one account, ended when the grant ends, and
  every use matched daily against KMS's audit log. Where it's kept is `HL_AGENT_KEY_STORAGE`, fixed per key (approved
  by the owner 13 December 2026): **envelope**, the default: generated by the signing service and kept only sealed
  under its KMS wrap key (`KMS_AGENT_WRAP_KEY`, an HSM key only the signing service's account may use), in the signing
  service's own schema, opened with one KMS Decrypt per signature, never stored or sent in the clear, and shredded when
  the grant ends; or **hsm** (built, idle until the owner moves Hyperliquid onto it): an HSM key the trade service makes
  on its own key ring (`KMS_HL_AGENT_KEY_RING`), disabled when the grant ends and destroyed only by the owner. Either
  way used only by the **signing service** (`src/signer/`, approved by the owner 9 December 2026: its own Cloud Run
  service, service account and database role; the trade service can have keys made and ended, never sign or see a
  key), which signs only what the user's own **terms** allow: EIP-712 the user's wallet signs for that grant's agent (per trade, 24 hours,
  leverage, markets, and the market risks they chose), checked on the signing service's own reads; nothing is signed
  unless Hyperliquid shows that account approving the key and names it as the account the key trades for. Hyperliquid
  enforces that it can trade and never withdraw or transfer. The user's terms are enforced by the signing service
  (`src/signer/policy.js`), **not onchain**, and the page must say so, and that the most a user can lose is the margin
  in their Hyperliquid account. Every automatic order is immediate-or-cancel within `HL_AUTO_PRICE_BAND_BPS` of the
  mark, isolated margin, and passes the relay's rules (`relay.check`): no transfer or withdrawal is ever signed. The
  market rules (`src/hyperliquid/rules.js`, docs/HYPERLIQUID.md): protections never waived (Hyperliquid's own perps or a
  HIP-3 dex reviewed for it, `HL_AUTO_HIP3_DEXES`; mark within the band of the oracle; the oracle within
  `HL_AUTO_OUTSIDE_PRICE_BPS` of the same thing's price elsewhere; at most `HL_AUTO_BOOK_SHARE_PCT` of the book it would
  close into), and market risks only for users who opt in, in the terms they sign, after the page shows each one's risk
  notice (thin markets, markets priced only by their exchange, stocks outside market hours). Copy trading
  (`src/hyperliquid/copy.js`) and Telegram commands (`src/telegram/perps.js`, opt-in, each open confirmed) run on
  it, with the same approval and terms.
  **The same exception on Aster perps, approved by the owner (30 November 2026; one key per account, 24 December
  2026)** (docs/ASTER.md). The permission is the user's `ApproveAgent` of an Aster key RektBull made for that grant
  alone ("rektbull-auto", free; `src/aster/agentKeys.js`): perps only, never spot, never withdrawals, **locked to
  RektBull's own outbound address, shared by the trade and signing services** (`ASTER_AGENT_IP_WHITELIST`; automatic
  trading stays off until it's set), at most 30 days, revocable. Aster enforces the permissions and the IP lock. Kept as
  Hyperliquid's envelope keys are: generated by the signing service and kept only sealed under its wrap key, never
  imported, bound to that one account, shredded when the grant ends (or after 24 hours unapproved; a grant that ends
  with an order's outcome unknown keeps its key for reads only, at most an hour, to read it back, approved by the owner
  25 December 2026), capped per account a
  day and in all, and every use matched daily against KMS's audit log; used only by the **signing service**, which signs
  and sends every request with it, and signs only what the user's own **terms** allow: EIP-712 the user's wallet signs
  for that grant's key (per trade, 24 hours, leverage, markets, thin markets, until when), checked on its own reads, and
  nothing unless Aster lists the key as that account's agent, approved as above. The trade service can have keys made,
  ended and shredded, never sign or see one. The terms are enforced by the signing service (`src/signer/aster.js`), **not
  onchain and not by Aster**, and the page must say so, and that the most a user can lose is the margin in their Aster
  account. Every automatic order is a limit order, immediate-or-cancel within `ASTER_AUTO_PRICE_BAND_BPS` of the mark
  (never a market order), isolated margin, only in markets Aster lists, and passes the relay's rules (`relay.check`,
  `{ auto: true }`): no transfer or withdrawal is ever signed. Thin markets (24-hour volume under
  `ASTER_AUTO_MIN_DAY_VOLUME_USD`) only for users who opt in, in the terms they sign (when they approve the key, or
  later), after the page shows the risk notice (`optIns()` in `src/aster/auto.js`, docs/ASTER.md). Copy trading onto
  Aster (`src/aster/auto.js` with `src/aster/copy.js`) copies Hyperliquid traders (Aster doesn't publish other traders'
  activity), with the same approval and terms.
  **The same exception on GMX perps, approved by the owner (13 December 2026)** (docs/GMX.md, "Automatic trading").
  The permission is GMX's own subaccount: the user's wallet adds, on GMX's `SubaccountRouter`, a key RektBull made for
  that grant alone (kept as Hyperliquid's envelope keys are: sealed under the signing service's wrap key, used only by
  the signing service, shredded when the grant ends), with an expiry (at most 30 days) and a most number of orders, and
  signs **terms** for it (EIP-712, `public/gmx-auto-core.js`: per trade, 24 hours, leverage, markets, thin markets,
  until when). GMX enforces that the key places, changes and cancels orders only for that account and paying only it,
  with collateral only from it through its own approval to GMX's Router, only until the expiry and within the count;
  the user removes the key on GMX at any time. The terms are enforced by the signing service (`src/signer/gmx.js`),
  **not onchain and not by GMX**, and the page must say so, and that the most a user can lose is the margin in their GMX
  positions plus the USDC and WETH they approved to GMX's Router. The signing service builds and signs only opens,
  closes, stop-losses (cancelled by GMX once the position closes) and cancels of the account's own automatic orders, to
  the SubaccountRouter, at the key's next nonce, with the account as receiver, no callback and no swap, USDC collateral,
  `GMX_AUTO_UI_FEE_RECEIVER` (whose onchain rate must be at most `GMX_AUTO_UI_FEE_TENTHS_BPS`), within
  `GMX_AUTO_PRICE_BAND_BPS` of GMX's price and within its gas caps; and a sweep of the key's own ETH back to the
  account's wallet, nowhere else. Thin markets (under `GMX_AUTO_MIN_LIQUIDITY_USD` of liquidity on the order's side)
  only for users who opt in, in the terms they sign, after the page shows the risk notice. **The key's gas is the
  user's own**: the ETH their wallet sends it with the approval and GMX's top-ups from their WETH (at most the amount
  they set, while that WETH is approved to GMX's Router), never a RektBull wallet; what's left goes back to their
  wallet when the grant ends. Copy trading onto GMX runs on it, with the same approval and terms: followed GMX traders
  the user chose to copy automatically (`src/gmx/auto.js`) and Hyperliquid traders (`src/gmx/hlCopy.js`); which trades
  are copied, and when, is the trade service's rule, not GMX's, and the page must say so.
  **Referral payouts, approved by the owner (1 December 2026)** (docs/REFERRALS.md). RektBull's payout wallets are KMS
  keys (`KMS_PAYOUT_KEY_VERSION`, `KMS_SOLANA_PAYOUT_KEY_VERSION`) used only by the trade service
  (`src/rewards/payouts.js`), holding only a float the owner tops up from the fee wallet: the most that can be lost is
  that float. They send only a withdrawal the receiving wallet signed itself, to the account's own linked wallet (linked
  for 48 hours), within what the account earned after a 24-hour hold, and within an all-accounts daily limit (over it, payouts
  wait and the owner is alerted); over an account's daily limit (none for partners) or the review threshold, a
  withdrawal waits for the owner's review, never refused. The limits are admin settings. Each payout is signed and recorded before it's
  broadcast, and only that same transaction is ever broadcast again, except the owner's **Speed up** of a stuck EVM
  payout (approved by the owner, 2 December 2026): the same transfer, to the same wallet, of the same amount, at the
  same nonce, re-signed with a higher fee, so only one can ever be mined. A SOL payout's price must agree between two
  independent sources (DefiLlama, Coinbase's exchange) within 2%, and no payout pays a fee over its chain's ceiling. The admin panel can pause payouts, freeze an account, release or refuse a
  held withdrawal, speed up a stuck EVM payout, and mark a stuck payout never landed only once the chain shows it can't
  land (on EVM, the owner names the transaction that used its nonce; on Solana, our node's ledger covers the slot it was
  signed at and doesn't hold it), checked on RektBull's own RPC endpoint; a payout is never failed just because it can't be found. It never sends
  or names a destination.
  **The second exception, approved by the owner: Polymarket Session Keys** (docs/POLYMARKET.md). The
  user's own key authorizes RektBull's Session Key (KMS key) on their Deposit Wallet; Polymarket fixes
  the term at 180 days and enforces that it can trade and never withdraw. The user's stop date,
  per-order and 24-hour limits and region are enforced by `src/polymarket/auto.js`, **not onchain**, and
  the page must say so, and the term, and that the most a user can lose is their Polymarket wallet. It
  buys from researched AI forecasts, fill-and-kill at no worse than the forecast's limit; stopping
  is never blocked. Its fee is charged to AI credits only on a fill. **Widened by the owner to copy trading
  (3 December 2026)** (`src/polymarket/copy.js`): it also copies a Polymarket trader the user follows and chose
  to copy automatically: fill-and-kill buys at no more than the trader's price plus the user's limit, within the
  same limits, and, to follow the trader's exits (if the user chose to), fill-and-kill sales of only what copying
  bought for that trader, at no less than the trader's price minus that limit; the money stays in the user's
  Polymarket wallet. Which trades are copied, and when, is the trade service's rule, not Polymarket's, and the page
  must say so. Copies only where the book is deep and tight, unless the user opts into thin books for that trader
  after the page shows the risk notice (`optIns()` in `src/polymarket/copy.js`); never where the book has no bid or no
  ask. The key is used only by the trade service (the worker only plans the AI's entries).
  **The third exception, approved by the owner: Solana budgets** (docs/BUDGET_ORDERS.md). RektBull's
  executor chooses the buys (automatic sniping, copy buys) instead of the user, but the limits are
  enforced **onchain** by the audited order program: per trade, per rolling period (amount and count),
  total, at most 30 days, a market-cap ceiling checked on what was paid, only coins with no mint or
  freeze authority, only buys on pump.fun and PumpSwap (on PumpSwap only in the coin's canonical pool), the coins only to the user's hold (its associated token account; the hold is a program
  address derived from their key, never one RektBull controls; only the user withdraws from it, at any
  time, and nothing can stop that). Exits sell a position only on those two venues, for SOL to the user
  only, never for less than its cost less the user's `max_loss_bps`. Automatic buys buy only coins that
  passed RektBull's checks; that, and when to sell, is the trade service's rule, not the program's, and
  the page must say so, and that the most a user can lose is the budget (in SOL and dollars).
  Cancelling and withdrawing are never blocked.
  **The same exception on Solana DEX pools and launchpads, approved by the owner (3 December 2026)**: the order program's
  `dex_buy` and `dex_sell` (docs/BUDGET_ORDERS.md, "Solana DEX pools and launchpads") trade a budget, under the same
  limits and the same code, on Raydium AMM v4, CPMM, CLMM and LaunchLab, Orca Whirlpools and Meteora DLMM, DAMM v2 and
  DBC: only those venues' own single-pool swaps, only in a pool their program owns between the coin and wrapped SOL (a
  launchpad's: the coin's own curve), for a buy a DEX pool with at least the budget's `min_liquidity` (a position can always
  be sold), and every buy and every sale needs the budget's checker's Ed25519 signature of that exact trade, once, minutes before: RektBull's checks key (KMS),
  used only by the checks service, never the executor's key. Anyone can open a pool at any price on a DEX, so the
  page must say that someone with both RektBull keys could spend the budget, within its limits, in pools they set up:
  **the most a user can lose is the budget**.
  **The same exception on BNB Chain and Base, approved by the owner (29 November 2026)**: the audited
  `RektBullMemeBudgets` contract (docs/BUDGET_ORDERS.md, "BNB Chain and Base") enforces the same limits onchain
  (per trade, rolling period amount and count, total, at most 30 days, the market-cap ceiling on what was paid),
  in WBNB, WETH or VIRTUAL. It buys only the launchpads' own coins on their own venues, fixed at deployment and checked
  against the launchpads' contracts: four.meme's curve and its PancakeSwap v2 pool (four.meme's token code), Virtuals'
  curve and its Uniswap v2 pool (BondingV5's listing), and Clanker coins in their Uniswap v4 pool with WETH (Clanker's
  factory and a reviewed hook). The coins go only to the user's hold (a clone at an address derived from theirs; only
  they withdraw, at any time, through the contract or the hold itself). Exits sell only there, for the quote asset
  to the user, never below cost less `maxLossBps`, and only until 30 days after the budget ends (or the user ends the position). Coins count as
  four.meme's only if four.meme's manager lists them, and a Clanker pool only if Clanker's hook records Clanker's locker for it. These chains have no mint or freeze flags: before graduation,
  four.meme keeps transfer controls over its coins (a transfer mode). Virtuals' token code lets its owner and its
  factory, before and after graduation, refuse transfers to any address (a blacklist) and tax a contract's transfers
  of the coin at any rate, so Virtuals coins in a user's hold could be frozen there or taken by that tax (a hold is
  more exposed than a wallet: it sends only to the user, and it's a contract). Kept by the owner with that disclosure
  (25 December 2026, docs/BUDGET_ORDERS.md, "the launchpads' own controls"). The page must say both, as what the
  coins' code allows, not as a claim that the launchpads have used it.
  **The same exception on DEX pools, approved by the owner (3 December 2026)**: the `RektBullDexBudgets` contract
  (docs/BUDGET_ORDERS.md, "DEX pools"), for automatic copy trading on Ethereum, Arbitrum, Base and BNB Chain (and Robinhood
  Chain, approved by the owner 6 December 2026, only on venues whose code matches one already listed), enforces
  the same limits onchain (per trade, rolling period amount and count, total, at most 30 days, the market-cap ceiling
  on what was paid, the coins only to the user's hold, exits only to the user and never below cost less `maxLossBps`),
  in the wrapped native coin, USDC or USDT (USDG on Robinhood Chain). It buys only in a pool a DEX factory fixed at deployment records for the
  coin (Uniswap v2/v3, SushiSwap v2, PancakeSwap v2/v3, Camelot v2/v3, Aerodrome classic and Slipstream; Uniswap v4
  pools with no hook), with at least the budget's pool depth and at most its price impact, and every buy and
  every sale needs the budget's checker's signature of that exact trade (budget, coin, pool, side, amount and least out), once, minutes before: RektBull's
  checks key (KMS), used only by the checks service, never the executor's key. **Through 0x, approved by the owner (6 December 2026)**
  (docs/BUDGET_ORDERS.md, "Through 0x"): only for a coin none of those venues has a pool of with the budget's quote asset at
  least the budget's pool depth, the contract calls only 0x's AllowanceHolder (fixed at deployment), lent exactly the
  trade's amount for that call, to reach the
  Settler 0x's own registry (fixed at deployment) names at that moment, with calldata the checks service got from 0x itself and
  signed (its hash is in the signature; the trade service sends none); the coins go only to the user's hold and a sale's proceeds
  only to the contract, which measures what arrived, takes the fee and pays the user; the checks service refuses a 0x buy while
  any listed venue has a pool that deep, at any fee tier or tick spacing, or one it can't read (a sale isn't refused for one
  opened since), and a 0x sale of a position it didn't buy through 0x. There a buy's pool depth (the coin's liquidity across
  its pairs) and price impact are the checks service's (its signed least out), a sale's price only its gap from the checks
  service's own 0x quote and DexScreener's, not the contract's, and the page must say so. Anyone can open a pool at any price on a DEX, so the page must say
  that someone with both RektBull keys could spend the budget, within its limits, in pools they set up: **the most a
  user can lose is the budget**; and that which coins pass the checks, which wallets are copied, and when to sell are
  the trade service's rules, not the contract's.
- **Charge only for work delivered.** Every paid run goes through
  `src/payments/gate.js`: validate input before charging, refund credits and
  free uses on failure, settle x402 only after the run succeeds. In-kind fees
  are a share of what a simulated claim delivers or a move moves, bundled with
  it so they're paid only if it works (where the wallet can bundle).
- **Free data plans first.** Every external data call goes through
  `providers/usage.track()` and, where it can be reused, `lib/cache.cached()`.
  Add new providers the same way, with a fallback where one exists.
- **Every check names its source**, and a check that couldn't run says why.
  Never let an AI report fill gaps with guesses.
- **The Claude model is a setting** (`REPORT_MODEL`; the AI forecasts' `FORECAST_SCREEN_MODEL` and `FORECAST_MODEL`;
  `MEME_PROPOSAL_MODEL`), called only from `src/ai/claude.js`. AI proposals are suggestions the user approves and signs
  (docs/AI_PROPOSALS.md); meme picks are made by stated rules, and the AI only explains their facts (docs/MEME_PROPOSALS.md).
- Plain CommonJS on Node 22 (Hardhat 3 in `contracts/` needs 22.13+), no build step for the code; CI prerenders the
  site's pages into their bucket with `scripts/build-site.js` (docs/DEPLOY.md, "Hosting"). Run `npm test` (and with
  `TEST_DATABASE_URL` for the end-to-end test) and `TEST_DATABASE_URL=… npm run test:browser` (the scripts in
  `test/browser/`, in Playwright's Chromium; `-- name` runs one) before pushing. The Solana program in `solana/` is Rust
  (Anchor 0.32): `cargo build-sbf --arch v0` then `cargo test -p rektbull-orders` there before pushing it.
- Schema changes are new files in `migrations/`, never edits to applied ones.
- **Pre-launch.** RektBull isn't launched or deployed yet: no users, no live data, no earlier build running anywhere.
  Until the owner says it has launched, write no upgrade, rollback or compatibility path for earlier builds or their
  data (and remove any found), and treat every runbook as a first deployment.
- Security scanners run in CI (docs/SECURITY_SCANNING.md: Semgrep with RektBull's own rules, gitleaks, OSV-Scanner,
  CodeQL, Slither). A finding is fixed, or reviewed into that scanner's exceptions file with a reason; never silenced.
