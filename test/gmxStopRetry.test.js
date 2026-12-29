/**
 * #260 review (CodeRabbit, a922048): a copy's GMX stop-loss whose transaction could never place it (refused onchain, or
 * another transaction of the key took its nonce) was failed for good, though the copy was still open, and the new-open
 * guard counted only stop-losses still queued, so new copies went on being opened. Fixed: it's built and signed again,
 * as its next attempt's own intent, up to STOP_ATTEMPTS more times; new opens wait while it is, and for a day after it's
 * given up on with the copy still open.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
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
/** A stop-loss GMX holds with the automatic receiver; created by `by` (a stop-loss's row: its own transaction), if given. */
function heldStop(key, by) {
  const o = T.order(key);
  o.order.addresses.uiFeeReceiver = T.AUTO_FEE;
  o.order.numbers.updatedAtTime = BigInt(Math.floor(Date.now() / 1000)); // placed now, as GMX records it
  if (by) createdIn(key, by.tx_hash);
  return o;
}
/** GMX's OrderCreated log for `key`, in transaction `tx`, a block before the node's head. */
function createdIn(key, tx) {
  const { node, C, ethers } = T;
  const { EVENT_LOG2, EV, pad32 } = T.auto._internals;
  node.logs.push({ address: C.ADDRESSES.eventEmitter, blockNumber: ethers.toQuantity(node.head - 1), transactionHash: tx, topics: [EVENT_LOG2, EV.created, key, pad32(T.U)], data: '0x' });
}

test('#265 review: a stop-loss whose receipt a node behind never shows, but GMX holds, is recorded as placed, never signed again', { skip }, async () => {
  const { auto, db, signer, node, chainState } = T;
  const { stop } = await copyWithStop();
  const KEY = '0x' + 'c4'.repeat(32);
  // Mined long after it was sent (it waited in the pool), its nonce used; the receipt endpoint never shows it.
  node.nonce = Math.max(node.nonce, Number(stop.nonce) + 1);
  node.lagging = new Set([stop.tx_hash]);
  chainState.orders = [heldStop(KEY, stop)];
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
  chainState.orders = [...Array.from({ length: 100 }, (_, i) => T.order(ethersKey(i))), heldStop(KEY, stop)];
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

/* CodeRabbit's review 6526418914 on #265. */

const reset4 = () => { reset(); T.node.receiptFails = null; T.node.minedNonce = undefined; T.chainState.ordersFailFrom = null; T.chainState.orderReads = []; };

test('#265 review 4: a stop-loss whose own order key was recorded before an interrupted write is placed with it, never signed again', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'e1'.repeat(32);
  // Its receipt was read and its key written; the service stopped before the write that marks it done. Since then, the
  // receipt endpoint doesn't show it, and GMX holds its order.
  await db.query(`UPDATE gmx_auto_intents SET order_key = $2, mined_block = 1001, sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id, KEY]);
  chainState.orders = [heldStop(KEY)];
  try {
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['done', 0, KEY], r.error);
    assert.equal(signedAgain(stop), 0, 'no second stop-loss beside its own');
  } finally { reset4(); }
});

test('#265 review 4: a receipt read that fails restarts the wait: never signed again on the next read', { skip }, async () => {
  const { auto, db, node } = T;
  const stop = await takenStop();
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    node.receiptFails = 'the endpoint timed out';
    await auto.tick();
    assert.equal((await T.intent(stop.id)).nonce_gone_at, null, 'started over');
    node.receiptFails = null;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt], ['sent', 0], r.error);
    assert.equal(signedAgain(stop), 0);
  } finally { reset4(); }
});

test('#265 review 4: a nonce read that shows it free again (an endpoint behind) restarts the wait', { skip }, async () => {
  const { auto, db, node } = T;
  const stop = await takenStop();
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    node.minedNonce = Number(stop.nonce); // this endpoint's count doesn't show the nonce used yet
    await auto.tick();
    assert.equal((await T.intent(stop.id)).nonce_gone_at, null, 'started over');
    node.minedNonce = undefined;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt], ['sent', 0], r.error);
    assert.equal(signedAgain(stop), 0);
  } finally { reset4(); }
});

test('#265 review 4: one given up on unresolved still counts as a possible owner after its day\'s hold: never adopted for a later one', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, status, tx_hash, nonce, error, finished_at, stop_gave_up_at, stop_unresolved)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, stop_loss_pct, source, follow_id, 'failed', '0x' || repeat('d4', 32), 995,
       'Not known: …', now() - interval '25 hours', now() - interval '25 hours', true FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
  chainState.orders = [heldStop('0x' + 'e2'.repeat(32))]; // that one's, perhaps
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.attempt, r.order_key], ['sent', 0, null], r.error);
    assert.equal(signedAgain(stop), 0);
  } finally { reset4(); }
});

test('#265 review 4: a retry sent but never mined tells the user after an hour, is still read back, and holds new copies for a day after that', { skip }, async () => {
  const { auto, db } = T;
  const { stop } = await copyWithStop();
  refuse();
  await auto.tick();
  if ((await T.intent(stop.id)).status === 'queued') { await T.ready(); await auto.tick(); }
  let r = await T.intent(stop.id);
  assert.deepEqual([r.status, r.attempt], ['sent', 1], r.error);
  // Its nonce stays free: it can still be mined. An hour on, the user is told.
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '61 minutes' WHERE id = $1`, [stop.id]);
  await auto.tick();
  r = await T.intent(stop.id);
  assert.equal(r.status, 'sent', 'never forgotten while it can land');
  assert.match(r.error, /Not known yet: whether its stop-loss is placed hasn't been told from GMX within 60 minutes.*set one/);
  // It lands later: placed, the note cleared.
  T.mine({ key: '0x' + 'e3'.repeat(32), executed: false });
  await auto.tick();
  r = await T.intent(stop.id);
  assert.equal(r.status, 'done');
  assert.doesNotMatch(r.error || '', /Not known yet/);
});

test('#265 review 4: a retry still unmined holds new copies for a day after the user is told, then no longer', { skip }, async () => {
  const { auto, db } = T;
  const { stop } = await copyWithStop();
  refuse();
  await auto.tick();
  if ((await T.intent(stop.id)).status === 'queued') { await T.ready(); await auto.tick(); }
  assert.equal((await T.intent(stop.id)).status, 'sent');
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '24 hours' WHERE id = $1`, [stop.id]);
  assert.equal((await openAgain()).sent, false, 'still within the day after the hour');
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '25 hours 1 minute' WHERE id = $1`, [stop.id]);
  assert.equal((await openAgain()).sent, true);
});

test('#265 review 4: exactly a thousand orders are all of them: a stop-loss held as the thousandth is found', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'e4'.repeat(32);
  chainState.orders = [...Array.from({ length: 999 }, (_, i) => T.order(ethersKey(i))), heldStop(KEY, stop)];
  try {
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '30 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key], ['done', KEY], r.error);
  } finally { reset4(); }
});

