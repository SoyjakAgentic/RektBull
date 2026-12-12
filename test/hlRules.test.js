/**
 * The market rules for automatic perps trading (hyperliquid/rules.js), against a stand-in Hyperliquid (daily candles,
 * the order book) and stand-in outside prices (Coinbase, Kraken) and stock hours (Pyth's feed list):
 *   - protections that no opt-in waives: mark against oracle, the outside price, a dex not reviewed, a book too thin;
 *   - market risks that need the user's opt-in: thin markets (with the lower floor in a market's first week),
 *     markets priced only by their exchange (none listed, or only a reviewed different asset with the same ticker),
 *     stocks outside market hours; an outside price that couldn't be read, or that disagrees however far, is refused;
 *   - an order's most by the book it would close into; each check names its source.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_WEIGHT_PER_MINUTE: '100000', DATABASE_URL: '' });
const hl = require('../src/providers/hyperliquid');
const ex = require('../src/providers/exchanges');
const rules = require('../src/hyperliquid/rules');

const DAY = 86400000;
let clock = Date.now();
const nextNow = () => (clock += 1000); // each assessment its own reads (the candles are cached by their window)

/** A stand-in Hyperliquid: `days` daily candles of `dayUsd` each, and `bookUsd` on each side at 0.05% from the mark. */
function stand({ px, dayUsd = 50e6, days = 9, bookUsd = 10e6, candlesFail = false }) {
  hl._reset();
  hl.setTransport(async (p, body) => {
    if (body.type === 'candleSnapshot') {
      if (candlesFail) throw Object.assign(new Error('socket hang up'), { response: { status: 502 } });
      const end = body.req.endTime;
      return Array.from({ length: days }, (_, k) => {
        const t = Math.floor(end / DAY) * DAY - (days - 1 - k) * DAY;
        return { t, T: t + DAY - 1, s: body.req.coin, i: '1d', o: String(px), c: String(px), h: String(px), l: String(px), v: String(dayUsd / px), n: 10 };
      });
    }
    if (body.type === 'l2Book') {
      const sz = String(bookUsd / px);
      return { coin: body.coin, levels: [[{ px: String(px * 0.9995), sz, n: 3 }, { px: String(px * 0.98), sz: '1000000', n: 1 }], [{ px: String(px * 1.0005), sz, n: 3 }]] };
    }
    throw new Error(`unexpected ${body.type}`);
  });
}

/** Stand-in outside prices and hours. */
function outsideAt({ coin = null, stock = null, eur = null, open = true, coinErrors = [] } = {}) {
  const q = (p, source) => ({ mid: p, bid: p, ask: p, spread_bps: 0, source });
  // A venue left out (rules.OTHER_ASSET) isn't asked: here the one quote stands for it.
  ex.coinQuotes = async (_base, { except = [] } = {}) => ({ quotes: coin === null || except.length ? [] : [q(coin, 'Coinbase Exchange\'s ticker')], errors: coinErrors });
  ex.stockQuote = async () => (stock === null ? null : q(stock, 'Kraken\'s tokenized stock'));
  ex.kraken = async () => (eur === null ? null : q(eur, 'Kraken\'s ticker'));
  ex.usMarketOpen = async () => (open === null ? { open: null, why: 'Pyth didn\'t answer' } : { open, source: 'Pyth\'s feed list' });
}
const saved = { ...ex };
test.after(() => Object.assign(ex, saved));

const market = (coin, px, o = {}) => ({ coin, mark_px: px, oracle_px: px, open_interest_usd: 50e6, day_volume_usd: 50e6, ...o });
const check = (a, name) => a.checks.find(c => c.check === name);

test('a deep market that agrees with the outside price: no refusal, nothing to opt into, the order capped by the book', async () => {
  stand({ px: 100, bookUsd: 400_000 });
  outsideAt({ coin: 100.2 });
  const a = await rules.assess(market('SUI', 100), { side: 'long', now: nextNow() });
  assert.equal(a.refusal, null);
  assert.deepEqual(a.needs, []);
  assert.equal(a.cap_usd, 99_950, '25% of the $399,800 on the bid side within the band; the far level is outside it');
  for (const c of a.checks) assert.ok(c.source, `${c.check} names its source`);
  assert.equal(check(a, 'outside_price').ok, true);
  assert.match(check(a, 'book_depth').detail, /\$399,800 on the bid side within 0\.5% of the mark/);
  assert.equal(rules.why(a), null);
});

