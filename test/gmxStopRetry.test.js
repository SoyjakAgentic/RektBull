/**
 * #260 review (CodeRabbit, a922048): a copy's GMX stop-loss whose transaction could never place it (refused onchain, or
 * another transaction of the key took its nonce) was failed for good, though the copy was still open, and the new-open
 * guard counted only stop-losses still queued, so new copies went on being opened. Fixed: it's built and signed again,
 * as its next attempt's own intent, up to STOP_ATTEMPTS more times; new opens wait while it is, and for a day after it's
 * given up on with the copy still open.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;
const skip = !DB && 'set TEST_DATABASE_URL to run';

test.after(() => DB && T.db.getPool().end());

/** Mines the last sent transaction as refused (reverted): no order. */
function refuse() {
  const { node, squid, ethers } = T;
  node.receipts[T.lastTx()] = { status: '0x0', blockNumber: ethers.toQuantity(node.head + 1), logs: [] };
  node.nonce += 1;
  node.head += 2;
  squid.height = node.head;
}

/** A copy opened and executed, its stop-loss sent: { open, stop }. */
async function copyWithStop() {
  const { auto, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: 5, automatic: true });
  await T.signal('open');
  const [open] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await auto.tick();
  T.mine({ key: '0x' + 'c1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.equal(stop.status, 'sent', stop.error);
  return { acct, open, stop };
}

/** The trader opens again: whether a new copy was signed, and its row. */
async function openAgain() {
  const { auto, signer } = T;
  const before = signer.signed.length;
  await T.signal('open', { collateral: T.C.ADDRESSES.usdc });
  const [open2] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await T.ready();
  await auto.tick();
  return { sent: signer.signed.slice(before).some(r => r.kind === 'open'), row: await T.intent(open2.id) };
}

test('a stop-loss refused onchain is signed again as a new intent and placed; new opens wait meanwhile', { skip }, async () => {
  const { auto, signer } = T;
  const { stop } = await copyWithStop();
  refuse();
  await auto.tick(); // read back: refused, so queued again, and signed again in the same pass
  let r = await T.intent(stop.id);
  assert.equal(r.attempt, 1);
  assert.ok(['queued', 'sent'].includes(r.status), `${r.status}: ${r.error}`);
  if (r.status === 'queued') { assert.match(r.error, /placed again, as its transaction was refused onchain/); await T.ready(); await auto.tick(); r = await T.intent(stop.id); }
  assert.equal(r.status, 'sent');
  const stops = signer.signed.filter(x => x.kind === 'stop');
  assert.deepEqual(stops.map(x => x.intent), [`gmx:${stop.id}`, `gmx:${stop.id}:1`], 'its own intent: never the refused transaction again');
  assert.notEqual(r.tx_hash, stop.tx_hash);
  // While it's being placed again, no new copy is opened.
  const o = await openAgain();
  assert.equal(o.sent, false);
  assert.match(o.row.error, /earlier copy's stop-loss couldn't be placed yet/);
  // Placed: done.
  T.mine({ key: '0x' + 'c2'.repeat(32), executed: false });
  await auto.tick();
  assert.equal((await T.intent(stop.id)).status, 'done');
});

test('a stop-loss whose nonce another transaction took is signed again, not failed (GX2-2\'s case)', { skip }, async () => {
  const { auto, db, signer, node } = T;
  const { stop } = await copyWithStop();
  // Another transaction of the key is mined at its nonce; it never can be.
  node.nonce += 1;
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '2 minutes' WHERE id = $1`, [stop.id]);
  await auto.tick();
  const r = await T.intent(stop.id);
  assert.equal(r.attempt, 1, `${r.status}: ${r.error}`);
  assert.notEqual(r.status, 'failed');
  if (r.status === 'queued') assert.match(r.error, /placed again, as another transaction of the key took its place/);
  else assert.ok(signer.signed.some(x => x.intent === `gmx:${stop.id}:1`), 'signed again as its next attempt');
});

test('after 3 more attempts it is given up, the user told; no new copy for a day unless the copy is closed', { skip }, async () => {
  const { auto, db } = T;
  const { open, stop } = await copyWithStop();
  for (let i = 0; i < 4; i++) {
    refuse();
    await T.ready();
    await auto.tick();
    const r = await T.intent(stop.id);
    if (r.status === 'queued') { await T.ready(); await auto.tick(); }
  }
  const r = await T.intent(stop.id);
  assert.equal(r.status, 'failed');
  assert.equal(r.attempt, 3);
  assert.match(r.error, /refused onchain, 4 times\. Set a stop-loss on the GMX page: no new copy is opened for 24 hours/);
  assert.ok(r.stop_gave_up_at);
  const o = await openAgain();
  assert.equal(o.sent, false, 'no new copy without the last one\'s protection');
  assert.match(o.row.error, /earlier copy's stop-loss couldn't be placed yet/);
  // The copy closed: new copies again.
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, signal_id)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'close', size_usd, source, follow_id, id, 'done', 999 FROM gmx_auto_intents WHERE id = $1`, [open.id]);
  assert.equal((await openAgain()).sent, true);
});

test('a day after it was given up, new copies are opened again', { skip }, async () => {
  const { db } = T;
  const { stop } = await copyWithStop();
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed', attempt = 3, stop_gave_up_at = now() - interval '25 hours' WHERE id = $1`, [stop.id]);
  assert.equal((await openAgain()).sent, true);
});

test('a refused stop-loss of a copy closed meanwhile is failed as not needed, never signed again', { skip }, async () => {
  const { auto, db, signer } = T;
  const { open, stop } = await copyWithStop();
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, signal_id)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'close', size_usd, source, follow_id, id, 'done', 998 FROM gmx_auto_intents WHERE id = $1`, [open.id]);
  refuse();
  await auto.tick();
  const r = await T.intent(stop.id);
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'Not placed: the copy was already closed.');
  assert.equal(r.stop_gave_up_at, null);
  assert.ok(!signer.signed.some(x => x.intent === `gmx:${stop.id}:1`));
});
