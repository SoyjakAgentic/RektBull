'use strict';
// The step clock a one-click trade keeps (src/lib/steps.js): the fast-click PR.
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
