/**
 * Aster automatic trading reads what an order filled (audit B, findings 1, 2 and 4), against Postgres
 * (TEST_DATABASE_URL) and a stand-in Aster. Aster answers a new order with ACK (the order as accepted, before matching)
 * unless RESULT is asked for, so:
 *   - every automatic order asks for RESULT and carries its intent's id as its client id;
 *   - what filled counts against the 24-hour limit, and every filled open gets its stop-loss;
 *   - an answer that isn't final is read back by the client id; a lost one is 'unknown', counted in full, reconciled;
 *   - a copy's close is sent when the trader closes, sized to what the copy filled, never the user's own part.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const { fakeKms, WRAP_KEY } = require('./helpers/fakeKms');
const asterKeys = require('./helpers/asterKeys');
const BUILDER = '0x' + 'b1'.repeat(20);
const IPS = '203.0.113.7';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001', HL_COPY_ENABLED: 'true', HL_NETWORK: 'testnet',
});
const A = require('../public/aster-core.js');
const aster = require('../src/providers/aster');
const hl = require('../src/providers/hyperliquid');
const auto = require('../src/aster/auto');
const copy = require('../src/hyperliquid/copy');

const DAY = 86400000;
const form = s => Object.fromEntries(String(s || '').split('&').filter(Boolean).map(p => [p.slice(0, p.indexOf('=')), decodeURIComponent(p.slice(p.indexOf('=') + 1))]));
const hlPos = (coin, szi, entryPx) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: 3 }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

/** A fresh database, an account with a grant, and a stand-in Aster whose answers the test picks with `s.answer`. */
async function setup(t, limits) {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  require('../src/admin/settings').reset();
  for (const v of ['aster', 'aster_auto']) await require('../src/compliance/regions').set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  await require('./helpers/hlSigner').freshLedger(t); // the signing service's own records
  require('../src/signer/keystore').setClientForTests(fakeKms());
  t.after(() => require('../src/signer/keystore').setClientForTests(null));
  const approved = {}; // the keys each account approved on the stand-in Aster
  const user = ethers.Wallet.createRandom();
  const wallet = user.address.toLowerCase();
  // answer: 'result' (Aster's final IOC status, as asked), 'ack' (Aster's default, before matching), 'lost' (it fills,
  // but no answer comes back)
  const s = { db, wallet, sent: [], positions: {}, orders: {}, answer: 'result', leader: ethers.Wallet.createRandom().address.toLowerCase() };
  aster._reset();
  aster.setTransport(async ({ method, path, query, body }) => {
    const ok = data => ({ status: 200, data });
    if (path === '/fapi/v3/exchangeInfo') {
      const sym = (symbol, base) => ({ symbol, baseAsset: base, quoteAsset: 'USDT', contractType: 'PERPETUAL', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] });
      return ok({ symbols: [sym('BTCUSDT', 'BTC'), sym('ETHUSDT', 'ETH')] });
    }
    if (path === '/fapi/v3/ticker/24hr') return ok([{ symbol: 'BTCUSDT', quoteVolume: '900000000' }, { symbol: 'ETHUSDT', quoteVolume: '500000000' }]);
    if (path === '/fapi/v3/premiumIndex') return ok([{ symbol: 'BTCUSDT', markPrice: '65000', indexPrice: '65000' }, { symbol: 'ETHUSDT', markPrice: '3000', indexPrice: '3000' }]);
    const p = form(query || body);
    s.sent.push({ method, path, p });
    const a = asterKeys.agents(approved, { method, path, p });
    if (a) return a;
    if (path === '/fapi/v3/builder') return ok([{ builderAddress: BUILDER, maxFeeRate: '0.001' }]);
    if (path === '/fapi/v3/positionRisk') return ok(Object.values(s.positions).filter(x => !p.symbol || x.symbol === p.symbol));
    if (path === '/fapi/v3/marginType') return { status: 400, data: { code: -4046, msg: 'No need to change margin type.' } };
    if (path === '/fapi/v3/userTrades') { // the account's trades: the user's own, as the test sets them
      if (s.failTrades) return { status: 504, data: 'Gateway Timeout' };
      return ok((s.trades || []).filter(x => x.symbol === p.symbol && x.time >= Number(p.startTime) && x.time <= Number(p.endTime)).slice(0, Number(p.limit) || 1000)); // oldest first, at most limit
    }
    if (path === '/fapi/v3/order' && method === 'GET') {
      if (s.failQuery && p.orderId === s.failQuery) return { status: 504, data: 'Gateway Timeout' };
      if (s.queryDown) return { status: 504, data: 'Gateway Timeout' };
      const o = p.origClientOrderId ? s.orders[p.origClientOrderId] : Object.values(s.orders).find(x => String(x.orderId) === p.orderId);
      return o ? ok(o) : { status: 400, data: { code: -2013, msg: 'Order does not exist.' } };
    }
    if (path === '/fapi/v3/order' && method === 'DELETE') {
      const o = p.origClientOrderId ? s.orders[p.origClientOrderId] : Object.values(s.orders).find(x => String(x.orderId) === p.orderId);
      if (!o || !['NEW', 'PARTIALLY_FILLED'].includes(o.status)) return { status: 400, data: { code: -2011, msg: 'Unknown order sent.' } };
      o.status = 'CANCELED';
      return ok(o);
    }
    if (path === '/fapi/v3/order' && method === 'POST') {
      if (s.onPost) { const f = s.onPost; s.onPost = null; await f(p); }
      const orderId = s.sent.length;
      if (p.type !== 'LIMIT') { // a stop-loss or take-profit: it waits
        const o = { orderId, clientOrderId: p.newClientOrderId || `x${orderId}`, symbol: p.symbol, side: p.side, type: p.type, origType: p.type, status: 'NEW', executedQty: '0', avgPrice: '0', origQty: p.quantity || '0', price: '0', stopPrice: p.stopPrice || '0', time: Date.now() };
        s.orders[o.clientOrderId] = o;
        if (s.lostExit) { s.lostExit = false; return { status: 504, data: 'Gateway Timeout' }; } // taken, its answer lost
        return ok(o);
      }
      let fillQty = p.quantity;
      if (s.partial && p.reduceOnly === 'true') { s.partial = false; fillQty = String(Math.round(Number(p.quantity) / 2 * 1000) / 1000); }
      const qty = Number(fillQty) * (p.side === 'BUY' ? 1 : -1);
      const amt = Math.round((Number(s.positions[p.symbol]?.positionAmt || 0) + qty) * 1000) / 1000;
      if (amt === 0) delete s.positions[p.symbol];
      else s.positions[p.symbol] = { symbol: p.symbol, positionAmt: String(amt), marginType: 'isolated', leverage: '3', unRealizedProfit: '1', entryPrice: p.price };
      const filled = { orderId, clientOrderId: p.newClientOrderId, symbol: p.symbol, side: p.side, type: p.type, status: 'FILLED', executedQty: fillQty, cumQuote: String(Number(fillQty) * Number(p.price)), avgPrice: p.price, origQty: p.quantity, price: p.price };
      s.orders[p.newClientOrderId] = filled;
      if (s.answer === 'lost') return { status: 504, data: 'Gateway Timeout' };
      if (s.answer === 'result' && p.newOrderRespType === 'RESULT') return ok(filled);
      return ok({ ...filled, status: 'NEW', executedQty: '0', cumQuote: '0', avgPrice: '0.00000' });
    }
    return ok({ code: 200, msg: 'success' });
  });
  hl._reset();
  s.held = { [s.leader]: [] };
  hl.setTransport(async (_p, b) => (b.type === 'clearinghouseState' ? { marginSummary: { accountValue: '1000' }, assetPositions: s.held[b.user] || [] } : null));
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet', [wallet]);
  s.acct = acct;
  s.grant = await asterKeys.grant(acct, user, { limits, ips: IPS });
  s.grantRow = (await db.query('SELECT * FROM aster_auto_grants WHERE id = $1', [s.grant.id])).rows[0];
  return s;
}
const limitOrders = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === 'LIMIT');
const stops = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === 'STOP_MARKET');

