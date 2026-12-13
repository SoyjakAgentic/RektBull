/**
 * Reads the automatic-trading rules depend on, failing safe:
 *   - a US stock's market hours (Pyth's feed list, kept 5 minutes): an open market counts as closed from the close the
 *     feed named, not until the list is read again;
 *   - a trader's positions for copy trading: a HIP-3 dex automatic trading opens on whose markets couldn't be read isn't
 *     counted as read, never "no positions there" (which would close the copies).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_WEIGHT_PER_MINUTE: '100000', DATABASE_URL: '', HL_HIP3_DEXES: 'xyz', HL_AUTO_HIP3_DEXES: 'xyz' });
const axios = require('axios');
const hl = require('../src/providers/hyperliquid');
const ex = require('../src/providers/exchanges');
const markets = require('../src/hyperliquid/markets');
const copy = require('../src/hyperliquid/copy');

test('a stock market Pyth showed open counts as closed from the close it named', async t => {
  const get = axios.get;
  t.after(() => { axios.get = get; });
  let calls = 0;
  const now = Date.now();
  axios.get = async () => {
    calls += 1;
    return { data: [{ attributes: { symbol: 'Equity.US.TSTA/USD' }, market_hours: { is_open: true, next_open: Math.floor(now / 1000) + 86400, next_close: Math.floor(now / 1000) + 60 } }] };
  };
  assert.equal((await ex.usMarketOpen('TSTA', now)).open, true);
  // Two minutes on, the same list (still within its 5 minutes): past the close it named, so closed.
  const later = await ex.usMarketOpen('TSTA', now + 120_000);
  assert.equal(later.open, false);
  assert.equal(calls, 1, 'read once: the decision follows the close the feed named, not a fresh read');
});

test('an open stock feed with no close time is unknown hours (taken as closed), never open', async t => {
  const get = axios.get;
  t.after(() => { axios.get = get; });
  for (const [i, next_close] of [null, undefined, 'soon', 0].entries()) {
    const ticker = `TSTB${i}`; // a ticker each: the feed list is kept 5 minutes
    axios.get = async () => ({ data: [{ attributes: { symbol: `Equity.US.${ticker}/USD` }, market_hours: { is_open: true, next_close } }] });
    const h = await ex.usMarketOpen(ticker, Date.now());
    assert.equal(h.open, null, String(next_close));
    assert.match(h.why, /names no close time/);
  }
});

test('an exchange that lists a coin but gives no valid bid and ask is unreadable, never "not listed"', async t => {
  const get = axios.get;
  t.after(() => { axios.get = get; });
  axios.get = async url => {
    if (/coinbase/.test(url)) return { data: { bid: '0', ask: '' } };
    return { data: { error: ['EQuery:Unknown asset pair'] } }; // Kraken doesn't list it
  };
  const r = await ex.coinQuotes('TSTC');
  assert.deepEqual(r.quotes, []);
  assert.equal(r.errors.length, 1, 'counted as a failed read, so the outside-price check refuses the open');
  assert.match(r.errors[0], /coinbase: .*no valid bid and ask/);
  // A Kraken pair answered without a valid bid and ask, the same.
  axios.get = async url => {
    if (/coinbase/.test(url)) throw Object.assign(new Error('not found'), { response: { status: 404 } });
    return { data: { error: [], result: { TSTDUSD: { b: ['abc'], a: ['1'] } } } };
  };
  const k = await ex.coinQuotes('TSTD');
  assert.match(k.errors.join(), /kraken: .*no valid bid and ask/);
});

test('copy trading: a HIP-3 dex whose markets couldn\'t be read isn\'t counted as read; it never looks like no positions', async t => {
  const hip3 = markets.hip3;
  t.after(() => { markets.hip3 = hip3; hl._reset(); });
  hl._reset();
  hl.setTransport(async (_p, body) => {
    if (body.type === 'clearinghouseState') return { assetPositions: [] };
    if (body.type === 'metaAndAssetCtxs') return [{ universe: [] }, []];
    throw new Error(`unexpected ${body.type}`);
  });
  markets.hip3 = async () => ({ dexes: [{ index: 1, name: 'xyz', tradable: false, why: 'its markets couldn\'t be read: socket hang up' }], markets: [] });
  const leader = `0x${'1'.repeat(40)}`;
  // Hyperliquid's own perps are still read; xyz is left out of what was read, so watch() keeps its last snapshot there
  // (no closes queued) rather than taking it as empty.
  const unread = await copy._positionsOf(leader);
  assert.deepEqual(unread.dexes, []);
  // A dex not tradable for a known reason (its margin token) simply has nothing to copy.
  markets.hip3 = async () => ({ dexes: [{ index: 1, name: 'xyz', tradable: false, why: 'its margin is in a token other than USDC' }], markets: [] });
  const read = await copy._positionsOf(leader);
  assert.deepEqual([...read], []);
  assert.deepEqual(read.dexes, [], 'xyz isn\'t read: its positions are neither copied nor taken as closed');
});
