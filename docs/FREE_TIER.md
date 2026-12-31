# Running on free data plans

Every external data call goes through `providers/usage.track()`, which counts
calls per provider per UTC day and skips a provider at its limit
(`PROVIDER_DAILY_LIMITS`), warning at 80%.

**Room for exits** (#217 review): a call made to protect money already in a position is never refused by a daily
limit, and every other call stops `PROVIDER_EXIT_RESERVE_PCT` (10%) short of it, so reads (a busy page, rankings,
price refreshes) can't use up what exits need. Protective calls are the ones made inside `usage.protective()`: every
API request `lib/protective.js` counts as protective (a sale, a close, a stop-loss or take-profit, a cancel, stopping
automatic trading or a copy, withdrawing from a hold, revoking a permission, the browser's report of what a venue
answered), and the trade service's exits (budget sales in `trade/sniper.js`, `dexBudgets.js` and `memeBudgets.js`,
copied Polymarket sales and their retries, Hyperliquid and Aster close orders), and in the checks service, whose
reads for a sale run in its own process, each sale it's asked to sign. The checks service takes no switch or limit from
the admin panel: its own `PROVIDER_DAILY_LIMITS` only. Over the limit, an exit goes ahead
and a warning is logged once a day. A provider switched off in the admin panel is off for every call, exits included:
that switch is the owner's. The per-IP request limit gives protective requests a bucket of their own, the same size,
so reads from one address never use it up (`src/app.js`).

Results are cached (`lib/cache.js`):
token scans 6 hours, market data 5 minutes, AI reports 1 hour, and GoPlus's free flags for one token 6 hours (20 a day per visitor, 100 signed in).

**Check each provider's current free-plan limits and terms before launch** (the token check's sources, as checked on
31 December 2026: docs/TOKEN_CHECKS.md, "Owner checklist"; Etherscan's free plan is for personal use only). The owner is
alerted at 80% of any provider's daily limit, and again when only the share kept for exits is left.
Free plans change (Etherscan changed which chains its free plan covers in
2025), and some restrict commercial use or require attribution.