test.after(() => DB && require('../src/config/db').getPool().end());

test('Aster: what filled counts against the day, and every filled open gets its stop-loss', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 300, max_leverage: 5, markets: null });
  let accepted = 0;
  for (let i = 0; i < 5; i++) {
    await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 }).then(() => accepted++, err => assert.equal(err.code, 'over_day_limit'));
    await auto.tick();
  }
  const opened = limitOrders(s).reduce((x, o) => x + Number(o.p.quantity) * Number(o.p.price), 0);
  assert.ok(opened <= 300 * 1.01, `opened $${Math.round(opened)} against a $300 day`);
  assert.equal(accepted, limitOrders(s).length);
  assert.ok(limitOrders(s).every(o => o.p.newOrderRespType === 'RESULT' && o.p.newClientOrderId), 'every order asks for its final status');
  assert.equal(stops(s).length, accepted, 'each filled open carries its stop-loss');
  const { rows } = await s.db.query(`SELECT status, filled_usd FROM aster_auto_intents ORDER BY created_at`);
  assert.ok(rows.every(r => r.status === 'done' && Number(r.filled_usd) > 90), JSON.stringify(rows));

  // Aster answers ACK anyway (the order before matching): RektBull reads the order back by its client id.
  await s.db.query(`UPDATE aster_auto_intents SET created_at = now() - interval '2 days'`);
  await s.db.query(`UPDATE signer.aster_opens SET signed_at = now() - interval '2 days'`); // and in the signing service's own count
  s.answer = 'ack';
  const i = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 150, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const { rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'done'); assert.ok(Number(r.filled_usd) > 100, `counted what filled: ${r.filled_usd}`);
  assert.ok(s.sent.some(x => x.method === 'GET' && x.path === '/fapi/v3/order' && x.p.origClientOrderId === require('../src/signer/aster').wireId(s.wallet, i.id)), 'read back by its client id');
  assert.ok(stops(s).some(x => x.p.symbol === 'BTCUSDT'), 'its stop-loss placed');
});

