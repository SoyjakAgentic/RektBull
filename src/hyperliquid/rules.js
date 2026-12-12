/**
 * The market rules for automatic perps trading (docs/HYPERLIQUID.md, "Which markets automatic trading opens in"),
 * shared by the trade service (which sizes and queues orders) and the signing service (which checks every order again,
 * on its own reads, before it signs: signer/policy.js).
 *
 * Two kinds of rule:
 *   - Protections, never waived: the market isn't delisted; it's Hyperliquid's own or on a HIP-3 dex RektBull reviewed
 *     for automatic trading (HL_AUTO_HIP3_DEXES); Hyperliquid's mark and oracle prices agree within the price band
 *     (HL_AUTO_PRICE_BAND_BPS); where the same thing trades elsewhere, Hyperliquid's oracle agrees with that price within
 *     HL_AUTO_OUTSIDE_PRICE_BPS; and an order takes at most HL_AUTO_BOOK_SHARE_PCT of the book on the side it would
 *     close into, within the band (bigger orders are sized down, and the reason shown).
 *   - Market risks, each the user's own choice (an opt-in in the terms they sign, signer/terms.js), shown with a risk
 *     notice (OPT_INS):
 *       thin:            open interest under HL_AUTO_MIN_OPEN_INTEREST_USD (HL_AUTO_NEW_MIN_OPEN_INTEREST_USD in a
 *                        market's first week), or average daily volume over the days it's been listed (up to 7) under
 *                        HL_AUTO_MIN_DAY_VOLUME_USD;
 *       exchange_priced: no outside price to check against (pre-launch markets, pre-IPO stocks, indexes, commodities,
 *                        a coin no outside exchange lists): the price is the exchange's own. Only where that's known:
 *                        an outside price that couldn't be read refuses the open, whatever the user opted into;
 *       off_hours:       a stock whose market is closed (or whose hours couldn't be read).
 *
 * Every check names its source, and one that couldn't run says why. Hyperliquid has no listing date in its API: a
 * market's first day is its first daily candle (candleSnapshot), within the last 8 days.
 */
const env = require('../config/env');
const hl = require('../providers/hyperliquid');
const exchanges = require('../providers/exchanges');

const DAY = 86400000;
const NEW_DAYS = 7;
/**
 * Outside listings under a Hyperliquid coin's ticker that are another asset (reviewed one by one; never inferred from a
 * price that disagrees, which is refused): coin -> the venues not asked. Kraken's LIT is Litentry, not Lighter.
 */
const OTHER_ASSET = { LIT: ['kraken'] };
const CANDLE_TTL_S = 600;
const LISTING_SOURCE = `${hl.SOURCE}: candleSnapshot, daily candles (volume × the day's typical price)`;
const BOOK_SOURCE = `${hl.SOURCE}: l2Book`;

/** The risks a user may choose to take, with the notice the page shows before they do. */
const OPT_INS = {
  thin: {
    label: 'Thin markets',
    notice: 'Markets with little open interest or trading. Prices there move further on less money, and can be pushed by a few traders; '
      + 'a stop-loss may fill well past its price, and a position may be hard to close. RektBull still keeps each order to a small share of the book.',
  },
  exchange_priced: {
    label: 'Markets priced only by their exchange',
    notice: 'Pre-launch tokens, pre-IPO stocks, indexes and other markets whose price comes from the exchange itself (its own trading, or its '
      + 'deployer\'s oracle), with no outside market to check it against. Their prices can jump, be set wrong, or be settled at a price the exchange '
      + 'or deployer chooses. RektBull can\'t check them against anyone else\'s.',
  },
  off_hours: {
    label: 'Stocks outside market hours',
    notice: 'When a stock\'s own market is closed, its perp keeps trading on prices with no live stock market behind them. When the market '
      + 'opens, the price can jump to wherever the stock opens, past your stop-loss.',
  },
};
const OPT_IN_KEYS = Object.keys(OPT_INS);

/** Names on a stock perp dex that aren't single US stocks or funds: commodities, currencies, indexes. */
const NOT_STOCKS = new Set(['GOLD', 'SILVER', 'PLATINUM', 'PALLADIUM', 'COPPER', 'CL', 'BRENTOIL', 'NATGAS', 'JPY', 'EUR', 'SP500', 'XYZ100', 'JP225', 'KR200']);
/** Outside prices for the few of those that trade elsewhere at the same price. */
const OUTSIDE_PAIRS = { EUR: { pair: 'EURUSD', mult: 1 } };

