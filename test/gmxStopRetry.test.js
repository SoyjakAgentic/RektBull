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
  // Not signed again at once: a node behind could still show its own receipt (#265 review).
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '2 minutes' WHERE id = $1`, [stop.id]);
  await auto.tick();
  assert.deepEqual([(await T.intent(stop.id)).status, (await T.intent(stop.id)).attempt], ['sent', 0]);
  // Still no receipt, and no stop-loss of its own on GMX, 15 minutes after that was first seen: it never was mined.
  assert.ok((await T.intent(stop.id)).nonce_gone_at, 'first seen gone');
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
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

/* CodeRabbit's review of #265 (6524828925). */

test('#265 review: a stop-loss mined between its receipt read and its nonce read is never signed again', { skip }, async () => {
  const { auto, db, signer, node } = T;
  const { stop } = await copyWithStop();
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
  // Its receipt is read (none yet); it's mined; then the nonce is read (used).
  T.mine({ key: '0x' + 'c3'.repeat(32), tx: stop.tx_hash, executed: false });
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1); // its nonce used (by it)
  node.notYet = stop.tx_hash;
  await auto.tick();
  let r = await T.intent(stop.id);
  assert.deepEqual([r.status, r.attempt], ['sent', 0], r.error);
  assert.equal(signer.signed.filter(x => x.intent === `gmx:${stop.id}:1`).length, 0, 'no second stop-loss signed');
  await auto.tick();
  r = await T.intent(stop.id);
  assert.equal(r.status, 'done');
  assert.equal(r.order_key, '0x' + 'c3'.repeat(32), 'the one placed, tracked');
});

test('#265 review: a retry queued within the first minutes of its stop-loss holds new opens all the same', { skip }, async () => {
  const { auto, db } = T;
  const { stop } = await copyWithStop();
  refuse();
  T.signer.refuse = req => (req.kind === 'stop' ? 'the signing service is down' : null); // the retry stays queued
  try {
    await auto.tick();
    const r = await T.intent(stop.id);
    if (r.status !== 'queued') return assert.fail(`${r.status}: ${r.error}`);
    assert.equal(r.attempt, 1);
    await db.query(`UPDATE gmx_auto_intents SET created_at = now() WHERE id = $1`, [stop.id]); // within its first minutes
    var o = await openAgain();
  } finally { T.signer.refuse = null; }
  assert.equal(o.sent, false);
  assert.match(o.row.error, /earlier copy's stop-loss couldn't be placed yet/);
});

test('#265 review: given up, the failure and its hold are one write', { skip }, async () => {
  const { auto, db } = T;
  const { stop } = await copyWithStop();
  await db.query(`UPDATE gmx_auto_intents SET attempt = 3 WHERE id = $1`, [stop.id]);
  // The write that fails it also holds opens: a second write failing can't leave it failed without its hold.
  const real = db.query;
  db.query = (sql, ...a) => (/SET stop_gave_up_at = now\(\) WHERE/.test(String(sql)) ? Promise.reject(new Error('lost')) : real.call(db, sql, ...a));
  try {
    refuse();
    await auto.tick();
  } finally { db.query = real; }
  const r = await T.intent(stop.id);
  assert.equal(r.status, 'failed', r.error);
  assert.ok(r.stop_gave_up_at, 'held');
  assert.match(r.error, /unless copying closes this one first/);
});

test('#265 review: a retry still in flight no longer holds opens once copying closed its copy', { skip }, async () => {
  const { auto, db } = T;
  const { open, stop } = await copyWithStop();
  await db.query(`UPDATE gmx_auto_intents SET attempt = 1 WHERE id = $1`, [stop.id]); // a retry, sent, unmined
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, charged, finished_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'close', size_usd, source, follow_id, id, 'done', '{}'::jsonb, now() FROM gmx_auto_intents WHERE id = $1`, [open.id]);
  const o = await openAgain();
  assert.doesNotMatch(o.row.error || '', /earlier copy's stop-loss/);
});

/* CodeRabbit's reply on #265 (5069479808): a receipt endpoint that's behind. */

/** GMX holding a stop-loss of the key's own (the automatic fee receiver) for the account, ETH long. */
function heldStop(key) {
  const o = T.order(key);
  o.order.addresses.uiFeeReceiver = T.AUTO_FEE;
  return o;
}

test('#265 review: a stop-loss whose receipt a node behind never shows, but GMX holds, is recorded as placed, never signed again', { skip }, async () => {
  const { auto, db, signer, node, chainState } = T;
  const { stop } = await copyWithStop();
  const KEY = '0x' + 'c4'.repeat(32);
  // Mined long after it was sent (it waited in the pool), its nonce used; the receipt endpoint never shows it.
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1);
  node.lagging = new Set([stop.tx_hash]);
  chainState.orders = [heldStop(KEY)];
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '2 hours' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['done', 0, KEY], r.error);
    assert.equal(signer.signed.filter(x => x.intent === `gmx:${stop.id}:1`).length, 0, 'no second stop-loss');
  } finally { node.lagging = null; chainState.orders = []; }
});

test('#265 review: with another stop-loss of the account still being read back, a taken nonce waits (which is whose can\'t be told)', { skip }, async () => {
  const { auto, db, signer, node, chainState } = T;
  const { stop } = await copyWithStop();
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1);
  node.lagging = new Set([stop.tx_hash]);
  // Another stop-loss of the account in the same market and side, sent, its order key not read yet: which is whose
  // can't be told.
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, close_of, status, tx_hash, nonce, sent_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, stop_loss_pct, source, follow_id, NULL, 'sent', '0x' || repeat('d1', 32), 999, now() FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
  chainState.orders = [heldStop('0x' + 'c5'.repeat(32))];
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['sent', 0, null], r.error);
    assert.equal(r.nonce_gone_at, null, 'the wait before signing it again starts over');
    assert.equal(signer.signed.filter(x => x.intent === `gmx:${stop.id}:1`).length, 0);
  } finally { node.lagging = null; chainState.orders = []; }
});

