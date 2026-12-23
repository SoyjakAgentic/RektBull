/**
 * Prices from outside Hyperliquid, for the automatic-trading market rules (hyperliquid/rules.js): a market's price on
 * Hyperliquid must agree with the same thing's price elsewhere before RektBull trades it for a user.
 *
 *   - Coinbase Exchange's public ticker (api.exchange.coinbase.com/products/{BASE}-USD/ticker), keyless.
 *   - Kraken's public ticker (api.kraken.com/0/public/Ticker), keyless: coins ({BASE}USD), its tokenized US stocks
 *     (xStocks, {TICKER}xUSD, asset_class=tokenized_asset) and EUR/USD.
 *   - Pyth's feed list (hermes.pyth.network/v2/price_feeds), keyless: only whether a US stock market is open now
 *     (market_hours.is_open). Pyth's prices need a paid key since 26 August 2026, so RektBull reads no prices there.
 *
 * Each quote is the middle of the best bid and ask, read fresh (kept 5 seconds in this process). A pair the exchange
 * doesn't list is remembered for an hour. Every call is counted (providers/usage.track).
 */
const axios = require('axios');
const { track } = require('./usage');
const { cached } = require('../lib/cache');

const HEADERS = { accept: 'application/json', 'user-agent': 'rektbull-market-check/1.0' };
const QUOTE_TTL_S = 5;
const MISSING_TTL_S = 3600;
const HOURS_TTL_S = 300;
const SAFE = /^[A-Za-z0-9]{1,20}$/;

/** { mid, bid, ask, spread_bps, source } from a bid and an ask, or null when either is missing. */
function quote(bid, ask, source) {
  const b = Number(bid); const a = Number(ask);
  if (!(b > 0) || !(a > 0) || a < b) return null;
  const mid = (a + b) / 2;
  return { mid, bid: b, ask: a, spread_bps: Math.round((a - b) / mid * 10000), source };
}

/** Coinbase Exchange: the coin's USD market, or null when Coinbase doesn't list it (or delisted it). */
async function coinbase(base) {
  if (!SAFE.test(base)) return null;
  const product = `${base.toUpperCase()}-USD`;
  const v = await cached(`xq:cb:${product}`, QUOTE_TTL_S, async () => {
    try {
      const d = (await track('coinbase', () => axios.get(`https://api.exchange.coinbase.com/products/${product}/ticker`, { headers: HEADERS, timeout: 5000 }))).data;
      // Listed but without a usable bid and ask: unreadable, never "not listed" (that would skip the check).
      const q = quote(d?.bid, d?.ask, `Coinbase Exchange's ${product} ticker`);
      if (!q) throw new Error(`Coinbase Exchange's ${product} ticker has no valid bid and ask`);
      return q;
    } catch (err) {
      if ([400, 404].includes(err.response?.status)) return { missing: true };
      throw err;
    }
  });
  return v.missing ? null : v;
}

/**
 * Coinbase Exchange's price when the minute `atSec` (unix seconds, a whole minute) began, its 1-minute candle's open: { open, at, source },
 * or null when Coinbase has none for that minute (not listed, or no trades). Kept an hour: a past minute's candle doesn't
 * change. Used to show where a coin was when an Up or Down window opened (polymarket/updown.js).
 */
async function coinbaseMinute(base, atSec) {
  if (!SAFE.test(base) || !Number.isInteger(atSec) || atSec % 60) return null;
  const product = `${base.toUpperCase()}-USD`;
  const v = await cached(`xq:cbm:${product}:${atSec}`, 3600, async () => {
    try {
      const start = new Date(atSec * 1000).toISOString(); const end = new Date((atSec + 60) * 1000).toISOString();
      const d = (await track('coinbase', () => axios.get(`https://api.exchange.coinbase.com/products/${product}/candles`, { params: { granularity: 60, start, end }, headers: HEADERS, timeout: 5000 }))).data;
      // Each candle is [time, low, high, open, close, volume], newest first.
      const c = (Array.isArray(d) ? d : []).find(r => Array.isArray(r) && Number(r[0]) === atSec);
      if (!c || !(Number(c[3]) > 0)) {
        // A minute only just begun may have no candle yet: not remembered as none, asked again next time.
        if (Date.now() / 1000 < atSec + 180) throw new Error(`Coinbase Exchange has no ${product} candle for that minute yet`);
        return { missing: true };
      }
      return { open: Number(c[3]), at: start, source: `Coinbase Exchange's ${product} 1-minute candles (the open of the minute)` };
    } catch (err) {
      if ([400, 404].includes(err.response?.status)) return { missing: true };
      throw err;
    }
  });
  return v.missing ? null : v;
}

