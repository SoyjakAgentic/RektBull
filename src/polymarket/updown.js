/**
 * Up or Down: Polymarket's short crypto markets (docs/POLYMARKET.md, "Up or Down"). Each window asks whether a coin
 * ends it at or above where it began: "Up" if Chainlink's 60-second average price (TWAP) at the end is at least the one
 * at the start, otherwise "Down". Polymarket opens one market per coin and interval, back to back.
 *
 * RektBull only finds the open window and the next one, and shows their prices, fees and rules; a bet is an ordinary
 * Polymarket order (polymarket/desk.js) that the user's own wallet signs and their browser sends, with RektBull's
 * main builder code. Nothing here places, signs or picks anything.
 *
 * Windows are found by their slugs, which Polymarket names `{coin}-updown-{interval}-{start, unix seconds}`: 5-minute,
 * 15-minute and hourly windows start on the clock (UTC); 4-hour windows at midnight, 4, 8, 12, 16 and 20 o'clock New York
 * time, and daily ones at noon New York time (read live from Gamma, 22 December 2026). Coinbase's price is shown for
 * reference only, and the page says that it isn't what decides the market.
 */
const pm = require('../providers/polymarket');
const exchanges = require('../providers/exchanges');
const markets = require('./markets');

const COINS = {
  btc: { name: 'Bitcoin', ticker: 'BTC' }, eth: { name: 'Ethereum', ticker: 'ETH' }, sol: { name: 'Solana', ticker: 'SOL' },
  xrp: { name: 'XRP', ticker: 'XRP' }, doge: { name: 'Dogecoin', ticker: 'DOGE' }, bnb: { name: 'BNB', ticker: 'BNB' },
  hype: { name: 'Hyperliquid', ticker: 'HYPE' },
};
const INTERVALS = {
  '5m': { seconds: 300, label: '5 minutes', series: '5m' },
  '15m': { seconds: 900, label: '15 minutes', series: '15m' },
  '1h': { seconds: 3600, label: '1 hour', series: 'hourly' },
  '4h': { seconds: 14400, label: '4 hours', series: '4h', newYork: s => s.h % 4 },
  '1d': { seconds: 86400, label: '1 day', series: 'daily', newYork: s => (s.h + 12) % 24 },
};