test('Aster: a revoke that lands while an opening is sent waits for it and its stop-loss; nothing opens after (OPEN_ITEMS 9)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  let revoking = null; let doneWhileSending = null;
  s.onPost = async () => { // the user stops while the opening is on its way
    revoking = auto.revoke(s.acct);
    let done = false; revoking.then(() => { done = true; });
    await new Promise(r => setTimeout(r, 300));
    doneWhileSending = done;
  };
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  assert.equal(doneWhileSending, false, 'the revoke waited for the opening');
  assert.equal((await revoking).revoked, true);
  const { rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'done');
  assert.equal(limitOrders(s).length, 1); assert.equal(stops(s).length, 1, 'its stop-loss placed before the revoke took effect');
  // Queued before the revoke, read by a pass that still had the grant on: the grant as it is now opens nothing.
  const { rows: [late] } = await s.db.query(`INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source)
    SELECT gen_random_uuid(), $1, id, 'BTCUSDT', 'long', 100, 3, 'user' FROM aster_auto_grants WHERE account_id = $1 RETURNING *`, [s.acct.id]);
  await auto.tick();
  const { rows: [l] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [late.id]);
  assert.equal(l.status, 'failed'); assert.match(l.error, /grant ended before this was sent/);
  assert.equal(limitOrders(s).length, 1, 'nothing opened after the revoke');
});

test('Aster: a copied opening holds the grant before the follow, as a wallet change ends them, so neither waits for the other (#216 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader);
  // A wallet change has ended the grant, and has yet to stop the follow, when the opening's hold reads them.
  const change = await s.db.getPool().connect();
  let ticking;
  try {
    await change.query('BEGIN');
    await change.query(`UPDATE aster_auto_grants SET status = 'revoked', ended_at = now() WHERE account_id = $1`, [s.acct.id]);
    ticking = auto.tick();
    for (let i = 0; i < 100; i++) { // until the hold waits for the grant
      const { rows } = await s.db.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR SHARE%'`);
      if (rows.length) break;
      await new Promise(r => setTimeout(r, 50));
    }
    // Held follow first, this would wait for the opening while the opening waits for the grant: one of them aborted.
    await change.query(`UPDATE hl_copy_follows SET status = 'stopped', stopped_at = now() WHERE account_id = $1`, [s.acct.id]);
    await change.query('COMMIT');
  } finally { change.release(); }
  await ticking;
  const { rows: [i] } = await s.db.query(`SELECT status, error FROM aster_auto_intents WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1`, [s.acct.id]);
  assert.equal(i.status, 'failed'); assert.match(i.error, /Nothing was sent/);
  assert.equal(limitOrders(s).length, 0, 'nothing opened');
});

