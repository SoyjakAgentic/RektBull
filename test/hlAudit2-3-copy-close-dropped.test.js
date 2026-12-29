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
const { DB, setup, pos } = require('./helpers/hlAudit2');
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