test('#265 review 4: orders read without a block are read at one block once there is more than a page; one key found needs no later page', { skip }, async () => {
  const { chainState, U } = T;
  const chain = require('../src/gmx/chain');
  const KEY = '0x' + 'e5'.repeat(32);
  chainState.orders = [heldStop(KEY), ...Array.from({ length: 149 }, (_, i) => T.order(ethersKey(i)))];
  try {
    chainState.orderReads = [];
    const all = await chain.orders(U);
    assert.equal(all.length, 150);
    assert.equal(all.complete, true);
    assert.ok(chainState.orderReads.slice(1).every(tag => /^0x[0-9a-f]+$/.test(tag)) && chainState.orderReads.length === 3, `every page at one block: ${chainState.orderReads}`);
    // A later page that can't be read: the key on the first is still found (a cancel isn't held up), and a list to show
    // is said to be short; without either, it's never taken as all of them.
    chainState.ordersFail = 'the node refused the call';
    chainState.ordersFailFrom = 100;
    assert.equal((await chain.orders(U, { key: KEY })).some(o => o.key === KEY), true);
    const prepared = await require('../src/gmx/orders').cancel(U, { key: KEY });
    assert.equal(prepared.summary.key, KEY);
    const shown = await chain.orders(U, { partial: true });
    assert.deepEqual([shown.length, shown.complete], [100, false]);
    await assert.rejects(chain.orders(U), /refused/);
    await assert.rejects(chain.orders(U, { key: '0x' + 'e6'.repeat(32) }), /refused/, 'not found on the pages read is never gone');
  } finally { reset4(); }
});

const reset5 = () => { reset4(); T.node.txs = {}; T.node.logs = []; T.chainState.positions = []; };