test('Aster: an opening whose hold is lost before it is sent sends nothing, even while the signing service checks it (#216, #247 reviews)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  const signerClient = require('../src/signer/client');
  const ledger = require('../src/signer/ledger');
  const holdTx = s.db.holdTx; const send0 = signerClient.asterSend; const held0 = signerClient.asterSendHeld; const q0 = s.db.query;
  // Two steps: the signing service checks, signs and holds the open, unsent; the hold is checked; only then is that open
  // sent. Lost while the opening's key is looked up, while its terms are read, or while the signing service checks it
  // (the case one step missed: the hold was checked before the signing service started): the hold's own connection is
  // ended at that point, and nothing is sent.
  for (const when of ['key read', 'terms read', 'signing service checks']) {
    const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
    delete s.positions.ETHUSDT; // no position yet: the margin and leverage are set first
    let pid = null; let lost = false; let sentHeld = 0; let dropped = 0;
    const lose = async () => { await q0.call(s.db, 'SELECT pg_terminate_backend($1)', [pid]); await new Promise(r => setTimeout(r, 100)); lost = true; };
    s.db.holdTx = fn => holdTx(async (c, alive) => { ({ rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid')); return fn(c, alive); });
    signerClient.asterSend = async req => {
      const out = await send0(req);
      if (when === 'signing service checks' && req.hold && pid && !lost) await lose(); // lost before its answer arrives
      return out;
    };
    signerClient.asterSendHeld = async req => { if (req.go) sentHeld++; else dropped++; return held0(req); };
    s.db.query = async function (sql, params) {
      const at = { 'key read': /FROM aster_agent_keys WHERE id/, 'terms read': /terms->>'issuedAt'/ }[when];
      if (at && pid && !lost && at.test(sql)) await lose();
      return q0.call(this, sql, params);
    };
    try { await auto.tick(); } finally { s.db.holdTx = holdTx; s.db.query = q0; signerClient.asterSend = send0; signerClient.asterSendHeld = held0; }
    const { rows: [r] } = await s.db.query('SELECT status, error FROM aster_auto_intents WHERE id = $1', [i.id]);
    assert.ok(lost, `the hold was lost (${when})`);
    assert.equal(r.status, 'failed'); assert.match(r.error, /Not sent: the hold on its rows was lost/);
    assert.equal(limitOrders(s).length, 0, 'nothing placed');
    assert.deepEqual([sentHeld, dropped], [0, 1], `signed and held, then dropped, never sent (${when})`);
    // Dropped in the signing service too: nothing held, nothing counted against the 24 hours, no order on record.
    assert.equal((await ledger.query('SELECT count(*)::int AS n FROM signer.aster_held')).rows[0].n, 0);
    const { rows: [o] } = await ledger.query('SELECT filled_usd, settled_at FROM signer.aster_opens WHERE client_id = $1', [i.id]);
    assert.ok(o && Number(o.filled_usd) === 0 && o.settled_at, `off the 24 hours (${when})`);
    assert.equal((await ledger.query('SELECT count(*)::int AS n FROM signer.aster_orders WHERE client_id = $1', [i.id])).rows[0].n, 0);
  }
});

test('Aster: an order whose answer is lost is unknown, counted in full, then reconciled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 300, max_leverage: 5, markets: null });
  s.answer = 'lost';
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 200, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  let { rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'unknown'); assert.match(r.error, /may have filled/);
  await assert.rejects(auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 200, leverage: 3 }), err => err.code === 'over_day_limit');

  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [i.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]));
  assert.equal(r.status, 'done'); assert.ok(Number(r.filled_usd) > 190); assert.match(r.error, /stop-loss and take-profit weren't placed/);

  // Aster has no such order long after: it was never placed, and stops counting.
  const { rows: [j] } = await s.db.query(`INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source, status, finished_at)
    VALUES (gen_random_uuid(), $1, $2, 'BTCUSDT', 'long', 100, 3, 'user', 'unknown', now() - interval '20 minutes') RETURNING id`, [s.acct.id, s.grant.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [j.id]));
  assert.equal(r.status, 'failed'); assert.equal(Number(r.filled_usd), 0); assert.match(r.error, /never placed/);
});

