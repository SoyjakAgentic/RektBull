/**
 * GMX second audit, GX2-9: pausing perps copy trading (admin services, perps_copy: "stops new copies of a trader's
 * opens") doesn't stop a Hyperliquid copy's open already queued for GMX: execute() checks only gmx_auto and gmx before
 * an open, and hlOpenChecks no pause at all, so an open queued before the pause is signed and sent after it (within
 * its 2 minutes). hlCopy.copyOpen checks perps_copy only when it queues.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-9: an open queued before perps copy trading was paused is sent after it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, held, hlPos } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct, { max_trade_usd: 400 });
  const copy = require('../src/hyperliquid/copy');
  const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
  held[T.L] = [hlPos('ETH', 2, 2000, 3)];
  await copy.watch(T.L);
  const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
  assert.equal((await T.intent(t.gmx_open_intent)).status, 'queued');

  await require('../src/admin/services').set('perps_copy', 'paused', { wallet: '0xadmin', reason: 'an incident with copy trading' });
  const before = signer.signed.length;
  await auto.tick();
  const r = await T.intent(t.gmx_open_intent);
  assert.equal(signer.signed.length, before, `nothing is opened by copy trading while it's paused (the copy's open was ${r.status}${r.error ? `: ${r.error}` : ''})`);
});