const autoDexes = () => new Set(env.hlAutoHip3Dexes.filter(d => env.hlHip3Dexes.includes(d)));
const fmt = n => `$${Math.round(n).toLocaleString('en-US')}`;
const pct = x => `${Math.round(x * 10000) / 100}%`;

/** The market's own name (without its dex) and its dex (null for Hyperliquid's own perps). */
function parts(coin) {
  const i = String(coin).indexOf(':');
  return i < 0 ? { dex: null, name: String(coin) } : { dex: String(coin).slice(0, i), name: String(coin).slice(i + 1) };
}

/**
 * The quick verdict for the market list (no calls out): whether it's closed outright, and which opt-ins its open
 * interest and 24-hour volume alone already call for. The full check (assess) reads more.
 */
function quick(m) {
  const { dex } = parts(m.coin);
  if (m.delisted) return { closed: 'delisted', needs: [] };
  if (dex && !autoDexes().has(dex)) return { closed: `a HIP-3 market on ${m.hip3?.dex_name || dex}, a dex RektBull hasn't reviewed for automatic trading`, needs: [] };
  const needs = [];
  if (!(m.open_interest_usd >= env.hlAutoMinOpenInterestUsd) || !(m.day_volume_usd >= env.hlAutoMinDayVolumeUsd)) needs.push('thin');
  return { closed: null, needs };
}

/**
 * When the market was first listed (its first daily candle, if within the last 8 days) and its average daily volume
 * over the days it's been listed, up to 7 full days (today's part-day only for a market listed today).
 */
async function listing(m, now = Date.now()) {
  const start = now - (NEW_DAYS + 1) * DAY;
  const candles = await hl.info({ type: 'candleSnapshot', req: { coin: m.coin, interval: '1d', startTime: start, endTime: now } }, { ttl: CANDLE_TTL_S });
  if (!Array.isArray(candles)) throw new Error('Hyperliquid\'s daily candles came back in a shape RektBull doesn\'t know');
  const days = candles.filter(c => Number.isFinite(Number(c?.t)) && Number(c.T) < now); // full days only
  const first = candles.length ? Math.min(...candles.map(c => Number(c.t))) : now;
  const listedSince = first > start + DAY ? first : null; // null: listed before the window
  const typical = c => (Number(c.h) + Number(c.l) + Number(c.c)) / 3;
  const recent = days.sort((a, b) => Number(b.t) - Number(a.t)).slice(0, NEW_DAYS);
  const avg = recent.length ? recent.reduce((s, c) => s + Number(c.v) * typical(c), 0) / recent.length : Number(m.day_volume_usd || 0);
  return {
    listed_since: listedSince, days_listed: listedSince ? Math.max(0, (now - listedSince) / DAY) : null,
    new: listedSince !== null && now - listedSince < NEW_DAYS * DAY,
    avg_day_volume_usd: Math.round(avg), days_averaged: recent.length || null,
    source: LISTING_SOURCE,
  };
}

/**
 * The same thing's price outside Hyperliquid: { price, source, open } (open: is its own market trading now), or
 * { none: why } when there is none to check against.
 */
