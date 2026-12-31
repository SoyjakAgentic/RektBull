/**
 * HL2-3: a trader's close is lost for good when queueing the copy's close hits a passing read error. auto.queue() reads
 * the market list (markets.market, weight 20) even for a close, where nothing uses it; copyClose() rethrows anything but
 * AutoRefused, watch() logs it and still saves the trader's new snapshot, so the next read sees no change and the copy
 * is never closed by copying (nor is the user told). A weight-20 read is the first refused when RektBull's Hyperliquid
 * budget runs low (HL_WEIGHT_PER_MINUTE), after the weight-2 positions read that saw the close. Both fail on c16e8b01.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { DB, setup, pos, row } = require('./helpers/hlAudit2');
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/hyperliquid/auto');
const copy = require('../src/hyperliquid/copy');

test.after(() => DB && require('../src/config/db').getPool().end());

/** A follow of a trader whose BTC long was copied and filled. */
async function copied(t) {
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  s.onOrder = o => (o.t.trigger ? { resting: { oid: 2 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 1 } });
  const { follow } = await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });

  // The trader opens BTC: the copy opens.
  s.held[leader] = [pos('BTC', 1, 65400)];
  await copy.watch(leader); await auto.tick();
  const { rows: [tr] } = await s.db.query(`SELECT * FROM hl_copy_trades WHERE follow_id = $1 AND coin = 'BTC'`, [follow.id]);
  assert.equal(tr.status, 'open');
  const { rows: [o] } = await s.db.query('SELECT * FROM hl_auto_intents WHERE id = $1', [tr.open_intent]);
  assert.equal(o.status, 'done');
  s.held[s.wallet] = [pos('BTC', o.result.find(x => x.filled && !x.exit).size, 65400)];

  return { s, leader, follow, tr };
}
const closesOf = async (s, tr) => (await s.db.query(`SELECT * FROM hl_auto_intents WHERE close_of = $1 AND side = 'close'`, [tr.open_intent])).rows;

test('HL2-3: a trader\'s close is queued though the market list can\'t be read just then (a close needs none of it)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, tr } = await copied(t);
  // The trader closes. The positions read (weight 2) sees it; the market list read (weight 20) is refused, as hl.info
  // refuses it when RektBull's per-minute budget is nearly used.
  s.held[leader] = [];
  hl._reset(); // no market list shared from a read a moment ago
  s.onRead = body => {
    if (body.type === 'metaAndAssetCtxs' && !body.dex) throw new hl.HyperliquidError('RektBull is reading Hyperliquid as fast as Hyperliquid allows just now. Try again in a few seconds.', 503);
  };
  await copy.watch(leader);
  s.onRead = null;
  assert.equal((await closesOf(s, tr)).length, 1, 'the copy\'s close is queued');
});

test('HL2-3: a trader\'s close whose queueing fails (not refused) is copied on the next read', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, tr } = await copied(t);
  s.held[leader] = [];
  // Queueing the close fails once, as a passing database or read error would.
  const real = auto.queue;
  let failedOnce = false;
  auto.queue = async (...a) => { if (a[1]?.side === 'close' && !failedOnce) { failedOnce = true; throw new Error('connection terminated unexpectedly'); } return real(...a); };
  t.after(() => { auto.queue = real; });
  await copy.watch(leader);
  assert.ok(failedOnce);
  assert.equal((await closesOf(s, tr)).length, 0);
  const { rows: [waiting] } = await s.db.query('SELECT status, reason FROM hl_copy_trades WHERE id = $1', [tr.id]);
  assert.equal(waiting.status, 'open');
  assert.match(waiting.reason, /couldn't be queued yet .*tries again on its next read/, 'the user sees why it\'s still open');
  // The error has passed: the next read still sees the trader's close, and copies it once.
  await copy.watch(leader);
  await copy.watch(leader);
  const closes = await closesOf(s, tr);
  const { rows: [after] } = await s.db.query('SELECT status, reason FROM hl_copy_trades WHERE id = $1', [tr.id]);
  assert.equal(closes.length, 1, `the trader's close is still copied once the error has passed (copy ${after.status}, reason: ${after.reason})`);
  assert.equal(after.status, 'closed');
});

