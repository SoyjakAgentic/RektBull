# Price charts

Built 24 December 2026 (OPEN_ITEMS item 20, the owner's choice of charts before trading bots). Code: `public/chart.js`
(the drawing, in the browser), `src/charts/candles.js` and `src/routes/charts.js` (the candles). Tests:
`test/charts.test.js`, and the chart steps in `test/browser/perps.js`, `asterPage.js`, `gmxPage.js`, `tokenPage.js`,
`tradePage.js`, `evmBuyWithExits.js` and `solanaTrade.js`. The Trade desk's chart was added the same day (`public/trade.js`),
and Solana tokens after it, on both (below).

## What's drawn, where

| Page | Market | Candles from | The user's lines |
|---|---|---|---|
| Perps (`/perps`, Hyperliquid) | The market picked (the markets table or the order form) | Hyperliquid's info API, `candleSnapshot`: its trade prices, volume in the coin | Entry, liquidation price, stop-losses and take-profits (at their trigger price), limit orders |
| Aster (`/aster`) | The market picked for an order | Aster's futures API, `klines`: its trade prices, volume in USDT | The same, read with the trading key in the browser |
| GMX (`/gmx`) | The market picked for an order, by its index token (each of GMX's pools for a token has the same price) | GMX's API, `/prices/candles`: GMX's oracle prices, which its orders execute at; no volume | Entries, stop-losses, take-profits, limit and stop orders. No liquidation price: RektBull doesn't work out GMX's (fees, borrowing and funding move it), and the page says GMX's own page shows it |
| Token (`/token`) | The token, on Base, Ethereum, Arbitrum, BNB Chain or Solana | GeckoTerminal, its most liquid pool (`services/tokenPage.js`; on Solana, the pool DexScreener names, its address kept as given) | None |
| Trade desk (`/trade`) | The token entered, on Base, Ethereum, Arbitrum, BNB Chain or Solana (the token page's networks; on others the chart says so) | The token page's candles: GeckoTerminal, its most liquid pool, read once the address stops changing | On a buy with exits offered (Base and BNB Chain), the stop-loss and take-profit ticked, where they'd be if the buy filled at the last price ("if bought now"): the order itself is set from the fill, so the line is a guide |

Candle sizes: 1 minute, 5 minutes, 15 minutes, 1 hour, 4 hours and 1 day on the perps pages (all three venues offer the
same six), 120 candles each, the one still forming last; 1 minute, 5 minutes, 1 hour and 1 day on the token page and
the Trade desk (GeckoTerminal's sizes there); the size picked is remembered in the browser. Each chart names
its source and when it was read, under it.

**Live:** a chart is read again as often as the server keeps a read (below) while the page is in view, and not at all
while it's hidden (on the Trade desk, as often as GeckoTerminal's candles are kept: 20 seconds for 1-minute candles
up to 30 minutes for daily ones). On the Perps page, the last candle also follows the mark price the page already reads every 5 seconds,
and a new candle starts when its time comes; the chart says so. Aster and GMX charts move only with each read.

**Lines:** a line inside the candles' range is drawn across the chart with its label at the right; one beyond it sits on
the edge it's beyond, with an arrow (a liquidation price far away doesn't squash the candles). The scale is always the
candles' low to high, not from zero, and the chart says so. Lines are read from the user's own account on that page (the
same reads as its positions and orders tables), never sent anywhere.

**Solana** (added 24 December 2026): a Solana mint and pool are base58, which is case-sensitive, so they're kept exactly
as given everywhere: the page's address, the API path, GeckoTerminal's request, and the comparison that tells a trade of
this token from one of another (`providers/geckoterminal.js`; an EVM address is still lowercased). The rest of a Solana
token's page (docs/TRADE_DESK_STATUS.md, stage 1b) says what isn't read there yet.

## No third-party chart code

The charts are SVG drawn by `public/chart.js`, RektBull's own, served from the site's bucket with the other page
scripts. No chart library, frame or script from anyone else runs on these pages, so nothing new runs next to the signing
guard (docs/SIGNING_GUARD.md): the only third-party script on the signing pages is still ethers, which signing needs.
TradingView's Lightweight Charts (open source) was the other choice in item 20; it would have meant a third-party script
beside the guard on every perps page. It can still be added later, as one more vendored file, if users ask for
indicators or drawing tools; TradingView's Advanced Charts is licensed on application.

## Reads: shared, cached and capped

`GET /v1/charts/:venue/candles?market=&size=` (`hyperliquid`, `aster`, `gmx`): free and open to everyone, as the venues'
own market data is. The market must be one the venue lists (Hyperliquid's own perps and the reviewed HIP-3 dexes,
`HL_HIP3_DEXES`; Aster's trading perps; GMX's tokens); anything else is refused before any candle is read. Aster and
GMX charts are off while those venues are (`ASTER_ENABLED`, `GMX_ENABLED`).

Every read goes through the venue's provider, so through `usage.track()` and the provider's weight budget, and through
`lib/cache`, kept per market and size: 15 seconds for 1-minute candles, 30 for 5-minute, 60 for 15-minute, 2 minutes for
hourly, 5 for 4-hour and 10 for daily (`CACHE_SECONDS`). Everyone watching one chart shares one read. A browser keeps a
candles response at most 10 seconds (these and the tokens' `GET /v1/tokens/:chain/:token/candles`), under every chart's
quickest refresh (1-minute candles: every 20 seconds), so each refresh reads again. Each chart is shown only under the
selection it was read for (the venue's market and size; on the Trade desk, the network and token too): when that changes,
the old candles, exit lines and source come off at once, and a read that fails leaves no other selection's chart behind.
The Trade desk's token charts read GeckoTerminal through the token pages' own cap (`TOKEN_GT_READS_PER_MINUTE`, 15 a
minute per process, docs/COST_LIMITS.md), so they never use up the free plan the Launches feed falls back to; over it, a
chart shows its last candles again, saying so.

**Charts never take the reads trading needs.** Copying and automatic orders run on the trade service, which sends from
its own reserved address (docs/DEPLOY.md, "A fixed outbound address for the trade and signing services"); the charts are served by
the web service, which doesn't, so in production their reads don't count against the trade service's per-IP limits at
Hyperliquid or Aster at all. On the web service (and in a single process, `SERVICE_ROLE=all`), chart reads are also
capped per minute and venue, well under each provider's budget:

| Setting | Default | Weight |
|---|---|---|
| `CHART_HL_READS_PER_MINUTE` | 15 | 20 each: 300 of `HL_WEIGHT_PER_MINUTE`'s 1,000 |
| `CHART_ASTER_READS_PER_MINUTE` | 60 | 2 each (120 klines): 120 of `ASTER_WEIGHT_PER_MINUTE`'s 1,800 |
| `CHART_GMX_READS_PER_MINUTE` | 60 | GMX's API has no weights |

Over the cap, or when the venue doesn't answer, the chart shows the last candles read for it again, saying they're the
last read and why; with none, it says why there's no chart. Nothing is guessed or filled in.
