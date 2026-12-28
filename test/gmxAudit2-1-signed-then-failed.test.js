/**
 * GMX second audit, GX2-1: an automatic GMX order the signing service already signed and sent, whose answer was lost
 * (auto.js execute: later(), the row back to 'queued' with its nonce), is failed or cancelled as "not sent" by whatever
 * ends it before the next pass reads it back: auto.end() (stopping, a wallet change), gmx/hlCopy.js closeWhenDone (the
 * Hyperliquid trader closed) and hyperliquid/copy.js stop() (the follow stopped). The transaction is on its way to
 * GMX all the same: the open executes, and nothing tracks it (no stop-loss, no copied close).
 * docs/GMX.md: "Nothing that can still land is failed".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-1a: stopping automatic trading fails an open the signing service already signed and sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, node } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  assert.ok(open, 'an open queued');

  // Signed and sent by the signing service; its answer lost on the way back: queued again, with its nonce.
  signer.loseAnswer = 1;
  await auto.tick();
  let r = await T.intent(open.id);
  assert.equal(r.status, 'queued');
  assert.notEqual(r.nonce, null);
  assert.ok(signer.intents.has(`gmx:${open.id}`), 'the signing service signed it');
  assert.equal(node.sent.length, 1, 'and sent it');

  // The user stops before the next pass reads it back.
  await auto.stop(acct);
  r = await T.intent(open.id);
  assert.notEqual(r.status, 'failed', `an open already on its way to GMX is not failed as never sent (error: ${r.error})`);
});

test('GX2-1b: the Hyperliquid trader closing cancels a copy\'s open the signing service already signed and sent', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, node, held, hlPos } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct, { max_trade_usd: 400 });
  const copy = require('../src/hyperliquid/copy');
  const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
  held[T.L] = [hlPos('ETH', 2, 2000, 3)];
  await copy.watch(T.L);
  const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
  assert.equal(t.status, 'open', t.reason);

  const sent0 = node.sent.length;
  signer.loseAnswer = 1;
  await auto.tick();
  let r = await T.intent(t.gmx_open_intent);
  assert.equal(r.status, 'queued');
  assert.notEqual(r.nonce, null);
  assert.equal(node.sent.length, sent0 + 1, 'the signing service sent it');

  // The trader closes on Hyperliquid before the next GMX pass.
  held[T.L] = [];
  await copy.watch(T.L);
  r = await T.intent(t.gmx_open_intent);
  const { rows: [t2] } = await db.query('SELECT * FROM hl_copy_trades WHERE id = $1', [t.id]);
  assert.notEqual(r.status, 'cancelled', `the copy's open is on its way to GMX: not "cancelled, it wasn't sent" (copy: ${t2.status}, ${t2.reason})`);
});
