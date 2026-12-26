/**
 * GMX second audit, GX2-6: stopping a Hyperliquid follow with `close: true` (gmx/hlCopy.js closeAll) while the watcher
 * copies the trader's own close of the same copy (copyClose) queues two closes of one copy. closeAll reads the copy as
 * open, then queues its close with no guard (no inTx, its UPDATE of hl_copy_trades has no `AND status = 'open'`), so a
 * close the watcher committed meanwhile isn't seen. Each close is sized as what's left of the copy (auto.js
 * leftOfCopy), which leaves out the copy's own other close (`close_of <> $4` covers other copies only), so both are
 * sized at the whole copy and sent in one pass: the second closes as much again of what the user holds of their own in
 * that position. Nothing serialises stop() with the watcher (it read the follow as active before stop()).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-6: stopping with close while the trader\'s close is copied closes the copy twice', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, held, hlPos, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct, { max_trade_usd: 400 });
  const copy = require('../src/hyperliquid/copy');
  const hlCopy = require('../src/gmx/hlCopy');
  const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
  held[T.L] = [hlPos('ETH', 2, 2000, 3)];
  await copy.watch(T.L);
  const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
  await auto.tick();
  T.mine({ key: '0x' + '91'.repeat(32) });
  // The copy's $400, and $400 the user added of their own since: $800 in all.
  chainState.positions = [position({ sizeUsd: 800n * e30 })];
  await auto.tick(); // done; its stop-loss sent
  T.mine({ key: '0x' + '92'.repeat(32), executed: false });
  await auto.tick(); // the stop-loss rests on GMX
  assert.equal((await T.intent(t.gmx_open_intent)).status, 'done');

  // The trader closes; the watcher (which read the follow while it was active) copies that close just as the user's
  // stop-with-close reads the copy as open and queues its own.
  held[T.L] = [];
  const { rows: [watched] } = await db.query('SELECT f.*, a.wallet FROM hl_copy_follows f JOIN accounts a ON a.id = f.account_id WHERE f.id = $1', [f.id]);
  const queueHl = auto.queueHl;
  let armed = true;
  auto.queueHl = async (...a) => {
    if (armed && new Error().stack.includes('closeAll')) { armed = false; await hlCopy.copyClose(watched, { coin: 'ETH', side: 'long' }); }
    return queueHl.apply(auto, a);
  };
  try { await copy.stop(acct, f.id, { close: true }); } finally { auto.queueHl = queueHl; }
  assert.equal(armed, false);

  const before = signer.signed.length;
  await T.ready();
  // The node's pending count takes in each transaction the signing service sends (as a real node's does).
  const signerClient = require('../src/signer/client');
  const sign = signerClient.gmxSign;
  signerClient.gmxSign = async req => { const r = await sign(req); T.node.nonce += 1; return r; };
  try { await auto.tick(); } finally { signerClient.gmxSign = sign; }
  const closes = signer.signed.slice(before).filter(r => r.kind === 'close');
  const total = closes.reduce((a, r) => a + Number(r.close.size_usd), 0);
  assert.ok(total <= 400, `at most the copy's $400 is closed: ${closes.length} closes signed (nonces ${closes.map(r => r.gas.nonce).join(', ')}), $${total} in all, of the user's $800 position`);
});