test('Aster: a copy\'s close is sent when the trader closes, sized to what the copy filled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = Number(s.positions.ETHUSDT?.positionAmt);
  assert.ok(copied > 0, 'the copy opened');
  s.positions.ETHUSDT.positionAmt = String(copied + 1); // the user bought 1 ETH more themselves
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const closes = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(closes.length, 1, 'the copy is closed');
  assert.equal(Number(closes[0].p.quantity), copied, 'only what copying bought');
  assert.equal(Number(s.positions.ETHUSDT.positionAmt), 1, 'the user\'s own ETH stays');
  const { rows: [trade] } = await s.db.query(`SELECT status FROM hl_copy_trades ORDER BY created_at DESC LIMIT 1`);
  assert.equal(trade.status, 'closed');
  // Then the copy's own stop-loss is cancelled, after the close: left resting, it could close the user's own 1 ETH.
  const after = s.sent.slice(n);
  const cancels = after.filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');
  assert.equal(cancels.length, 1);
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  assert.equal(cancels[0].p.orderId, String(stop.orderId)); assert.equal(stop.status, 'CANCELED');
  assert.ok(after.indexOf(cancels[0]) > after.indexOf(closes[0]), 'cancelled only once the copy is closed');
  const { rows: [done] } = await s.db.query(`SELECT status, error FROM aster_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(done.status, 'done'); assert.equal(done.error, null);
});

test('Aster: a copy\'s stop-loss whose answer was lost is still found and cancelled by its client order id (#247 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  s.lostExit = true;
  await copy.watch(s.leader); await auto.tick();
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  assert.equal(stop.status, 'NEW', 'Aster took the stop-loss');
  const { rows: [open] } = await s.db.query(`SELECT result FROM aster_auto_intents WHERE side <> 'close' ORDER BY created_at DESC LIMIT 1`);
  const rec = open.result.find(x => x.exit === 'STOP_MARKET');
  const W = id => require('../src/signer/aster').wireId(s.wallet, id);
  assert.equal(W(rec.clientOrderId), stop.clientOrderId, 'its client order id recorded before it was sent (Aster holds the signing service\'s id for it)');
  assert.ok(rec.error && !rec.orderId, 'with no answer from Aster');
  // The trader closes: the copy closes, and its stop-loss, known only by its client order id, is cancelled by it.
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const cancels = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].p.origClientOrderId, stop.clientOrderId);
  assert.equal(stop.status, 'CANCELED', 'left resting, it could close the user\'s own position later');
});

test('Aster: what the user closed of a copy by hand counts as closing it first (OPEN_ITEMS 9)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = Number(s.positions.ETHUSDT?.positionAmt);
  assert.ok(copied > 0.013, 'the copy opened');
  // The user sold 0.013 ETH by hand, then bought 1 ETH of their own: 1 + copied - 0.013 held.
  s.trades = [{ symbol: 'ETHUSDT', id: 1, orderId: 990001, side: 'SELL', qty: '0.013', price: '3000', time: Date.now() }];
  s.positions.ETHUSDT.positionAmt = String(Math.round((copied - 0.013 + 1) * 1000) / 1000);
  s.held[s.leader] = [];
  // While the account's trades can't be read, the close waits: it's never sized from part of them.
  s.failTrades = true;
  let n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const reduce = from => s.sent.slice(from).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(reduce(n).length, 0, 'nothing sent');
  let { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'queued'); assert.match(c.error, /Waiting: what the copy filled couldn't be read from Aster/);
  // Read now: only what's left of the copy is closed, and the user's own 1 ETH stays.
  s.failTrades = false;
  await s.db.query('UPDATE aster_auto_intents SET tried_at = NULL WHERE id = $1', [c.id]);
  n = s.sent.length;
  await auto.tick();
  const closes = reduce(n);
  assert.equal(closes.length, 1);
  assert.equal(Number(closes[0].p.quantity), Math.round((copied - 0.013) * 1000) / 1000, 'the copy less what the user closed of it');
  assert.equal(Number(s.positions.ETHUSDT.positionAmt), 1, 'the user\'s own ETH stays');
  const reads = s.sent.slice(n).filter(x => x.path === '/fapi/v3/userTrades');
  assert.ok(reads.length >= 1 && reads.every(x => x.p.symbol === 'ETHUSDT' && Number(x.p.endTime) - Number(x.p.startTime) <= 7 * DAY));
  ({ rows: [c] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.status, 'done');
});

test('Aster: trades sharing a full read\'s last millisecond are all read, once each (#215 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  const T0 = Date.now() - DAY;
  // 1,001 trades: the 1,000th and 1,001st share one millisecond, so a first read of 1,000 ends inside that run.
  s.trades = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, orderId: 5000 + i, symbol: 'ETHUSDT', side: 'SELL', qty: '0.001', time: T0 + Math.min(i, 999) }));
  const got = await auto._tradesSince(s.grantRow, 'ETHUSDT', T0, 'test');
  assert.equal(got.length, 1001, 'every trade, the one past the first read included');
  assert.equal(new Set(got.map(x => x.id)).size, 1001, 'none counted twice');
  // A full read all in one millisecond can't be read past: nothing is sized from part of it.
  s.trades = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, orderId: i + 1, symbol: 'ETHUSDT', side: 'SELL', qty: '0.001', time: T0 }));
  await assert.rejects(auto._tradesSince(s.grantRow, 'ETHUSDT', T0, 'test'), /couldn't be read in full/);
});

test('Aster: a copy the user closed in full by hand closes nothing of their own position', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = s.positions.ETHUSDT.positionAmt;
  // The user closed the copy by hand, then opened a long of their own.
  s.trades = [{ symbol: 'ETHUSDT', id: 1, orderId: 990002, side: 'SELL', qty: copied, price: '3000', time: Date.now() }, { symbol: 'ETHUSDT', id: 2, orderId: 990003, side: 'BUY', qty: '2', price: '3000', time: Date.now() }];
  s.positions.ETHUSDT.positionAmt = '2';
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  assert.equal(s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST').length, 0, 'the user\'s 2 ETH aren\'t touched');
  const { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'failed');
  assert.match(c.error, /Nothing to close: your ETHUSDT position was reduced outside copying since the copy opened, by at least what copying opened/);
  assert.equal(s.positions.ETHUSDT.positionAmt, '2');
});

test('Aster: what the user traded before the copy filled isn\'t counted against it (#215 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = s.positions.ETHUSDT.positionAmt;
  const { rows: [open] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'long'`);
  const entry = open.result.find(x => !x.exit).orderId;
  const queued = new Date(open.created_at).getTime();
  // After the copy was queued and before it filled, the user bought 1 ETH and sold it again; then the copy filled.
  s.trades = [
    { symbol: 'ETHUSDT', id: 1, orderId: 990011, side: 'BUY', qty: '1', price: '3000', time: queued + 1 },
    { symbol: 'ETHUSDT', id: 2, orderId: 990012, side: 'SELL', qty: '1', price: '3000', time: queued + 2 },
    { symbol: 'ETHUSDT', id: 3, orderId: entry, side: 'BUY', qty: copied, price: '3000', time: queued + 3 },
  ];
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const closes = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(closes.length, 1, 'the copy is closed');
  assert.equal(closes[0].p.quantity, copied, 'all of it: that sale was of the user\'s own ETH, before the copy filled');
});

