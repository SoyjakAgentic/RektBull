/**
 * How the trade service sends a Solana transaction it signed (src/trade/solanaOrders.js, chain): held after a private
 * route was tried, it's kept to be confirmed but never sent the usual way; held before, nothing went out; and a pass's
 * resends never hold up the pass (#204 review). The whole flow is tested in sniper.test.js and solanaOrders.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const rpc = require('../src/providers/rpc');
const privateSend = require('../src/trade/privateSend');
const { chain } = require('../src/trade/solanaOrders');

test('a Solana send: held after a relay may have had it, held before, and resends that never hold up a pass', async t => {
  const saved = { sendSolana: privateSend.sendSolana, solanaRpc: rpc.solanaRpc };
  t.after(() => Object.assign(privateSend, { sendSolana: saved.sendSolana }) && Object.assign(rpc, { solanaRpc: saved.solanaRpc }));
  const viaRpc = [];
  rpc.solanaRpc = async (method, params) => { viaRpc.push([method, params[0]]); return 'SIG'; };
  // No route answered that it took it (it may have, and timed out): under the stop, kept to be confirmed, forfeited.
  privateSend.sendSolana = async () => ({ accepted: [] });
  const tips = [{ account: 'TIP', lamports: 1000 }];
  let forfeited = 0; let marked = 0;
  const forfeit = async () => { forfeited++; };
  const mark = async () => { marked++; };
  assert.equal(await chain.sendSigned('WIRE', tips, mark, async () => true, forfeit), 'held');
  assert.deepEqual([viaRpc.length, forfeited, marked], [0, 1, 0], 'never the usual way, its bytes dropped');
  // Nothing tipped, so nothing went out: held is a failure to send.
  await assert.rejects(chain.sendSigned('WIRE', [], mark, async () => true, forfeit), /emergency stop/);
  assert.deepEqual([viaRpc.length, forfeited], [0, 1]);
  // Not held: the usual way at once, noted.
  assert.equal(await chain.sendSigned('WIRE', tips, mark, async () => false, forfeit), 'public');
  assert.deepEqual([viaRpc, marked], [[['sendTransaction', 'WIRE']], 1]);
  // A route took it: nothing more.
  privateSend.sendSolana = async () => ({ accepted: ['jito'] });
  assert.equal(await chain.sendSigned('WIRE', tips, mark, async () => true, forfeit), 'private');

  // A pass's resends run together and the pass waits on them only so long: one that hangs doesn't hold it.
  const done = [];
  const started = Date.now();
  await chain.resendAll([async () => done.push('a'), () => new Promise(() => {}), async () => done.push('b')]);
  const waited = Date.now() - started;
  assert.deepEqual(done, ['a', 'b']);
  assert.ok(waited >= 2900 && waited < 4500, `waited ${waited} ms on the one that hangs, not more`);
  const quick = Date.now();
  await chain.resendAll([async () => done.push('c')]);
  assert.ok(Date.now() - quick < 500, 'no waiting once they\'re done');
});