/** Kraken: a pair's best bid and ask, or null when Kraken doesn't list it. tokenized: an xStock. */
async function kraken(pair, { tokenized = false } = {}) {
  if (!SAFE.test(pair)) return null;
  const v = await cached(`xq:kr:${pair}`, QUOTE_TTL_S, async () => {
    const d = (await track('kraken', () => axios.get('https://api.kraken.com/0/public/Ticker', {
      params: { pair, ...(tokenized ? { asset_class: 'tokenized_asset' } : {}) }, headers: HEADERS, timeout: 5000,
    }))).data;
    if (Array.isArray(d?.error) && d.error.some(e => /Unknown asset pair/i.test(e))) return { missing: true };
    if (Array.isArray(d?.error) && d.error.length) throw new Error(`Kraken: ${d.error.join(', ')}`);
    const t = Object.values(d?.result || {})[0];
    if (!t) return { missing: true }; // no pair in the answer: not listed
    const q = quote(t?.b?.[0], t?.a?.[0], `Kraken's ${pair} ticker`);
    if (!q) throw new Error(`Kraken's ${pair} ticker has no valid bid and ask`);
    return q;
  });
  return v.missing ? null : v;
}

/**
 * Remembers for an hour that a pair isn't listed, so a market with no outside price doesn't call out on every order.
 * fn returns a quote or null.
 */
async function listed(key, fn) {
  const gone = await cached(`xq:gone:${key}`, MISSING_TTL_S, async () => ({ gone: (await fn()) === null }));
  return gone.gone ? null : fn();
}

/**
 * A coin's USD price from Coinbase, then Kraken: { quotes (0, 1 or 2), errors (each venue that couldn't be read) }.
 * except: venues not to ask (their listing under this ticker is another asset).
 */
async function coinQuotes(base, { except = [] } = {}) {
  const out = [];
  const errors = [];
  for (const [name, fn] of [['coinbase', () => coinbase(base)], ['kraken', () => kraken(`${base.toUpperCase()}USD`)]]) {
    if (except.includes(name)) continue;
    try {
      const q = await listed(`${name}:${base}`, fn);
      if (q) out.push(q);
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }
  return { quotes: out, errors };
}

/** A US stock's price on Kraken's tokenized stock (xStock), or null when Kraken has none. */
async function stockQuote(ticker) {
  return listed(`kraken-x:${ticker}`, () => kraken(`${ticker.toUpperCase()}xUSD`, { tokenized: true }));
}

/**
 * Is the US stock market open for this ticker right now, by Pyth's feed list (Equity.US.{TICKER}/USD)?
 * { open: true|false, source } or { open: null, why } when it couldn't be told. The list is kept 5 minutes, but an "open"
 * holds only until the close it names (market_hours.next_close): from then on it's closed until a fresh read says open.
 */
async function usMarketOpen(ticker, now = Date.now()) {
  if (!SAFE.test(ticker)) return { open: null, why: 'not a stock ticker' };
  const symbol = `Equity.US.${ticker.toUpperCase()}/USD`;
  try {
    const feeds = await cached(`xq:pyth:${ticker}`, HOURS_TTL_S, async () => (await track('pyth', () => axios.get('https://hermes.pyth.network/v2/price_feeds', {
      params: { query: ticker, asset_type: 'equity' }, headers: HEADERS, timeout: 5000,
    }))).data);
    const f = (Array.isArray(feeds) ? feeds : []).find(x => x?.attributes?.symbol === symbol);
    if (!f || typeof f.market_hours?.is_open !== 'boolean') return { open: null, why: `Pyth lists no ${symbol} feed with market hours` };
    const source = `Pyth's feed list (${symbol} market hours)`;
    if (!f.market_hours.is_open) return { open: false, source };
    // Open only until the close it names: without a valid close time, how long it stays open can't be told.
    const closeAt = Number(f.market_hours.next_close) * 1000;
    if (f.market_hours.next_close == null || !Number.isFinite(closeAt) || closeAt <= 0) return { open: null, why: `Pyth's ${symbol} feed is open but names no close time` };
    return { open: now < closeAt, source };
  } catch (err) {
    return { open: null, why: `Pyth's feed list couldn't be read (${err.message})` };
  }
}

module.exports = { coinbase, coinbaseMinute, kraken, coinQuotes, stockQuote, usMarketOpen, quote };