test('#271 review: a trader\'s close seen again closes only a copy of that side, on every venue', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  // A flip seen again (HL2-3 kept the old side in the snapshot because some follower's close couldn't be queued): this
  // follower already closed its long and opened the short. The long's close, seen again, must leave that short alone.
  const s = await setup(t);
  const leader = ethers.Wallet.createRandom().address.toLowerCase();
  s.held[leader] = [];
  const { follow } = await copy.follow(s.acct, { leader, trade_usd: 100, max_leverage: 2, stop_loss_pct: 5 });
  const venues = { hyperliquid: copy, aster: require('../src/aster/copy'), gmx: require('../src/gmx/hlCopy') };
  const queued = [];
  for (const [m, fn] of [[auto, 'queue'], [require('../src/aster/auto'), 'queue'], [require('../src/gmx/auto'), 'queueHl']]) {
    const real = m[fn];
    m[fn] = async (...a) => { queued.push(a); return { id: null }; };
    t.after(() => { m[fn] = real; });
  }
  for (const [venue, into] of Object.entries(venues)) {
    await s.db.query(`UPDATE hl_copy_trades SET status = 'closed', closed_at = now() WHERE follow_id = $1 AND status = 'open'`, [follow.id]);
    await s.db.query(`UPDATE hl_copy_follows SET venue = $2 WHERE id = $1`, [follow.id, venue]);
    const { rows: [short] } = await s.db.query(`INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason)
       VALUES (gen_random_uuid(), $1, 'BTC', 'short', 65000, 'open', 'Copying: they opened a short in BTC') RETURNING *`, [follow.id]);
    const { rows: [f] } = await s.db.query(`SELECT f.*, a.wallet FROM hl_copy_follows f JOIN accounts a ON a.id = f.account_id WHERE f.id = $1`, [follow.id]);
    await into.copyClose(f, { coin: 'BTC', side: 'long', entry_px: 65400 });
    const { rows: [after] } = await s.db.query('SELECT status, reason FROM hl_copy_trades WHERE id = $1', [short.id]);
    assert.deepEqual([venue, after.status, after.reason], [venue, 'open', short.reason], `${venue}: the short copy is left as it was`);
    assert.equal(queued.length, 0, `${venue}: no close queued`);
  }
});

test('#271 review: a close whose queueing failed for one follower doesn\'t hold the trader\'s snapshot back for the others', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  // Follower A copies onto Hyperliquid (this account); follower B onto another venue (a stand-in that records what it's
  // asked to copy). The trader flips BTC long to short; A's close can't be queued just then; B follows the flip. The
  // trader then closes the short before the next read: B's short is closed, and A's long close is still copied.
  const { s, leader, follow, tr } = await copied(t);
  const { rows: [b] } = await s.db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [ethers.Wallet.createRandom().address.toLowerCase()]);
  const { rows: [fb] } = await s.db.query(`INSERT INTO hl_copy_follows SELECT (jsonb_populate_record(NULL::hl_copy_follows, to_jsonb(f) || jsonb_build_object('id', gen_random_uuid(), 'account_id', $2::bigint, 'venue', 'aster'))).* FROM hl_copy_follows f WHERE id = $1 RETURNING id`, [follow.id, b.id]);
  await s.db.query(`INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason) VALUES (gen_random_uuid(), $1, 'BTC', 'long', 65400, 'open', 'Copying')`, [fb.id]);
  const aster = require('../src/aster/copy');
  const real = { open: aster.copyOpen, close: aster.copyClose, queue: auto.queue };
  const asked = [];
  aster.copyOpen = async (f, p) => { asked.push(`open ${p.side}`); await s.db.query(`INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason) VALUES (gen_random_uuid(), $1, $2, $3, 1, 'open', 'Copying')`, [f.id, p.coin, p.side]); };
  aster.copyClose = async (f, p) => { asked.push(`close ${p.side}`); await s.db.query(`UPDATE hl_copy_trades SET status = 'closed', closed_at = now() WHERE follow_id = $1 AND coin = $2 AND side = $3 AND status = 'open'`, [f.id, p.coin, p.side]); };
  let failedOnce = false;
  auto.queue = async (...a) => { if (a[1]?.side === 'close' && !failedOnce) { failedOnce = true; throw new Error('connection terminated unexpectedly'); } return real.queue(...a); };
  t.after(() => { aster.copyOpen = real.open; aster.copyClose = real.close; auto.queue = real.queue; });

  s.held[leader] = [pos('BTC', -1, 65000)]; // the flip
  await copy.watch(leader);
  assert.ok(failedOnce);
  assert.deepEqual(asked, ['close long', 'open short'], 'B follows the flip');
  s.held[leader] = []; // the trader closes the short before the next read
  await copy.watch(leader);
  await copy.watch(leader);
  assert.deepEqual(asked, ['close long', 'open short', 'close short'], 'B\'s short is closed when the trader closes it');
  const { rows: [bOpen] } = await s.db.query(`SELECT count(*)::int AS n FROM hl_copy_trades WHERE follow_id = $1 AND status = 'open'`, [fb.id]);
  assert.equal(bOpen.n, 0);
  assert.equal((await closesOf(s, tr)).length, 1, 'A\'s long close is still copied, once');
});

