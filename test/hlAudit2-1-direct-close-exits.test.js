/**
 * HL2-1: a close the user asks for directly (the API's side "close", Telegram's /close), not a copy's, closes the
 * whole position but leaves resting the stop-loss and take-profit RektBull placed for the automatic opens it closed.
 * Placed at those opens' sizes and prices, they can later close part of a position the user opens again (the gap fixed
 * on Aster in 4ac9014e). Fails on c16e8b01: no cancel is ever signed for them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { DB, setup, pos, row } = require('./helpers/hlAudit2');
const auto = require('../src/hyperliquid/auto');

test.after(() => DB && require('../src/config/db').getPool().end());

const skip = !DB && 'set TEST_DATABASE_URL to run';

/** An automatic BTC long whose stop-loss (oid 900) and take-profit (oid 901) rest on Hyperliquid, and the position held. */
async function opened(s) {
  s.onOrder = o => (o.t.trigger ? { resting: { oid: o.t.trigger.tpsl === 'sl' ? 900 : 901 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 55 } });
  const open = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 200, leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const entry = (await row(s, open.id)).result.find(x => x.filled && !x.exit);
  s.held[s.wallet] = [pos('BTC', entry.size, entry.avg_px)];
  s.openOrders = [900, 901].map(oid => ({ coin: 'BTC', oid, isTrigger: true, reduceOnly: true, sz: String(entry.size), cloid: null }));
  return { open, entry };
}
const cancelledIn = list => list.filter(b => b.action.type === 'cancel').flatMap(b => b.action.cancels.map(x => x.o)).sort();

test('HL2-1: a direct close of the whole position cancels the exits of the automatic open it closed', { skip }, async t => {
  const s = await setup(t);
  // The open fills; its stop-loss (oid 900) and take-profit (oid 901) rest on Hyperliquid.
  s.onOrder = o => (o.t.trigger ? { resting: { oid: o.t.trigger.tpsl === 'sl' ? 900 : 901 } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 55 } });
  const open = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 200, leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const r = await row(s, open.id);
  assert.equal(r.status, 'done');
  assert.deepEqual(r.result.filter(x => x.exit && x.oid).map(x => x.oid).sort(), [900, 901], 'both exits placed');
  const entry = r.result.find(x => x.filled && !x.exit);

  // The position is held; its exits still rest. The user closes it directly (the API, or /close from Telegram).
  s.held[s.wallet] = [pos('BTC', entry.size, entry.avg_px)];
  s.orderStatus = b => ([900, 901].includes(Number(b.oid)) || String(b.oid).startsWith('0x')
    ? { status: 'order', order: { status: 'open', order: { oid: Number(b.oid) || 900, origSz: String(entry.size), sz: String(entry.size), limitPx: '60000' } } }
    : { status: 'unknownOid' });
  s.openOrders = [900, 901].map(oid => ({ coin: 'BTC', oid, isTrigger: true, reduceOnly: true, sz: String(entry.size), cloid: null }));
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' }, { source: 'user', reason: 'From Telegram' });
  await auto.tick();
  const c = await row(s, close.id);
  assert.equal(c.status, 'done', c.error);
  const after = s.sent.slice(n);
  const closes = after.filter(b => b.action.type === 'order' && b.action.orders.every(o => o.r && !o.t.trigger));
  assert.equal(closes.length, 1, 'the whole position closed');
  assert.equal(Number(closes[0].action.orders[0].s), entry.size);

  // Nothing of that position is left, yet RektBull's stop-loss and take-profit for it still rest: once the user opens
  // BTC again, they'd close part of that new position at the old open's prices. They must be cancelled.
  const cancelled = after.filter(b => b.action.type === 'cancel').flatMap(b => b.action.cancels.map(x => x.o));
  assert.deepEqual(cancelled.sort(), [900, 901], 'the closed open\'s resting stop-loss and take-profit are cancelled');
});

test('HL2-1: a direct close that takes only part of the position leaves the exits: they protect what\'s left', { skip }, async t => {
  const s = await setup(t);
  const { entry } = await opened(s);
  s.onOrder = o => (o.r && !o.t.trigger ? { filled: { totalSz: String(Number(o.s) / 2), avgPx: o.p, oid: 77 } } : { resting: { oid: 999 } });
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' });
  await auto.tick();
  assert.equal((await row(s, close.id)).status, 'done');
  assert.ok(entry.size > 0);
  assert.deepEqual(cancelledIn(s.sent.slice(n)), [], 'nothing cancelled');
});