test('#265 review 5: given up, then closed by hand: the trader\'s close finds nothing and the copy counts as closed, so new copies open again', { skip }, async () => {
  const { auto, db, chainState } = T;
  const { stop } = await copyWithStop();
  try {
    await db.query(`UPDATE gmx_auto_intents SET status = 'failed', attempt = 3, stop_gave_up_at = now() WHERE id = $1`, [stop.id]);
    chainState.positions = []; // the user closed the position themselves
    const s = (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id DESC LIMIT 1')).rows[0];
    await T.signal('close', { openedAt: Number(s.opened_at) });
    await auto.queueRecent([T.L]);
    await auto.tick();
    const [close] = (await T.intents('close')).filter(c => c.close_of === stop.close_of);
    assert.equal(close.status, 'failed'); assert.match(close.error, /the position is already closed/);
    assert.deepEqual(close.charged, [], 'final, counting nothing as the copy\'s');
    assert.equal((await openAgain()).sent, true, 'the day\'s hold ended with the copy');
  } finally { reset5(); }
});

test('#265 review 5: a taken nonce never adopts a stop-loss GMX holds that the user\'s own wallet created, or the key at another nonce', { skip }, async () => {
  const { auto, db, chainState, node, U } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'f1'.repeat(32);
  try {
    // The user's own stop-loss, placed on another site naming the automatic receiver.
    chainState.orders = [heldStop(KEY)];
    createdIn(KEY, '0x' + '71'.repeat(32));
    node.txs['0x' + '71'.repeat(32)] = { hash: '0x' + '71'.repeat(32), from: U, nonce: '0x0' };
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    let r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key], ['sent', null], 'not taken as the copy\'s');
    assert.ok(r.nonce_gone_at, 'its wait to be signed again started');
    // Created by the key, but by its transaction at another nonce: another intent's, not this one's.
    node.txs['0x' + '71'.repeat(32)] = { hash: '0x' + '71'.repeat(32), from: T.SUB, nonce: T.ethers.toQuantity(Number(stop.nonce) + 1) };
    await auto.tick();
    r = await T.intent(stop.id);
    assert.equal(r.order_key, null);
    // A created log that can't be read: unresolved this pass, its wait started over.
    node.logs = [];
    const reads = T.rpc.evmRpc;
    T.rpc.evmRpc = async (c, m, p) => { if (m === 'eth_getLogs' && p[0].topics[1] === T.EV.created) throw new Error('the node refused the call'); return reads(c, m, p); };
    try { await auto.tick(); } finally { T.rpc.evmRpc = reads; }
    r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.nonce_gone_at], ['sent', null, null]);
  } finally { reset5(); }
});

