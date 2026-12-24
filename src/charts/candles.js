/**
 * Price candles for the perps pages' charts (docs/CHARTS.md): Hyperliquid, Aster and GMX, each from the venue's own
 * public API, the same figures its own app draws.
 *
 * - Hyperliquid: its info API's candleSnapshot (trade prices; volume in the coin).
 * - Aster: its futures API's klines (trade prices; volume in USDT).
 * - GMX: its API's /prices/candles (GMX's oracle prices, which its orders execute at; no volume).
 *
 * Every read goes through the venue's provider (so through usage.track() and its weight budget) and lib/cache, kept
 * per market and candle size for a short while (CACHE_SECONDS), so everyone watching one chart shares one read.
 * Charts must never take the weight trading needs: each venue's chart reads are capped per minute in this process
 * (CHART_*_READS_PER_MINUTE), well under the provider's own budget. Over the cap, the last candles read are shown
 * again, marked as such, or the chart says why it can't be drawn.
 */
const env = require('../config/env');
const { cached } = require('../lib/cache');
const hl = require('../providers/hyperliquid');
const aster = require('../providers/aster');
const gmx = require('../providers/gmx');

class ChartRefused extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Candle sizes, in seconds; the three venues offer the same six. */
const SIZES = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
/** How long one read is shared: short candles change fastest. */
const CACHE_SECONDS = { '1m': 15, '5m': 30, '15m': 60, '1h': 120, '4h': 300, '1d': 600 };
/** Candles per chart. */
const COUNT = 120;

const VENUES = {
  hyperliquid: {
    source: 'Hyperliquid\'s info API (candleSnapshot: its trade prices)',
    volume: 'base',
    cap: () => env.chartHlReadsPerMinute,
    // Its own perps by name (BTC), a HIP-3 dex's as dex:NAME, both as Hyperliquid's markets list them.
    async check(market) {
      if (!/^[A-Za-z0-9]{1,20}(:[A-Za-z0-9]{1,20})?$/.test(market)) throw new ChartRefused('Name a Hyperliquid market, e.g. BTC');
      const markets = require('../hyperliquid/markets');
      try { await markets.market(market); } catch (err) {
        if (err.status === 404) throw new ChartRefused(err.message, 404);
        throw err;
      }
      return market;
    },
    async read(market, size, now) {
      const sec = SIZES[size];
      const startTime = (Math.floor(now / 1000 / sec) - COUNT + 1) * sec * 1000;
      const rows = await hl.info({ type: 'candleSnapshot', req: { coin: market, interval: size, startTime, endTime: now } });
      if (!Array.isArray(rows)) throw new Error('Hyperliquid answered without candles');
      return rows.map(r => [Math.floor(Number(r.t) / 1000), Number(r.o), Number(r.h), Number(r.l), Number(r.c), Number(r.v)]);
    },
  },
  aster: {
    source: 'Aster\'s futures API (klines: its trade prices)',
    volume: 'usd',
    off: () => (env.asterEnabled ? null : 'Aster perps aren\'t switched on on this server yet.'),
    cap: () => env.chartAsterReadsPerMinute,
    async check(market) {
      const symbol = market.toUpperCase();
      if (!/^[A-Z0-9]{2,30}$/.test(symbol)) throw new ChartRefused('Name an Aster market, e.g. BTCUSDT');
      const info = await aster.exchangeInfo();
      if (!(info?.symbols || []).some(s => s.symbol === symbol && s.contractType === 'PERPETUAL' && s.status === 'TRADING')) throw new ChartRefused(`Aster lists no perp called ${symbol}`, 404);
      return symbol;
    },
    async read(market, size) {
      // 120 klines weigh 2 (Aster's weight for 100 to 499).
      const rows = await aster.pub(`/fapi/v3/klines?symbol=${encodeURIComponent(market)}&interval=${size}&limit=${COUNT}`, { weight: 2, ms: 0 });
      if (!Array.isArray(rows)) throw new Error('Aster answered without candles');
      return rows.map(r => [Math.floor(Number(r[0]) / 1000), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), Number(r[7])]);
    },
  },
  gmx: {
    source: 'GMX\'s API (/prices/candles: GMX\'s oracle prices, which its orders execute at)',
    volume: null,
    off: () => (env.gmxEnabled ? null : 'GMX perps aren\'t switched on on this server yet.'),
    cap: () => env.chartGmxReadsPerMinute,
    // A market's index token, by the symbol GMX's API gives it (ETH, BTC, SOL…).
    async check(market) {
      if (!/^[A-Za-z0-9._]{1,20}$/.test(market)) throw new ChartRefused('Name a GMX market by its token, e.g. ETH');
      const tokens = await gmx.tokens();
      const hit = tokens.find(t => t.symbol === market) || tokens.find(t => String(t.symbol).toUpperCase() === market.toUpperCase());
      if (!hit) throw new ChartRefused(`GMX's API lists no token called ${market}`, 404);
      return hit.symbol;
    },
    async read(market, size) {
      const out = await gmx.get(`/prices/candles?tokenSymbol=${encodeURIComponent(market)}&period=${size}&limit=${COUNT}`);
      if (!Array.isArray(out?.candles)) throw new Error('GMX\'s API answered without candles');
      // Newest first, and no volume.
      return out.candles.map(r => [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]), null]).reverse();
    },
  },
};

