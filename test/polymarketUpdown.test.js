/**
 * Up or Down (polymarket/updown.js): finding the open window and the next one by their slugs, on the clock and in New
 * York time, their live prices, and Coinbase's reference prices, which are never the deciding price. Polymarket and
 * Coinbase are stand-ins; the window is a fixture cut from Gamma's real answer (22 December 2026).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const axios = require('axios');

// No database: the caches are this process's memory, cleared between cases.
Object.assign(process.env, { JWT_SECRET: 'test-secret', DATABASE_URL: '' });
const fixture = () => JSON.parse(require('fs').readFileSync(path.join(__dirname, 'fixtures', 'polymarket', 'updown-event.json'), 'utf8'));

const pm = require('../src/providers/polymarket');
const cache = require('../src/lib/cache');
const updown = require('../src/polymarket/updown');

const at = iso => Math.floor(Date.parse(iso) / 1000);

test('up or down: window start times', () => {
  // Short windows start on the clock.
  assert.deepEqual(updown.startsFor('5m', at('2026-12-22T19:07:41Z')), [at('2026-12-22T19:05:00Z')]);
  assert.deepEqual(updown.startsFor('15m', at('2026-12-22T19:14:59Z')), [at('2026-12-22T19:00:00Z')]);
  assert.deepEqual(updown.startsFor('1h', at('2026-12-22T19:00:00Z')), [at('2026-12-22T19:00:00Z')]);
  // 4-hour windows: midnight, 4, 8, 12, 16, 20 in New York. In winter (UTC−5) noon there is 17:00 UTC.
  assert.equal(updown.startsFor('4h', at('2026-12-22T19:07:00Z'))[0], at('2026-12-22T17:00:00Z'));
  assert.equal(updown.startsFor('4h', at('2026-12-22T16:59:59Z'))[0], at('2026-12-22T13:00:00Z'));
  // In summer (UTC−4) noon there is 16:00 UTC.
  assert.equal(updown.startsFor('4h', at('2026-07-01T18:30:00Z'))[0], at('2026-07-01T16:00:00Z'));
  // Daily windows start at noon in New York: before noon, it's yesterday's.
  assert.equal(updown.startsFor('1d', at('2026-12-22T19:07:00Z'))[0], at('2026-12-22T17:00:00Z'));
  assert.equal(updown.startsFor('1d', at('2026-12-22T16:00:00Z'))[0], at('2026-12-21T17:00:00Z'));
  // An hour either side too, for the days the clocks change; never one that hasn't begun.
  assert.deepEqual(updown.startsFor('1d', at('2026-12-22T17:30:00Z')), [at('2026-12-22T17:00:00Z'), at('2026-12-22T16:00:00Z')]);
  assert.equal(updown.slugFor('btc', '15m', 1797966000), 'btc-updown-15m-1797966000');
});

test('up or down: the open window, the next one, and Coinbase for reference', async t => {
  const get = axios.get;
  const httpGet = pm.http.get;
  t.after(() => { axios.get = get; pm.http.get = httpGet; });
  cache._memory.clear();

  const ev = fixture()[0];
  const ids = JSON.parse(ev.markets[0].clobTokenIds);
  const start = at(ev.markets[0].eventStartTime); const end = at(ev.markets[0].endDate);
  const nextEv = JSON.parse(JSON.stringify(ev));
  Object.assign(nextEv, { slug: `btc-updown-15m-${end}` });
  Object.assign(nextEv.markets[0], { slug: `btc-updown-15m-${end}`, eventStartTime: ev.markets[0].endDate, endDate: new Date((end + 900) * 1000).toISOString() });
  const asked = [];
  const books = { [ids[0]]: { bids: [{ price: '0.41', size: '300' }], asks: [{ price: '0.43', size: '120' }] }, [ids[1]]: { bids: [{ price: '0.57', size: '100' }], asks: [{ price: '0.59', size: '90' }] } };
  pm.http.get = async (url, opts) => {
    const p = opts?.params || {};
    asked.push(url.endsWith('/book') ? `book:${p.token_id}` : `event:${p.slug}`);
    if (url.endsWith('/events')) return { data: p.slug === ev.slug ? [ev] : p.slug === nextEv.slug ? [nextEv] : [] };
    if (url.endsWith('/book')) return { data: { asset_id: p.token_id, market: ev.markets[0].conditionId, tick_size: '0.01', min_order_size: '5', ...books[p.token_id] } };
    throw new Error(`not in this test: ${url}`);
  };
  axios.get = async (url, opts) => {
    if (url.endsWith('/products/BTC-USD/ticker')) return { data: { bid: '45150', ask: '45152' } };
    if (url.endsWith('/products/BTC-USD/candles')) {
      assert.equal(opts.params.granularity, 60);
      assert.equal(opts.params.start, new Date(start * 1000).toISOString());
      return { data: [[start + 60, 1, 2, 45260, 45200, 3], [start, 45200, 45300, 45000, 45254, 7]] };
    }
    throw new Error(`not in this test: ${url}`);
  };

  const w = await updown.windows('BTC', '15m', { nowMs: (start + 130) * 1000 });
  assert.equal(w.coin, 'btc');
  assert.equal(w.series, 'btc-up-or-down-15m');
  assert.equal(w.current.slug, ev.slug);
  assert.equal(w.current.status, 'open');
  assert.equal(w.current.accepting_orders, true);
  assert.equal(w.current.starts_at, ev.markets[0].eventStartTime);
  // Prices are the live book's, outcome by outcome.
  assert.deepEqual(w.current.outcomes.map(o => [o.name, o.asset_id, o.best_bid, o.best_ask]), [['Up', ids[0], 0.41, 0.43], ['Down', ids[1], 0.57, 0.59]]);
  // Polymarket's own fee schedule and rules come through as Polymarket gave them.
  assert.deepEqual(w.current.platform_fee, { rate: ev.markets[0].feeSchedule.rate, exponent: ev.markets[0].feeSchedule.exponent, taker_only: true });
  assert.match(w.current.rules, /Chainlink/);
  assert.equal(w.current.resolution_source, ev.markets[0].resolutionSource);
  // The next window is the one that starts as this one ends; its book isn't read.
  assert.equal(w.next.slug, nextEv.slug);
  assert.equal(w.next.status, 'upcoming');
  assert.deepEqual(asked.filter(a => a.startsWith('book:')).sort(), ids.map(i => `book:${i}`).sort());
  // Coinbase: the price now, and the open of the window's first minute, each named, and said not to decide anything.
  assert.equal(w.reference.now.price, 45151);
  assert.equal(w.reference.at_start.price, 45000);
  assert.equal(w.reference.change_pct, 0.336);
  assert.match(w.reference.now.source, /Coinbase Exchange/);
  assert.match(w.reference.note, /Chainlink's 60-second average .* can differ from Coinbase's/);
  assert.match(w.not_advice, /never picks Up or Down/);

  cache._memory.clear();
  const wait = await updown.windows('btc', '15m', { nowMs: (end + 5) * 1000 });
  // Past the fixture's end, the open window is the next one; there's none after it.
  assert.equal(wait.current.slug, nextEv.slug);
  assert.equal(wait.next, null);

  // No window: said so, naming the slug looked for, never an empty answer that looks like a price.
  cache._memory.clear();
  const none = await updown.windows('btc', '15m', { nowMs: (end + 1800) * 1000 });
  assert.equal(none.current, null);
  assert.match(none.none, /Polymarket has no open Bitcoin window of 15 minutes right now \(looked for btc-updown-15m-\d+\)/);

  // A book that can't be read is said so; a Coinbase that can't be read too.
  cache._memory.clear();
  pm.http.get = async (url, opts) => {
    if (url.endsWith('/events')) return { data: opts.params.slug === ev.slug ? [ev] : [] };
    throw Object.assign(new Error('Request failed with status code 500'), { response: { status: 500, data: {} } });
  };
  axios.get = async () => { throw new Error('socket hang up'); };
  const bad = await updown.windows('btc', '15m', { nowMs: (start + 30) * 1000 });
  assert.match(bad.current.outcomes[0].book_error, /The order book couldn't be read: Polymarket CLOB API/);
  assert.equal(bad.current.outcomes[0].best_ask, null);
  assert.match(bad.reference.now.error, /Coinbase Exchange couldn't be read: socket hang up/);
  assert.match(bad.reference.at_start.error, /Coinbase Exchange's candles couldn't be read/);
  assert.equal(bad.reference.change_pct, undefined);
});

test('up or down: only the listed coins and intervals', async () => {
  await assert.rejects(updown.windows('pepe', '5m'), /coin must be one of btc, eth, sol, xrp, doge, bnb, hype/);
  await assert.rejects(updown.windows('btc', '2m'), /interval must be one of 5m, 15m, 1h, 4h, 1d/);
  const c = updown.choices();
  assert.deepEqual(c.intervals.map(i => i.id), ['5m', '15m', '1h', '4h', '1d']);
  assert.equal(c.coins.length, 7);
});
