/**
 * The perps pages' candles (src/charts/candles.js, docs/CHARTS.md): each venue's answer in one shape, the market
 * checked against the venue's own list, reads shared through the cache, and the per-minute cap that keeps charts
 * off the reads trading needs. The venues are stand-ins, in the shapes their APIs answered on 24 December 2026.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { HL_NETWORK: 'mainnet', HL_HIP3_DEXES: '', ASTER_ENABLED: 'true', GMX_ENABLED: 'true', CHART_HL_READS_PER_MINUTE: '3' });
delete process.env.DATABASE_URL;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const env = require('../src/config/env');
const cache = require('../src/lib/cache');
const hl = require('../src/providers/hyperliquid');
const aster = require('../src/providers/aster');
const gmx = require('../src/providers/gmx');
const charts = require('../src/charts/candles');

const NOW = Date.UTC(2026, 11, 24, 12, 0, 30);
const asked = [];
let hlFails = false;
hl.setTransport(async (_path, body) => {
  if (body.type === 'metaAndAssetCtxs') {
    return [{ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }] },
      [{ markPx: '48250', oraclePx: '48251', prevDayPx: '48000', funding: '0.00001', openInterest: '100', dayNtlVlm: '1000000' }, { markPx: '1562', oraclePx: '1562', prevDayPx: '1550', funding: '0', openInterest: '100', dayNtlVlm: '1000000' }]];
  }
  if (body.type === 'candleSnapshot') {
    asked.push(body);
    if (hlFails) throw Object.assign(new Error('socket hang up'), { response: { status: 500 } });
    // Hyperliquid's own answer, oldest first, the forming candle last; one bad row to drop.
    return [
      { t: 1798111740000, T: 1798111799999, s: body.req.coin, i: body.req.interval, o: '48222.0', c: '48226.0', h: '48226.0', l: '48214.0', v: '3.62626', n: 107 },
      { t: 1798111800000, T: 1798111859999, s: body.req.coin, i: body.req.interval, o: '48225.0', c: '48274.0', h: '48291.0', l: '48225.0', v: '47.89612', n: 310 },
      { t: 1798111860000, T: 1798111919999, s: body.req.coin, i: body.req.interval, o: 'x', c: '0', h: '0', l: '0', v: '0', n: 0 },
    ];
  }
  return null;
});
aster.setTransport(async ({ path }) => {
  asked.push(path);
  if (path === '/fapi/v3/exchangeInfo') return { status: 200, data: { symbols: [{ symbol: 'BTCUSDT', contractType: 'PERPETUAL', status: 'TRADING' }, { symbol: 'OLDUSDT', contractType: 'PERPETUAL', status: 'SETTLING' }] } };
  if (path.startsWith('/fapi/v3/klines?')) {
    return { status: 200, data: [
      [1798111680000, '48231.3', '48231.3', '48213.9', '48213.9', '2.886', 1798111739999, '139176.0674', 16, '1.103', '53191.0551', '0'],
      [1798111740000, '48205.2', '48217.4', '48205.1', '48217.4', '1.358', 1798111799999, '65473.7707', 13, '0.667', '32159.3164', '0'],
    ] };
  }
  return { status: 404, data: { code: -1, msg: 'no' } };
});
gmx.setTransport(async url => {
  asked.push(url);
  const u = new URL(url);
  if (u.pathname === '/tokens') return { status: 200, data: { tokens: [{ symbol: 'ETH' }, { symbol: 'BTC' }, { symbol: 'WBTC.b' }] } };
  if (u.pathname === '/prices/candles') return { status: 200, data: { period: u.searchParams.get('period'), candles: [[1798111860, 1562.56, 1562.56, 1561.36, 1561.51], [1798111800, 1561.35, 1562.71, 1560.59, 1562.56]] } };
  return { status: 404, data: null };
});
const fresh = () => { cache._memory.clear(); charts._reset(); asked.length = 0; hlFails = false; };

test('Hyperliquid: 120 candles of the size asked, from a whole candle; times in seconds, bad rows dropped', async () => {
  fresh();
  const out = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '1m' }, NOW);
  const read = asked.find(b => b.type === 'candleSnapshot');
  assert.equal(read.req.coin, 'BTC');
  assert.equal(read.req.interval, '1m');
  assert.equal(read.req.endTime, NOW);
  assert.equal(read.req.startTime % 60000, 0, 'from the start of a minute');
  assert.equal((Math.floor(NOW / 60000) * 60000 - read.req.startTime) / 60000, 119, '120 candles, the forming one included');
  assert.deepEqual(out.candles, [[1798111740, 48222, 48226, 48214, 48226, 3.62626], [1798111800, 48225, 48291, 48225, 48274, 47.89612]]);
  assert.equal(out.volume, 'base');
  assert.match(out.source, /Hyperliquid's info API \(candleSnapshot/);
  assert.equal(out.as_of, new Date(NOW).toISOString());
});

test('the market is checked against the venue\'s own list before anything is read', async () => {
  fresh();
  await assert.rejects(charts.candles({ venue: 'hyperliquid', market: 'NOPE', size: '1h' }, NOW), e => e instanceof charts.ChartRefused && e.status === 404);
  await assert.rejects(charts.candles({ venue: 'hyperliquid', market: 'BTC"};', size: '1h' }, NOW), e => e instanceof charts.ChartRefused && e.status === 400);
  await assert.rejects(charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '2h' }, NOW), /Candles come in 1m, 5m, 15m, 1h, 4h, 1d/);
  await assert.rejects(charts.candles({ venue: 'binance', market: 'BTC', size: '1h' }, NOW), e => e.status === 404);
  // CodeQL #34: the venue comes from the URL; names an object has by inheritance are refused like any other.
  for (const venue of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    await assert.rejects(charts.candles({ venue, market: 'BTC', size: '1h' }, NOW), e => e instanceof charts.ChartRefused && e.status === 404, venue);
  }
  await assert.rejects(charts.candles({ venue: 'aster', market: 'OLDUSDT', size: '1h' }, NOW), /Aster lists no perp called OLDUSDT/, 'not trading');
  await assert.rejects(charts.candles({ venue: 'gmx', market: 'DOGE', size: '1h' }, NOW), /GMX's API lists no token called DOGE/);
  assert.equal(asked.filter(a => a.type === 'candleSnapshot' || String(a).includes('klines') || String(a).includes('candles')).length, 0, 'no candles read');
});

test('Aster: 120 klines (weight 2), volume in USDT; switched off, refused', async () => {
  fresh();
  const out = await charts.candles({ venue: 'aster', market: 'btcusdt', size: '15m' }, NOW);
  assert.ok(asked.includes('/fapi/v3/klines?symbol=BTCUSDT&interval=15m&limit=120'));
  assert.equal(out.market, 'BTCUSDT');
  assert.deepEqual(out.candles[0], [1798111680, 48231.3, 48231.3, 48213.9, 48213.9, 139176.0674]);
  assert.equal(out.volume, 'usd');
  env.asterEnabled = false;
  try {
    await assert.rejects(charts.candles({ venue: 'aster', market: 'BTCUSDT', size: '15m' }, NOW), e => e.status === 503 && /switched on/.test(e.message));
  } finally { env.asterEnabled = true; }
});

test('GMX: its oracle candles, newest first, turned oldest first; no volume; the symbol as GMX writes it', async () => {
  fresh();
  const out = await charts.candles({ venue: 'gmx', market: 'wbtc.B', size: '4h' }, NOW);
  assert.equal(out.market, 'WBTC.b');
  assert.ok(asked.some(u => String(u).endsWith('/prices/candles?tokenSymbol=WBTC.b&period=4h&limit=120')));
  assert.deepEqual(out.candles.map(r => r[0]), [1798111800, 1798111860]);
  assert.equal(out.candles[0][5], null);
  assert.equal(out.volume, null);
  assert.match(out.source, /GMX's oracle prices/);
});

test('one read is shared by everyone watching that chart, for the size\'s cache time', async () => {
  fresh();
  await Promise.all([1, 2, 3].map(() => charts.candles({ venue: 'hyperliquid', market: 'ETH', size: '5m' }, NOW)));
  await charts.candles({ venue: 'hyperliquid', market: 'ETH', size: '5m' }, NOW + 1000);
  assert.equal(asked.filter(b => b.type === 'candleSnapshot').length, 1);
  assert.equal(charts.CACHE_SECONDS['1m'], 15);
});

test('over the minute\'s cap, the last candles are shown again, marked; with none, the chart says why', async () => {
  fresh();
  for (const size of ['1m', '5m', '15m']) await charts.candles({ venue: 'hyperliquid', market: 'BTC', size }, NOW);
  assert.equal(asked.filter(b => b.type === 'candleSnapshot').length, 3);
  // A fourth chart this minute: not read.
  const none = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '1h' }, NOW + 1000);
  assert.equal(asked.filter(b => b.type === 'candleSnapshot').length, 3, 'the cap holds');
  assert.deepEqual(none.candles, []);
  assert.match(none.not_checked, /to keep its reads for trading/);
  // A chart read before, once its cache time is over: its last candles again, said to be the last read.
  cache._memory.clear();
  const again = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '1m' }, NOW + 20000);
  assert.equal(again.stale, true);
  assert.equal(again.candles.length, 2);
  assert.equal(again.as_of, new Date(NOW).toISOString());
  assert.match(again.stale_why, /keep its reads for trading/);
  // A minute on, it's read again.
  const later = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '1m' }, NOW + 61000);
  assert.equal(later.stale, undefined);
  assert.equal(later.as_of, new Date(NOW + 61000).toISOString());
});

test('a venue that can\'t be read: the last candles again, or the reason', async () => {
  fresh();
  hlFails = true;
  const out = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '1d' }, NOW);
  assert.deepEqual(out.candles, []);
  assert.match(out.not_checked, /the venue couldn't be read: Hyperliquid's info API didn't answer/);
  hlFails = false;
  await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '4h' }, NOW);
  cache._memory.clear();
  hlFails = true;
  const seen = await charts.candles({ venue: 'hyperliquid', market: 'BTC', size: '4h' }, NOW + 400000);
  assert.equal(seen.stale, true);
  assert.equal(seen.candles.length, 2);
});

test('the route: GET /v1/charts/:venue/candles, refusals in words', async () => {
  fresh();
  const server = require('../src/app').createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(`${base}/v1/charts/gmx/candles?market=ETH&size=1h`);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.candles.length, 2);
    assert.match(ok.headers.get('cache-control'), /max-age=10/);
    const bad = await fetch(`${base}/v1/charts/gmx/candles?market=ETH&size=3m`);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).message, /Candles come in/);
    const unknown = await fetch(`${base}/v1/charts/aster/candles?market=NOPEUSDT&size=1h`);
    assert.equal(unknown.status, 404);
  } finally { server.close(); }
});
