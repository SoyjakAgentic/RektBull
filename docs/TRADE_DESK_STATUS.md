# Trade desk: what's left before launch, and what's built

*Updated 4 December 2026. At launch, users trade from their own wallets, signing each trade: on Base, and on the
other chains in [CHAINS.md](CHAINS.md). Every automatic feature is built and switched off until its own steps below
are done. The launch as a whole (the Safety desk, the site, deployment, legal):
[LAUNCH_PLAN.md](LAUNCH_PLAN.md). The design: [SESSION_KEYS.md](SESSION_KEYS.md).*

## What's left

### 1. Before launch (the owner)

1. **Real-wallet testing** ([REAL_WALLET_TESTING.md](REAL_WALLET_TESTING.md)) with MetaMask, Safe and Coinbase. It
   answers two questions nothing else can:
   - Does Coinbase let a website add the Spend Permission Manager as an owner (step 4.3)? If not, the Coinbase path
     needs Coinbase's own permission screen.
   - How does MetaMask actually show the delegation signature (step 2.7)?
2. **One small real trade on Base mainnet that you sign yourself** (the checklist's section 5). It needs the 0x API
   key and your wallet, not the router or the audit.
3. **Deployment, the launch checks and the legal review:** [LAUNCH_PLAN.md](LAUNCH_PLAN.md) sections 3 to 5 and 7.

### 2. The audit: one booking, and every automatic feature on a contract waits for it

The Trade Router passed (November 2026). Still to audit ([AUDIT_BRIEF.md](AUDIT_BRIEF.md), section 1):

- `RektBullYieldRouter.sol`, again, with its changes since November 2026;
- `RektBullMemeRouter.sol`;
- the Solana order program, with budgets and its DEX venues (`dex_buy`, `dex_sell`);
- `RektBullMemeBudgets.sol` and `RektBullMemeHold.sol`;
- `RektBullDexBudgets.sol`.

None of them holds real funds until every finding is fixed or explicitly accepted.

### 3. Switching on, one feature at a time

Each is off until its steps are done. The steps are the owner's unless they say otherwise.

| Feature | Waits for | Then | Details |
|---|---|---|---|
| Automatic trading on the Trade Router: Base, then Ethereum and Arbitrum | Real-wallet testing | Deploy each router from your hardware wallet (the scripts are ready and rehearsed); the KMS session key and the trade service, with one Base Sepolia transaction signed by it; `SESSION_KEY_ADDRESS` and `AUTO_TRADING_NETWORKS`; `_DEPLOY_TRADE=true` | [ROUTER_DEPLOYMENT.md](ROUTER_DEPLOYMENT.md), [LAUNCH_PLAN.md](LAUNCH_PLAN.md) section 8 |
| Automatic yield rebalancing | The Yield Router's re-audit | Deploy it, set `YIELD_ROUTERS`, test with MetaMask's EIP-7702 prompt, the setup page (code, section 4), `YIELD_AUTO_ENABLED`, the legal review | [YIELD_ROUTER.md](YIELD_ROUTER.md) |
| Limit orders, stop-losses and take-profits on BNB Chain and Base (the Meme Router) | The audit | Deploy it; the executor's KMS key; `MEME_ORDERS_ENABLED`, `MEME_ROUTERS`, `MEME_ORDERS_EXECUTOR` | [MEME_ROUTER.md](MEME_ROUTER.md) |
| Solana orders, the graduation sniper and automatic copy buys on Solana | The audit | The program's keypair made offline; deployed from your hardware wallet, then made final; the lookup table; the executor's KMS key; a devnet run; the Yellowstone stream; a few days of watching graduations before setting the sniper's defaults | [SOLANA_ORDERS.md](SOLANA_ORDERS.md) "Deploying", [SNIPER.md](SNIPER.md) "Before switching it on" |
| The sniper and automatic copy buys on BNB Chain and Base launchpads | The audit | Deploy the Meme Budgets contract; `MEME_BUDGETS_ENABLED`, `MEME_BUDGETS`, `MEME_BUDGETS_EXECUTOR`, `KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION` | [SNIPER.md](SNIPER.md) "BNB Chain and Base" |
| Automatic copy buys in DEX pools on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain | The audit | Deploy the DEX Budgets contract; the checks service and its key; `DEX_BUDGETS_ENABLED`, `DEX_BUDGETS`, `DEX_BUDGETS_CHECKER` | [BUDGET_ORDERS.md](BUDGET_ORDERS.md) "DEX pools", [DEPLOY.md](DEPLOY.md) "The checks service and its keys" |
| Hyperliquid perps | Nothing | First the region headers on the load balancer (`GEO_COUNTRY_HEADER`, `GEO_SUBDIVISION_HEADER`; without them everyone is blocked), then `HL_ENABLED`. Automatic and copy trading: the `hl-agents` key ring, its role and `KMS_HL_AGENT_KEY_RING` (DEPLOY.md), a testnet run, 100 USDC on the builder address, `HL_AUTO_ENABLED` | [HYPERLIQUID.md](HYPERLIQUID.md) |
| Aster perps | Nothing | Register the builder and keep 100 ASTER on it; `ASTER_BUILDER_ADDRESS`, `ASTER_ENABLED`; a small live test. Automatic and copy trading: the KMS key, a fixed outbound address (`ASTER_AGENT_IP_WHITELIST`), `ASTER_AUTO_ENABLED`, `HL_COPY_ENABLED` | [ASTER.md](ASTER.md) |
| GMX perps (Arbitrum) | Nothing | The UI fee receiver: set its rate onchain (`setUiFeeFactor`), `GMX_UI_FEE_RECEIVER`, `GMX_ENABLED`; `node scripts/gmx-simulate.js`; a small live test | [GMX.md](GMX.md) |
| Polymarket | Nothing | The builder profile and its rates on polymarket.com, `POLYMARKET_BUILDER_CODE`, the Builder API key in Secret Manager, `POLYMARKET_ENABLED`, a first real trade. Automatic AI trading and copying: the KMS session key, `POLYMARKET_SESSION_ADDRESS`, `POLYMARKET_AUTO_ENABLED` and the admin switch. AI proposals only once the forecasts beat the market | [POLYMARKET.md](POLYMARKET.md), [AI_PROPOSALS.md](AI_PROPOSALS.md) |
| Cross-chain swaps | Nothing | The Relay API key; the LI.FI integrator registered (until then, Relay only) | [CROSSCHAIN.md](CROSSCHAIN.md) |
| Referral payouts | Nothing | The two KMS payout keys and their addresses; the float sent from the fee wallet | [REFERRALS.md](REFERRALS.md) |
| Meme coin picks offered to users | A few hundred picks scored | "Offer meme proposals" in the admin panel | [MEME_PROPOSALS.md](MEME_PROPOSALS.md) |
| The Telegram Mini App | Nothing | BotFather's menu button | [TELEGRAM_APP.md](TELEGRAM_APP.md) |

### 4. Code not built yet

| Item | Notes |
|---|---|
| The setup page for automatic yield rebalancing | The API is built |
| Zora and Flaunch coins in budgets (Base) | They trade only through their own v4 hooks, priced in other coins: a two-step buy and a reviewed hook, decided separately ([BUDGET_ORDERS.md](BUDGET_ORDERS.md)) |
| Aster: Points on its fills, take-profit and stop-loss from the page, Telegram commands | [ASTER.md](ASTER.md), "Not yet" |
| Signing in the Telegram Mini App without leaving Telegram (WalletConnect) | Waits for the owner's decision on its licence ([MOBILE.md](MOBILE.md)) |
| Automatic trading for Phantom's EVM side | Waits for Phantom to support EIP-7702 delegations |
| Milestone 5: Solana with Phantom (Squads Smart Account or Swig) | **For the owner to decide whether it's still wanted:** Solana's automatic trading now runs through the order program (orders and budgets), whose limits are onchain |
| Verifying the testnet contracts on Basescan | Harmless; nice for testers |

## Done

| Milestone | What | Where |
|---|---|---|
| 0 | Trade Router: no admin, fee ≤ 1% to a fixed wallet, Chainlink price bound, per-account USD limits, sell exemption. Live on Base Sepolia | `contracts/contracts/RektBullTradeRouter.sol`, `contracts/deployments/base-sepolia.json` |
| 1 | Approve-each trading on Base for any EVM wallet; KMS signer; permissions registry; trade service; `/trade` page with limits | `src/trade/`, `public/trade.*` |
| 2 | Automatic trading for MetaMask (EIP-7702 + delegation), positions and exits (take-profit / stop-loss), Soyjak check parity | `src/trade/autonomous.js`, `exits.js`, `test/soyjakParity.test.js` |
| 3 | Safe (RektBull Safe Module) and Coinbase Smart Wallet (spend permission to the router) | `contracts/contracts/RektBullSafeModule.sol`, `src/trade/permissions.js` |
| — | Audit brief and real-wallet checklist | [AUDIT_BRIEF.md](AUDIT_BRIEF.md), [REAL_WALLET_TESTING.md](REAL_WALLET_TESTING.md) |
| — | Sign-in for Coinbase wallets not deployed yet (EIP-6492) | PR #8, `src/auth/erc6492.js` |
| Stage 3c | New Graduations: an alert when any coin graduates from Virtuals', four.meme's or pump.fun's curve and passes RektBull's token, bundle and (on Solana) mint checks; a check that couldn't run fails it; at most 60 checks an hour and 10 alerts a day; each with its checks, sources and a buy to review. Free, off until switched on with one tap on the Live card's "Just graduated" column. Migration 107 (docs/LAUNCHES.md) | `src/services/newGraduations.js`, `public/launches.js` |
| Stage 3b | Graduation Watch: an alert when a coin on Virtuals', four.meme's or pump.fun's curve is 90% sold, and when it graduates, for coins the user holds through RektBull and up to 10 they add ("Alert me at graduation" on the Live card's nearest-to-graduating column, the token page, `/agents`); each coin read from the launchpad every 15 seconds, once for everyone. Free, on unless switched off. Migration 106 (docs/LAUNCHES.md) | `src/services/graduationWatch.js`, `public/launches.js`, `public/token.js` |
| Stage 3a | The Wallet Tracker: follow up to 5 wallets free (25 with Safety Pro) on Base, Ethereum, Arbitrum and BNB Chain; each buy or sell read from the chain's Transfer events every 5 seconds and alerted within seconds, with the token check and bundle check run and the buy ready to sign; the "Wallets you follow" card on `/launches`. Migration 025 (docs/WALLET_TRACKER.md) | `src/services/walletTracker.js`, `public/follow.js` |
| Stage 1 (Virtuals) | Virtuals' current launchpad, BondingV5 with FRouterV3: tokens bought and sold on its curve, its anti-sniper tax and "Project 60 days" drain risk read from its contracts and shown before a buy; Virtuals' controls over the coin (blocking transfers, taxing contracts' transfers at any rate) confirmed before every Virtuals buy, curve or graduated, with the user's wallet read from the coin's contract; the old Bonding kept for selling only (docs/LAUNCHES.md) | `src/services/launchpads.js`, `src/trade/rules.js`, `src/trade/virtualsControls.js`, `src/trade/calls.js`, `contracts/scripts/curveCheck.js` |
| Stage 1d | Protected sending on `/trade`: a speed setting for trades the user signs (Standard leaves the fee to the wallet; Fast and Fastest offer the 75th and 95th percentile priority fee of the chain's last 20 blocks, never 0 and never over RektBull's most for the chain (`PRIORITY_CEILING_GWEI`, about a dollar or less at 300,000 gas; over it the wallet chooses: the RPC is a third party), each step sent with it; none on Arbitrum, which orders by arrival), and one-click "add protected network": Flashbots Protect on Ethereum, PancakeSwap MEV Guard or 48 Club on BNB Chain (48 Club's own check shows when the wallet uses it), each with its caveats from its documentation; Base and Arbitrum need none (no public mempool). Migration 024 | `src/trade/fees.js`, `public/trade.js` |
| Stage 1c | The live launch feed on `/launches`: new launches, nearest to graduating and just graduated, read from Clanker's, Zora's, Virtuals' and four.meme's own contract events every 10 seconds while the page is open; new ones highlighted as they arrive; each card with its flags, the token page and a checked buy (docs/LAUNCHES.md) | `src/services/liveLaunches.js`, `public/launches.js` |
| Stage 1b | The token page (`/token?chain=&token=`, not indexed): price tiles and a candle chart (1 min, 5 min, 1 hour, 1 day; the short ones redrawn while in view) drawn on the page from GeckoTerminal's figures (no third-party script or frame), live trades refreshed every 15 s while in view, top holders with the pool, lockers, burn addresses and the creator marked, what the creator holds now (read from the chain), the launchpad and how close its curve is to graduating, GoPlus's flags, and the project's links each checked against GoPlus's phishing list (a listed one is shown, not linked). Buy buttons open the Trade desk with the amount set. Linked from Launches and from the Trade page. **Solana tokens** (24 December 2026): the same price tiles, chart, live trades and links (the mint kept as given: base58 is case-sensitive; Solscan for the explorer); the top holders from Solana RPC (its 10 largest token accounts by owner, cached 5 minutes for that mint and main pool: the main pool, a burn address, another program's account such as a curve or a locker (an address off the ed25519 curve, which no key can sign for, or a key's account another program owns), a wallet (a key, with or without SOL), or unknown when the account's owner couldn't be read, counted as neither and its share given beside the wallets'; no holder count); no creator, launchpad or GoPlus flags yet, each saying so, with the full token check (mint and freeze authority) a button away. Solana coins on Launches, Graduation Watch and the Wallet Tracker now link here too. A pair's price is its base token's, so prices are read only from pairs where the token is the base (DexScreener lists a token's pairs on either side); with none, there's no price, saying why. Token pages' GeckoTerminal and Solana RPC holder reads are capped a minute (docs/COST_LIMITS.md) | `src/services/tokenPage.js`, `public/token.js` |
| Stage 2c | The Live card on Solana: pump.fun's new coins (GeckoTerminal's newest pools, every 20 s, with what the mint says), the curves nearest to graduating (each read from the chain: how much of the 793.1 million is sold, from pump.fun's Global account), and coins that just graduated to PumpSwap (the curve shows `complete`). Meme Watch watches Solana positions: the mint's authorities in place of GoPlus's flags, and a graduation alert | `src/services/solanaLaunches.js`, `src/services/myAgents.js`, `public/launches.js` |
| Stage 2a | Sign in with a Solana wallet (Phantom, Solflare, MetaMask's Solana account, through the Wallet Standard), or an EVM one, and link the other kind; accounts are never merged. EVM-only features ask a Solana-only account to link an EVM wallet (`evm_wallet_required`). Migration 026 | `src/auth/siws.js`, `src/auth/siwe.js`, `public/common.js` |
| Stage 2b | Solana trades the user signs: pump.fun's curve, PumpSwap, Raydium LaunchLab and every token with a pool, through Jupiter's Swap API v2 Router (no Jupiter fee), against SOL. One transaction per trade, signed once: Jupiter's swap, then RektBull's 1% as a SOL transfer. Every instruction Jupiter returns is checked (programs, signer, amount, slippage, no fee inside, output to the user's own account), and the whole transaction is simulated before the wallet sees it. The EVM buy checks (token check, bundle check, per-trade amount, selling straight back); the speed setting sets the priority fee (RektBull's own compute budget only: Jupiter's is left out and one anywhere else in its instructions is refused; Jupiter's suggested price on Standard is held to the same 0.005 SOL cap as Fast and Fastest, and the browser's guard holds the signed transaction to it too). Confirmed from the transaction's own token balances | `src/trade/solana.js`, `src/providers/jupiter.js`, `public/trade.js` |
| Stage 2c | Your tip on Solana trades you sign (docs/PRIVATE_SEND.md, "Trades you sign"): none by default, or up to 0.01 SOL per route to Jito, Helius Sender or both, a transfer in the trade's own transaction to their own tip accounts (never RektBull's), paid only if the trade succeeds. With a wallet that signs without sending, the wallet only signs; RektBull sends exactly what it prepared (checked byte for byte, and the wallet's signature) to those routes, and the usual way after the grace period. Migration 098 | `src/trade/solana.js`, `src/trade/proposals.js`, `src/trade/privateSend.js`, `public/trade.js`, `public/guard.js` |
| Perps | Hyperliquid perps on `/perps` (docs/HYPERLIQUID.md): markets for everyone; trading from the user's own Hyperliquid account with a trading key made and kept in the browser, approved by the wallet, which can never withdraw; a relay that never carries a transfer or withdrawal; a 0.025% builder fee on fills, approved once; automatic trading through RektBull's agent (KMS key) with the user's limits, enforced by the trade service, not onchain (the one exception in CLAUDE.md); region blocks per venue in the admin panel, starting with each venue's own banned list. Off until `HL_ENABLED` / `HL_AUTO_ENABLED`. Migration 027 | `src/hyperliquid/`, `src/compliance/regions.js`, `public/perps*.js` |
| Predictions | Polymarket on `/predictions` (docs/POLYMARKET.md): markets, books, resolution notes; the user's Deposit Wallet created, approved and funded from their own wallet; orders prepared by RektBull, signed by the wallet and sent from the browser straight to Polymarket with credentials kept in the tab; RektBull's builder code in every order (0.01% on fills, paid by Polymarket); region blocks never stop selling or withdrawing. Off until `POLYMARKET_ENABLED`. Migration 028 | `src/polymarket/`, `public/predictions.js` |
| Stage 1e | A faster click (one click, stage 2): while the trade form is open and in use (the tab visible, the user active on it in the last two minutes), the page checks the preview again quietly at 20 s, so a click trades on a fresh one at once instead of asking for a second click; a background refresh that fails leaves the shown preview alone until it's too old, and no refresh runs on a hidden or idle tab (each is a whole preview: free data plans first). A background refresh of a sale says it's one (`refresh: true`), so it isn't counted as protective (`src/lib/protective.js`) and never takes the request and provider capacity kept for exits. On the click, the server reads what it can side by side (settings, base price, fee wallet, launchpad; on Solana the wallet's SOL with the checks, and the token account while the transaction is put together, finished before the simulation, which runs as of at least that read's slot, and read again as of at least the simulation's own slot, the buy refused if it moved in between; on both, the sale back priced on exactly what the click's quote gets, as soon as that quote is in: on EVM while the token and bundle checks finish, on Solana while the transaction is simulated, since no estimate from the preview's amount is a floor for every token), and the network fee alongside the checks. A click trades only on the preview on screen when it was made, for the trade as it then was: a preview that lands after the click (a quiet refresh, or the first check), or a trade edited while the click waits, is shown and needs another click; a sale goes ahead when its check can't run (it's how you get out), but only as it was when the click began, so one edited while the click waits needs another click even if its new check fails. Snipe now asks for the user's word before anything is read or quoted, and is never refreshed in the background (each of its previews starts the checks it skipped, and their alert). The click's own checks still all run on the server, on a fresh price; the token and bundle checks come from the shared cache the preview filled; the signing guard and its library are unchanged (the library already loads with the page). Each one-click trade records its times (`plan.timing`): every check on its own (`steps`), the server's total, the checks as the page waited for them and the guard (`page`), and the click to the moment the wallet was asked; the admin dashboard shows them by chain ("Click speed on the Trade desk": medians and 95th percentiles) | `src/lib/steps.js`, `src/trade/proposals.js`, `src/trade/rules.js`, `src/trade/solana.js`, `public/trade.js`, `public/common.js`, `src/admin/dashboard.js` |
| Stage 1a | One click (catching up with Axiom, stage 1): the checks run as soon as a token is picked (`POST /v1/trading/preview`, stores nothing); a click within 30 s sends the checked trade to the wallet in one step (`POST /v1/trading/trades`), every check run again on a fresh price, refused if the price is now past the preview's worst case; the token check, bundle check, firm quote and sale back run at the same time; buy and sell buttons each user sets; each trade records how long the click took to reach the wallet (`plan.timing`). Migration 023 | `src/trade/proposals.js`, `src/trade/rules.js`, `public/trade.js` |

Tests: 53 contract tests (fork of Base Sepolia, real MetaMask, Safe and
Coinbase contracts), the end-to-end test of all three wallets
(`test/autonomous.e2e.js`), the browser test (`test/browser/tradePage.js`).
All green in CI when we stopped.

### Built since, each off until section 3

| Built | What | Where |
|---|---|---|
| 11 November 2026 | Milestone 4: Ethereum and Arbitrum (Flashbots Protect on Ethereum), one deploy script for all three chains | [ROUTER_DEPLOYMENT.md](ROUTER_DEPLOYMENT.md) |
| 30 November 2026 | Trades the user signs on eight more chains, chosen by measured volume (Robinhood Chain, Polygon, HyperEVM, Avalanche, Monad, Arc, Optimism, Unichain) | [CHAINS.md](CHAINS.md) |
| 11 to 24 November 2026 | Limit orders, stop-losses, take-profits and trailing stops: the Meme Router (BNB Chain and Base) and the Solana order program | [MEME_ROUTER.md](MEME_ROUTER.md), [SOLANA_ORDERS.md](SOLANA_ORDERS.md) |
| 28 November to 3 December 2026 | Budgets: the graduation sniper and automatic copy buys on Solana (pump.fun, PumpSwap, Raydium, Orca, Meteora), BNB Chain and Base launchpads, and DEX pools on Ethereum, Arbitrum, Base and BNB Chain, with the checks service | [BUDGET_ORDERS.md](BUDGET_ORDERS.md), [SNIPER.md](SNIPER.md) |
| 26 November to 3 December 2026 | Copy trading: one-tap copies the user signs, automatic copies within a budget, copying Hyperliquid traders (onto Hyperliquid or Aster) and Polymarket traders, and wallet rankings over 24 hours to 90 days | [WALLET_TRACKER.md](WALLET_TRACKER.md) |
| 30 November 2026 | Aster perps | [ASTER.md](ASTER.md) |
| 30 November to 1 December 2026 | CoW Swap orders and cross-chain swaps (Relay, LI.FI) | [COWSWAP.md](COWSWAP.md), [CROSSCHAIN.md](CROSSCHAIN.md) |
| 17 November to 2 December 2026 | Points, referrals and referral payouts | [POINTS.md](POINTS.md), [REFERRALS.md](REFERRALS.md) |
| 26 December 2026 | Second review of the Trade desk's signing (TD-1 to TD-7): 0x's swap read back before the wallet signs it; Solana compute budget RektBull's own and capped (the guard too); approving a proposal pauses with the Trade desk and asks again for any new high risk; priority fee ceilings per chain; cross-chain calldata read (Relay's deposit, LI.FI's BridgeData; the guard too); CoW's price held to 0x's | [CROSSCHAIN.md](CROSSCHAIN.md), [COWSWAP.md](COWSWAP.md), [SIGNING_GUARD.md](SIGNING_GUARD.md), [SESSION_KEYS.md](SESSION_KEYS.md) |

## Known issues

- `zod` inside Hardhat 3 has an audit finding with no fixed release (it only
  validates our own config). `uuid` is pinned with an override in
  `contracts/package.json`.
- The Base Sepolia test price feeds never update; the test router accepts
  prices up to a year old. Mainnet uses real feeds with their heartbeats.
- Docker image build wasn't fully verified here (Docker Hub rate limit).

## How to pick it back up

1. Read this file, then SESSION_KEYS.md section 7.
2. Run the tests (CLAUDE.md lists them).
3. Start with whichever item in sections 1 and 2 is done; its result decides what comes next.
