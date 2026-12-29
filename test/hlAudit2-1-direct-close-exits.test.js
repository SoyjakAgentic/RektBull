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

test('HL2-1: a direct close of the whole position cancels the exits of the automatic open it closed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t);
  t.after(() => require('../src/config/db').getPool().end());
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
