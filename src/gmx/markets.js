/**
 * GMX's perp markets on Arbitrum for the GMX page (docs/GMX.md): every listed market whose short token is native
 * USDC (the collateral RektBull's page uses), with GMX's oracle price, open interest and liquidity available.
 * Every figure from GMX's API (providers/gmx); a figure that couldn't be read is null, never estimated.
 */
const gmx = require('../providers/gmx');
const C = require('./constants');

const ZERO = '0x0000000000000000000000000000000000000000';
const lower = a => String(a || '').toLowerCase();
const usd30 = v => { try { return C.toNumber(v, 30); } catch { return null; } };

/** GMX's raw price (USD per smallest unit, 30 decimals) as dollars per whole token. */
const priceUsd = (raw, decimals) => C.toNumber(raw, 30 - decimals);

async function read({ fresh = false } = {}) {
  const [info, toks, ticks] = await Promise.all([gmx.marketsInfo(), gmx.tokens(), gmx.tickers({ fresh })]);
  const tokens = new Map(toks.map(t => [lower(t.address), t]));
  const prices = new Map(ticks.map(t => [lower(t.tokenAddress), t]));
  const out = [];
  for (const m of info) {
    if (!m.isListed || lower(m.indexToken) === ZERO || lower(m.shortToken) !== C.ADDRESSES.usdc) continue;
    const index = tokens.get(lower(m.indexToken));
    const px = prices.get(lower(m.indexToken));
    if (!index || !Number.isInteger(Number(index.decimals))) continue;
    const decimals = Number(index.decimals);
    let min = null; let max = null;
    try { if (px) { min = BigInt(px.minPrice); max = BigInt(px.maxPrice); } } catch { min = max = null; }
    out.push({
      market: lower(m.marketToken), name: m.name, symbol: index.symbol, index_token: lower(m.indexToken), index_decimals: decimals,
      synthetic: !!index.synthetic, long_token: lower(m.longToken), short_token: lower(m.shortToken),
      price: min !== null && max !== null && max > 0n ? (priceUsd(min, decimals) + priceUsd(max, decimals)) / 2 : null,
      min_price: min, max_price: max, price_at: px ? Number(px.updatedAt || px.timestamp) || null : null,
      oi_long_usd: usd30(m.openInterestLong), oi_short_usd: usd30(m.openInterestShort),
      liquidity_long_usd: usd30(m.availableLiquidityLong), liquidity_short_usd: usd30(m.availableLiquidityShort),
    });
  }
  out.sort((a, b) => ((b.oi_long_usd || 0) + (b.oi_short_usd || 0)) - ((a.oi_long_usd || 0) + (a.oi_short_usd || 0)));
  return out;
}

/** The page's list: raw prices left out (they're BigInts), everything else as read. */
async function list() {
  const markets = (await read()).map(({ min_price, max_price, ...m }) => m);
  return { markets, source: gmx.SOURCE, read_at: new Date().toISOString() };
}

/** One market by its address, with GMX's prices read now; null when it isn't one the page trades. */
async function market(address, { fresh = true } = {}) {
  return (await read({ fresh })).find(m => m.market === lower(address)) || null;
}

module.exports = { list, market, read, priceUsd };