| Provider | Used for | Key | Fallback |
|---|---|---|---|
| Your RPC (e.g. Alchemy free plan) via `RPC_URLS_<CHAIN>` | Contract reads, deposit watching, balances (batched through Multicall3) | Yes | Next listed endpoint, then the public RPC |
| Public RPCs (publicnode, mainnet.base.org, ...) | Same, last resort | No | — |
| publicnode's keyless RPCs, for event logs (`eth_getLogs`) | The live launch feed: the launchpads' events on Base and BNB Chain, once every 10 seconds per chain while anyone watches, only the blocks since the last read (your `RPC_URLS_<CHAIN>` first) | No | The last good list stays up, saying why it couldn't be updated; with none yet, the card says so |
| dRPC's, 1RPC's and a few other keyless RPCs, for logs filtered only by topics | The Wallet Tracker: two `eth_getLogs` per chain every 5 seconds while anyone follows a wallet (once a minute on a chain whose trades are pushed over `RPC_WS_<CHAIN>`), only the blocks since the last read (your `RPC_URLS_<CHAIN>` first; publicnode refuses these) | No | The chain keeps its place and the next read picks up what was missed; set your own `RPC_URLS_BSC` for production (docs/WALLET_TRACKER.md) |
| Etherscan API V2 | Verified source, ABI, role logs, token transfers | Free key | Blockscout |
| Blockscout PRO API | Same, for chains Etherscan's free plan won't serve | Free key | The chain's public Blockscout |
| Public Blockscout explorers (eth., base., arbitrum., optimism., polygon.blockscout.com) | Same, last resort; rate-limited | No | — (check marked "not checked") |
| GoPlus | Honeypot, tax, owner-power flags, holders, LP locks; its phishing site list. Skipped for a minute after five failures in a row; a Trade desk click waits for it only 1.5 seconds past our own checks (docs/TOKEN_CHECKS.md) | No | Our own checks still run, with our own read of the largest holders (Blockscout and the RPC) and, once switched on, Honeypot.is |
| Blockscout PRO (holder lists) | The largest holders, only when GoPlus didn't answer. Not Base on the free plan; not BNB Chain at all | Free key | The chain's public Blockscout; else the check says it couldn't run (BNB Chain: a buy waits for GoPlus) |
| Honeypot.is | A simulated buy and sale on Ethereum, BNB Chain and Base, only when GoPlus didn't answer. Off (`HONEYPOT_IS_ENABLED`) until Honeypot.is permits showing its results (docs/TOKEN_CHECKS.md, "Owner checklist") | No | 0x's sale back |
| RugCheck | A second opinion on Solana tokens, read only ahead of time (never waited for); kept 30 minutes | No | RektBull's own Solana reads |
| Telegram Bot API | Agent alerts | Bot token (free) | The other channels |
| Resend | Alert emails | Free plan, then pay per email (check current limits) | The other channels |
| Web Push (browsers' own push services) | Browser notifications | VAPID keys (free) | The other channels |
| Your RPC / public RPC: `eth_simulateV1` | Find money's claim simulation (what the claim delivers, so its fee is a share of it) | No | The claim isn't prepared |
| DefiLlama | Prices for trading and portfolio values | No | "Not priced", never guessed |
| 0x | Buy-then-sell honeypot test, taxes (EVM) | Free key | GoPlus's figures |
| Jupiter | Buy-then-sell test (Solana) | Optional | — |
| DexScreener | Liquidity, volume, price, token age | No | — |
| DefiLlama (api.llama.fi) | Research and the weekly digest: fees and DEX volume in the last 24 hours, recorded hacks, total TVL history. Cached 30 minutes (hacks 6 hours), so a few calls an hour whatever the traffic | No | "DefiLlama didn't answer"; a missing part (fees, hacks) is listed as not checked |
| DefiLlama stablecoins (stablecoins.llama.fi) | Research and the weekly digest: each stablecoin's supply, peg mechanism and price. Cached 30 minutes | No | The page names the part that didn't answer |
| Merkl (live campaigns) | The Channel Poster's campaign drafts and the claims check: the top 100 live incentive campaigns per chain by money in them. Cached 15 minutes (about 600 calls a day for six chains, whatever the traffic) | No | A chain that didn't answer is named |
| GeckoTerminal | A token's pools, for its signals (`services/tokenSignals.js`). The token page (EVM and Solana): a pool's latest trades (cached 15 seconds, refreshed only while the page is in view) and price candles (cached 20 seconds for 1-minute candles up to 30 minutes for daily ones). Free plan about 30 calls a minute for the whole server; one retry after a 429 | No | The page says it's busy and to try again in a minute. Many token pages open at once can reach the limit: GeckoTerminal's paid API is the step up |
| Anthropic | Report writing | Paid per use | Covered by the report price |

## What a visitor costs (measured)

Responses are gzip-compressed, and pages that only need a wallet to sign in
don't load ethers (514 KB): it's on `/safety` and `/trade` only. A first visit
to a page without ethers was about 164 KB on the wire (fonts included; measured on the
Discover page, since removed); a visit to another
page after that is about 40 KB. At Cloud Run's list prices that is roughly
$0.00002 for a first visit, mostly bandwidth; the data behind the free pages is
fetched on timers, so it costs the same whatever the traffic.

## A portfolio read's cost

One read is one explorer call per chain (the wallet's token transfers), one
Multicall3 batch per chain for balances, one DefiLlama price call, plus the
DeFi position read (`defi/positions.js`). It's cached 5 minutes per wallet and limited to 5 a day
without signing in, 30 signed in. A slow part is cut off after 25 seconds and named, so the page
still answers.

## The launch check's cost (Launch Safety)

One check reads the token's first 1,000 transfers and its creation (2
explorer calls), whether each of the 60 largest early receivers is a contract
(RPC), each of the 30 largest early buyers' first funding (1 or 2 explorer
calls each), each funder's funding up to 3 steps back toward the deployer
(shared funders are read once), balances and supply (RPC). That is roughly
60 to 120 explorer calls and 100 RPC reads on EVM chains, and about 150
Solana RPC calls. It's cached 30 minutes per token, runs for a young coin's buy and for Launch Safety (free), and
the agent reads only the flagged wallets'
balances after its first check. Explorer free plans allow about 5 calls a
second, so a check takes 10 to 30 seconds. **Set `RPC_URLS_SOLANA`** (a free
Helius or Alchemy plan): the public Solana endpoint rate-limits hard, and a
check that reads too little is refused, rather than guessed.