test('#265 review 5: a stop-loss adopted by its nonce is cancelled naming the key\'s transaction that created it', { skip }, async () => {
  const { auto, db, chainState, signer } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'f2'.repeat(32);
  try {
    chainState.orders = [heldStop(KEY, stop)];
    // The copy was closed meanwhile: once its stop-loss is known placed, it's cancelled, naming that transaction.
    await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, signal_id)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'close', size_usd, source, follow_id, id, 'done', 997 FROM gmx_auto_intents WHERE id = $1`, [stop.close_of]);
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.order_tx], ['done', KEY, stop.tx_hash]);
    const [c] = await T.intents('cancel');
    assert.ok(c, 'a cancel was queued');
    assert.equal(c.order_tx, stop.tx_hash);
    await T.ready();
    await auto.tick();
    const req = signer.signed.find(x => x.kind === 'cancel');
    assert.deepEqual(req?.cancel, { order_key: KEY, order_tx: stop.tx_hash });
  } finally { reset5(); }
});

test('#265 review 5: an order list to show keeps its first page when the block to pin the rest to, or the pinned first page, can\'t be read', { skip }, async () => {
  const { chainState, U } = T;
  const chain = require('../src/gmx/chain');
  const reads = T.rpc.evmRpc;
  chainState.orders = Array.from({ length: 150 }, (_, i) => T.order(ethersKey(i)));
  try {
    T.rpc.evmRpc = async (c, m, p) => { if (m === 'eth_blockNumber') throw new Error('the node refused the call'); return reads(c, m, p); };
    let shown = await chain.orders(U, { partial: true });
    assert.deepEqual([shown.length, shown.complete], [100, false]);
    await assert.rejects(chain.orders(U), /refused/, 'never taken as all of them');
    T.rpc.evmRpc = reads;
    chainState.ordersFail = 'the node refused the call';
    chainState.ordersFailFrom = 0;
    let first = true;
    T.rpc.evmRpc = async (c, m, p) => {
      if (m === 'eth_call' && first) { first = false; const was = chainState.ordersFail; chainState.ordersFail = null; try { return await reads(c, m, p); } finally { chainState.ordersFail = was; } }
      return reads(c, m, p);
    };
    shown = await chain.orders(U, { partial: true });
    assert.deepEqual([shown.length, shown.complete], [100, false]);
  } finally { T.rpc.evmRpc = reads; reset5(); }
});

test('#265 review 6: a stop-loss GMX holds with no creation log found leaves a taken nonce unresolved, never signed again', { skip }, async () => {
  const { auto, db, chainState } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'f3'.repeat(32);
  try {
    chainState.orders = [heldStop(KEY)]; // no OrderCreated log for it on the chain read
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes', nonce_gone_at = now() - interval '16 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.nonce_gone_at, r.attempt], ['sent', null, null, 0]);
    assert.equal(signedAgain(stop), 0);
  } finally { reset5(); }
});

test('#265 review 6: its creation log is looked for back to before its first signing, though it was sent again since', { skip }, async () => {
  const { auto, db, chainState, node } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'f4'.repeat(32);
  const head = node.head;
  try {
    node.head = head + 5000;
    chainState.orders = [heldStop(KEY)];
    // Created 4,000 blocks back (about 17 minutes); sent again a minute ago, made two hours ago.
    T.node.logs.push({ address: T.C.ADDRESSES.eventEmitter, blockNumber: T.ethers.toQuantity(node.head - 4000), transactionHash: stop.tx_hash, topics: [T.EVENT_LOG2, T.EV.created, KEY, T.pad32(T.U)], data: '0x' });
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '1 minute', created_at = now() - interval '2 hours' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.order_tx], ['done', KEY, stop.tx_hash]);
  } finally { node.head = Math.max(node.head, head); reset5(); }
});

/* CodeRabbit's seventh review of #265 (6532262992). */

test('#265 review 7: a last refused attempt for a position already closed by hand fails without holding new copies', { skip }, async () => {
  const { auto, db, chainState } = T;
  const { stop } = await copyWithStop();
  await db.query(`UPDATE gmx_auto_intents SET attempt = 3 WHERE id = $1`, [stop.id]);
  chainState.positions = []; // closed on the GMX page: copying has no close record of it
  refuse();
  await auto.tick();
  const r = await T.intent(stop.id);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /4 times, and nothing of the copy is left to protect \(the position is already closed\)/);
  assert.equal(r.stop_gave_up_at, null, 'no hold on new copies');
  assert.equal((await openAgain()).sent, true);
});

test('#265 review 7: a taken nonce adopts the key\'s stop-loss naming an automatic receiver set before, and picks it out from the user\'s own', { skip }, async () => {
  const { auto, db, chainState, node, U } = T;
  const stop = await takenStop();
  const OURS = '0x' + 'f5'.repeat(32); const THEIRS = '0x' + 'f6'.repeat(32);
  try {
    const old = heldStop(OURS, stop);
    old.order.addresses.uiFeeReceiver = '0x' + '5e'.repeat(20); // the automatic receiver before a change
    // The user's own stop-loss placed on another site since, naming the automatic receiver.
    chainState.orders = [heldStop(THEIRS), old];
    createdIn(THEIRS, '0x' + '72'.repeat(32));
    node.txs['0x' + '72'.repeat(32)] = { hash: '0x' + '72'.repeat(32), from: U, nonce: '0x0' };
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.order_tx], ['done', OURS, stop.tx_hash]);
    assert.equal(signedAgain(stop), 0);
  } finally { reset5(); }
});

test('#265 review 7: a stop-loss left sending when the trade service stopped, with nothing signed, is placed again, not dropped', { skip }, async () => {
  const { auto, db, signer } = T;
  const { stop } = await copyWithStop();
  refuse();
  await auto.tick();
  assert.equal((await T.intent(stop.id)).status, 'queued');
  // Claimed for its next attempt, then the service stopped before the signing service kept anything for it.
  await db.query(`UPDATE gmx_auto_intents SET status = 'sending', nonce = 7, tried_at = now() - interval '10 minutes' WHERE id = $1`, [stop.id]);
  await auto.tick();
  let r = await T.intent(stop.id);
  assert.equal(r.status, 'queued', r.error);
  assert.match(r.error, /placed again/);
  await T.ready();
  await auto.tick();
  r = await T.intent(stop.id);
  assert.equal(r.status, 'sent', r.error);
  assert.ok(signer.signed.some(x => x.intent === `gmx:${stop.id}:1`), 'signed under its attempt\'s intent');
});

test('#265 review 7: a decrease another copy\'s unresolved stop-loss made (created by the account\'s key) isn\'t counted against this copy', { skip }, async () => {
  const { db, chainState, node, squid, position, e30, ethers } = T;
  const { acct, open: queued } = await copyWithStop();
  const open = await T.intent(queued.id); // as executed: its fill
  // A second copy of the same position, its stop-loss given up on unresolved; GMX held it after all, and it executed.
  const { rows: [b] } = await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, status, exec_block, filled_usd, finished_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'open', size_usd, source, follow_id, 'done', exec_block, filled_usd, now() FROM gmx_auto_intents WHERE id = $1 RETURNING *`, [open.id]);
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, close_of, status, tx_hash, nonce, error, finished_at, stop_gave_up_at, stop_unresolved)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, 5, source, follow_id, $2, 'failed', '0x' || repeat('d6', 32), 996, 'Not known: …', now(), now(), true
       FROM gmx_auto_intents WHERE id = $1`, [open.id, b.id]);
  const K = '0x' + 'e7'.repeat(32); const TX = '0x' + '73'.repeat(32);
  node.head += 4; squid.height = node.head;
  squid.changes.push({ id: 'b-stop', orderKey: K, sizeDeltaUsd: String(BigInt(Math.round(Number(b.filled_usd))) * e30), block: node.head - 1 });
  createdIn(K, TX);
  node.txs[TX] = { hash: TX, from: T.SUB, nonce: '0x3e4' };
  chainState.positions = [position({ sizeUsd: BigInt(Math.round(Number(open.filled_usd))) * e30 })];
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE account_id = $1', [acct.id]);
  try {
    const left = await T.auto._internals.leftOfCopy({ id: crypto.randomUUID(), kind: 'close', close_of: open.id, account_id: acct.id, market: open.market, is_long: open.is_long }, g);
    assert.equal(left.none, undefined, JSON.stringify(left));
    assert.deepEqual(left.charged, [], 'that decrease is the other copy\'s');
    assert.equal(left.size, Math.floor(Number(open.filled_usd) * 1e6) / 1e6);
  } finally { squid.changes = squid.changes.filter(c => c.id !== 'b-stop'); }
});

/* CodeRabbit's eighth review of #265 (6535963300). */

/** A copy (A) with its stop-loss sent, and a second copy (B) of the same position whose stop-loss was given up on
 *  unresolved (at nonce 996); then a decrease of half of A's size by an order no row knows, created by the key at `nonce`. */
async function unkeyedDecrease(nonce, { head = null, refuseOver = null, ownLost = false, other = 'unresolved', age = null, logBack = null } = {}) {
  const { db, chainState, node, squid, position, e30, ethers } = T;
  const { acct, open: queued, stop } = await copyWithStop();
  // This copy's own stop-loss given up on unresolved too (#265 review 9).
  if (ownLost) await db.query(`UPDATE gmx_auto_intents SET status = 'failed', order_key = NULL, stop_unresolved = true, stop_gave_up_at = now(), finished_at = now() WHERE id = $1`, [stop.id]);
  const open = await T.intent(queued.id);
  const { rows: [b] } = await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, status, exec_block, filled_usd, finished_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'open', size_usd, source, follow_id, 'done', exec_block, filled_usd, now() FROM gmx_auto_intents WHERE id = $1 RETURNING *`, [open.id]);
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, close_of, status, tx_hash, nonce, error, finished_at, stop_gave_up_at, stop_unresolved, mined_block, created_at)
     SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, 5, source, follow_id, $2, 'failed', '0x' || repeat('d6', 32), 996, 'Not known: …', now(),
       CASE WHEN $4 THEN now() END, $4, CASE WHEN $4 THEN NULL ELSE 900 END, now() - $3::interval
       FROM gmx_auto_intents WHERE id = $1`, [open.id, b.id, age || (head ? '20 hours' : '0 seconds'), other === 'unresolved']);
  const K = '0x' + 'e8'.repeat(32); const TX = '0x' + '74'.repeat(32);
  node.head = head || node.head + 4; squid.height = node.head;
  const half = BigInt(Math.round(Number(open.filled_usd) / 2));
  squid.changes.push({ id: 'x-stop', orderKey: K, sizeDeltaUsd: String(half * e30), block: node.head - 1 });
  createdIn(K, TX);
  if (logBack) node.logs[node.logs.length - 1].blockNumber = ethers.toQuantity(node.head - logBack);
  node.txs[TX] = { hash: TX, from: T.SUB, nonce: ethers.toQuantity(nonce === 'own' ? Number(stop.nonce) : nonce) };
  chainState.positions = [position({ sizeUsd: BigInt(Math.round(Number(open.filled_usd))) * e30 - half * e30 })];
  const reads = T.rpc.evmRpc;
  if (refuseOver) {
    T.rpc.evmRpc = async (c, m, p) => {
      if (m === 'eth_getLogs' && p[0].topics?.[1] === T.EV.created && Number(BigInt(p[0].toBlock)) - Number(BigInt(p[0].fromBlock)) >= refuseOver) throw Object.assign(new Error('block range too large'), { fromNode: true });
      return reads(c, m, p);
    };
  }
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE account_id = $1', [acct.id]);
  try {
    return { open, half: Number(half), left: await T.auto._internals.leftOfCopy({ id: crypto.randomUUID(), kind: 'close', close_of: open.id, account_id: acct.id, market: open.market, is_long: open.is_long }, g) };
  } finally {
    T.rpc.evmRpc = reads;
    squid.changes = squid.changes.filter(c => c.id !== 'x-stop');
  }
}

test('#265 review 8: a decrease made by this copy\'s own stop-loss (at its nonce) is counted as this copy\'s, though another copy\'s is unresolved', { skip }, async () => {
  const { open, half, left } = await unkeyedDecrease('own');
  assert.equal(left.wait, undefined, JSON.stringify(left));
  assert.deepEqual(left.charged, [{ key: '0x' + 'e8'.repeat(32), usd: half }], 'this copy\'s own stop-loss reduced it');
  assert.ok(left.size < Number(open.filled_usd), 'only what\'s left of the copy is closed');
});

test('#265 review 8: a decrease made by the account\'s key at a nonce no copy\'s stop-loss has waits: whose it is can\'t be told', { skip }, async () => {
  const { left } = await unkeyedDecrease(1234);
  assert.match(left.wait || '', /can't be matched to a copy yet/);
});

test('#265 review 8: its creation log is read back a day in spans an endpoint answers, never refused whole', { skip }, async () => {
  const { left } = await unkeyedDecrease(996, { head: 400000, refuseOver: 20000 });
  assert.equal(left.wait, undefined, JSON.stringify(left));
  assert.deepEqual(left.charged, [], 'the other copy\'s');
});

/* CodeRabbit's ninth review of #265 (6537319897). */

test('#265 review 9: with this copy\'s own stop-loss unresolved too, another copy\'s stop-loss that executed isn\'t counted as this copy\'s', { skip }, async () => {
  const { open, half, left } = await unkeyedDecrease(996, { ownLost: true });
  assert.equal(left.wait, undefined, JSON.stringify(left));
  assert.deepEqual(left.charged, [], 'the other copy\'s');
  assert.equal(left.size, Number(open.filled_usd) - half, 'all of what\'s left is closed: none of it counted as closed already');
});

test('#265 review 9: with the fee receivers made the same, a closed copy\'s stop-loss is still cancelled, and no new order is sent', { skip }, async () => {
  const { auto, db, chainState, signer } = T;
  const env = require('../src/config/env');
  const stop = await takenStop();
  const KEY = '0x' + 'f3'.repeat(32);
  const was = env.gmxUiFeeReceiver;
  try {
    chainState.orders = [heldStop(KEY, stop)];
    await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, signal_id)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'close', size_usd, source, follow_id, id, 'done', 996 FROM gmx_auto_intents WHERE id = $1`, [stop.close_of]);
    // The stop-loss known placed, and its cancel queued as the copy's close executed (as cancelStopOf queues it).
    await db.query(`UPDATE gmx_auto_intents SET status = 'done', order_key = $2, order_tx = tx_hash, finished_at = now() WHERE id = $1`, [stop.id, KEY]);
    await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, order_key, order_tx)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'cancel', size_usd, source, follow_id, id, order_key, order_tx FROM gmx_auto_intents WHERE id = $1`, [stop.id]);
    // A queued open beside it, and then the receivers made the same.
    const { rows: [o] } = await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, status)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'open', size_usd, source, follow_id, 'queued' FROM gmx_auto_intents WHERE id = $1 RETURNING id`, [stop.close_of]);
    env.gmxUiFeeReceiver = env.gmxAutoUiFeeReceiver;
    signer.signed.length = 0;
    await auto.tick();
    assert.deepEqual(signer.signed.find(x => x.kind === 'cancel')?.cancel, { order_key: KEY, order_tx: stop.tx_hash }, 'the cancel is signed');
    assert.equal(signer.signed.filter(x => x.kind !== 'cancel').length, 0, 'nothing else');
    assert.equal((await T.intent(o.id)).status, 'queued', 'the open waits');
  } finally { env.gmxUiFeeReceiver = was; reset5(); }
});

