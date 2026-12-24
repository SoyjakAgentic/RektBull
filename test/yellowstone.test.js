/**
 * The Yellowstone provider's lifecycle (src/providers/yellowstone.js): a subscription that fails to open is tried again
 * each minute with the filters given meanwhile; one stopped while it opens is closed, never left running. The client is
 * a stand-in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// No database: these tests need none, and one hung the whole run (CI, 24 December 2026). The first mocks setTimeout, and
// a usage write (usage.track) that finished while it was mocked left the pool's idle timer for that connection a mocked
// one, discarded when the test ended: the connection was never closed and the process never exited.
Object.assign(process.env, { DATABASE_URL: '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const yellowstone = require('../src/providers/yellowstone');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

test('a stream that fails to open is tried again with the filters given meanwhile, and not once stopped', async t => {
  t.after(() => { yellowstone._reset(); Object.assign(env, { yellowstoneGrpcUrl: '', yellowstoneGrpcToken: '' }); });
  Object.assign(env, { yellowstoneGrpcUrl: 'https://yellowstone.example:443', yellowstoneGrpcToken: 'test-token' });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let fail = true;
  const requests = [];
  class Client {
    async connect() { if (fail) throw new Error('stream limit reached (token=abc)'); }
    async subscribeWithReconnect(r) { requests.push(JSON.parse(JSON.stringify(r))); return Object.assign(new EventEmitter(), { write() {}, end() {} }); }
  }
  yellowstone._setClient(() => ({ default: Client, CommitmentLevel: { PROCESSED: 0, CONFIRMED: 1 } }));
  const control = { stopped: false };
  const stop = await yellowstone.subscribe('x', { a: { accountInclude: ['A'] } }, () => {}, control);
  assert.equal(requests.length, 0);
  // Waiting to restart: not open, but the restart takes the filters given now.
  assert.equal(yellowstone.updateFilters('x', { a: { accountInclude: ['A'] }, b: { accountInclude: ['B'] } }), false);
  fail = false;
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(requests.length, 1, 'tried again after a minute');
  assert.deepEqual(Object.keys(requests[0].transactions), ['a', 'b'], 'with the filters given while it waited');
  assert.equal(yellowstone.updateFilters('x', { c: { accountInclude: ['C'] } }), true);

  // Stopped while waiting to restart: never reopened.
  fail = true;
  const y = { stopped: false };
  const stopY = await yellowstone.subscribe('y', { a: { accountInclude: ['A'] } }, () => {}, y);
  stopY();
  fail = false;
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(requests.length, 1);
  assert.equal(yellowstone.updateFilters('y', { a: { accountInclude: ['A'] } }), false);
  stop();
});

test('stopped while it opens: the stream is ended as soon as it arrives, and nothing is kept', async t => {
  t.after(() => { yellowstone._reset(); Object.assign(env, { yellowstoneGrpcUrl: '', yellowstoneGrpcToken: '' }); });
  Object.assign(env, { yellowstoneGrpcUrl: 'https://yellowstone.example:443', yellowstoneGrpcToken: 'test-token' });
  let release;
  const gate = new Promise(r => { release = r; });
  const streams = [];
  class Client {
    async connect() {}
    async subscribeWithReconnect() { await gate; const s = Object.assign(new EventEmitter(), { ended: false, write() {}, end() { this.ended = true; } }); streams.push(s); return s; }
  }
  yellowstone._setClient(() => ({ default: Client, CommitmentLevel: { PROCESSED: 0, CONFIRMED: 1 } }));
  const control = { stopped: false };
  const opening = yellowstone.subscribe('z', { a: { accountInclude: ['A'] } }, () => {}, control);
  await flush();
  control.stopped = true; // the worker gave up its lock before it had the stop function
  release();
  await opening;
  assert.equal(streams.length, 1);
  assert.equal(streams[0].ended, true, 'ended, not left running');
  assert.equal(yellowstone.status('z').why, 'not started (it runs in the worker)');
  assert.equal(yellowstone.updateFilters('z', { a: { accountInclude: ['A'] } }), false);
});
