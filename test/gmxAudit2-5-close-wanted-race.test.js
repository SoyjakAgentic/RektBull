/**
 * GMX second audit, GX2-5: a Hyperliquid trader's close seen while their GMX copy is being read back is lost. copyClose
 * (gmx/hlCopy.js) reads the copy's open as not yet done and calls closeWhenDone, which (without the account's lock or
 * a lock on the open) only marks the copy close_wanted_at; if the trade pass reads the open back as executed in
 * between (auto.js readBack, afterDone), afterDone looked for close_wanted_at before it was set. Nothing reads
 * close_wanted_at again, and the watcher sees the trader's close once only: the copy stays open on GMX for good,
 * though the trader closed. The trade pass and the Hyperliquid stream's watcher run at the same time (server.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-5: the trader\'s close, seen while the copy\'s open is read back as executed, is never copied', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, held, hlPos, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct, { max_trade_usd: 400 });
  const copy = require('../src/hyperliquid/copy');
  const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
  held[T.L] = [hlPos('ETH', 2, 2000, 3)];
  await copy.watch(T.L);
  const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
  assert.equal(t.status, 'open', t.reason);
  await auto.tick();
  assert.equal((await T.intent(t.gmx_open_intent)).status, 'sent');
  T.mine({ key: '0x' + '51'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 400n * e30 })];

  // The trader closes; the watcher reads the copy's open as sent, and the trade pass reads it back as executed just
  // before closeWhenDone's transaction (the two run side by side; here, the pass is run at that moment).
  held[T.L] = [];
  const tx = db.tx;
  let armed = true;
  db.tx = async (...a) => {
    if (armed && new Error().stack.includes('closeWhenDone')) { armed = false; await auto.tick(); }
    return tx.apply(db, a);
  };
  try { await copy.watch(T.L); } finally { db.tx = tx; }
  assert.equal(armed, false, 'the trade pass ran between the watcher\'s read and closeWhenDone');
  assert.equal((await T.intent(t.gmx_open_intent)).status, 'done', 'the copy executed: $400 open on GMX');

  // Later passes and reads.
  for (let i = 0; i < 3; i++) { await T.ready(); await auto.tick(); await copy.watch(T.L); }
  const { rows: [t2] } = await db.query('SELECT * FROM hl_copy_trades WHERE id = $1', [t.id]);
  const closes = (await T.intents('close')).filter(c => c.close_of === t.gmx_open_intent);
  assert.equal(closes.length, 1, `the trader's close is copied (the copy: ${t2.status}, close wanted ${!!t2.close_wanted_at}, "${t2.reason}"; closes queued: ${closes.length})`);
});