async function outside(m) {
  const { dex, name } = parts(m.coin);
  if (!dex) {
    const k = /^k[A-Z0-9]{2,}$/.exec(name); // Hyperliquid's thousand-unit markets (kPEPE is 1,000 PEPE)
    const base = k ? name.slice(1) : name;
    const mult = k ? 1000 : 1;
    const except = OTHER_ASSET[base.toUpperCase()] || [];
    const { quotes, errors } = await exchanges.coinQuotes(base, { except });
    // A venue that couldn't be read may list it: unknown, not "no outside price".
    if (!quotes.length && errors.length) throw new Error(errors.join('; '));
    if (!quotes.length) {
      const other = except.length ? ` (${except.map(v => v[0].toUpperCase() + v.slice(1)).join(' and ')}'s ${base} is another asset)` : '';
      return { none: `neither Coinbase nor Kraken lists ${base} against the US dollar${other}`, open: true };
    }
    return { quotes: quotes.map(q => ({ price: q.mid * mult, source: q.source, spread_bps: q.spread_bps })), open: true };
  }
  if (OUTSIDE_PAIRS[name]) {
    const p = OUTSIDE_PAIRS[name];
    const q = await exchanges.kraken(p.pair);
    return q ? { quotes: [{ price: q.mid * p.mult, source: q.source, spread_bps: q.spread_bps }], open: true } : { none: `Kraken has no ${p.pair} price right now`, open: true };
  }
  if (NOT_STOCKS.has(name) || !/^[A-Z]{1,6}$/.test(name)) return { none: `${name} is priced by ${m.hip3?.dex_name || dex}'s own oracle, with no outside market RektBull checks it against`, open: true };
  const [q, hours] = await Promise.all([exchanges.stockQuote(name), exchanges.usMarketOpen(name)]);
  const open = hours.open === true;
  const h = { hours: hours.open === null ? `its market hours couldn't be read (${hours.why}), so it's taken as closed` : `its market is ${hours.open ? 'open' : 'closed'}`, hours_source: hours.source || 'Pyth\'s feed list' };
  if (!q) return { none: `no outside price for ${name}: Kraken has no tokenized ${name} stock`, open, ...h };
  return { quotes: [{ price: q.mid, source: q.source, spread_bps: q.spread_bps }], open, ...h };
}

/** The book on the side an order would close into, within the band of the mark: its depth in dollars. */
async function closingDepth(m, side, band) {
  const book = await hl.info({ type: 'l2Book', coin: m.coin });
  const levels = Array.isArray(book?.levels) ? book.levels : null;
  if (!levels || levels.length !== 2) throw new Error('Hyperliquid\'s order book came back in a shape RektBull doesn\'t know');
  // A long is closed by selling into the bids; a short by buying from the asks.
  const [bids, asks] = levels;
  const mark = m.mark_px;
  const within = side === 'long' ? bids.filter(l => Number(l.px) >= mark * (1 - band)) : asks.filter(l => Number(l.px) <= mark * (1 + band));
  return { usd: Math.round(within.reduce((s, l) => s + Number(l.px) * Number(l.sz), 0)), source: BOOK_SOURCE };
}

/**
 * The full check of an automatic open: { refusal, needs, cap_usd, checks }.
 *   refusal: a protection failed (or couldn't be checked), whatever the user opted into;
 *   needs:   the opt-ins this market calls for that the user hasn't made (an open is refused until they're made);
 *   cap_usd: the most this order may be, by the book (HL_AUTO_BOOK_SHARE_PCT of the closing side within the band);
 *   checks:  each check, with its source.
 * side: long | short. optIns: { thin, exchange_priced, off_hours } (true where the user opted in).
 */
