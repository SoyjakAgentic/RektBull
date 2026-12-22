/**
 * The copy-trading feeds' coverage (src/lib/feedCoverage.js) and Hyperliquid's market list (#203 review): a trader is
 * covered only from the pass that took them in, and a HIP-3 dex whose markets couldn't be read keeps its subscriptions.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const coverage = require('../src/lib/feedCoverage');

test('a trader is covered from the pass that took them in, never from before; none while the feed is down', () => {
  const m = new Map();
  coverage.update(m, new Set(['0xa']), true, 1000);
  coverage.update(m, new Set(['0xa', '0xb']), true, 5000);
  assert.deepEqual([...m], [['0xa', 1000], ['0xb', 5000]], 'a new trader from the pass that took them in');
  coverage.update(m, new Set(['0xb']), true, 6000);
  assert.deepEqual([...m], [['0xb', 5000]], 'one unfollowed is dropped');
  const v = coverage.view(8000, [...m]);
  assert.deepEqual(v.leaders, ['0xb']);
  assert.equal(v.at[0].getTime(), 8000, 'never before the feed went live');
  assert.deepEqual(coverage.fromState(3000, coverage.toState(m)).at.map(d => d.getTime()), [5000], 'the same through the shared state');
  assert.equal(coverage.view(null, [...m]), null, 'not live: nobody covered');
  coverage.update(m, new Set(['0xb']), false);
  assert.equal(m.size, 0, 'the feed down: coverage starts again');
  assert.deepEqual(coverage.dueParams(null, 30_000, 15_000), [14, 14, [], []], 'not live: everyone at the poll\'s pace');
});

test('Hyperliquid\'s feed keeps the markets of a dex it couldn\'t read, and drops the delisted ones of a dex it could', async t => {
  const env = require('../src/config/env');
  const markets = require('../src/hyperliquid/markets');
  const stream = require('../src/hyperliquid/copyStream');
  const was = { a: env.hlAutoHip3Dexes, h: env.hlHip3Dexes, m: markets.markets, x: markets.hip3 };
  t.after(() => { env.hlAutoHip3Dexes = was.a; env.hlHip3Dexes = was.h; markets.markets = was.m; markets.hip3 = was.x; stream._reset(); });
  env.hlAutoHip3Dexes = ['xyz', 'abc']; env.hlHip3Dexes = ['xyz', 'abc'];
  markets.markets = async () => [{ coin: 'BTC' }, { coin: 'OLD', delisted: true }];
  stream._state().coins = ['BTC', 'xyz:TSLA', 'xyz:GONE', 'abc:GOLD'];
  // xyz read (GONE delisted), abc not read this time.
  markets.hip3 = async () => ({ dexes: [{ name: 'xyz' }, { name: 'abc', unread: true }], markets: [{ coin: 'xyz:TSLA' }, { coin: 'xyz:GONE', delisted: true }, { coin: 'xyz:NVDA' }] });
  assert.deepEqual((await stream._coins()).sort(), ['BTC', 'abc:GOLD', 'xyz:NVDA', 'xyz:TSLA']);
  // The whole read failing: every dex keeps what it had.
  markets.hip3 = async () => { throw new Error('down'); };
  assert.deepEqual((await stream._coins()).sort(), ['BTC', 'abc:GOLD', 'xyz:GONE', 'xyz:TSLA']);
});
