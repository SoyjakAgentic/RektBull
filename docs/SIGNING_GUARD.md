# The signing guard

RektBull's server prepares what the user's wallet signs: transactions, typed data (EIP-712) and sign-in messages. If
the server were ever taken over, it could hand the page an unlimited approval to an attacker, a swap that pays someone
else, or a permit, and the wallet's own prompt would be all that stands in the way. The signing guard checks every
request in the browser, against a pinned list the server can't change, before the wallet sees it. Anything it can't
match is refused, and the page says why. (OPEN_ITEMS item 5; the owner's choices of 14 December 2026: hosting option
(a), strictness option (a), below. Reviewed a second time in December 2026, audit GD-1 to GD-15: what it found is fixed
below, and what it can't fix is in "What it can't check".)

## Where it runs

`public/guard.js`, loaded on every page before `public/common.js`, with its pins (`guard-pins.js`) before it, all three
from the same build (`/b/<build>/`, below). Every
signing request goes through one of two choke points in `common.js`:

- **EVM:** `RB.request`. For `eth_sendTransaction`, `wallet_sendCalls`, `eth_signTypedData_v4` (and v3, and plain),
  `personal_sign`, `eth_sign` and `eth_signTransaction` it calls `RBGuard.evm()` first. `RB.sendCalls` and every page
  use `RB.request`, so none of them reaches the wallet without the guard. It reads the wallet's chain once, checks
  against it (0x's registry is read on that network), and a transaction without a `chainId` is sent naming that chain,
  so the wallet refuses it if the network changed meanwhile; a network change while the guard reads (the wallet's
  `chainChanged` event, or its chain read again after a registry read; a check that read nothing through the wallet
  doesn't wait on it twice) voids the check, and nothing is signed. The whole check has
  a 20-second deadline (each registry read its own 10): a wallet that stops answering stops it, refused, never a page
  left waiting. Steps sent one at a time (a wallet without batches, or a
  trade with a chosen fee) are all checked together first (`RB.check`), so a step the guard would refuse stops the run
  before the first is sent. A run is reported to the trade service when it ends (a step after the trade's own that
  stops ends it, the trade still reported); a page closed while the wallet is still asked about a later step leaves the
  trade unreported (docs/OPEN_ITEMS.md item 5).
- **One build:** the guard, its pins, the stylesheet and every page script are served under one build's name
  (`/b/<commit>/guard.js`, `/b/<commit>/guard-pins.js`, …; `src/pages/site.js`), and each page names only its own
  build's. A build's files never change and are kept for good, and a deploy uploads them before the pages that name
  them, so a page loading while a deploy goes out gets one build or the other, never a mix, and a page already open
  keeps working with what it loaded. The pages themselves are checked with the bucket on every load (`no-cache`).
- **Solana:** `RB.solSend` and `RB.solSign` (a base64 wire transaction as the server prepared it) call
  `RBGuard.solana()` and only then the wallet. Sign-in and referral messages go through `RBGuard.solanaMessage()`.

If the guard or its pins didn't load, nothing is signed.

## The pins

`src/pages/guardPins.js` builds them from the same constants the server's builders use (`src/trade/chains.js`,
`cow.js`, `crosschain.js`, `src/gmx/constants.js`, `src/polymarket/contracts.js`, `src/yield/venues.js`,
`src/services/launchpads.js`, `src/trade/networks.js`, `src/trade/solanaOrderProgram.js`) and from the address
settings (`SWAP_FEE_WALLET_EVM`, `MEME_ROUTERS`, `MEME_BUDGETS`, `DEX_BUDGETS`, `YIELD_ROUTERS`, `MEME_BUDGETS_EXECUTOR`,
`DEX_BUDGETS_CHECKER`, `SESSION_KEY_ADDRESS`, `HL_BUILDER_ADDRESS`, `ASTER_BUILDER_ADDRESS`,
`POLYMARKET_SESSION_ADDRESS`, `GMX_UI_FEE_RECEIVER`, `ASTER_AGENT_IP_WHITELIST`, `CRYPTO_DEPOSIT_XPUB`, `SIWE_DOMAIN`,
`SIWE_URI`, the Solana order program, executor and checker, and the fee wallets and treasuries).

- `evm[chainId].contracts`: contracts a call may go to, each with a **kind**: the guard's own rule for its functions.
- `evm[chainId].spenders`: who an approval may name. `unlimited` only for RektBull's audited routers and budgets and
  Polymarket's exchanges; `operator` (setApprovalForAll) only for Polymarket's exchanges, adapters and Router and the
  Yield Router; `cow` and `gmx` (CoW's vault relayer, GMX's Router): held to what the page registered.
- `evm[chainId].gasCapWei`: the most network fee a transaction may allow on that chain, in its native coin (0.25 ETH
  on Ethereum, 0.02 ETH on the L2s, 0.1 BNB, 100 POL, …): far above any trade's real cost.
- `evmPayees`: RektBull's fee wallets and treasuries.
- `signIn`: the domain and URI RektBull's sign-in messages name (`SIWE_DOMAIN`, `SIWE_URI`), so a page can't be made
  to sign another site's sign-in.
- `typed`: what EIP-712 messages may name. `solana`: programs, fee wallets, the order program's executor and checker.

CI builds the pins with the pages, from the committed, reviewed public settings (`deploy/public-settings.json`), never
from a running service, and the API serves no page and no script. The services read the same file in production (the
image carries it), and every service refuses to start in production if its
own settings would pin anything else (`src/pages/site.js`, `checkSettings`): what it prepared would be refused by the
pages' guard. (Anywhere but production, the app builds the same site from its own settings and serves it.)

## The rules

**EVM, on any contract**

| Request | Allowed only when |
|---------|-------------------|
| `approve`, `increaseAllowance`, `increaseApproval` | the spender is pinned on that chain; an amount of 2^159 or more only to a spender pinned `unlimited`; to GMX's Router, at most what the page registered (`expect('allowance')`: an order's collateral, or the USDC and WETH typed for automatic trading); to CoW's vault relayer, at most the registered order's sale. An amount of 0 (a revoke) to a pinned spender, or to any spender on the Safety page only (its approval cleanup): on an NFT, `approve(x, 0)` (the same selector) approves token #0 |
| `setApprovalForAll(op, true)` | the operator is pinned `operator` (false, a revoke, always) |
| Permit2 `approve`, `permit` as a transaction | only an amount of 0: RektBull's pages never give a permit or a Permit2 allowance |
| `eth_sendTransaction`'s network fee | a gas limit of at most 10,000,000; a priority fee no more than the most fee per gas; gas limit (1,000,000 when the page sets none, which the wallet then estimates) × most fee per gas at most the chain's `gasCapWei` |
| Permit2 `transferFrom`, NFT transfers, ERC-777 `send` and `authorizeOperator`, `transferAndCall` | never |
| `transfer`, `transferFrom` | the recipient is the user, a pinned payee, or a deposit address the page checked against the pinned xpub |
| native value | to a pinned contract, a payee or the user |
| contract creation, `eth_sign`, `eth_signTransaction` | never |
| `wallet_sendCalls` | its chain is the wallet's chain, and every call passes |

**EVM, pinned contracts (by kind)**

| Kind | Contract | Checked |
|------|----------|---------|
| `zeroex` | 0x AllowanceHolder | `exec` only; the target is the operator it lends to, and the Settler 0x's registry (pinned) names now, or the one before it, read through the wallet's own network (`eth_call`, each read within 10 seconds or refused), never the API; the Settler's `execute` pays the user and asks for more than nothing |
| `relay` | Relay's Depository (its routers aren't pinned) | `depositErc20` or `depositNative` only, made for the user's wallet; no coins with a token deposit |
| `lifi` | LI.FI's Diamond | read as the Diamond reads it (one reader with the server, `readLifi`): only a reviewed bridge function, by selector (`src/trade/lifiFacets.js`), decoded with its own ABI and re-encoded to the same bytes; the receiver (and the bridge's own refund address) is the user's wallet, no call at the other end; its only source swap is LI.FI's fee step, paying only RektBull's pinned fee wallet (at most its rate) and LI.FI's own, and what's bridged is the rest |
| `gmx` | GMX ExchangeRouter | `multicall` of orders, each `sendWnt` to GMX's order vault, then for an increase `sendTokens` of its collateral to the vault, then its `createOrder` (pays the user, cancels to the user, no callback, the UI fee to RektBull's pinned receiver), with the order's execution fee exactly what its `sendWnt` sent and the fees together exactly the transaction's value, so nothing is left in the vault for another account's order; `cancelOrder` with no value |
| `gmx_subaccount` | GMX SubaccountRouter | the automatic-trading approval: one `multicall` naming one key, the one the page was given for the approval (`RBGuard.expect('given', …)`), that adds it, sends it exactly the ETH the transaction carries and at most `GRANT_CAPS.maxFloatEth`, an order-action expiry within 30 days, a count and a top-up within the caps (`src/gmx/subaccount.js`), and each no more than the user typed (`expect('limits')`); `removeSubaccount` always |
| `meme_router` | RektBull Meme Router | `cancel` (the user's own order), `cancelAll`; never `fill` |
| `meme_budgets`, `dex_budgets` | RektBull's budgets | `openBudget` with the pinned executor (and, for DEX budgets, the pinned checker), in the quote asset the user picked, its limits (per trade, a day, buys a day, in all, the market-cap ceiling, the days, the most loss; for DEX budgets the least pool depth and most price impact) no looser than the user typed (`expect('limits')`); `cancelBudget`, `withdraw`, `endPosition`; never `buy` or `sell` |
| `yield_router`, `aave`, `comet`, `erc4626` | Yield Router and venues | supplies, deposits and withdrawals for the user only; Compound's `allow` only to the Yield Router |
| `trade_router`, `spend_permissions`, `safe_module` | automatic trading | `setOperator`/`setSession` only to RektBull's session key; spend permissions only for the user, to the Trade Router |
| `fourmeme`, `virtuals` | launchpads | four.meme's buy for the user, its sale's fee only to RektBull's fee wallet, at most 1% |
| `merkl` | Merkl Distributor | claims for the user only |
| `pm_ramp`, `pm_redeem` | Polymarket | wraps and unwraps to the user; redeems |
| `cow`, `relay`, `lifi`, `wrapped` | CoW settlement, Relay, LI.FI, WETH | by address (see "What it can't check") |

A call to any other contract passes only in shapes that can't move the user's money: a vote, a delegation to the user,
a Merkle claim for the user, a mint to the user, enabling RektBull's Safe module, and Polymarket's
`authorizeSessionSigner` (only RektBull's Session Key) and `revokeSessionSigner`. Anything else is refused.

**Typed data**

| Domain / type | Checked |
|---------------|---------|
| CoW `Order`, `OrderCancellations` | CoW's settlement; the receiver is the user (or none); an order is the one the page registered (`expect('order')`, once): a sell, not partly fillable, ERC-20 balances, no fee, valid at most `COW_ORDER_VALID_SECONDS` (and two minutes), the user's token against the pinned base, the amount sold and at least the least bought the user saw; its `appData` hashes to the registered document, which names RektBull's app code, a market order and only RektBull's partner fee, to its pinned fee wallet, at most its rate: no hooks |
| RektBull Meme Router `Order` | the pinned router on that chain; the account is the user; the executor is the pinned one |
| Polymarket `Order`, `TypedDataSign`, `ClobAuth` | Polymarket's exchanges; signed for the user (or their Deposit Wallet); RektBull's builder codes (none, while none is pinned); an order is the one the page registered (`expect('order')`, once): its outcome and side, no more dollars or shares than chosen, and a price no worse than shown (Polymarket's own rounding, as the server checks it) |
| Deposit Wallet `Batch` | for the wallet it names, and every call in it passes the EVM rules as that wallet (on Polygon; a 0x Settler in it is confirmed only with the wallet on Polygon, where the registry is read) |
| Hyperliquid `ApproveAgent` | a key the page made itself, or an automatic grant's own key (named `rektbull-auto`), only with an end (`valid_until`, which Hyperliquid reads from the name) at most 30 days away |
| Hyperliquid `ApproveBuilderFee` | RektBull's builder, at most RektBull's highest rate |
| Hyperliquid `SendAsset` | to the user; every other Hyperliquid transfer or withdrawal, and wallet-signed L1 actions, refused |
| Aster `ApproveAgent` | never withdrawals or spot; a key the page made itself, with no IP lock; or the account's own automatic-trading key the page was given (`expect('given')`), only locked to RektBull's pinned outbound address (`ASTER_AGENT_IP_WHITELIST`) and for at most 30 days; `ApproveBuilder`/`UpdateBuilder` RektBull's builder at most RektBull's rate; `DelAgent`, `DelBuilder` |
| RektBull Aster automatic-trading terms (`AsterAutoTradingTerms`) | for the user's account, and the key the page was given for the approval |
| RektBull automatic-trading terms, Snapshot `Vote` | for the user |
| RektBull GMX automatic-trading terms (`GmxAutoTradingTerms`) | for the user's account, and the key the page was given for the approval |
| MetaMask `Delegation` | MetaMask's Delegation Manager; to RektBull's session key, from the user's own account (the root authority); exactly RektBull's five caveats, each enforcer once and with no arguments: the Trade Router as the only target, its `swap` as the only method, that key as the only redeemer, an end at most 30 days away, and a nonce (so "Stop all automatic trading" ends it) |
| `Permit`, Permit2's `PermitSingle`/`PermitBatch`/`PermitTransferFrom` and witness forms | never: a signed permit needs no transaction of the user's, so anyone holding it could use it |
| Anything else | refused |

**Messages:** RektBull's own sign-in (its first line names RektBull's pinned sign-in domain, `SIWE_DOMAIN`, its address
is the signer, its URI is RektBull's, `SIWE_URI`), a referral withdrawal (it pays the wallet signing it), and on the admin page only, a message the pinned swap fee
wallet signs, and only a 32-byte hash (Relay's claim of RektBull's app fees; the server refuses any other claim message).

**Solana:** the fee payer is the user and the only signer. Only pinned programs (System, Compute Budget, Token,
Token-2022, Associated Token Account, Memo, the order program, pump.fun, PumpSwap, Jupiter, Relay's Depository). SOL
transfers only to the user, their wrapped-SOL account and RektBull's fee wallets; token transfers only to the
associated token accounts of the user or a fee wallet; `ApproveChecked` only to the order program's delegate; no
`Approve`, `SetAuthority` or burns; `CloseAccount` only back to the user; new accounts only for pinned programs. The
order program only for `place_order`, `cancel_order`, `place_budget`, `cancel_budget`, `withdraw_position` and
`close_volume_account`, with the pinned executor and checker; never the executor's instructions. The priority fee, paid
by the user whatever the trade does: at most one compute unit price and one limit, together at most RektBull's own cap
(`priorityMaxLamports`, 0.005 SOL; with no limit, counted at Solana's 1,400,000 units). Jupiter: one swap a
transaction, `route_v2` or `shared_accounts_route_v2` only, made by the user, paying out to the user's own token
account for the coin it buys, with no fee inside it and more than nothing back. The Trade desk's fee (a SOL transfer
to its fee wallet) only next to that swap, at most its rate (`SWAP_FEE_BPS`, at most 1%) of the SOL a buy spends or a
sale returns. pump.fun and PumpSwap straight from the wallet only to open the volume account of the user's order
address (trades on them go through the order program). The order program's `place_budget`: limits no looser than
the user typed (`expect('limits')`), as for EVM budgets. An account in an address lookup table can't be read in the
browser, so a transfer, an approval or a swap's payout to one is refused; RektBull's builders keep what the guard reads
(the fee's recipient, the order program's delegate, the swap's wallet, mints, token programs and payout) out of lookup
tables (`compose` in `src/trade/solana.js`). Memo and Relay's Depository pass unread (below).

## Values the page registers

A page tells the guard what the user chose, from the page's own form and never from the API's word for it
(`RBGuard.expect(kind, value)`):

- `agent`: a trading key the page generated for Hyperliquid or Aster, or the throwaway address it uses to revoke one.
- `wallet`: a Safe address the user typed. A deposit address, accepted only once it derives from the pinned xpub at
  the index the invoice names (`RBGuard.expectDeposit(address, index)`; `send.index` on an invoice).
- `order` (once, for 10 minutes): the CoW order (`public/cow.js`: the token, the amount sold, the least bought and the
  appData the user saw) or Polymarket order (`public/predictions*.js`: the outcome, side, dollars or shares, price) the
  user chose; the signed order must be it.
- `limits` (30 minutes): what the user typed for a budget (`public/evm-budgets.js`, `dex-budgets.js`, `sniper.js`) or
  GMX automatic trading (`public/gmx-auto.js`); a field left empty is the default the page showed. The budget, the
  terms and the approval may be no looser.
- `allowance` (10 minutes): what the user lets GMX's Router take: an order's collateral (`public/gmx.js`; for a one-tap
  copy, the collateral the follow was saved with) or the USDC and WETH typed for automatic trading.
- `given`: the one kind from the API: an automatic-trading key the signing service made, which only the API can name
  (the account's own Aster key, `public/aster-auto.js`; the GMX subaccount key, `public/gmx-auto.js`). Hyperliquid's
  `rektbull-auto` keys are accepted by their name. The guard holds each to RektBull's own terms for it: Aster's only
  IP-locked to RektBull's pinned address, never spot or withdrawals, at most 30 days; Hyperliquid's at most 30 days;
  GMX's within GMX's caps and what the user typed, its collateral only what they approved to GMX's Router.

A lying API could still have the wallet approve a key RektBull doesn't hold, within those terms. On Hyperliquid or
Aster that key can't withdraw, but it could lose the account's margin trading against its holder's own orders in a
thin market (Aster's only from RektBull's own address). On GMX it could open and close orders naming its own UI fee
receiver, taking GMX's UI fee (up to GMX's cap) of each, from the collateral the user approved to GMX's Router (now
only what they typed) and the margin in their positions. So the most at risk is what those pages say a user can lose
anyway. The fix is a later step: the signing service attests each key it makes (venue, account, key, end) with a key
of its own, pinned here, and the guard requires it (audit GD-6; it needs a new KMS key, the owner's decision).

## What it can't check

- **0x's Settler actions, and a swap's size and price.** The guard confirms the swap goes through 0x's own Settler and
  pays the user, but not each action inside it, nor that its amount and minimum are what the user asked for: it has no
  price of its own. RektBull's builder approves the AllowanceHolder for exactly the trade, but a compromised API could
  ask for a larger approval (the wallet shows its amount) and then a swap of it at a poor price. The guard checks only
  where the tokens go first (0x's Settler) and who gets the output (the user, at no less than the named minimum); the
  Settler's actions decide where the tokens go from there, and an action can pay someone else, so long as the user
  still gets that minimum. So the most at risk is what the wallet approves to the AllowanceHolder, with only the swap's
  named minimum sure to come back; never more than that.
- **Relay's deposit amount and order, LI.FI's chain and amount, a Jupiter swap's price, and Relay's Solana
  deposits and memos:** the guard reads who a Relay deposit is for, a LI.FI call whole (above), and where a Jupiter
  swap pays out, but has no price of its own: a swap could still be made at a poor price, within the slippage it
  names. Relay's deposit pays out by Relay's own order, which the page can't read. The server decodes all of it and
  simulates each quote before the page sees it (docs/CROSSCHAIN.md, `src/trade/solana.js`).
- **Exact approvals, other than GMX's and CoW's.** An approval to 0x's AllowanceHolder, Relay's Depository, LI.FI,
  four.meme, Virtuals, Polymarket's ramps or the Trade Router is held only below 2^159 ("not unlimited"), not to the
  trade's amount: those contracts take only for the user's own call (the AllowanceHolder within the same
  transaction), so the amount is the wallet's to show.
- **EVM fee transfers' size.** A claim's or a Polymarket redemption's fee is a share of what the step delivers, which
  the guard can't read, so a fee transfer to RektBull's pinned fee wallet can be any amount. It goes only to RektBull's
  own wallet, never an attacker's (on Solana, the Trade desk's fee is held to its rate).
- **The automatic-trading keys from the API** ("Values the page registers", above).
- **The defaults a page shows.** A budget or GMX field the user leaves empty is the default the page showed, which came
  from the API (as did a one-tap copy's saved collateral). The guard holds the request to it, not to a number of its own.
- **Which Relay claim the admin signs.** The fee wallet signs only a 32-byte hash on the admin page, but the hash is
  the API's: which claim (and so which recipient) it is, the page doesn't check against Relay.
- **Polymarket orders' maker for a Deposit Wallet:** the wallet's address isn't derived in the browser.
- **Whose deposit address it is.** A deposit address must derive from the pinned xpub, so the money only ever goes to
  RektBull's own deposit addresses; but the index comes from the invoice, so a compromised API could name another
  account's address and that account would be credited. Nothing leaves RektBull; the user would ask support for the credit.
- **The Telegram Mini App's script** (`/tg`): Telegram's own script, from telegram.org with no integrity check, runs on
  that page before the guard, on the same origin as every signing page, so it could reach what they keep in the
  browser (the manual Hyperliquid and Aster trading keys, the saved tip). Open (audit GD-14): the fix is the Mini App on
  its own origin, or a reviewed copy of the script served from the site.
- **The pages themselves.** If the code that runs the guard were replaced, the guard would be too. That's why the pages
  come from their own bucket, which only CI writes (below): a takeover of the API can't replace them. A takeover of CI
  (or of the repository) could; that's what code review and CI's own access are for.

## Hosting (owner's choice, 14 December 2026: option a)

Same domain, split. The load balancer sends `/v1` (and the server-rendered pages) to Cloud Run and everything else to
a Cloud Storage bucket only CI can write. Responses from the API get `Content-Security-Policy: sandbox` and
`X-Content-Type-Options: nosniff` from the load balancer, so even a compromised API can't serve a page or a script that
runs. The pins are built by CI from committed configuration, and the server checks at boot that its settings match
them. About $18 a month (the load balancer's forwarding rule and the bucket). Built (OPEN_ITEMS item 5, part B): the
runbook is docs/DEPLOY.md, "Hosting".

- **The pages** (`src/pages/site.js`, `scripts/build-site.js`): built once by CI. What changes after a deploy (the
  admin's banner, paused or hidden services and agents, a hidden desk's notice, today's prices, the "At a glance"
  facts) comes from `/v1/site` and `/v1/glance` and is put in by `common.js` as text, never as markup.
- **Their policy:** scripts only from the site itself, never inline, no inline event handlers, `connect-src` only the
  site and Polymarket's order book and geoblock check, nothing may frame them (the Telegram Mini App: Telegram's
  script, framed only by Telegram's web clients). In each page as a `<meta>` tag, and as a header from the load
  balancer, which CI checks before it uploads the pages.
- **The API:** everything it answers carries `Content-Security-Policy: sandbox` (from the app, and replaced by the load
  balancer's own), and its few server-rendered pages (the weekly digests, the protocol records, each agent's page)
  have no script at all. Cloud Run takes traffic only from the load balancer.

## Strictness (owner's choice, 14 December 2026: option a)

The general rules above everywhere, pinned contracts by address, and full decoding of 0x and RektBull's own contracts
(plus GMX, the yield venues, Polymarket's wallet calls and the automatic-trading set-up, which were cheap to decode).

## Adding a contract or a flow

Pin its address in `src/pages/guardPins.js` (from the module the server's builder uses), give it a kind in
`public/guard.js` (`ABI` and `KINDS`) if its functions need checking, and add a case to `test/signingGuard.test.js`:
what the server's builder prepares passes, and the same request with a swapped recipient, spender or executor is
refused. A page flow the guard refuses in the browser tests (`test/browser/`) is a flow the pins don't cover yet.

**Replacing a contract or program that holds users' state** (a new order program, Meme Router or budgets contract):
keep the old one pinned for its exits (cancelling, revoking, withdrawing) for as long as anything is open on it, or
users couldn't get out through RektBull's pages. Pre-launch there's nothing to keep; this belongs in that change.
