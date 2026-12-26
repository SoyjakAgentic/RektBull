/**
 * GMX second audit, GX2-2: the trade service takes each transaction's nonce from the node's pending count and ignores
 * the signing service's `sent: false` (auto.js execute, gasFor). When the node hasn't taken one of the key's
 * transactions (the signing service couldn't send it just then, or the count came from another endpoint), the next row
 * is signed at the same nonce. Only one of the two can be mined: the other is failed ("another transaction of the key
 * took its place"). Here the lost one is a copy's stop-loss, so a live copy is left without one.
 * docs/GMX.md: "it never signs again at the same nonce (but a sweep replacing one stuck unmined)".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-2: a stop-loss the node didn\'t take is replaced at its nonce by the next order, and failed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, node, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });

  // A copy, sent at nonce 0 and executed: its stop-loss is queued and tried in the same pass.
  await T.signal('open');
  const [openA] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'a1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  signer.notTaken = 1; // the node doesn't take the stop-loss just now: the signing service answers sent: false
  await auto.tick();
  const [stopA] = (await T.intents('stop')).filter(s => s.close_of === openA.id);
  assert.equal(stopA.status, 'sent');
  assert.equal(Number(stopA.nonce), 1);

  // The trader opens again: the next open is signed in the following pass, at the node's pending count.
  await T.signal('open', { collateral: T.C.ADDRESSES.usdc });
  await auto.queueRecent([T.L]);
  await T.ready();
  await auto.tick();
  const atOne = signer.signed.filter(r => r.gas.nonce === 1).map(r => r.kind);

  // That open is mined at nonce 1; the stop-loss can never be.
  T.mine({ key: '0x' + 'b1'.repeat(32), executed: false });
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '2 minutes' WHERE id = $1`, [stopA.id]);
  await auto.tick();
  const after = await T.intent(stopA.id);

  assert.deepEqual(atOne, ['stop'], `one transaction per nonce of the key: asked to sign ${JSON.stringify(atOne)} at nonce 1; the copy's stop-loss is now ${after.status} (${after.error})`);
});