## What's not on free data yet

- **Tax and profit reports:** need full transaction histories and historical
  prices; free plans run out quickly.
- **Sybil filtering and team reports:** need bulk onchain data (e.g. Dune).
- **The position risk monitor at scale:** fine for a few hundred users on
  free plans, then needs paid RPC.

Sell these once paid runs justify paid data, and upgrade providers one at a
time as their limits are reached (`GET /v1/admin/provider-usage` shows which).

## The weekly digest's cost

Two Claude calls a week, the writer and the fact-check (about 4,000 tokens
in and 1,500 out in all at the default model: cents a month), plus the
cached data the other desks already read.

## Sponsored posts' cost

Nothing extra: the phishing check on a sponsored link is GoPlus's free
call, cached for an hour, made when it's saved and on clicks.

## The newsletter's cost

Resend's free plan: 100 emails a day, 3,000 a month, which covers about
100 confirmed subscribers (plus confirmation emails). Beyond that, its
paid plan (from about $20 a month for 50,000 emails).

## AI cost

Every AI call's tokens are recorded per model and day, with an estimated
cost from list prices (`GET /v1/admin/provider-usage`, under `ai`), so the
real cost of each AI feature can be read rather than guessed.


Nothing users run costs RektBull AI: the AI writes the weekly digest (`REPORT_MODEL`, capped at 1,600 output
tokens a draft), the Polymarket forecasts (`FORECAST_SCREEN_MODEL`, `FORECAST_MODEL`, behind their admin switch)
and the meme picks' explanations (`MEME_PROPOSAL_MODEL`, 600 tokens each); token checks and the AI agents'
scheduled runs use none. All of it is capped by the admin panel's daily AI budget. To lower cost further, change
those models or `REPORT_EFFORT`; no code change needed.

## Paid plans chosen for launch (Chainstack)

The owner chose two Chainstack plans, $49 a month each, to buy before launch
(23 November 2026). Neither is needed until then, and both slots are ready:

- **Chainstack's node API (RPC):** its endpoint URLs go in `RPC_URLS_<CHAIN>`
  (`RPC_URLS_SOLANA`, `RPC_URLS_BASE`, `RPC_URLS_BSC`, …), comma-separated. Your
  own endpoints are always asked first, with the free public ones after them.
  - The URL carries the access key, so it's a secret: put it in the
    environment's secret settings.
  - On Solana this is what the token checks, the bundle check and the launch
    feed's RPC reads use. On BNB Chain the Wallet Tracker's log queries need
    an endpoint of your own in production.
- **Chainstack's Solana Yellowstone gRPC:** `YELLOWSTONE_GRPC_URL` and
  `YELLOWSTONE_GRPC_TOKEN`. The $49 plan allows 2 connections at once: one
  stream, from one worker at a time (a database lock), and one spare for
  deploys and reconnects. It streams pump.fun's events to the Solana launch
  feed ([LAUNCHES.md](LAUNCHES.md#pumpfuns-events-streamed-yellowstone-grpc-built-off-until-its-key-is-set)).
  Unset, the feed polls GeckoTerminal and RPC.

The admin panel's External services tab counts calls to each. Its health view
shows whether the stream is live.
