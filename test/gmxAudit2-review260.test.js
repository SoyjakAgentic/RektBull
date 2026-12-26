/**
 * GMX second audit, the #260 review's findings on the fixes:
 *   a) an automatic copy whose stop-loss GMX's liquidation always comes before (at its leverage, in that market) was
 *      opened, and its stop-loss then failed for good: it's now refused before it's signed;
 *   b) a stop-loss that can't come before liquidation once the copy executed (GMX raised the market's minimum
 *      collateral since) waits, holding new opens, rather than being given up;
 *   c) a position read at a block before the copy executed (a node behind the one that gave the receipt) counted no
 *      decrease against it: it now waits for a read that has the copy in it;
 *   d) a claimed row moved to the account's new grant kept the old key's nonce, holding up the new key's orders.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./helpers/gmxAudit2').install();
const DB = process.env.TEST_DATABASE_URL;
const skip = !DB && 'set TEST_DATABASE_URL to run';

test.after(() => DB && T.db.getPool().end());

const MCF = () => T.C.minCollateralFactorKey(T.ETH_MARKET);
/** GMX's minimum collateral factor for ETH, in percent of the size, for the length of `fn`. */
async function withMcf(pct, fn) {
  const was = T.chainState.uints[MCF()];
  T.chainState.uints[MCF()] = BigInt(Math.round(pct * 100)) * 10n ** 26n;
  try { return await fn(); } finally { T.chainState.uints[MCF()] = was; }
}

async function copying(acct, stop = 5) {
  await T.activeGrant(acct);
  await require('../src/gmx/copy').follow(acct, { leader: T.L, collateral_usdc: 100, max_leverage: 5, stop_loss_pct: stop, automatic: true });
  await T.signal('open');
  return (await T.auto.queueRecent([T.L])).filter(r => r.kind === 'open')[0];
}

test('#260 review a: a copy GMX would liquidate before its stop-loss isn\'t opened', { skip }, async () => {
  const acct = await T.freshDb();
  const open = await copying(acct);
  const before = T.signer.signed.length;
  // 19.6%: at 5× GMX liquidates within a 20 - 19.6 - 0.5 (fees) = -0.1% move.
  await withMcf(19.6, () => T.auto.tick());
  assert.equal(T.signer.signed.slice(before).filter(r => r.kind === 'open').length, 0, 'nothing signed');
  const r = await T.intent(open.id);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /liquidate this copy \(5×\)/);
});

test('#260 review b: a stop-loss that can\'t be placed after the copy executed waits, and holds new opens', { skip }, async () => {
  const { auto, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  await auto.tick();
  T.mine({ key: '0x' + 'a7'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await withMcf(19.6, () => auto.tick());
  assert.equal((await T.intent(open.id)).status, 'done');
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.equal(stop.status, 'queued', 'never given up');
  assert.match(stop.error, /liquidate this copy/);
  // Five minutes on, the trader opens again: no new copy while this one has no stop-loss.
  await T.db.query(`UPDATE gmx_auto_intents SET created_at = now() - interval '6 minutes' WHERE id = $1`, [stop.id]);
  await T.signal('open', { collateral: T.C.ADDRESSES.usdc });
  const [open2] = (await auto.queueRecent([T.L])).filter(r => r.kind === 'open');
  await T.ready();
  await withMcf(19.6, () => auto.tick());
  assert.match((await T.intent(open2.id)).error, /earlier copy's stop-loss couldn't be placed yet/);
  assert.equal((await T.intent(stop.id)).status, 'queued');
  // Back to what GMX allowed when it opened: placed.
  await T.ready();
  await auto.tick();
  assert.equal((await T.intent(stop.id)).status, 'sent');
});

test('#260 review c: a position read before the copy executed waits for one that has it', { skip }, async () => {
  const { auto, node, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  await auto.tick();
  T.mine({ key: '0x' + 'a8'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  const head = node.head;
  try {
    // The node read after the receipt is behind the one that gave it.
    node.head = Number((await T.intent(open.id)).exec_block || head - 1) - 1;
    await auto.tick();
    const done = await T.intent(open.id);
    node.head = Number(done.exec_block) - 1;
    await T.ready();
    await auto.tick();
    const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
    assert.equal(stop.status, 'queued');
    assert.match(stop.error, /before the copy executed/);
  } finally { node.head = head; }
  await T.ready();
  await auto.tick();
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  assert.equal(stop.status, 'sent', `placed once the read has the copy (${stop.error})`);
});

test('#260 review d: a claimed row moved to the account\'s new grant holds no nonce of the old key there', { skip }, async () => {
  const { auto, db, node, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  await auto.tick();
  T.mine({ key: '0x' + 'a9'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  const head = node.head;
  try {
    // The stop-loss waits (the position read before the copy), and is claimed at the old key's nonce 7, its answer
    // lost: the old key signed nothing for it.
    const done = await T.intent(open.id);
    node.head = Number(done.exec_block) - 1;
    const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
    await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = 7, tx_hash = NULL, sent_at = NULL WHERE id = $1`, [stop.id]);
    T.signer.intents.delete(`gmx:${stop.id}`);
    // The user stops, and turns automatic trading on again in the same wallet.
    await auto.stop(acct);
    await T.activeGrant(acct);
    const { rows: [now] } = await db.query(`SELECT id FROM gmx_auto_grants WHERE account_id = $1 AND status = 'active'`, [acct.id]);
    await T.ready();
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.equal(r.grant_id, now.id, 'moved to the grant now on');
    assert.equal(r.status, 'queued');
    assert.equal(r.nonce, null, 'the old key\'s nonce isn\'t held on the new key');
  } finally { node.head = head; }
});