class UpDownRefused extends Error {
  constructor(message) { super(message); this.status = 400; this.isUpDownRefused = true; }
}

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
function newYorkTime(sec) {
  const p = Object.fromEntries(NY.formatToParts(new Date(sec * 1000)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  return { h: p.hour % 24, m: p.minute, s: p.second };
}

/**
 * The start times the open window may have, likeliest first. On the clock for short windows. For 4-hour and daily
 * windows, New York time, and an hour either side as well, for the days the clocks change.
 */
function startsFor(interval, nowSec) {
  const iv = INTERVALS[interval];
  if (!iv.newYork) return [Math.floor(nowSec / iv.seconds) * iv.seconds];
  const t = newYorkTime(nowSec);
  const start = nowSec - (iv.newYork(t) * 3600 + t.m * 60 + t.s);
  return [start, start - 3600, start + 3600].filter(s => s <= nowSec);
}

const slugFor = (coin, interval, startSec) => `${coin}-updown-${interval}-${startSec}`;
const seconds = iso => Math.floor(new Date(iso).getTime() / 1000);

/** One window from its Gamma event: its times, prices and rules. `books`: read each outcome's live book too. */
async function present(e, nowSec, { books = false } = {}) {
  const raw = (e.markets || [])[0];
  if (!raw) return null;
  const m = markets.presentMarket(raw, { full: true });
  const startsAt = raw.eventStartTime || raw.startTime || null;
  const start = startsAt ? seconds(startsAt) : null; const end = m.end_date ? seconds(m.end_date) : null;
  const status = end !== null && nowSec >= end ? 'ended' : start !== null && nowSec < start ? 'upcoming' : 'open';
  const outcomes = await Promise.all(m.outcomes.map(async o => {
    const out = { name: o.name, asset_id: o.asset_id, price: o.price, best_bid: null, best_ask: null };
    if (!books || !o.asset_id) return out;
    try {
      const b = markets.presentBook(await pm.book(o.asset_id));
      return { ...out, best_bid: b.best_bid, best_ask: b.best_ask, book_source: b.source, book_read_at: b.read_at };
    } catch (err) {
      return { ...out, book_error: `The order book couldn't be read: ${err.message}` };
    }
  }));
  return {
    slug: m.slug, title: m.question, starts_at: startsAt, ends_at: m.end_date, status,
    accepting_orders: m.accepting_orders && status !== 'ended', closed: m.closed,
    outcomes, tick_size: m.tick_size, min_order_size: m.min_order_size,
    platform_fee: m.platform_fee, platform_fee_note: m.platform_fee_note,
    rules: m.description, resolution_source: raw.resolutionSource || null,
    restricted: m.restricted, url: e.slug ? `https://polymarket.com/event/${e.slug}` : m.url,
  };
}

/** Where the coin is on Coinbase now and where it was when the window began: for reference, never the deciding price. */
async function reference(coin, window) {
  const { ticker } = COINS[coin];
  const out = {
    note: `Coinbase Exchange's ${ticker}-USD price, shown for reference. Polymarket decides the window by Chainlink's 60-second average ${ticker}/USD price (TWAP) at the start and at the end, which can differ from Coinbase's: a window can be decided the other way from what Coinbase shows.`,
  };
  try {
    const q = await exchanges.coinbase(ticker);
    out.now = q ? { price: q.mid, source: q.source } : { error: `Coinbase Exchange doesn't list ${ticker}-USD.` };
  } catch (err) { out.now = { error: `Coinbase Exchange couldn't be read: ${err.message}` }; }
  const start = window?.starts_at ? seconds(window.starts_at) : null;
  if (start !== null && window.status !== 'upcoming') {
    try {
      const c = await exchanges.coinbaseMinute(ticker, start - (start % 60));
      out.at_start = c ? { price: c.open, at: c.at, source: c.source } : { error: `Coinbase Exchange has no ${ticker}-USD candle for the window's first minute.` };
    } catch (err) { out.at_start = { error: `Coinbase Exchange's candles couldn't be read: ${err.message}` }; }
    if (out.now?.price && out.at_start?.price) out.change_pct = Math.round((out.now.price / out.at_start.price - 1) * 1e5) / 1e3;
  }
  return out;
}

/** The coins and intervals offered: public facts for the page. */
const choices = () => ({
  coins: Object.entries(COINS).map(([id, c]) => ({ id, ...c })),
  intervals: Object.entries(INTERVALS).map(([id, i]) => ({ id, seconds: i.seconds, label: i.label })),
});

/** The open window for a coin and interval, and the next one. Each is null when Polymarket has none. */
async function windows(coin, interval, { nowMs = Date.now() } = {}) {
  coin = String(coin || '').toLowerCase(); interval = String(interval || '');
  if (!COINS[coin]) throw new UpDownRefused(`coin must be one of ${Object.keys(COINS).join(', ')}`);
  if (!INTERVALS[interval]) throw new UpDownRefused(`interval must be one of ${Object.keys(INTERVALS).join(', ')}`);
  const nowSec = Math.floor(nowMs / 1000);
  let current = null; const tried = [];
  for (const start of startsFor(interval, nowSec)) {
    const slug = slugFor(coin, interval, start); tried.push(slug);
    const e = await pm.event(slug);
    if (e) { current = await present(e, nowSec, { books: true }); break; }
  }
  let next = null;
  const nextStart = current?.ends_at ? seconds(current.ends_at) : null;
  if (nextStart !== null) {
    const e = await pm.event(slugFor(coin, interval, nextStart));
    next = e ? await present(e, nowSec) : null;
  }
  const iv = INTERVALS[interval];
  return {
    coin, name: COINS[coin].name, ticker: COINS[coin].ticker, interval, interval_label: iv.label, choices: choices(),
    series: `${coin}-up-or-down-${iv.series}`,
    current, next,
    ...(current ? {} : { none: `Polymarket has no open ${COINS[coin].name} window of ${iv.label} right now (looked for ${tried.join(', ')}).` }),
    reference: await reference(coin, current),
    how_it_resolves: 'Up if Chainlink\'s 60-second average price (TWAP) at the end of the window is at least the one at its start; otherwise Down. Polymarket\'s own rules for each window are shown with it, and they decide.',
    not_advice: 'RektBull prepares the order you choose; it never picks Up or Down. Each window lasts minutes to a day, prices swing hard in it, and a share that loses pays nothing: you can lose everything you put in.',
    source: pm.SOURCES.gamma, read_at: new Date(nowMs).toISOString(),
  };
}

module.exports = { windows, choices, startsFor, slugFor, COINS, INTERVALS, UpDownRefused };