test('Aster: a copy\'s close whose answer was lost cancels the copy\'s stop-loss once read back', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  s.positions.ETHUSDT.positionAmt = String(Number(s.positions.ETHUSDT.positionAmt) + 1); // 1 ETH of the user's own
  s.answer = 'lost';
  s.held[s.leader] = [];
  await copy.watch(s.leader); await auto.tick();
  s.answer = 'result';
  const { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(c.status, 'unknown');
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  assert.equal(stop.status, 'NEW', 'still resting');
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]);
  s.failQuery = String(stop.orderId); // Aster can't say whether the stop-loss still rests: it's taken as resting
  const n = s.sent.length;
  await auto.reconcile();
  const cancels = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');
  assert.equal(cancels.length, 1); assert.equal(cancels[0].p.orderId, String(stop.orderId));
  assert.equal(stop.status, 'CANCELED');
  const { rows: [read] } = await s.db.query('SELECT status, result FROM aster_auto_intents WHERE id = $1', [c.id]);
  assert.equal(read.status, 'done'); assert.ok(read.result.some(x => x.cancelled?.includes(String(stop.orderId))));
});

test('Aster: a copy whose answer was lost is closed only by what Aster says it filled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.answer = 'lost';
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  s.answer = 'result';
  const { rows: [open] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'long' ORDER BY created_at DESC LIMIT 1`);
  assert.equal(open.status, 'unknown');
  // It filled only 0.005 ETH; the user holds 2 ETH of their own as well.
  const atAster = s.orders[require('../src/signer/aster').wireId(s.wallet, open.id)]; // held under the signing service's id
  Object.assign(atAster, { status: 'PARTIALLY_FILLED', executedQty: '0.005', avgPrice: '3000' });
  atAster.status = 'EXPIRED';
  s.positions.ETHUSDT = { symbol: 'ETHUSDT', positionAmt: '2.005', marginType: 'isolated', leverage: '3', unRealizedProfit: '1', entryPrice: '3000' };
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const closes = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(closes.length, 1);
  assert.equal(Number(closes[0].p.quantity), 0.005, 'only what the copy filled, not the $100 it asked for');
  assert.equal(Number(s.positions.ETHUSDT.positionAmt), 2, 'the user\'s own 2 ETH stay');
  const { rows: [read] } = await s.db.query('SELECT status, filled_usd FROM aster_auto_intents WHERE id = $1', [open.id]);
  assert.equal(read.status, 'done'); assert.equal(Number(read.filled_usd), 15);

  // One Aster doesn't show yet: nothing is closed, and the user is told.
  const { rows: [ghost] } = await s.db.query(`INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source, status, finished_at)
    VALUES (gen_random_uuid(), $1, $2, 'ETHUSDT', 'long', 100, 3, 'agent', 'unknown', now()) RETURNING id`, [s.acct.id, s.grant.id]);
  const { rows: [c] } = await s.db.query(`INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, size_usd, leverage, source, status, close_of)
    VALUES (gen_random_uuid(), $1, $2, 'ETHUSDT', 'close', 0, 1, 'agent', 'queued', $3) RETURNING id`, [s.acct.id, s.grant.id, ghost.id]);
  const m = s.sent.length;
  await auto.tick();
  assert.equal(s.sent.slice(m).filter(x => x.method === 'POST' && x.path === '/fapi/v3/order').length, 0);
  const { rows: [cr] } = await s.db.query('SELECT status, error FROM aster_auto_intents WHERE id = $1', [c.id]);
  assert.equal(cr.status, 'queued', 'it waits in the queue, tried again each pass'); assert.match(cr.error, /Waiting: what the copy filled can't be read from Aster yet/);
});

test('Aster: a close that takes only part of the copy keeps its stop-loss and closes the rest next', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = Number(s.positions.ETHUSDT.positionAmt);
  s.positions.ETHUSDT.positionAmt = String(copied + 1); // 1 ETH of the user's own
  s.partial = true; // the next close fills half
  s.held[s.leader] = [];
  let n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const deletes = () => s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');
  assert.equal(deletes().length, 0, 'its stop-loss stays while part of the copy is open');
  const { rows: cs } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close' ORDER BY created_at`);
  assert.equal(cs.length, 2);
  assert.equal(cs[0].status, 'done'); assert.match(cs[0].error, /the rest is being closed next/);
  assert.equal(cs[1].status, 'queued'); assert.equal(cs[1].close_of, cs[0].close_of);
  n = s.sent.length;
  await auto.tick();
  const rest = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(rest.length, 1);
  assert.ok(Math.abs(Number(rest[0].p.quantity) - (copied - Number(cs[0].result[0].executedQty))) < 1e-9, 'only what is left of the copy');
  assert.equal(deletes().length, 1, 'its stop-loss cancelled once all of it is closed');
  assert.equal(Number(s.positions.ETHUSDT.positionAmt), 1, 'the user\'s own ETH stays');
});