/** The follower's copy close fails to queue once, as a passing database or read error would. */
function failCloseOnce(t) {
  const real = auto.queue;
  const state = { failed: false };
  auto.queue = async (...a) => { if (a[1]?.side === 'close' && !state.failed) { state.failed = true; throw new Error('connection terminated unexpectedly'); } return real(...a); };
  t.after(() => { auto.queue = real; });
  return state;
}
const opensOf = async (s, follow, side) => (await s.db.query(`SELECT * FROM hl_auto_intents WHERE follow_id = $1 AND side = $2 ORDER BY created_at`, [follow.id, side])).rows;

test('#271 review: a flip whose close couldn\'t be queued: once the close is, the trader\'s new side is still copied', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, tr } = await copied(t);
  const fail = failCloseOnce(t);
  s.held[leader] = [pos('BTC', -1, 65400)]; // the trader flips to a short
  await copy.watch(leader);
  assert.ok(fail.failed);
  assert.equal((await opensOf(s, follow, 'short')).length, 0, 'the long copy is still open: the short waits');
  await copy.watch(leader); // the close is queued now
  assert.equal((await closesOf(s, tr)).length, 1);
  await auto.tick(); // and it closes
  s.held[s.wallet] = [];
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'short')).length, 1, 'the trader\'s short is copied once the long is closed');
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'short')).length, 1, 'once');
});

test('#271 review: a close that couldn\'t be queued, then the trader reopens the same side: the reopen is copied once the close is done', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, tr } = await copied(t);
  const fail = failCloseOnce(t);
  s.held[leader] = []; // the trader closes
  await copy.watch(leader);
  assert.ok(fail.failed);
  s.held[leader] = [pos('BTC', 1, 65400)]; // and opens a long again before the next read
  await copy.watch(leader); // the old copy's close is queued; the follower still holds the old long
  assert.equal((await closesOf(s, tr)).length, 1);
  const { rows: skipped } = await s.db.query(`SELECT reason FROM hl_copy_trades WHERE follow_id = $1 AND status = 'skipped'`, [follow.id]);
  assert.equal(skipped.length, 0, `the reopen isn't skipped as a position copying didn't open (${skipped.map(x => x.reason).join('; ')})`);
  await auto.tick(); // the close fills
  s.held[s.wallet] = [];
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'the trader\'s new long is copied once the old one is closed');
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'once');
});

/** Through the retried close of a copy whose trader closed and then opened the same side again (above): queued. */
async function reopenWaiting(t) {
  const c = await copied(t);
  failCloseOnce(t);
  c.s.held[c.leader] = [];
  await copy.watch(c.leader);
  c.s.held[c.leader] = [pos('BTC', 1, 65400)];
  await copy.watch(c.leader);
  const [close] = await closesOf(c.s, c.tr);
  assert.ok(close, 'the old copy\'s close is queued');
  return { ...c, close };
}
const skippedOf = async (s, follow) => (await s.db.query(`SELECT reason FROM hl_copy_trades WHERE follow_id = $1 AND status = 'skipped'`, [follow.id])).rows.map(r => r.reason);

test('#271 review: a reopen waits while the retried close\'s outcome is unknown', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, close } = await reopenWaiting(t);
  await s.db.query(`UPDATE hl_auto_intents SET status = 'unknown' WHERE id = $1`, [close.id]); // its answer was lost
  await copy.watch(leader);
  assert.deepEqual(await skippedOf(s, follow), [], 'not skipped while the old copy may still be held');
  await s.db.query(`UPDATE hl_auto_intents SET status = 'done' WHERE id = $1`, [close.id]); // read back: it closed
  s.held[s.wallet] = [];
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'the reopen is copied once the close is known to be done');
});