/* CodeRabbit's tenth review of #265 (6538341642). */

test('#265 review 10: with the fee receivers made the same, a stop-loss GMX holds is still adopted by its nonce, never signed again', { skip }, async () => {
  const { auto, db, chainState, signer } = T;
  const env = require('../src/config/env');
  const stop = await takenStop();
  const KEY = '0x' + 'f4'.repeat(32);
  const was = env.gmxUiFeeReceiver;
  try {
    chainState.orders = [heldStop(KEY, stop)];
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    env.gmxUiFeeReceiver = env.gmxAutoUiFeeReceiver;
    signer.signed.length = 0;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key, r.order_tx], ['done', KEY, stop.tx_hash], 'adopted, as with the receivers apart');
    assert.equal(signer.signed.filter(x => x.kind === 'stop').length, 0, 'no second stop-loss');
  } finally { env.gmxUiFeeReceiver = was; reset5(); }
});

/* CodeRabbit's eleventh review of #265 (6539310314). */

test('#265 review 11: a decrease made by another copy\'s stop-loss mined with no order logged isn\'t counted as this copy\'s', { skip }, async () => {
  const { open, half, left } = await unkeyedDecrease(996, { other: 'mined' });
  assert.equal(left.wait, undefined, JSON.stringify(left));
  assert.deepEqual(left.charged, [], 'the other copy\'s');
  assert.equal(left.size, Number(open.filled_usd) - half);
});