test('protections no opt-in waives', async () => {
  const all = { thin: true, exchange_priced: true, off_hours: true };
  // Mark and oracle apart by more than the band.
  stand({ px: 100 });
  outsideAt({ coin: 100 });
  let a = await rules.assess(market('FET', 100.8, { oracle_px: 100 }), { side: 'long', optIns: all, now: nextNow() });
  assert.match(a.refusal, /mark price \(100\.8\) and oracle price \(100\) are more than 0\.5% apart/);
  // The outside price, for the same asset, more than 0.5% away.
  a = await rules.assess(market('SUI', 100), { side: 'long', optIns: all, now: nextNow() });
  assert.equal(a.refusal, null);
  outsideAt({ coin: 101.5 });
  a = await rules.assess(market('SUI', 100), { side: 'long', optIns: all, now: nextNow() });
  assert.match(a.refusal, /SUI's price on Hyperliquid \(100\) is 1\.48% from its price on Coinbase Exchange/);
  // A HIP-3 dex not reviewed for automatic trading, and a delisted market.
  a = await rules.assess(market('flx:TSLA', 400, { hip3: { dex_name: 'Felix' } }), { side: 'long', optIns: all, now: nextNow() });
  assert.match(a.refusal, /a HIP-3 market on Felix, a dex RektBull hasn't reviewed for automatic trading/);
  assert.match(rules.quick(market('BTC', 1, { delisted: true })).closed, /delisted/);
  // A book too thin to close into: the most is under $10.
  stand({ px: 100, bookUsd: 30 });
  outsideAt({ coin: 100 });
  a = await rules.assess(market('SUI', 100), { side: 'short', optIns: all, now: nextNow() });
  assert.match(a.refusal, /book is too thin to close into: \$30 within 0\.5% of the mark/);
  // Hyperliquid's candles couldn't be read: refused, and says why.
  stand({ px: 100, candlesFail: true });
  a = await rules.assess(market('SUI', 100), { side: 'long', optIns: all, now: nextNow() });
  assert.match(a.refusal, /listing and daily volume couldn't be read from Hyperliquid/);
});

test('thin markets: open interest (a lower floor in the first week) and average daily volume over the days listed', async () => {
  outsideAt({ coin: 10 });
  // $3M open interest, listed long ago: thin.
  stand({ px: 10 });
  let a = await rules.assess(market('UNI', 10, { open_interest_usd: 3e6 }), { side: 'long', now: nextNow() });
  assert.deepEqual([a.refusal, a.needs], [null, ['thin']]);
  assert.match(rules.why(a), /^thin markets is only for users who opt in \(\$3,000,000 open interest; at least \$5,000,000\)/);
  // Opted in: allowed, and recorded as opted.
  a = await rules.assess(market('UNI', 10, { open_interest_usd: 3e6 }), { side: 'long', optIns: { thin: true }, now: nextNow() });
  assert.deepEqual([a.refusal, a.needs, a.opted], [null, [], ['thin']]);
  // The same open interest in a market's first week (three daily candles): $2M is enough.
  stand({ px: 10, days: 3 });
  a = await rules.assess(market('NEWCOIN', 10, { open_interest_usd: 3e6 }), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, []);
  assert.match(check(a, 'open_interest').detail, /at least \$2,000,000 in a market's first week/);
  assert.match(check(a, 'daily_volume').detail, /over 2 days; at least \$2,000,000 \(listed \d{4}-\d{2}-\d{2}\)/, 'today\'s part-day isn\'t averaged');
  // Average daily volume under $2M: thin, whatever the open interest.
  stand({ px: 10, dayUsd: 1.5e6 });
  a = await rules.assess(market('UNI', 10), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, ['thin']);
  assert.match(check(a, 'daily_volume').detail, /\$1,500,000 a day on average over 7 days; at least \$2,000,000/);
});

test('markets priced only by their exchange, and stocks outside market hours', async () => {
  stand({ px: 50 });
  // No outside exchange lists it.
  outsideAt({ coin: null });
  let a = await rules.assess(market('GRAM', 50), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, ['exchange_priced']);
  assert.match(check(a, 'outside_price').detail, /neither Coinbase nor Kraken lists GRAM against the US dollar/);
  // The outside price couldn't be read: it may well have one, so refused, even for a user who opted in.
  outsideAt({ coin: null, coinErrors: ['coinbase: timeout'] });
  a = await rules.assess(market('GRAM', 50), { side: 'long', optIns: { exchange_priced: true }, now: nextNow() });
  assert.match(a.refusal, /GRAM's price elsewhere couldn't be read \(coinbase: timeout\)/);
  assert.match(check(a, 'outside_price').detail, /couldn't be read \(coinbase: timeout\)/);
  // A listing reviewed as another asset with the same ticker (Kraken's LIT is Litentry) isn't asked: priced only by
  // the exchange.
  outsideAt({ coin: 2100 });
  a = await rules.assess(market('LIT', 50), { side: 'long', now: nextNow() });
  assert.deepEqual([a.refusal, a.needs], [null, ['exchange_priced']]);
  assert.match(check(a, 'outside_price').detail, /Kraken's LIT is another asset/);
  // Any other price far off is refused, however far, opt-in or not: a bigger gap is no reason to stop checking.
  a = await rules.assess(market('SUI', 50), { side: 'long', optIns: { exchange_priced: true }, now: nextNow() });
  assert.match(a.refusal, /SUI's price on Hyperliquid \(50\) is .* from its price on Coinbase Exchange/);
  // A thousand-unit market (kPEPE is 1,000 PEPE) checks against the coin's price × 1,000.
  outsideAt({ coin: 0.05 });
  a = await rules.assess(market('kPEPE', 50), { side: 'long', now: nextNow() });
  assert.deepEqual([a.refusal, a.needs], [null, []]);

  // A stock on xyz: Kraken's tokenized stock, and Pyth's market hours.
  stand({ px: 180 });
  outsideAt({ stock: 180.1, open: true });
  a = await rules.assess(market('xyz:NVDA', 180), { side: 'long', now: nextNow() });
  assert.deepEqual([a.refusal, a.needs], [null, []]);
  assert.match(check(a, 'market_hours').detail, /its market is open/);
  outsideAt({ stock: 180.1, open: false });
  a = await rules.assess(market('xyz:NVDA', 180), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, ['off_hours']);
  outsideAt({ stock: 180.1, open: null });
  a = await rules.assess(market('xyz:NVDA', 180), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, ['off_hours']);
  assert.match(check(a, 'market_hours').detail, /couldn't be read \(Pyth didn't answer\), so it's taken as closed/);
  // An index or commodity on xyz has no outside market; the euro has Kraken's EURUSD.
  a = await rules.assess(market('xyz:GOLD', 180), { side: 'long', now: nextNow() });
  assert.deepEqual(a.needs, ['exchange_priced']);
  assert.match(check(a, 'outside_price').detail, /priced by xyz's own oracle/);
  stand({ px: 1.08 });
  outsideAt({ eur: 1.0805 });
  a = await rules.assess(market('xyz:EUR', 1.08), { side: 'long', now: nextNow() });
  assert.deepEqual([a.refusal, a.needs], [null, []]);
  // Every opt-in a market calls for is listed, and only those not made.
  stand({ px: 400 });
  outsideAt({ stock: null, open: false });
  a = await rules.assess(market('xyz:SPACEX', 400, { open_interest_usd: 1e6 }), { side: 'short', optIns: { off_hours: true }, now: nextNow() });
  assert.deepEqual([a.needs.sort(), a.opted], [['exchange_priced', 'thin'], ['off_hours']]);
});
