/**
 * GMX second audit, the #260 review's findings on the fixes:
 *   a) an automatic copy whose stop-loss GMX's liquidation always comes before (at its leverage, in that market) was
 *      opened, and its stop-loss then failed for good: it's now refused before it's signed;
 *   b) a stop-loss that can't come before liquidation once the copy executed (GMX raised the market's minimum
 *      collateral since) waits, holding new opens, rather than being given up;
 *   c) a position read at a block before the copy executed (a node behind the one that gave the receipt) counted no
 *      decrease against it: it now waits for a read that has the copy in it;
 *   d) a claimed row moved to the account's new grant: its old key's request may still be signing (the trade service
 *      stops waiting first), and under another key it could be signed twice; now it stays with the key it was claimed
 *      on (second review);
 *   e) an empty position read at a block before the copy executed failed the copy's stop-loss as not needed (second
 *      review);
 *   f) a Hyperliquid copy's earlier copy, open in a market other than the one chosen now (the terms' markets changed),
 *      was marked closed without a close (second review);
 *   g) a close sized for the copy (what it closes counted against it) but waiting for its key's nonce, failed as unsent
 *      when the user stopped, still counted as closing the copy: the copy's stop-loss was then dropped as "already
 *      closed" (third review);
 *   h) the same for a close left mid-signing that the signing service never signed (third review);
 *   i) the cancel of a closed copy's stop-loss, on the key of a grant that ended, that the signing service refuses
 *      (GMX's permission for the key expired) kept trying for good, so the key's ETH was never sent back (fourth
 *      review): it now gives up after 30 minutes, as a stop-loss there does, and the user is told to cancel it on GMX;
 *   j) a copy's stop-loss or close, sized on one read of the position, could land on a position the user closed and
 *      opened again before it was signed: each now names the position's last increase it was sized on, and the signing
 *      service signs it only on that same position (sixth review; its own test in gmxSignerPolicy.test.js);
 *   k) a stop-loss the signing service kept refusing kept the nonce it had claimed, so the key's other orders waited
 *      behind it, with no end on an active grant: a refusal now gives the claim back, unless an earlier request for
 *      the row went unanswered and may still be signing (seventh review);
 *   l) that claim was kept for good: a stop-loss refused on an active grant after one unanswered request held the key's
 *      other orders with no end. Once the unanswered request can't be signing any more (5 minutes, as for a row left
 *      'sending') and nothing was signed for it, the claim is given back (ninth review);
 *   m) after Stop, a close whose unanswered request might still be signing was built and signed afresh with the old key:
 *      stopping promises no new close. It now waits while that request might still be signing, and is then failed as
 *      unsent (ninth review);
 *   n) those minutes assumed a request couldn't still be signing after them, which nothing enforced: one held up in the
 *      signing service could sign after its claim was given back and the close moved to another key. Each request now
 *      names its claim time on the database's clock, and the signing service keeps nothing signed later than a minute
 *      after it (its own test in gmxSignerPolicy; tenth review);
 *   o) a claimed row could still be failed as unsent (Stop, a stale signal, a closed copy) in the moments its unanswered
 *      request could still be signed and sent, and would then never be read back: its position left with no stop-loss
 *      or close. Such a row now waits until that request can't be signing any more (eleventh review).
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

test('#260 review d: a row claimed under a key stays with it when the account turns automatic trading on again', { skip }, async () => {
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
    // lost: the signing service hasn't recorded a signature for it (its request may still be signing).
    const done = await T.intent(open.id);
    node.head = Number(done.exec_block) - 1;
    const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
    await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = 7, unanswered_at = now(), tx_hash = NULL, sent_at = NULL WHERE id = $1`, [stop.id]);
    T.signer.intents.delete(`gmx:${stop.id}`);
    // The user stops, and turns automatic trading on again in the same wallet.
    await auto.stop(acct);
    await T.activeGrant(acct);
    const { rows: [now] } = await db.query(`SELECT id FROM gmx_auto_grants WHERE account_id = $1 AND status = 'active'`, [acct.id]);
    await T.ready();
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.notEqual(r.grant_id, now.id, 'never moved to the new grant\'s key, where it could be signed a second time');
    assert.equal(r.grant_id, stop.grant_id, 'kept with the key it was claimed on');
    assert.equal(r.status, 'queued');
  } finally { node.head = head; }
});

test('#260 review e: an empty position read at a block before the copy executed doesn\'t fail its stop-loss', { skip }, async () => {
  const { auto, node, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  await auto.tick();
  T.mine({ key: '0x' + 'aa'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  const head = node.head;
  const [stop] = (await T.intents('stop')).filter(s => s.close_of === open.id);
  try {
    await T.db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = NULL, tx_hash = NULL, sent_at = NULL WHERE id = $1`, [stop.id]);
    T.signer.intents.delete(`gmx:${stop.id}`);
    // A node behind the one that gave the receipt: no position there yet.
    node.head = Number((await T.intent(open.id)).exec_block) - 1;
    chainState.positions = [];
    await T.ready();
    await auto.tick();
    const r = await T.intent(stop.id);
    assert.equal(r.status, 'queued', `not failed as not needed (${r.error})`);
    assert.match(r.error, /before the copy executed/);
  } finally { node.head = head; chainState.positions = [position({ sizeUsd: 500n * e30 })]; }
});

test('#260 review f: a Hyperliquid copy still open in another market isn\'t forgotten when the terms\' markets change', { skip }, async () => {
  const { db, held, hlPos, chainState, position, e30, ETH_MARKET } = T;
  const acct = await T.freshDb();
  const OTHER = '0x' + '77'.repeat(20);
  const markets = require('../src/gmx/markets');
  const read = markets.read;
  markets.read = async (...a) => {
    const list = await read.apply(markets, a);
    const eth = list.find(m => m.market === ETH_MARKET);
    return [...list, { ...eth, market: OTHER, name: 'ETH/USD [WSTETH-USDC]', liquidity_long_usd: eth.liquidity_long_usd * 10 }];
  };
  try {
    await T.activeGrant(acct, { max_trade_usd: 400, markets: [ETH_MARKET, OTHER] });
    const copy = require('../src/hyperliquid/copy');
    const hlCopy = require('../src/gmx/hlCopy');
    const { follow: f } = await copy.follow(acct, { leader: T.L, venue: 'gmx', trade_usd: 400, max_leverage: 5, stop_loss_pct: 5 });
    held[T.L] = [hlPos('ETH', 2, 2000, 3)];
    await copy.watch(T.L);
    const { rows: [t] } = await db.query('SELECT * FROM hl_copy_trades WHERE follow_id = $1', [f.id]);
    assert.equal((await T.intent(t.gmx_open_intent)).market, OTHER, 'copied into the deeper market');
    // It executed there (as readBack records it): $400 in that market.
    await db.query(`UPDATE gmx_auto_intents SET status = 'done', exec_block = 1, filled_usd = size_usd, finished_at = now() WHERE id = $1`, [t.gmx_open_intent]);
    chainState.positions = [position({ market: OTHER, sizeUsd: 400n * e30 })];

    // The terms now allow only the other ETH market, and the trader's ETH long is read as a new open.
    await db.query(`UPDATE gmx_auto_grants SET markets = $2 WHERE account_id = $1 AND status = 'active'`, [acct.id, [ETH_MARKET]]);
    const { rows: [watched] } = await db.query('SELECT f.*, a.wallet FROM hl_copy_follows f JOIN accounts a ON a.id = f.account_id WHERE f.id = $1', [f.id]);
    await hlCopy.copyOpen(watched, { coin: 'ETH', side: 'long', entry_px: 2000, leverage: 3 });
    const { rows: [after] } = await db.query('SELECT * FROM hl_copy_trades WHERE id = $1', [t.id]);
    assert.equal(after.status, 'open', `the copy still open in ${OTHER} is kept (${after.reason})`);
  } finally { markets.read = read; chainState.positions = []; }
});

/** An executed copy with its stop-loss to place again, and the trader's close of it queued (not yet claimed). */
async function closing(acct, tag) {
  const { auto, db, chainState, position, e30 } = T;
  const open = await copying(acct);
  await auto.tick();
  T.mine({ key: '0x' + tag.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  const s = (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id DESC LIMIT 1')).rows[0];
  await T.signal('close', { openedAt: Number(s.opened_at) });
  await auto.queueRecent([T.L]);
  const [close] = (await T.intents('close')).filter(c => c.close_of === open.id);
  const [stop] = (await T.intents('stop')).filter(x => x.close_of === open.id);
  await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = NULL, tx_hash = NULL, sent_at = NULL, error = NULL WHERE id = $1`, [stop.id]);
  T.signer.intents.delete(`gmx:${stop.id}`);
  // Sized against the copy (as execute() records it before the nonce gate): $500 of what the copy opened.
  await db.query(`UPDATE gmx_auto_intents SET size_usd = 500, charged = $2 WHERE id = $1`, [close.id, JSON.stringify([{ key: open.id, usd: 500 }])]);
  return { open, close, stop };
}

test('#260 review g: a sized close failed as unsent when the user stops doesn\'t drop the copy\'s stop-loss', { skip }, async () => {
  const acct = await T.freshDb();
  const { close, stop } = await closing(acct, 'ab');
  await T.auto.stop(acct);
  const c = await T.intent(close.id);
  assert.equal(c.status, 'failed');
  assert.equal(c.charged, null, 'an unsent close closes nothing of the copy');
  await T.ready();
  await T.auto.tick();
  const r = await T.intent(stop.id);
  assert.doesNotMatch(String(r.error), /already closed/, `the stop-loss isn't dropped (${r.status}, ${r.error})`);
});

test('#260 review h: a close left mid-signing and never signed doesn\'t drop the copy\'s stop-loss', { skip }, async () => {
  const { auto, db } = T;
  const acct = await T.freshDb();
  const { close, stop } = await closing(acct, 'ac');
  // Claimed, then the trade service stopped before the signing service signed it.
  await db.query(`UPDATE gmx_auto_intents SET status = 'sending', nonce = 7, tried_at = now() - interval '10 minutes' WHERE id = $1`, [close.id]);
  T.signer.intents.delete(`gmx:${close.id}`);
  await auto.tick();
  const c = await T.intent(close.id);
  assert.equal(c.status, 'failed', `failed as not sent (${c.error})`);
  assert.equal(c.charged, null, 'an unsigned close closes nothing of the copy');
  await T.ready();
  await auto.tick();
  const r = await T.intent(stop.id);
  assert.doesNotMatch(String(r.error), /already closed/, `the stop-loss isn't dropped (${r.status}, ${r.error})`);
});

test('#260 review i: an ended grant\'s cancel the signing service refuses gives up after 30 minutes', { skip }, async () => {
  const { auto, db, signer, chainState, position, order, e30 } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  const s = (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id DESC LIMIT 1')).rows[0];
  await auto.tick();
  T.mine({ key: '0x' + 'ad'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  await auto.tick();
  const STOP_KEY = '0x' + 'ae'.repeat(32);
  T.mine({ key: STOP_KEY, executed: false });
  await auto.tick();
  // The trader closes, the copy's close is sent, and the user stops before it executes.
  await T.signal('close', { openedAt: Number(s.opened_at) });
  await auto.queueRecent([T.L]);
  await T.ready();
  await auto.tick();
  await auto.stop(acct);
  T.mine({ key: '0x' + 'af'.repeat(32) });
  chainState.positions = [];
  chainState.orders = [order(STOP_KEY)];
  try {
    // GMX's permission for the key has expired: the signing service refuses whatever the key would sign.
    signer.refuse = 'Not signed: the key\'s permission on GMX has expired.';
    await auto.tick();
    await T.ready();
    await auto.tick();
    const [cancel] = await T.intents('cancel');
    assert.ok(cancel, 'the closed copy\'s stop-loss is to be cancelled');
    assert.equal(cancel.status, 'queued', `waits while it can still be sent (${cancel.error})`);
    await db.query(`UPDATE gmx_auto_intents SET created_at = now() - interval '31 minutes' WHERE id = $1`, [cancel.id]);
    await T.ready();
    await auto.tick();
    const r = await T.intent(cancel.id);
    assert.equal(r.status, 'failed', `given up so the key can be retired (${r.error})`);
    assert.match(r.error, /Cancel the stop-loss on the GMX page/);
  } finally { signer.refuse = null; chainState.orders = []; }
});

test('#260 review j: a stop-loss and a close name the position they were sized on, and are sized again when it changes', { skip }, async () => {
  const { auto, db, signer, chainState, position, e30 } = T;
  const acct = await T.freshDb();
  signer.signed.length = 0;
  const open = await copying(acct);
  const s = (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id DESC LIMIT 1')).rows[0];
  await auto.tick();
  T.mine({ key: '0x' + 'b1'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 500n * e30, at: 1764000100n })];
  // The signing service finds the position opened again since (a later increase) the first time: nothing is signed, and
  // the stop-loss waits to be sized again on a new read.
  signer.refuse = 'The position changed since this stop-loss was sized.';
  await auto.tick();
  const [stop] = (await T.intents('stop')).filter(x => x.close_of === open.id);
  assert.equal(stop.status, 'queued', `waits (${stop.error})`);
  signer.refuse = null;
  chainState.positions = [position({ sizeUsd: 500n * e30, at: 1764000200n })];
  await T.ready();
  await auto.tick();
  const sentStop = signer.signed.filter(r => r.kind === 'stop').at(-1);
  assert.equal(sentStop?.stop?.position_increased_at, 1764000200, 'the stop-loss names the position it was sized on, read again');
  // The trader closes: the copy's close names it too.
  T.mine({ key: '0x' + 'b2'.repeat(32), executed: false });
  await auto.tick();
  await T.signal('close', { openedAt: Number(s.opened_at) });
  await auto.queueRecent([T.L]);
  await T.ready();
  await auto.tick();
  const sentClose = signer.signed.filter(r => r.kind === 'close').at(-1);
  assert.equal(sentClose?.close?.position_increased_at, 1764000200, 'the close names the position it was sized on');
});

test('#260 review k: a stop-loss the signing service keeps refusing doesn\'t hold the key\'s other orders', { skip }, async () => {
  const { auto, db, signer } = T;
  const acct = await T.freshDb();
  const { close, stop } = await closing(acct, 'af');
  await T.ready();
  let refusedStops = 0;
  signer.refuse = req => (req.kind === 'stop' ? (refusedStops++, 'A stop-loss refused for this test.') : null);
  try {
    await auto.tick();
    await auto.tick();
    const s = await T.intent(stop.id);
    assert.equal(s.status, 'queued', `the stop-loss waits (${s.error})`);
    assert.equal(s.nonce, null, 'a refusal gives its claim back');
    const c = await T.intent(close.id);
    assert.ok(['sent', 'done'].includes(c.status), `the close isn't held behind the refused stop-loss (${c.status}, ${c.error})`);
    // A stop-loss whose earlier request went unanswered keeps its claim when it's refused next: that request may still
    // be signing. (The close above is set aside as never sent, so the stop-loss isn't waiting on it but reaches the
    // signing service and is refused there.)
    await db.query(`UPDATE gmx_auto_intents SET status = 'failed', charged = NULL, finished_at = now() WHERE id = $1`, [close.id]);
    await db.query(`UPDATE gmx_auto_intents SET nonce = 3, unanswered_at = now(), tried_at = now() - interval '10 minutes' WHERE id = $1`, [stop.id]);
    await T.ready();
    const before = refusedStops;
    await auto.tick();
    assert.ok(refusedStops > before, 'the stop-loss reached the signing service and was refused');
    const s2 = await T.intent(stop.id);
    assert.equal(s2.status, 'queued', `waits (${s2.error})`);
    assert.notEqual(s2.nonce, null, 'claimed before with no answer: the claim is kept');
  } finally { signer.refuse = null; }
});

test('#260 review l: an unanswered request\'s claim is given back once it can\'t be signing any more', { skip }, async () => {
  const { auto, db, signer } = T;
  const acct = await T.freshDb();
  const { close, stop } = await closing(acct, 'b4');
  await T.ready();
  let refusedStops = 0;
  signer.refuse = req => (req.kind === 'stop' ? (refusedStops++, 'A stop-loss refused for this test.') : null);
  try {
    // Its request went unanswered six minutes ago, and the signing service signed nothing for it.
    await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = 3, unanswered_at = now() - interval '6 minutes' WHERE id = $1`, [stop.id]);
    await auto.tick();
    await auto.tick();
    assert.ok(refusedStops > 0, 'the stop-loss reached the signing service');
    const s = await T.intent(stop.id);
    assert.equal(s.status, 'queued', `the stop-loss waits (${s.error})`);
    assert.equal(s.nonce, null, 'the claim is given back');
    const c = await T.intent(close.id);
    assert.ok(['sent', 'done'].includes(c.status), `the close isn't held behind it (${c.status}, ${c.error})`);
  } finally { signer.refuse = null; }
});

test('#260 review m: after Stop, a close whose request went unanswered isn\'t signed afresh, and is then failed as unsent', { skip }, async () => {
  const { auto, db, signer } = T;
  const acct = await T.freshDb();
  const { close } = await closing(acct, 'b5');
  // Claimed, and its request to the signing service went unanswered: nothing signed for it (yet).
  await db.query(`UPDATE gmx_auto_intents SET status = 'queued', nonce = 7, unanswered_at = now(), tried_at = now() WHERE id = $1`, [close.id]);
  signer.intents.delete(`gmx:${close.id}`);
  await auto.stop(acct);
  const before = signer.signed.filter(r => r.kind === 'close').length;
  await T.ready();
  await auto.tick();
  assert.equal(signer.signed.filter(r => r.kind === 'close').length, before, 'no close signed afresh after Stop');
  const c = await T.intent(close.id);
  assert.equal(c.status, 'queued', `it waits while its request might still be signing (${c.error})`);
  // Six minutes on, that request can't be signing any more: it's failed as unsent, closing nothing of the copy.
  await db.query(`UPDATE gmx_auto_intents SET unanswered_at = now() - interval '6 minutes' WHERE id = $1`, [close.id]);
  await T.ready();
  await auto.tick();
  const c2 = await T.intent(close.id);
  assert.equal(c2.status, 'failed', `failed as unsent (${c2.error})`);
  assert.equal(c2.charged, null, 'an unsent close closes nothing of the copy');
  assert.equal(signer.signed.filter(r => r.kind === 'close').length, before, 'never signed');
});

test('#260 review n: each request to the signing service names its claim time, on the database\'s clock', { skip }, async () => {
  const { auto, signer } = T;
  const acct = await T.freshDb();
  const { close } = await closing(acct, 'b6');
  await T.ready();
  await auto.tick();
  const req = signer.signed.find(r => r.kind === 'close' && r.intent === `gmx:${close.id}`);
  assert.ok(req, 'the close was asked for');
  const c = await T.intent(close.id);
  assert.ok(req.requested_at, 'it names when it was claimed');
  assert.equal(Date.parse(req.requested_at), new Date(c.tried_at).getTime(), 'the claim\'s own time, as the database recorded it');
});

test('#260 review o: a claimed open isn\'t failed as unsent while its unanswered request may still be signed', { skip }, async () => {
  const { auto, db } = T;
  const acct = await T.freshDb();
  const open = await copying(acct);
  // Claimed at nonce 0, its request unanswered 20 seconds ago, nothing signed for it yet; and its signal now stale.
  await db.query(`UPDATE gmx_auto_intents SET nonce = 0, unanswered_at = now() - interval '20 seconds', created_at = now() - interval '3 minutes' WHERE id = $1`, [open.id]);
  await T.ready();
  await auto.tick();
  const r = await T.intent(open.id);
  assert.equal(r.status, 'queued', `it waits (${r.error})`);
  assert.match(String(r.error), /may still be signed/);
  // Once that request can't be signing any more, it's decided: failed as unsent (its signal is stale).
  await db.query(`UPDATE gmx_auto_intents SET unanswered_at = now() - interval '6 minutes' WHERE id = $1`, [open.id]);
  await T.ready();
  await auto.tick();
  const r2 = await T.intent(open.id);
  assert.equal(r2.status, 'failed', `then failed (${r2.error})`);
  assert.match(String(r2.error), /waited too long/);
});