test('#265 review 11: another copy\'s decrease created long before this copy\'s unresolved stop-loss is still looked up, and not counted', { skip }, async () => {
  // This copy's stop-loss unresolved now; the other's mined with no order logged 20 hours ago, its order created then.
  const { left } = await unkeyedDecrease(996, { ownLost: true, other: 'mined', age: '20 hours', head: T.node.head + 400000, logBack: 280000 });
  assert.equal(left.wait, undefined, JSON.stringify(left));
  assert.deepEqual(left.charged, [], 'the other copy\'s');
});

test('#265 review 11: a stop-loss mined after the user closed and reopened the position by hand is cancelled on the next read', { skip }, async () => {
  const { auto, db, chainState, node, squid, signer, position, e30 } = T;
  const { open: queued, stop } = await copyWithStop();
  const open = await T.intent(queued.id);
  const SK = '0x' + 'f5'.repeat(32);
  try {
    // Closed by hand (an order no row knows), then opened again; the stop-loss signed before it lands after.
    squid.changes.push({ id: 'by-hand', orderKey: '0x' + 'a9'.repeat(32), sizeDeltaUsd: String(BigInt(Math.round(Number(open.filled_usd))) * e30), block: node.head });
    chainState.positions = [position({ sizeUsd: 300n * e30 })];
    T.mine({ key: SK, executed: false });
    chainState.orders = [heldStop(SK)];
    signer.signed.length = 0;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key], ['done', SK], r.error);
    assert.deepEqual(signer.signed.find(x => x.kind === 'cancel')?.cancel?.order_key, SK, 'its cancel is signed');
    assert.ok(r.position_checked_at, 'read back against its copy');
  } finally { squid.changes = squid.changes.filter(c => c.id !== 'by-hand'); reset5(); }
});

