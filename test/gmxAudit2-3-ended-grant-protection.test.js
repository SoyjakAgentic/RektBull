/**
 * GMX second audit, GX2-3: what follows from an order still in flight when the grant ends is refused with the grant
 * (auto.js execute: "Not sent: automatic GMX trading isn't on." for every kind), though the signing service needs no
 * terms in force for a stop-loss, a close or a cancel, and GMX still lists the key:
 *   a) an open in flight when the user stops executes after: its stop-loss is never placed, though stop() tells the
 *      user "Copies already open stay open in your wallet, with their stop-losses on GMX";
 *   b) a close in flight when the user stops executes after: the cancel of the copy's stop-loss is never sent, so that
 *      stop-loss stays on GMX over what the user holds of their own in the position (GMX cancels it only once the
 *      position is fully closed);
 *   c) a GMX trader's copy opened under an earlier grant, the trader's close seen under the account's new one: queued
 *      under the old grant and failed, while a Hyperliquid trader's copy is closed with the new grant's key (queueHl).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;

test.after(() => DB && T.db.getPool().end());

test('GX2-3a: an open in flight when the user stops executes without its stop-loss', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, signer, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  signer.signed.length = 0;
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  assert.equal((await T.intent(open.id)).status, 'sent');

  const stopped = await auto.stop(acct);
  assert.match(stopped.note, /Copies already open stay open in your wallet, with their stop-losses on GMX/);
  // GMX's keepers execute the open after the user stopped (the key is still listed on GMX until the wallet removes it).
  T.mine({ key: '0x' + 'c1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  assert.equal((await T.intent(open.id)).status, 'done', 'the copy executed: $500 open in the user\'s account');
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.ok(signer.signed.some(r => r.kind === 'stop'), `the executed copy gets its stop-loss (its stop row: ${stop?.status}, ${stop?.error})`);
});

test('GX2-3b: a close in flight when the user stops leaves the copy\'s stop-loss on the user\'s own position', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, signer, chainState, position, order, e30 } = T;
  const acct = await T.freshDb();
  signer.signed.length = 0;
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  const s = await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'd1'.repeat(32) });
  // The user also holds $500 of their own in that position: $1,000 in all.
  chainState.positions = [position({ sizeUsd: 1000n * e30 })];
  await auto.tick(); // done, its stop-loss queued and sent
  const STOP_KEY = '0x' + 'd2'.repeat(32);
  T.mine({ key: STOP_KEY, executed: false });
  await auto.tick();
  const [stop] = (await T.intents('stop')).filter(x => x.close_of === open.id);
  assert.equal(stop.status, 'done', 'the copy\'s $500 stop-loss rests on GMX');

  // The trader closes; the copy's close is sent; the user stops before GMX's keepers execute it.
  await T.signal('close', { openedAt: Number(s.opened_at) });
  await auto.queueRecent([T.L]);
  await T.ready();
  await auto.tick();
  const [close] = await T.intents('close');
  assert.equal(close.status, 'sent', close.error);
  await auto.stop(acct);
  T.mine({ key: '0x' + 'd3'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })]; // the user's own $500 is left
  chainState.orders = [order(STOP_KEY)]; // and the copy's stop-loss still on GMX over it
  await auto.tick();
  await T.ready();
  await auto.tick();
  const [cancel] = await T.intents('cancel');
  assert.equal((await T.intent(close.id)).status, 'done');
  assert.ok(signer.signed.some(r => r.kind === 'cancel' && r.cancel.order_key === STOP_KEY), `the closed copy's stop-loss is cancelled (its cancel: ${cancel?.status}, ${cancel?.error})`);
});

test('GX2-3c: a copy opened under an earlier grant isn\'t closed under the account\'s grant now on', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const { auto, db, signer, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  signer.signed.length = 0;
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: null, automatic: true });
  const s = await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'e1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  assert.equal((await T.intent(open.id)).status, 'done');

  // The user stops, then turns automatic trading on again (same wallet); the follow still copies automatically.
  await auto.stop(acct);
  await T.activeGrant(acct);
  await T.signal('close', { openedAt: Number(s.opened_at) });
  await auto.queueRecent([T.L]);
  await T.ready();
  await auto.tick();
  const [close] = await T.intents('close');
  const { rows: [now] } = await db.query(`SELECT id FROM gmx_auto_grants WHERE status = 'active'`);
  assert.ok(now, 'a grant is on');
  assert.ok(signer.signed.some(r => r.kind === 'close'), `the trader's close is copied under the grant now on (the close row: grant ${close.grant_id === now.id ? 'now on' : 'the ended one'}, ${close.status}, ${close.error})`);
});