test('#271 review: a reopen waits for the rest of a close that filled only in part', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, close } = await reopenWaiting(t);
  await s.db.query(`UPDATE hl_auto_intents SET status = 'done' WHERE id = $1`, [close.id]); // part filled; the rest is queued
  const { rows: [rest] } = await s.db.query(`INSERT INTO hl_auto_intents SELECT (jsonb_populate_record(NULL::hl_auto_intents, to_jsonb(i) || jsonb_build_object(
      'id', gen_random_uuid(), 'status', 'queued', 'created_at', now()))).* FROM hl_auto_intents i WHERE i.id = $1 RETURNING id`, [close.id]);
  await copy.watch(leader);
  assert.deepEqual(await skippedOf(s, follow), [], 'not skipped while the rest of the old copy is being closed');
  await s.db.query(`UPDATE hl_auto_intents SET status = 'done' WHERE id = $1`, [rest.id]);
  s.held[s.wallet] = [];
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'the reopen is copied once all of it is closed');
});

test('#271 review: a reopen waits through GMX deferring the old copy\'s close until its open executes', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, tr } = await copied(t);
  await s.db.query(`UPDATE hl_copy_follows SET venue = 'gmx' WHERE id = $1`, [follow.id]);
  const gmx = require('../src/gmx/hlCopy');
  const real = { open: gmx.copyOpen, close: gmx.copyClose };
  const opens = []; let calls = 0;
  gmx.copyClose = async () => {
    if (!calls++) throw new Error('connection terminated unexpectedly');
    // GMX's open is still being executed: the close is wanted, and queued once it has.
    await s.db.query(`UPDATE hl_copy_trades SET close_wanted_at = now() WHERE id = $1`, [tr.id]);
  };
  gmx.copyOpen = async (f, p) => { opens.push(p.side); };
  t.after(() => { gmx.copyOpen = real.open; gmx.copyClose = real.close; });
  s.held[leader] = [pos('BTC', -1, 65400)]; // the trader flips
  await copy.watch(leader); // the close fails
  await copy.watch(leader); // the close is wanted, not yet queued
  assert.deepEqual(opens, [], 'nothing opened while the old copy is still open');
  await s.db.query(`UPDATE hl_copy_trades SET status = 'closed', close_wanted_at = NULL, closed_at = now() WHERE id = $1`, [tr.id]); // GMX executed it
  await copy.watch(leader);
  assert.deepEqual(opens, ['short'], 'the trader\'s short is copied once the old copy is closed');
});

test('#271 review: a reopen waits while its HIP-3 dex can\'t be read', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow } = await copied(t);
  const markets = require('../src/hyperliquid/markets');
  const realHip3 = markets.hip3;
  markets.hip3 = async () => ({ dexes: [{ name: 'xyz', tradable: true }] });
  t.after(() => { markets.hip3 = realHip3; s.onRead = null; });
  const btc = s.held[leader];
  s.held[leader] = [...btc, pos('xyz:TSLA', 1, 400)];
  await copy.watch(leader); // xyz read for the first time: a starting point, not copied
  // A copy in xyz:TSLA whose retried close is done waits to copy what the trader holds there.
  await s.db.query(`INSERT INTO hl_copy_trades (id, follow_id, coin, side, leader_entry_px, status, reason, closed_at, reopen_pending)
    VALUES (gen_random_uuid(), $1, 'xyz:TSLA', 'long', 400, 'closed', 'Closed when the trader closed.', now(), true)`, [follow.id]);
  s.onRead = body => { if (body.type === 'clearinghouseState' && body.dex === 'xyz') throw new Error('timeout'); };
  await copy.watch(leader); // xyz can't be read just now
  const { rows: [w] } = await s.db.query(`SELECT count(*)::int AS n FROM hl_copy_trades WHERE follow_id = $1 AND coin = 'xyz:TSLA' AND reopen_pending`, [follow.id]);
  assert.equal(w.n, 1, 'still waiting: the trader\'s xyz positions weren\'t read');
  s.onRead = null;
  await copy.watch(leader);
  const { rows } = await s.db.query(`SELECT status FROM hl_copy_trades WHERE follow_id = $1 AND coin = 'xyz:TSLA' AND NOT reopen_pending`, [follow.id]);
  assert.ok(rows.some(r => r.status !== 'closed'), `the reopen is tried once xyz is read (${rows.map(r => r.status)})`);
});