test('#265 review: with an earlier stop-loss mined but logged no order (GMX may hold it), a taken nonce waits, never adopting it', { skip }, async () => {
  const { auto, db, signer, node, chainState } = T;
  const { stop } = await copyWithStop();
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1);
  node.lagging = new Set([stop.tx_hash]);
  // An earlier copy's stop-loss in the same market and side: mined, GMX logged no order for it, so failed with no key.
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, status, tx_hash, nonce, mined_block, error, finished_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, stop_loss_pct, source, follow_id, 'failed', '0x' || repeat('d2', 32), 998, 900,
       'Not placed: GMX logged no order for it.', now() FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
  chainState.orders = [heldStop('0x' + 'c6'.repeat(32))]; // that one's, perhaps
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['sent', 0, null], r.error);
    assert.equal(r.nonce_gone_at, null, 'the wait before signing it again starts over');
    assert.equal(signer.signed.filter(x => x.intent === `gmx:${stop.id}:1`).length, 0);
  } finally { node.lagging = null; chainState.orders = []; }
});

/* CodeRabbit's review 6525561193 on #265. */

/** The stop-loss sent, its nonce since used by another transaction, the receipt endpoint never showing it. */
async function takenStop() {
  const { node } = T;
  const { stop } = await copyWithStop();
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1);
  node.lagging = new Set([stop.tx_hash]);
  return stop;
}
const reset = () => { T.node.lagging = null; T.node.blockBehind = false; T.chainState.orders = []; T.chainState.ordersFail = null; };
const signedAgain = stop => T.signer.signed.filter(x => x.intent === `gmx:${stop.id}:1`).length;

test('#265 review 3: GMX\'s orders are read past the first hundred: a stop-loss held there is found, never signed again', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'c7'.repeat(32);
  // A hundred orders of the user's own come first; the key's stop-loss is the hundred and first.
  chainState.orders = [...Array.from({ length: 100 }, (_, i) => T.order(ethersKey(i))), heldStop(KEY)];
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['done', 0, KEY], r.error);
    assert.equal(signedAgain(stop), 0);
  } finally { reset(); }
});
function ethersKey(i) { return T.ethers.zeroPadValue(T.ethers.toBeHex(i + 1), 32); }

test('#265 review 3: GMX\'s orders are read at a block whose count shows the nonce used; one that doesn\'t yet leaves it waiting', { skip }, async () => {
  const { auto, db, chainState, node } = T;
  const stop = await takenStop();
  chainState.orderReads = [];
  node.blockBehind = true; // the endpoint answering for that block doesn't show the nonce used there yet
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    let r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.nonce_gone_at], ['sent', 0, null], r.error);
    assert.equal(signedAgain(stop), 0, 'not signed again on a read that doesn\'t show the nonce used');
    node.blockBehind = false;
    await auto.tick();
    r = await T.intent(stop.id);
    assert.ok(chainState.orderReads.length && chainState.orderReads.every(tag => /^0x[0-9a-f]+$/.test(tag)), `read at a block: ${chainState.orderReads}`);
    assert.deepEqual([r.status, r.attempt], ['sent', 0]);
    assert.ok(r.nonce_gone_at, 'the wait starts again from this read');
  } finally { reset(); }
});

test('#265 review 3: a read that fails restarts the wait: it\'s signed again only after 15 minutes of reads that all agree', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    chainState.ordersFail = 'the node refused the call';
    await auto.tick();
    chainState.ordersFail = null;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt], ['sent', 0], r.error);
    assert.ok(Date.now() - new Date(r.nonce_gone_at).getTime() < 60000, 'started over');
    assert.equal(signedAgain(stop), 0);
  } finally { reset(); }
});

test('#265 review 3: another stop-loss of the account still being signed or sent counts as a possible owner: never adopted for this one', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  // Another copy's stop-loss, claimed and being sent (the signing service sends before its hash is recorded).
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, status, nonce, unanswered_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, stop_loss_pct, source, follow_id, 'sending', 997, now() FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
  chainState.orders = [heldStop('0x' + 'c8'.repeat(32))]; // that one's, perhaps
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['sent', 0, null], r.error);
    assert.equal(signedAgain(stop), 0);
  } finally { reset(); }
});

test('#265 review 3: a taken nonce that stays unresolved is given up on after an hour, the user told, so copies aren\'t held for good', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  // An earlier stop-loss mined with no order logged: whose the order GMX holds is can't be told.
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, status, tx_hash, nonce, mined_block, error, finished_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, stop_loss_pct, source, follow_id, 'failed', '0x' || repeat('d3', 32), 996, 900,
       'Not placed: GMX logged no order for it.', now() FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
  chainState.orders = [heldStop('0x' + 'c9'.repeat(32))];
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '61 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.equal(r.status, 'failed', r.error);
    assert.ok(r.stop_gave_up_at, 'the 24-hour hold starts, and ends');
    assert.match(r.error, /Not known: whether its stop-loss was placed couldn't be told from GMX within 60 minutes.*Check the GMX page/);
    assert.equal(signedAgain(stop), 0, 'never signed again');
  } finally { reset(); }
});
