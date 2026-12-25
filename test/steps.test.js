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

test('earlyBuy: 1% under the preview\'s amount, only for the same base and within 2% of what is spent', () => {
  const { earlyBuy } = require('../src/trade/rules');
  const seen = { base: 'USDC', sell_amount: '100000000', buy_amount: '1000000' };
  assert.equal(earlyBuy(seen, 'USDC', 100000000n), 990000n, 'the same amount, less 1%');
  assert.equal(earlyBuy(seen, 'USDC', 102000000n), 990000n, '2% more');
  assert.equal(earlyBuy(seen, 'USDC', 98000000n), 990000n, '2% less');
  assert.equal(earlyBuy(seen, 'USDC', 102000001n), null, 'just over 2%');
  assert.equal(earlyBuy(seen, 'USDT', 100000000n), null, 'another base');
  assert.equal(earlyBuy(null, 'USDC', 100000000n), null, 'no preview');
  assert.equal(earlyBuy({ ...seen, buy_amount: '1e6' }, 'USDC', 100000000n), null, 'not a whole number');
  assert.equal(earlyBuy({ ...seen, sell_amount: '0' }, 'USDC', 0n), null, 'nothing spent');
});

test('earlyBack: the early sale back stands, unscaled, only for the same or up to 2% more tokens; otherwise it is priced again (#249 review)', () => {
  const { earlyBack } = require('../src/trade/rules');
  assert.equal(earlyBack(1000n, 1000n, 500n), 500n, 'the same amount');
  assert.equal(earlyBack(1000n, 1020n, 500n), 500n, '2% more: a floor on what selling them returns');
  assert.equal(earlyBack(1000n, 1021n, 500n), undefined, 'just over 2% more: priced again');
  assert.equal(earlyBack(1000n, 999n, 500n), undefined, 'fewer tokens: priced again, never scaled');
  assert.equal(earlyBack(1000n, 1000n, null), null, 'no route back for about this amount');
  assert.equal(earlyBack(null, 1000n, undefined), undefined, 'no preview');
});
