'use strict';
// The step clock a one-click trade keeps (src/lib/steps.js), and when a trade's sale back starts on the preview's amount
// (rules.earlyBuy): the fast-click PR.
const test = require('node:test');
const assert = require('node:assert/strict');
const { steps, untimed } = require('../src/lib/steps');

test('steps: each step its own time, the total, and failures timed too', async () => {
  let t = 1000;
  const clock = steps(() => t);
  assert.equal(await clock.time('a', async () => { t += 40; return 'A'; }), 'A');
  await assert.rejects(clock.time('b', () => { t += 5; throw new Error('b broke'); }), /b broke/, 'a step that throws at once');
  t += 3;
  assert.equal(await clock.time('c', Promise.resolve('C')), 'C', 'a promise already running');
  assert.deepEqual(clock.view(), { total_ms: 48, steps: { a: 40, b: 5, c: 0 } });
});

test('untimed: runs the work, keeps nothing', async () => {
  assert.equal(await untimed.time('x', () => 7), 7);
  assert.equal(await untimed.time('x', Promise.resolve(8)), 8);
  await assert.rejects(untimed.time('x', () => { throw new Error('no'); }), /no/);
  assert.equal(untimed.view(), null);
});

test('earlyBuy: 2% over the preview\'s amount, only for the same base and within 2% of what is spent', () => {
  const { earlyBuy } = require('../src/trade/rules');
  const seen = { base: 'USDC', sell_amount: '100000000', buy_amount: '1000000' };
  assert.equal(earlyBuy(seen, 'USDC', 100000000n), 1020000n, 'the same amount, plus 2%');
  assert.equal(earlyBuy(seen, 'USDC', 102000000n), 1020000n, '2% more spent');
  assert.equal(earlyBuy(seen, 'USDC', 98000000n), 1020000n, '2% less spent');
  assert.equal(earlyBuy(seen, 'USDC', 102000001n), null, 'just over 2%');
  assert.equal(earlyBuy(seen, 'USDT', 100000000n), null, 'another base');
  assert.equal(earlyBuy(null, 'USDC', 100000000n), null, 'no preview');
  assert.equal(earlyBuy({ ...seen, buy_amount: '1e6' }, 'USDC', 100000000n), null, 'not a whole number');
  assert.equal(earlyBuy({ ...seen, sell_amount: '0' }, 'USDC', 0n), null, 'nothing spent');
});

test('earlyBack: the early sale back, priced on more tokens, is scaled down to the click\'s own, within 4% under it; otherwise priced again (#249 review)', () => {
  const { earlyBack } = require('../src/trade/rules');
  assert.equal(earlyBack(1000n, 1000n, 500n), 500n, 'the same amount');
  assert.equal(earlyBack(1000n, 980n, 500n), 490n, 'fewer tokens: the larger sale\'s price per token, a floor');
  assert.equal(earlyBack(1000n, 960n, 500n), 480n, '4% fewer');
  assert.equal(earlyBack(1000n, 959n, 500n), undefined, 'over 4% fewer: priced again');
  assert.equal(earlyBack(1000n, 1001n, 500n), undefined, 'more tokens than were priced: priced again, never assumed to have a route');
  assert.equal(earlyBack(1000n, 1000n, null), undefined, 'no route for the larger amount: priced again on the click\'s own');
  assert.equal(earlyBack(1000n, 1000n, undefined), undefined, 'the early ask failed: priced again');
  assert.equal(earlyBack(null, 1000n, undefined), undefined, 'no preview');
});