test('Aster: an order Aster answered but RektBull couldn\'t record is unknown, read back with its stop-loss kept', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  const tx = s.db.tx;
  let txs = 0; // the grant is held while the order is sent (db.holdTx); this one records it
  s.db.tx = async () => { ++txs; throw new Error('connection terminated'); };
  try { await auto.tick(); } finally { s.db.tx = tx; }
  let { rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]);
  assert.equal(txs, 1);
  assert.equal(r.status, 'unknown', 'never taken as not sent'); assert.match(r.error, /couldn't be recorded/);
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET');
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [i.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]));
  assert.equal(r.status, 'done'); assert.ok(Number(r.filled_usd) > 90);
  assert.ok(r.result.some(x => x.exit && String(x.orderId) === String(stop.orderId)), 'its stop-loss still known, to cancel when the copy closes');
});

test('Aster: an opening Aster didn\'t settle stays unknown when the hold then fails to end (#216 review)', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  // Aster's answer says nothing of what filled (it did fill), and the order can't be read back just then.
  s.answer = 'ack'; s.queryDown = true;
  const holdTx = s.db.holdTx;
  let ended = 0; // the hold's transaction runs, then fails as it ends (its COMMIT)
  s.db.holdTx = fn => holdTx(async (c, alive) => { const out = await fn(c, alive); ++ended; throw new Error('connection terminated'); });
  try { await auto.tick(); } finally { s.db.holdTx = holdTx; s.queryDown = false; }
  assert.equal(ended, 1);
  let { rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]);
  assert.equal(r.status, 'unknown', 'it may have filled: never taken as failed'); assert.match(r.error, /No clear answer from Aster \(connection terminated\)/);
  // Read back later, it's what it filled, counted against the day.
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [i.id]);
  await auto.reconcile();
  ({ rows: [r] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [i.id]));
  assert.equal(r.status, 'done'); assert.ok(Number(r.filled_usd) > 90);
});

