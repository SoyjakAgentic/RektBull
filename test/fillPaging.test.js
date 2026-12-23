/**
 * The user's own fills or trades since a copy opened, read in pages: a page that ends inside a run of fills that share
 * one millisecond must not skip the rest of that run (#215 review), or the user's own closes are undercounted and a
 * copy's close can take some of their own position.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.HL_NETWORK = 'testnet';
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/hyperliquid/auto');

test('Hyperliquid: fills sharing a page\'s last millisecond are all read, once each', async t => {
  t.after(() => hl._reset());
  const T0 = 1_800_000_000_000;
  // 2,001 fills: the 2,000th and 2,001st share one millisecond, so a first read of 2,000 ends inside that run.
  const fills = Array.from({ length: 2001 }, (_, i) => ({ coin: 'ETH', tid: i + 1, oid: 9000 + i, time: T0 + Math.min(i, 1999), side: 'A', sz: '0.01' }));
  const reads = [];
  hl._reset();
  hl.setTransport(async (_p, b) => {
    if (b.type !== 'userFillsByTime') return null;
    reads.push(b.startTime);
    return fills.filter(f => f.time >= b.startTime).slice(0, 2000); // inclusive start, oldest first, at most 2,000
  });
  const got = await auto._fillsSince('0x' + '11'.repeat(20), T0);
  assert.equal(got.length, 2001, 'every fill, the one past the first read included');
  assert.equal(new Set(got.map(f => f.tid)).size, 2001, 'none counted twice');
  assert.deepEqual(reads, [T0, T0 + 1999]);
});

test('Hyperliquid: a full read all in one millisecond can\'t be read past, so nothing is sized from part of it', async t => {
  t.after(() => hl._reset());
  const T0 = 1_800_000_000_000;
  hl._reset();
  hl.setTransport(async (_p, b) => (b.type === 'userFillsByTime'
    ? Array.from({ length: 2000 }, (_, i) => ({ coin: 'ETH', tid: i + 1, oid: i + 1, time: T0, side: 'A', sz: '0.01' })) : null));
  await assert.rejects(auto._fillsSince('0x' + '11'.repeat(20), T0), /couldn't be read in full/);
});