async function assess(m, { side, optIns = {}, now = Date.now(), shareSlack = 1 } = {}) {
  const checks = [];
  const add = (check, ok, detail, source) => { checks.push({ check, ok, detail, source }); return ok; };
  const result = (refusal, needs = [], capUsd = null) => ({ refusal, needs: needs.filter(n => !optIns?.[n]), opted: needs.filter(n => optIns?.[n]), cap_usd: capUsd, checks });
  const q = quick(m);
  if (q.closed) return result(q.closed);
  const band = env.hlAutoPriceBandBps / 10000;
  if (!(m.mark_px > 0) || !(m.oracle_px > 0)) return result(`Hyperliquid shows no mark or oracle price for ${m.coin}`);
  const gap = Math.abs(m.mark_px - m.oracle_px) / m.oracle_px;
  if (!add('mark_vs_oracle', gap <= band, `mark ${m.mark_px}, oracle ${m.oracle_px} (${pct(gap)} apart; at most ${pct(band)})`, hl.SOURCE)) {
    return result(`${m.coin}'s mark price (${m.mark_px}) and oracle price (${m.oracle_px}) are more than ${pct(band)} apart, so the market may be off`);
  }
  const needs = [];

  // Depth: open interest and average daily volume.
  let l;
  try {
    l = await listing(m, now);
  } catch (err) {
    return result(`${m.coin}'s listing and daily volume couldn't be read from Hyperliquid (${err.message})`);
  }
  const oiFloor = l.new ? env.hlAutoNewMinOpenInterestUsd : env.hlAutoMinOpenInterestUsd;
  const oiOk = add('open_interest', m.open_interest_usd >= oiFloor, `${fmt(m.open_interest_usd || 0)} open interest; at least ${fmt(oiFloor)}${l.new ? ' in a market\'s first week' : ''}`, hl.SOURCE);
  const volOk = add('daily_volume', l.avg_day_volume_usd >= env.hlAutoMinDayVolumeUsd,
    `${fmt(l.avg_day_volume_usd)} a day on average over ${l.days_averaged ? `${l.days_averaged} day${l.days_averaged === 1 ? '' : 's'}` : 'its first hours (the last 24 hours)'}; at least ${fmt(env.hlAutoMinDayVolumeUsd)}`
    + (l.listed_since ? ` (listed ${new Date(l.listed_since).toISOString().slice(0, 10)})` : ''), l.source);
  if (!oiOk || !volOk) needs.push('thin');

  // The outside price, and a stock's market hours.
  let o;
  try {
    o = await outside(m);
  } catch (err) {
    // Not the same as no outside price: it may well have one. Refused, whatever the user opted into (and a stock's
    // market hours aren't taken from a read that failed).
    add('outside_price', false, `couldn't be read (${err.message})`, 'Coinbase Exchange and Kraken');
    return result(`${m.coin}'s price elsewhere couldn't be read (${err.message}), so it couldn't be checked`, needs);
  }
  if (o.hours) add('market_hours', o.open, o.hours, o.hours_source);
  if (!o.open) needs.push('off_hours');
  if (o.none) {
    add('outside_price', false, o.none, 'Coinbase Exchange and Kraken');
    needs.push('exchange_priced');
  } else {
    const limit = env.hlAutoOutsidePriceBps / 10000;
    const gaps = o.quotes.map(x => ({ ...x, gap: Math.abs(m.oracle_px - x.price) / x.price }));
    const agree = gaps.find(x => x.gap <= limit);
    if (agree) {
      add('outside_price', true, `oracle ${m.oracle_px}, ${agree.price.toPrecision(6)} on ${agree.source.replace(/'s .*$/, '')} (${pct(agree.gap)} apart; at most ${pct(limit)})`, agree.source);
    } else {
      // However far off: a bigger gap is no reason to stop checking (another asset under the same ticker is listed in
      // OTHER_ASSET, once reviewed).
      const g = gaps.sort((a, b) => a.gap - b.gap)[0];
      add('outside_price', false, `oracle ${m.oracle_px}, ${g.price.toPrecision(6)} on ${g.source.replace(/'s .*$/, '')} (${pct(g.gap)} apart; at most ${pct(limit)})`, g.source);
      return result(`${m.coin}'s price on Hyperliquid (${m.oracle_px}) is ${pct(g.gap)} from its price on ${g.source.replace(/'s .*$/, '')} (${g.price.toPrecision(6)}), over the ${pct(limit)} RektBull allows`, needs);
    }
  }

  // The book this order would close into.
  let depth;
  try {
    depth = await closingDepth(m, side, band);
  } catch (err) {
    return result(`${m.coin}'s order book couldn't be read from Hyperliquid (${err.message})`, needs);
  }
  const share = env.hlAutoBookSharePct / 100;
  const cap = Math.floor(depth.usd * share * shareSlack);
  add('book_depth', cap >= MIN_ORDER_USD, `${fmt(depth.usd)} on the ${side === 'long' ? 'bid' : 'ask'} side within ${pct(band)} of the mark; an order may be up to ${env.hlAutoBookSharePct}% of it (${fmt(cap)})`, depth.source);
  if (cap < MIN_ORDER_USD) return result(`${m.coin}'s book is too thin to close into: ${fmt(depth.usd)} within ${pct(band)} of the mark`, needs, cap);
  return result(null, needs, cap);
}
const MIN_ORDER_USD = 10;

/** The reason an assessment refuses an open, in a sentence, or null when it doesn't. */
function why(a) {
  if (a.refusal) return a.refusal;
  if (a.needs.length) return `${a.needs.map(n => OPT_INS[n].label.toLowerCase()).join(', ')} ${a.needs.length === 1 ? 'is' : 'are'} only for users who opt in (${a.checks.filter(c => !c.ok).map(c => c.detail).join('; ')})`;
  return null;
}

module.exports = { assess, quick, why, listing, outside, closingDepth, parts, OPT_INS, OPT_IN_KEYS, NOT_STOCKS, OTHER_ASSET, MIN_ORDER_USD };