test('Aster: a copy\'s close waits, not fails, while Aster can\'t be read', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  s.failQuery = String(stop.orderId); // the copy's stop-loss can't be read
  s.held[s.leader] = [];
  let n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const closes = () => s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(closes().length, 0);
  let { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'queued'); assert.match(c.error, /Waiting: what the copy filled couldn't be read from Aster/); assert.ok(c.tried_at);
  s.failQuery = null;
  n = s.sent.length;
  await auto.tick();
  assert.equal(closes().length, 1, 'sent once Aster can be read');
  ({ rows: [c] } = await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [c.id]));
  assert.equal(c.status, 'done');
});

test('Aster: a copy whose stop-loss partly filled is closed only by what is left of it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = Number(s.positions.ETHUSDT?.positionAmt);
  assert.ok(copied > 0, 'the copy opened');
  // The copy's stop-loss triggered and filled only part; the user then bought 1 ETH more themselves.
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  const part = Math.round(copied / 2 * 1000) / 1000;
  Object.assign(stop, { status: 'PARTIALLY_FILLED', executedQty: String(part) });
  s.positions.ETHUSDT.positionAmt = String(copied - part + 1);
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  const closes = s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true');
  assert.equal(closes.length, 1);
  assert.ok(Math.abs(Number(closes[0].p.quantity) - (copied - part)) < 1e-9, 'only what the stop-loss left of the copy');
  assert.ok(Math.abs(Number(s.positions.ETHUSDT.positionAmt) - 1) < 1e-9, 'the user\'s own ETH stays');
  // The rest of the stop-loss is cancelled: left resting, it could close the user's own 1 ETH.
  assert.equal(stop.status, 'CANCELED');
});

test('Aster: a copy its own stop-loss already used up is not closed again, and what rests of the stop-loss is cancelled', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
  await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
  s.held[s.leader] = [hlPos('ETH', 1, 3000)];
  await copy.watch(s.leader); await auto.tick();
  const copied = Number(s.positions.ETHUSDT?.positionAmt);
  // The stop-loss filled all of the copy but still shows part of its order resting; the user holds 1 ETH of their own.
  const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
  Object.assign(stop, { status: 'PARTIALLY_FILLED', executedQty: String(copied) });
  s.positions.ETHUSDT.positionAmt = '1';
  s.held[s.leader] = [];
  const n = s.sent.length;
  await copy.watch(s.leader); await auto.tick();
  assert.equal(s.sent.slice(n).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST').length, 0, 'the user\'s own ETH isn\'t touched');
  assert.equal(stop.status, 'CANCELED', 'what rests of it can\'t close the user\'s own ETH later');
  const { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close'`);
  assert.equal(c.status, 'failed'); assert.match(c.error, /already closed by its own stop-loss/);
  assert.ok(c.result.some(x => x.exit && x.cancelled), 'the cancel is recorded');
});

test('Aster: a read-back signs no cancel once the user has stopped automatic trading, or while RektBull has paused it', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const adminStops = require('../src/admin/stops');
  for (const how of ['revoked', 'paused']) {
    const s = await setup(t, { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null });
    await copy.follow(s.acct, { leader: s.leader, venue: 'aster', trade_usd: 100, max_leverage: 3, stop_loss_pct: 5 });
    s.held[s.leader] = [hlPos('ETH', 1, 3000)];
    await copy.watch(s.leader); await auto.tick();
    s.positions.ETHUSDT.positionAmt = String(Number(s.positions.ETHUSDT.positionAmt) + 1); // 1 ETH of the user's own
    s.answer = 'lost';
    s.held[s.leader] = [];
    await copy.watch(s.leader); await auto.tick();
    s.answer = 'result';
    let { rows: [c] } = await s.db.query(`SELECT * FROM aster_auto_intents WHERE side = 'close' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(c.status, 'unknown');
    if (how === 'revoked') await auto.revoke(s.acct);
    else await adminStops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' });
    t.after(() => adminStops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' }).catch(() => {}));
    await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]);
    const stop = Object.values(s.orders).find(o => o.type === 'STOP_MARKET' && o.symbol === 'ETHUSDT');
    const n = s.sent.length;
    await auto.reconcile();
    assert.equal(s.sent.slice(n).filter(x => x.method !== 'GET').length, 0, `${how}: nothing is signed but reads`);
    assert.equal(stop.status, 'NEW');
    ({ rows: [c] } = await s.db.query('SELECT status, result, error FROM aster_auto_intents WHERE id = $1', [c.id]));
    assert.equal(c.status, 'done', 'what it did is still recorded');
    assert.ok(c.result.some(x => x.not_cancelled?.includes(String(stop.orderId))));
    assert.match(c.error, /couldn't be cancelled: cancel it on the Aster page/);
    if (how === 'paused') await adminStops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
  }
});