test('#265 review 11: a stop-loss placed with its copy still open is read back once and left in place', { skip }, async () => {
  const { auto, chainState, signer } = T;
  const { stop } = await copyWithStop();
  const SK = '0x' + 'f6'.repeat(32);
  try {
    T.mine({ key: SK, executed: false });
    chainState.orders = [heldStop(SK)];
    signer.signed.length = 0;
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key], ['done', SK], r.error);
    assert.ok(r.position_checked_at);
    assert.equal(signer.signed.filter(x => x.kind === 'cancel').length, 0, 'not cancelled');
    await auto.tick();
    assert.equal(signer.signed.filter(x => x.kind === 'cancel').length, 0);
  } finally { reset5(); }
});

/* CodeRabbit's twelfth review of #265 (6540173245). */

test('#265 review 12: two copies cut by hand once: only one placed stop-loss is cancelled, the other copy keeps its own', { skip }, async () => {
  const { auto, db, chainState, node, squid, position, e30 } = T;
  const { open: queued, stop } = await copyWithStop();
  const open = await T.intent(queued.id);
  const usd = BigInt(Math.round(Number(open.filled_usd)));
  const KA = '0x' + 'f7'.repeat(32); const KB = '0x' + 'f8'.repeat(32);
  try {
    // A second copy (B) of the same size on the same position, its stop-loss placed.
    const { rows: [b] } = await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, status, exec_block, filled_usd, finished_at)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'open', size_usd, source, follow_id, 'done', exec_block, filled_usd, now() FROM gmx_auto_intents WHERE id = $1 RETURNING *`, [open.id]);
    await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, stop_loss_pct, source, follow_id, close_of, status, tx_hash, nonce, order_key, order_tx, exec_block, finished_at)
       SELECT gen_random_uuid(), account_id, grant_id, market, is_long, 'stop', size_usd, 5, source, follow_id, $2, 'done', '0x' || repeat('d7', 32), 995, $3, '0x' || repeat('d7', 32), $4, now()
         FROM gmx_auto_intents WHERE id = $1`, [open.id, b.id, KB, node.head]);
    // Both copies' size held; then one copy's worth cut by hand (an order no row knows).
    squid.changes.push({ id: 'by-hand-2', orderKey: '0x' + 'aa'.repeat(32), sizeDeltaUsd: String(usd * e30), block: node.head });
    chainState.positions = [position({ sizeUsd: usd * e30 })];
    T.mine({ key: KA, executed: false });
    chainState.orders = [heldStop(KA), heldStop(KB)];
    await auto.tick();
    const cancels = await T.intents('cancel');
    assert.equal(cancels.length, 1, 'the cut is one copy\'s: one stop-loss cancelled');
    const stops = (await T.intents('stop')).filter(s => s.status === 'done');
    assert.equal(stops.length, 2);
    assert.ok(stops.every(s => s.position_checked_at), 'both read back');
    // Whichever copy is read back first takes the cut (the order isn't fixed); the other keeps its stop-loss.
    const cancelled = stops.find(s => s.id === cancels[0].close_of);
    const kept = stops.find(s => s.id !== cancels[0].close_of);
    assert.ok(cancelled && kept, 'one of the two copies\' stop-losses is cancelled, the other kept');
    assert.ok(stops.some(s => s.id === stop.id), 'copy A\'s stop-loss is one of them');
    assert.deepEqual(cancelled.charged, [{ key: '0x' + 'aa'.repeat(32), usd: Number(usd) }], 'the cut kept with that cancel');
    assert.equal(kept.charged, null, 'the other copy counted none of that cut');
  } finally { squid.changes = squid.changes.filter(c => c.id !== 'by-hand-2'); reset5(); }
});

test('#265 review 12: a stop-loss adopted by its creation log, its receipt never served, is read back from that log\'s block', { skip }, async () => {
  const { auto, db, chainState, node } = T;
  const stop = await takenStop();
  const KEY = '0x' + 'f9'.repeat(32);
  try {
    chainState.orders = [heldStop(KEY, stop)];
    const at = node.head - 1; // the block createdIn put its log in
    await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.deepEqual([r.status, r.order_key], ['done', KEY], r.error);
    assert.equal(Number(r.exec_block), at, 'its creation log\'s block');
    assert.ok(r.position_checked_at, 'read back against its copy without a receipt');
  } finally { reset5(); }
});