test('HL2-1: a direct close whose answer was lost cancels the exits once it\'s read back as filled in full', { skip }, async t => {
  const s = await setup(t);
  const { entry } = await opened(s);
  let lost = true;
  s.onOrder = o => { if (o.r && !o.t.trigger && lost) throw new Error('socket hang up'); return { resting: { oid: 999 } }; };
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' });
  await auto.tick();
  let c = await row(s, close.id);
  assert.equal(c.status, 'unknown');
  assert.ok(c.result.some(x => x.covers?.side === 'long'), 'what it covers is kept with it');
  lost = false;
  // Hyperliquid shows it filled in full; the position is gone.
  const cloid = `0x${close.id.replace(/-/g, '')}`;
  s.held[s.wallet] = [];
  s.orderStatus = b => (String(b.oid) === cloid
    ? { status: 'order', order: { status: 'filled', order: { oid: 77, origSz: String(entry.size), sz: '0', limitPx: '60000' } } }
    : [900, 901].includes(Number(b.oid)) ? { status: 'order', order: { status: 'open', order: { oid: Number(b.oid), origSz: String(entry.size), sz: String(entry.size) } } } : { status: 'unknownOid' });
  s.fills = [{ oid: 77, coin: 'BTC', side: 'A', sz: String(entry.size), px: String(entry.avg_px), time: Date.now() }];
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [close.id]);
  await auto.tick();
  c = await row(s, close.id);
  assert.equal(c.status, 'done');
  assert.deepEqual(cancelledIn(s.sent.slice(n)), [900, 901], 'the closed open\'s exits are cancelled once it\'s read back');
});

test('#271 review: a direct close cancels the exits of an automatic open however long ago it filled', { skip }, async t => {
  const s = await setup(t);
  const { open, entry } = await opened(s);
  s.orderStatus = b => ([900, 901].includes(Number(b.oid)) || String(b.oid).startsWith('0x')
    ? { status: 'order', order: { status: 'open', order: { oid: Number(b.oid) || 900, origSz: String(entry.size), sz: String(entry.size), limitPx: '60000' } } }
    : { status: 'unknownOid' });
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '90 days' WHERE id = $1`, [open.id]); // three months old
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' }, { source: 'user', reason: 'From Telegram' });
  await auto.tick();
  assert.equal((await row(s, close.id)).status, 'done');
  assert.deepEqual(cancelledIn(s.sent.slice(n)), [900, 901], 'both exits cancelled');
});

test('#271 review: a direct close finds an old open\'s exits behind any number of newer opens', { skip }, async t => {
  const s = await setup(t);
  const { open, entry } = await opened(s);
  s.orderStatus = b => ([900, 901].includes(Number(b.oid)) || String(b.oid).startsWith('0x')
    ? { status: 'order', order: { status: 'open', order: { oid: Number(b.oid) || 900, origSz: String(entry.size), sz: String(entry.size), limitPx: '60000' } } }
    : { status: 'unknownOid' });
  await s.db.query(`UPDATE hl_auto_intents SET finished_at = now() - interval '1 day' WHERE id = $1`, [open.id]);
  // 250 newer automatic opens on that side, without exits of their own (copies placed without a stop-loss, say).
  await s.db.query(`INSERT INTO hl_auto_intents SELECT (jsonb_populate_record(NULL::hl_auto_intents, to_jsonb(i) || jsonb_build_object(
      'id', gen_random_uuid(), 'stop_loss_pct', NULL, 'take_profit_pct', NULL, 'result', '[]'::jsonb, 'finished_at', now() - make_interval(mins => n)))).*
    FROM hl_auto_intents i, generate_series(1, 250) n WHERE i.id = $1`, [open.id]);
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' }, { source: 'user', reason: 'From Telegram' });
  await auto.tick();
  assert.equal((await row(s, close.id)).status, 'done');
  assert.deepEqual(cancelledIn(s.sent.slice(n)), [900, 901], 'both exits cancelled');
});

test('#271 review: a direct close cancels more than 20 exits, 20 to an action', { skip }, async t => {
  const s = await setup(t);
  // Eleven automatic longs on BTC, each with its stop-loss and take-profit resting: 22 exits in all.
  let next = 900;
  s.onOrder = o => (o.t.trigger ? { resting: { oid: next++ } } : { filled: { totalSz: o.s, avgPx: o.p, oid: 55 } });
  let size = 0;
  for (let k = 0; k < 11; k++) {
    const open = await auto.queue(s.acct, { coin: 'BTC', side: 'long', size_usd: 20, leverage: 2, stop_loss_pct: 5, take_profit_pct: 10 });
    await auto.tick();
    const r = await row(s, open.id);
    assert.equal(r.status, 'done', r.error);
    size += r.result.find(x => x.filled && !x.exit).size;
    s.held[s.wallet] = [pos('BTC', size, 65000)];
  }
  const oids = Array.from({ length: 22 }, (_, k) => 900 + k);
  s.openOrders = oids.map(oid => ({ coin: 'BTC', oid, isTrigger: true, reduceOnly: true, sz: '0.0003', cloid: null }));
  s.orderStatus = b => (oids.includes(Number(b.oid)) || String(b.oid).startsWith('0x')
    ? { status: 'order', order: { status: 'open', order: { oid: Number(b.oid) || 900, origSz: '0.0003', sz: '0.0003', limitPx: '60000' } } }
    : { status: 'unknownOid' });
  const n = s.sent.length;
  const close = await auto.queue(s.acct, { coin: 'BTC', side: 'close' }, { source: 'user', reason: 'From Telegram' });
  await auto.tick();
  const c = await row(s, close.id);
  assert.equal(c.status, 'done', c.error);
  const cancels = s.sent.slice(n).filter(b => b.action.type === 'cancel');
  assert.ok(cancels.every(b => b.action.cancels.length <= 20), 'at most 20 to an action');
  assert.deepEqual(cancelledIn(s.sent.slice(n)), oids, `all 22 cancelled (${c.error})`);
  assert.equal(c.exits_missing_since, null, c.error);
});