/* Chart reads this minute, per venue, in this process; and the last candles read, to show again when over the cap. */
const reads = new Map(); // venue -> [time]
const last = new Map(); // `${venue}:${market}:${size}` -> { candles, as_of }
function allow(venue, now) {
  const list = (reads.get(venue) || []).filter(t => now - t < 60000);
  reads.set(venue, list);
  if (list.length >= VENUES[venue].cap()) return false;
  list.push(now);
  return true;
}
const reset = () => { reads.clear(); last.clear(); };

const clean = rows => rows.filter(r => Number.isFinite(r[0]) && [1, 2, 3, 4].every(i => Number.isFinite(r[i]) && r[i] > 0))
  .map(r => (Number.isFinite(r[5]) ? r : [...r.slice(0, 5), null]))
  .sort((a, b) => a[0] - b[0]);

/** { venue, market, size, candles: [[time (s), open, high, low, close, volume]], volume, source, as_of, stale?, not_checked? } */
async function candles({ venue, market, size }, now = Date.now()) {
  // Own names only: the venue comes from the URL, and `__proto__` or `constructor` must be refused like any other.
  const v = Object.hasOwn(VENUES, String(venue)) ? VENUES[venue] : null;
  if (!v) throw new ChartRefused('Charts are drawn for hyperliquid, aster or gmx', 404);
  if (v.off?.()) throw new ChartRefused(v.off(), 503);
  size = String(size || '1h');
  if (!SIZES[size]) throw new ChartRefused(`Candles come in ${Object.keys(SIZES).join(', ')}`);
  const name = await v.check(String(market || '').trim());
  const key = `${venue}:${name}:${size}`;
  const base = { venue, market: name, size, volume: v.volume, source: v.source };
  try {
    const out = await cached(`chart:${key}`, CACHE_SECONDS[size], async () => {
      if (!allow(venue, now)) throw Object.assign(new Error('busy'), { overCap: true });
      return { candles: clean(await v.read(name, size, now)), as_of: new Date(now).toISOString() };
    });
    last.set(key, out);
    if (last.size > 1000) last.delete(last.keys().next().value);
    return { ...base, ...out };
  } catch (err) {
    const seen = last.get(key);
    const why = err.overCap ? 'RektBull is drawing as many charts as it reads from this venue a minute, to keep its reads for trading'
      : `the venue couldn't be read: ${String(err.message).slice(0, 200)}`;
    if (seen) return { ...base, ...seen, stale: true, stale_why: why };
    return { ...base, candles: [], as_of: null, not_checked: `${why}. Try again in a minute.` };
  }
}

module.exports = { candles, ChartRefused, SIZES, CACHE_SECONDS, COUNT, VENUES, _reset: reset };
