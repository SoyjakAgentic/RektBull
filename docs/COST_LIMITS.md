# Limits set to keep data costs down

RektBull hasn't launched yet. Some features are deliberately narrowed so the
data plans stay small. This is the register of those choices, kept so each one
can be lifted once there's volume to justify the cost.

**When to lift one (the owner's direction, 25 November 2026):** when RektBull's
own trading-fee revenue grows. Order fills, swaps, perps and Polymarket fees
are recorded per user in `reward_points.fee_usd` and on the admin dashboard.

**What stream volume does and doesn't tell you:** a busy stream is not, by
itself, a sign of revenue. The streams below count everyone's trades on
pump.fun, four.meme and the pools RektBull watches, not only RektBull's users'.
A day the market is busy costs more data whether or not RektBull earned more
that day.

Every limit below is an admin setting or a constant named here. Raising one is
a settings change, not a rebuild, unless noted.

## The plans they protect

- **Chainstack Growth:** $49 a month for 20 million request units and 250
  requests a second (BNB Chain and Base RPC and WebSockets). Sized on
  25 November 2026 (docs/MEME_ROUTER.md). Every pushed WebSocket log counts as
  a request.
- **Chainstack Yellowstone gRPC (Solana):** $49 a month for two streams (since
  10 June 2026; $149 for 7, $449 for 25): the shared one (pump.fun's events, the
  rankings, the sniper, Meme Watch's insiders, the followed wallets as backup)
  and the followed wallets' own, at "processed". At most 20 filters each
  (`providers/yellowstone.js`, `MAX_FILTERS`). A followed wallet's sale seen
  at "processed" costs a few `getSignatureStatuses` calls on the Solana RPC
  (one each half second until it's confirmed, about one to three), and while any
  wait past that, one call every 3 seconds for all of them.

## BNB Chain and Base (the WebSocket stream, `trade/memeStream.js`, admin panel: Controls, "Order triggers over WebSocket")

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| `daily_budget`: pushed logs a day, both chains | 150,000 (about 4.5 million a month) | At it, price and curve subscriptions stop until the next UTC day: orders fire on the trade pass's polling, up to about 25 seconds late instead of within a block | Raise in the admin panel; check the month's total against the plan |
| `max_pools`: pools streamed per chain | 10, the orders nearest their trigger first | Other orders fire on polling | Raise in the admin panel |
| `arm_pct`: how near its trigger an order must be to be streamed | 15% | Orders further away fire on polling until they come near | Raise in the admin panel |
| `max_insider_coins`: Meme Watch coins streamed per chain | 50, coins with an exit first | The rest get Meme Watch's 6-hour check instead of alerts within seconds | Raise in the admin panel |
| `rankings_daily_budget`: four.meme events a day for the wallet rankings (BNB Chain), counted apart from `daily_budget` | 50,000 (four.meme sent about 10,000 a day of trades and creations when measured, 25 November 2026) | At it, the ranking stops counting until the next UTC day: partial on a busy day, and the page says so | Raise in the admin panel; 0 switches it off |

## The Wallet Tracker's trades pushed (`services/walletStream.js`, admin panel: Controls, "Wallet Tracker over WebSocket")

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| `daily_budget`: pushed logs a day, all chains | 300,000 (about 9 million a month) | At it, the connections close until the next UTC day: every chain is read every `poll_s` seconds, so alerts still come within seconds, at the polling's cost | Raise in the admin panel; check the month's total against the plan |
| `backstop_s`: how often a streamed chain is read itself | 60 seconds (10 to 60) | A pushed log that was lost is alerted up to a minute late | Lower in the admin panel (each read is 2 requests per 100 followed wallets, plus one) |
| `poll_s`: how often a chain that isn't streamed is read | 5 seconds (5 to 60) | Slower alerts on chains without a WebSocket URL | Set `RPC_WS_<CHAIN>` instead |
| Other Trade desk chains (Robinhood Chain, Polygon, HyperEVM, Avalanche, Monad, Arc, Optimism, Unichain) | Not read until `RPC_URLS_<CHAIN>` is set | Wallets aren't followed there | Set the chain's endpoint, and its WebSocket URL to stream it |

Costs, polling against pushing, are in [WALLET_TRACKER.md](WALLET_TRACKER.md#how-a-trade-is-seen).

## Coin checks ahead of time (`checks/ahead.js`, docs/SNIPER.md "Checked ahead of time")

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| `COIN_CHECKS_AHEAD_PER_HOUR`: coins checked ahead an hour, in each of the trade service and the checks service | 120 | Past it, coins are checked only when a copy needs them: that copy waits 0.5–2 seconds for its checks | Raise the setting. Each run reads DexScreener's market (when its 2-minute copy has expired) and, on Solana, the mint. A new coin also gets a token scan (kept 6 hours) and, while it's young, a bundle check (kept 30 minutes, the heaviest on Solana RPC) |
| `COIN_CHECKS_AHEAD_WINDOW_MIN`: how long after a followed wallet's buy its coin is kept checked | 30 minutes | A coin a second wallet buys later than that is checked when it's copied | Raise the setting |
| `COIN_CHECKS_AHEAD_REFRESH_S`: how often such a coin is checked again | 100 seconds | Raised over 120, the market's 2-minute copy can expire before a copy needs it | Lower the setting (at least 30) |
| Chains checked | Only those with an open automatic copy budget | None: nothing is checked where nothing can be copied | |

## Not built yet, to keep scope and cost down

- **Wallet rankings on Base.** Virtuals' curve trades are emitted by a
  separate pair contract for each coin, and their event layout isn't in
  Virtuals' verified ABIs (BondingV5, FRouterV3: no trade events) or another
  source checked on 25 November 2026. Adding it means reading Virtuals' pair
  contracts, then one more filter on Base's stream with its own budget.
- **four.meme coins after they graduate.** Sales on PancakeSwap aren't
  streamed, so a position still open when its coin graduates is dropped after
  7 days, never counted. Solana does this for PumpSwap
  (`max_amm_pools`, below). On BNB Chain it would mean following each
  graduated coin's PancakeSwap pool: more events, under the same budget.
- **four.meme coins priced in anything but BNB** (USD1 and the like) aren't
  ranked.

## Solana (the Yellowstone stream, `services/pumpStream.js`)

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| Filters on the shared subscription | 20 (Chainstack's limit): pump.fun's program, PumpSwap's pools, the Wallet Tracker's wallets, Meme Watch's insiders | Beyond them, insider wallets fall back to the 6-hour check; followed wallets beyond the stream's room aren't followed (the health view counts both) | A second subscription, on the provider's terms |
| Meme Watch insider wallets | 200 a filter, at most 19 filters: 3,800 wallets | As above | As above |
| Followed wallets' own subscription | 20 filters of 200: 4,000 wallets, at "processed" | Beyond them, a wallet is seen only on the shared one, about half a second later (if it has room) | A third stream ($149 tier) |
| `max_amm_pools`: PumpSwap pools followed for the wallet rankings | 200, the most recently graduated first | A position on a coin over the cap is dropped (the Health tab counts them) | `RULES.max_amm_pools` in `services/walletRankings.js` (a code change) |

## Price charts (`charts/candles.js`, docs/CHARTS.md)

The perps pages' candles, read from Hyperliquid, Aster and GMX by the web service (not the trade service, which sends
from its own address), shared through the cache per market and size (15 seconds to 10 minutes, by size).

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| Token pages' reads a minute, per process | GeckoTerminal trades and candles 15 (`TOKEN_GT_READS_PER_MINUTE`: about half its free plan's 30 a minute, which the Launches feed falls back to), Solana holder lists 20 (`TOKEN_SOLANA_HOLDER_READS_PER_MINUTE`: up to 4 Solana RPC calls each, on the endpoints the Safety desk's quick check uses) | Only reads past the cache count (a pool's trades 15 seconds, its candles by size, a holder list 5 minutes). Past it, a token page and the Trade desk's chart show the last answer read again, saying so, or say why that part isn't checked | Raise them, within what GeckoTerminal's free plan and the Solana RPC endpoints leave the Launches feed and the Safety desk |
| Chart reads a minute, per venue and process | Hyperliquid 15 (`CHART_HL_READS_PER_MINUTE`, 300 weight), Aster 60 (`CHART_ASTER_READS_PER_MINUTE`, 120 weight), GMX 60 (`CHART_GMX_READS_PER_MINUTE`) | Past it, a chart shows its last candles again, saying so, or says why there's none: with many different charts open at once, some refresh later | Raise them, within the weight the web service's other reads leave |

## Hyperliquid copy trading (`hyperliquid/copy.js`)

Hyperliquid's info API is free, limited to 1,200 request weight a minute per
IP (RektBull keeps `HL_WEIGHT_PER_MINUTE`, 1,000, for itself). A read of a
trader is weight 2 for Hyperliquid's own perps, plus 2 for each HIP-3 dex
copying reads (`HL_AUTO_HIP3_DEXES`: one, `xyz`, so 4). Its public WebSocket is
free too: the trades feed (`hyperliquid/copyStream.js`) holds one connection
and one subscription per market (about 250 of the 1,000 allowed per IP), and
tells RektBull when a followed trader trades, so they're read then. Its
per-user feeds allow only 10 users per IP, so they aren't used. Pushed messages
are counted as `hyperliquid-ws` in the provider usage.

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| Traders watched in all | 30 (`HL_COPY_MAX_LEADERS`): with the feed live, 30 × 2 backstop reads a minute × weight 4 = 240 weight a minute, plus the feed's reads (below); with the feed down, 30 × 4 × 4 = 480 | A new trader can't be followed once 30 are watched; traders others already copy still can | Raise it, or read from a second IP |
| The feed's reads | 60 a minute in all (`HL_COPY_STREAM_READS_PER_MINUTE`): at most 240 weight a minute; one trader at most every 2 seconds (`HL_COPY_STREAM_GAP_MS`) | Past it, a read waits its turn: a copy a few seconds later | Raise it, within the weight left |
| How often a trader is read on the poll | Every 15 seconds (`HL_COPY_POLL_MS`) while the feed is down or hasn't covered them; every 30 seconds (`HL_COPY_BACKSTOP_MS`) while it has | With the feed live, copies are placed a second or two after the trader's trade; one it missed, by the next backstop read (up to 30 seconds); with it down, 15 to 30 seconds after | Lower them: the weight grows with them |
| Traders per account | 3 (`MAX_FOLLOWS` in `copy.js`, a code change) | | |

## GMX traders (`gmx/rankings.js`, `gmx/copy.js`)

The board reads GMX's own indexer (free, no key): 4 queries of every account's period stats and 1 to 3 pages of the
positions open now, at most once every 15 minutes (`lib/cache`), counted as `gmx-squid`. Followed traders' positions are
read from GMX's Reader onchain, through `providers/rpc` on Arbitrum.

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| Traders read in all | 100 (`GMX_COPY_MAX_LEADERS`): one Multicall3 `eth_call` per 25, so 4 calls every 15 seconds, about 23,000 a day | A new trader can't be followed once 100 are read; traders others already follow still can | Raise it: each 25 more is one more call a read |
| How often a trader is read | The moment GMX logs one of their positions changing, over `RPC_WS_ARBITRUM` (the live feed, docs/GMX.md); every 15 seconds (`GMX_COPY_POLL_MS`) without it, every 60 (`GMX_COPY_BACKSTOP_MS`) with it | Without the feed, an open or close is shown and alerted 0 to 15 seconds after it (plus up to 5 for the worker's pass) | Set `RPC_WS_ARBITRUM` |
| The live feed's pushed logs a day | 50,000 (`GMX_COPY_STREAM_DAILY_LOGS`): at most about 1.5 million of Chainstack's 20 million requests a month (200 followed traders at 20 orders a day push about 12,000 a day: two events each, open and close) | Past it, the feed closes until the next UTC day and every trader is read on the poll | Raise it, within the plan |
| The live feed's reads | At most 120 a minute (`GMX_COPY_STREAM_READS_PER_MINUTE`), each one call per 25 traders | Past it, a read waits for the minute's allowance | Raise it |
| Traders per account | 10 (`MAX_FOLLOWS` in `gmx/copy.js`, a code change) | | |
| Open positions read for the board | 20 pages of 1,000 (`RULES.max_pages` in `gmx/rankings.js`) | Over that, the board says it couldn't be read (about 2,000 were open on 7 December 2026) | A code change |

## Polymarket copy trading (`polymarket/copy.js`, `polymarket/copyStream.js`)

Followed traders' trades are read from Polymarket's Data API (free, no key), counted as `polymarket-data`. Its answers
sit behind a CDN that keeps each URL's answer for 5 minutes (`cache-control: max-age=300`), so a read that must be
current (each trader's trades, and their positions before a copied sale) carries a query of its own and always reaches
Polymarket. The live feed listens for followed traders' order fills on Polygon over `POLYMARKET_COPY_STREAM_WS`
(Chainstack's WebSocket): each pushed log is a billed request, counted under the provider's host in the provider
usage, and only followed traders' fills are pushed.

| Limit | Default | What it costs users | To lift |
|---|---|---|---|
| Traders read in all | 200 (`POLYMARKET_COPY_MAX_LEADERS`) | A new trader can't be followed once 200 are read; traders others already copy still can | Raise it |
| How often a trader is read on the poll | Every 15 seconds (`POLYMARKET_COPY_POLL_MS`) while the feed is down or hasn't covered them; every 30 seconds (`POLYMARKET_COPY_BACKSTOP_MS`) while it has | With the feed live, a copy goes out from the trade's fill, usually a second or two after its block (one a fill couldn't name: once the Data API has it, 1 to 3 seconds after); one the feed missed, at the next backstop read (up to 30 seconds); with it down, 15 to 30 seconds after | Lower them |
| The feed's reads | 120 a minute in all (`POLYMARKET_COPY_STREAM_READS_PER_MINUTE`), 4 at once; one trader at most every 2 seconds (`POLYMARKET_COPY_STREAM_GAP_MS`) unless the read copies from its fills; each read is asked again each second, for up to 20 seconds, until the Data API has the trade (for a fill: its check) | Past it, a read waits its turn: a copy a few seconds later | Raise it |
| Naming a fill's market | One Gamma read per new outcome token (`markets?clob_token_ids=`), cached an hour; free, no key | Gamma down: the trade is copied once the Data API has it instead | None needed |
| Pushed logs a day | 100,000 (`POLYMARKET_COPY_STREAM_DAILY_LOGS`): at most about 3 million of Chainstack's 20 million requests a month | Past it (a followed bot filling all day), the feed closes until the next UTC day and every trader is read on the poll | Raise it, within the plan |

## Other costs held down

- **Wallet rankings' open positions** are kept in the streaming process's
  memory: at most 400,000 a chain, the least recent dropped first. A restart
  starts them afresh. (`MAX_POSITIONS`)
- **Jito and Helius Sender tips** on Solana fills and budget trades: Jito's at
  most 0.0002 SOL a transaction (`SOLANA_JITO_TIP_MAX_LAMPORTS`), Sender's
  5,000 lamports (`SOLANA_SENDER_TIP_LAMPORTS`, only while `HELIUS_SENDER_URL` is
  set), paid by RektBull only on transactions that land: about 0.00001 SOL a
  trade together, roughly 0.3 SOL a month at 1,000 trades a day.
  docs/PRIVATE_SEND.md
- **Private submission relays** on BNB Chain: free ones only (48 Club,
  BlockRazor full privacy). docs/PRIVATE_SEND.md
- **The trade pass** polls every 15 seconds (`TRADE_TICK_MS`), with
  DexScreener's prices kept 10 seconds. Order triggers outside the stream fire
  up to about 25 seconds late.