test('#271 review: a reopen whose open couldn\'t be queued (not refused) is tried again on the next read', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, close } = await reopenWaiting(t);
  await auto.tick(); // the old copy closes
  s.held[s.wallet] = [];
  assert.equal((await row(s, close.id)).status, 'done');
  const real = auto.queue;
  let failed = false;
  auto.queue = async (...a) => { if (a[1]?.side === 'long' && !failed) { failed = true; throw new Error('connection terminated unexpectedly'); } return real(...a); };
  t.after(() => { auto.queue = real; });
  await copy.watch(leader); // the reopen's open fails to queue
  assert.ok(failed);
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'the reopen is copied on the next read');
});

test('#271 review: a reopen isn\'t lost when marking it fails once the retried close is queued', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { s, leader, follow, tr } = await copied(t);
  failCloseOnce(t);
  s.held[leader] = [];
  await copy.watch(leader);
  s.held[leader] = [pos('BTC', 1, 65400)];
  const q0 = s.db.query; let broke = false;
  s.db.query = async function (sql, params) {
    if (!broke && /SET close_retry_at = NULL/.test(sql)) { broke = true; throw new Error('connection terminated unexpectedly'); }
    return q0.call(this, sql, params);
  };
  t.after(() => { s.db.query = q0; });
  await copy.watch(leader); // the close is queued; what's written after it fails
  s.db.query = q0;
  assert.ok(broke);
  assert.equal((await closesOf(s, tr)).length, 1);
  await auto.tick();
  s.held[s.wallet] = [];
  await copy.watch(leader);
  assert.equal((await opensOf(s, follow, 'long')).length, 2, 'the reopen is still copied');
});

for (const [how, outcome] of [['cancelled', `status = 'cancelled'`], ['failed', `status = 'failed'`], ['executed with nothing filled', `status = 'done', filled_usd = 0`]]) {
  test(`#271 review: a GMX copy whose open GMX ${how} while its close waited: the copy is closed and the reopen goes ahead`, { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
    const { s, leader, follow, tr } = await copied(t);
    await s.db.query(`UPDATE hl_copy_follows SET venue = 'gmx' WHERE id = $1`, [follow.id]);
    const crypto = require('node:crypto');
    const hex = n => crypto.randomBytes(n).toString('hex');
    const { rows: [g] } = await s.db.query(
      `INSERT INTO gmx_auto_grants (id, account_id, wallet, key_id, subaccount, valid_until, max_trade_usd, max_day_usd, max_leverage, max_count, float_wei, top_up_wei)
       VALUES ($1, $2, $3, $4, $5, now() + interval '1 day', 100, 1000, 2, 10, 0, 0) RETURNING id`,
      [crypto.randomUUID(), s.acct.id, s.wallet, `gmx-sub-${hex(16)}`, `0x${hex(20)}`]);
    const { rows: [o] } = await s.db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, hl_follow_id, hl_coin, status, nonce)
       VALUES ($1, $2, $3, $4, true, 'open', 100, 'hl_copy', $5, 'BTC', 'sent', 1) RETURNING id`,
      [crypto.randomUUID(), s.acct.id, g.id, `0x${hex(20)}`, follow.id]);
    await s.db.query(`UPDATE hl_copy_trades SET gmx_open_intent = $2 WHERE id = $1`, [tr.id, o.id]);
    const gmx = require('../src/gmx/hlCopy');
    const real = { open: gmx.copyOpen, close: gmx.copyClose };
    const opens = []; let calls = 0;
    gmx.copyClose = async (...a) => { if (!calls++) throw new Error('connection terminated unexpectedly'); return real.close(...a); };
    gmx.copyOpen = async (f, p) => { opens.push(p.side); };
    t.after(() => { gmx.copyOpen = real.open; gmx.copyClose = real.close; });
    s.held[leader] = [pos('BTC', -1, 65400)]; // the trader flips
    await copy.watch(leader); // the close fails
    await copy.watch(leader); // GMX's open is on its way: the close is wanted once it executes
    assert.ok((await s.db.query('SELECT close_wanted_at FROM hl_copy_trades WHERE id = $1', [tr.id])).rows[0].close_wanted_at);
    assert.deepEqual(opens, []);
    await s.db.query(`UPDATE gmx_auto_intents SET ${outcome}, finished_at = now() WHERE id = $1`, [o.id]); // GMX's outcome
    await copy.watch(leader);
    assert.equal((await s.db.query('SELECT status FROM hl_copy_trades WHERE id = $1', [tr.id])).rows[0].status, 'closed', 'nothing opened, so the copy is closed');
    assert.deepEqual(opens, ['short'], 'and the trader\'s short is copied');
    await copy.watch(leader);
    assert.deepEqual(opens, ['short'], 'once');
  });
}
