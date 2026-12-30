/**
 * The second audit of Aster automatic and copy trading (AS2-1 to AS2-4), against Postgres (TEST_DATABASE_URL) and the
 * stand-in Aster of test/helpers/asterStandIn.js. Each test failed before its fix:
 *   - AS2-1: a filled open whose stop-loss couldn't be placed (no answer, refused, or the open's own answer lost) has it
 *     placed by the next passes (restoreExits), read back by client order id first so none is sent twice; handed back
 *     to the user, and told, when it can't be (the grant ended, the position reduced since, 30 minutes);
 *   - AS2-2: a copy's close whose stop-loss couldn't be cancelled has the cancel sent again by the next passes;
 *   - AS2-3: a position can be closed in a market new terms no longer cover;
 *   - AS2-4: a stop-loss the position's liquidation would come first is brought in to just inside it (src/lib/liqStop.js),
 *     on Aster and on Hyperliquid.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
const { WRAP_KEY } = require('./helpers/fakeKms');
const { BUILDER, IPS, setup, limitOrders, stops } = require('./helpers/asterStandIn');
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001', HL_COPY_ENABLED: 'true', HL_NETWORK: 'testnet',
});
const auto = require('../src/aster/auto');
const liqStop = require('../src/lib/liqStop');

const skip = !DB && 'set TEST_DATABASE_URL to run';
const LIMITS = { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null };
const row = async (s, id) => (await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [id])).rows[0];
const due = (s, id) => s.db.query(`UPDATE aster_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [id]);
const heldStops = s => Object.values(s.orders).filter(o => o.type === 'STOP_MARKET');
const cancels = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');

test.after(() => DB && require('../src/config/db').getPool().end());

test('AS2-4: a stop-loss past the liquidation price is brought in to just inside it; one inside is left as asked', () => {
  // Long from 100, liquidated at 90: a stop at 85 never fires; at most 90% of the way to it, so 91.
  assert.equal(liqStop.stopInside(85, { entry: 100, liq: 90, long: true }), 91);
  assert.equal(liqStop.stopInside(91.5, { entry: 100, liq: 90, long: true }), null);
  // Short from 100, liquidated at 110: a stop at 112 is brought in to 109.
  assert.equal(liqStop.stopInside(112, { entry: 100, liq: 110, long: false }), 109);
  assert.equal(liqStop.stopInside(105, { entry: 100, liq: 110, long: false }), null);
  // No liquidation price to compare with (unread, none, or not on the stop's side): left as asked.
  for (const liq of [null, 0, 120]) assert.equal(liqStop.stopInside(85, { entry: 100, liq, long: true }), null);
});

test('AS2-4: Hyperliquid brings a stop-loss in to just inside the position\'s liquidation price', () => {
  const hlAuto = require('../src/hyperliquid/auto');
  const intent = { id: '00000000-0000-4000-8000-000000000001', side: 'long', stop_loss_pct: 15, take_profit_pct: null };
  const m = { asset: 1, sz_decimals: 2 };
  const notes = [];
  const [sl] = hlAuto._exitOrders(intent, m, 3000, '0.1', ['sl'], { liq: 2800, notes });
  assert.equal(sl.t.trigger.triggerPx, '2820', 'not 2550, past the liquidation at 2800');
  assert.match(notes[0], /placed at 2820, not 2550: at 2550 the position's liquidation \(at 2800\) would come first/);
  const [asked] = hlAuto._exitOrders(intent, m, 3000, '0.1', ['sl'], { liq: 2000 });
  assert.equal(asked.t.trigger.triggerPx, '2550', 'inside the liquidation price: as asked');
});

test('AS2-4: Aster brings a stop-loss in to just inside the position\'s liquidation price', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.liq = { ETHUSDT: 2800 }; // a long filled at 3015 (the limit), liquidated at 2800
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 5, stop_loss_pct: 15 });
  await auto.tick();
  const [stop] = stops(s);
  assert.equal(stop.p.stopPrice, '2821.5', 'not 2562.7, past the liquidation at 2800');
  const r = await row(s, i.id);
  assert.equal(r.status, 'done'); assert.match(r.error, /stop-loss was placed at 2821\.5, not 2562\.7: at 2562\.7 the position's liquidation \(at 2800\) would come first/);
  // A stop the liquidation doesn't come before is placed as asked.
  s.liq = { BTCUSDT: 50000 };
  await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 5, stop_loss_pct: 10 });
  await auto.tick();
  assert.equal(stops(s).at(-1).p.stopPrice, '58792.5');
});

test('AS2-1: a stop-loss Aster didn\'t answer for is placed by the next pass, never sent twice', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true; // not taken, no answer
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  let r = await row(s, i.id);
  assert.equal(r.status, 'done'); assert.ok(r.exits_missing_since, 'marked for the next passes');
  assert.match(r.error, /isn't placed yet: RektBull is placing it/);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'STOP_MARKET').length, 0, 'Aster holds none');
  // Not before its retry time; then placed.
  s.exitDown = false;
  await auto.restoreExits();
  assert.equal(Object.values(s.orders).filter(o => o.type === 'STOP_MARKET').length, 0, 'not tried again at once');
  await due(s, i.id);
  await auto.restoreExits();
  r = await row(s, i.id);
  const held = Object.values(s.orders).filter(o => o.type === 'STOP_MARKET');
  assert.equal(held.length, 1); assert.equal(held[0].stopPrice, '2864.2');
  assert.deepEqual([stops(s).at(-1).p.reduceOnly, stops(s).at(-1).p.workingType, stops(s).at(-1).p.side], ['true', 'MARK_PRICE', 'SELL'], 'reduce-only, as at the open');
  assert.equal(r.exits_missing_since, null); assert.match(r.error, /stop-loss was placed after a delay/);
  assert.ok(r.result.some(x => x.exit === 'STOP_MARKET' && x.orderId), 'recorded with the open, so a copy\'s close cancels it');
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(stops(s).length, 2, 'once placed, never sent again (the first try got no answer)');
});

test('AS2-1: a stop-loss Aster took though its answer was lost is read back, not sent again', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.lostExit = true; // taken, its answer lost
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  assert.ok((await row(s, i.id)).exits_missing_since);
  await due(s, i.id);
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(stops(s).length, 1, 'read back by its client order id, not sent twice');
  assert.equal(r.exits_missing_since, null);
  assert.ok(r.result.some(x => x.exit === 'STOP_MARKET' && x.orderId && x.read_back));
  // The note that it's being placed is replaced (#264 review).
  assert.match(r.error, /stop-loss is placed: Aster took it though the answer was lost/); assert.doesNotMatch(r.error, /isn't placed yet/);
});

test('AS2-1: a stop-loss whose open\'s answer was lost is placed once the open is read back', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.answer = 'lost';
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'short', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [i.id]);
  s.answer = 'result';
  await auto.reconcile();
  assert.ok((await row(s, i.id)).exits_missing_since);
  await due(s, i.id);
  await auto.restoreExits();
  const placed = Object.values(s.orders).filter(o => o.type !== 'LIMIT').map(o => [o.type, o.side, o.stopPrice]);
  assert.deepEqual(placed.sort(), [['STOP_MARKET', 'BUY', '3134.2'], ['TAKE_PROFIT_MARKET', 'BUY', '2686.5']], 'both, from the fill price (2985)');
  assert.match((await row(s, i.id)).error, /stop-loss and take-profit were placed after a delay/);
});

test('AS2-1: missing exits are handed back to the user when they can\'t be placed', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const open = async () => {
    s.exitDown = true;
    const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 50, leverage: 3, stop_loss_pct: 5 });
    await auto.tick();
    s.exitDown = false;
    await due(s, i.id);
    return i;
  };
  // Aster refuses it: the user is told why.
  let i = await open();
  s.refuseExit = -2021;
  await auto.restoreExits();
  let r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null); assert.match(r.error, /stop-loss couldn't be placed: Aster: Order would immediately trigger\. Set it on the Aster page/);
  // The position was reduced since it opened: its exits would no longer match it.
  delete s.positions.ETHUSDT;
  i = await open();
  s.trades = [{ symbol: 'ETHUSDT', side: 'SELL', qty: '0.01', orderId: 999, time: Date.now(), id: 1 }];
  await auto.restoreExits();
  r = await row(s, i.id);
  assert.match(r.error, /reduced or closed since it opened/); assert.equal(heldStops(s).length, 0, 'none placed');
  s.trades = [];
  // Tried for 30 minutes.
  i = await open();
  await s.db.query(`UPDATE aster_auto_intents SET exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [i.id]);
  await auto.restoreExits();
  assert.match((await row(s, i.id)).error, /RektBull tried for 30 minutes\. Set it on the Aster page/);
  // The user stopped automatic trading first.
  i = await open();
  await auto.revoke(s.acct);
  await auto.restoreExits();
  r = await row(s, i.id);
  assert.match(r.error, /automatic trading ended for this account first/); assert.equal(r.exits_missing_since, null);
  assert.equal(heldStops(s).length, 0, 'nothing placed for any of them');
});

test('AS2-1: missing exits wait for a copy\'s close under way, and none is placed once it closed the copy', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await due(s, i.id);
  await auto.restoreExits();
  assert.ok((await row(s, i.id)).exits_missing_since, 'waits while the close is queued');
  await auto.execute(c);
  assert.equal((await row(s, c.id)).status, 'done');
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null); assert.match(r.error, /copy closed before its stop-loss was placed: none is needed now/);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'STOP_MARKET').length, 0);
});

test('AS2-2: a copy\'s stop-loss that couldn\'t be cancelled when it closed is cancelled by the next pass', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = Object.values(s.orders).filter(o => o.type === 'STOP_MARKET');
  s.cancelDown = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  let r = await row(s, c.id);
  assert.equal(r.status, 'done'); assert.ok(r.exits_missing_since);
  assert.match(r.error, /couldn't be cancelled: cancel it on the Aster page.*RektBull keeps trying for 30 minutes/);
  assert.equal(stop.status, 'NEW', 'still resting');
  // While RektBull has paused automatic trading, nothing is signed: it waits.
  s.cancelDown = false;
  const emergency = require('../src/admin/stops');
  await emergency.set('auto_trading', true, { wallet: '0xtest', reason: 'test' });
  await due(s, c.id);
  await auto.restoreExits();
  assert.equal(stop.status, 'NEW'); assert.ok((await row(s, c.id)).exits_missing_since);
  await emergency.set('auto_trading', false, { wallet: '0xtest', reason: 'test' });
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.equal(stop.status, 'CANCELED', 'cancelled by the next pass'); assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /cancelled after a delay/);
  assert.ok(cancels(s).length >= 2);
});

test('AS2-3: a position is closed in a market the grant\'s terms no longer cover; opens there are still refused', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  // New terms narrow the markets to ETHUSDT (as setTerms leaves the grant).
  await s.db.query(`UPDATE aster_auto_grants SET markets = ARRAY['ETHUSDT'] WHERE id = $1`, [s.grant.id]);
  await assert.rejects(auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3 }), err => err.code === 'market_not_allowed');
  const c = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  assert.equal((await row(s, c.id)).status, 'done');
  assert.equal(limitOrders(s).at(-1).p.reduceOnly, 'true'); assert.equal(s.positions.BTCUSDT, undefined, 'closed');
});

test('#264 review: no exit is restored once the copy\'s other exit has closed it, so the user\'s own position is never reduced', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']); // its stop-loss placed, its take-profit not
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDownFor = null;
  assert.ok((await row(s, i.id)).exits_missing_since);
  // The stop-loss fills in full; the user also holds 1 ETH of their own.
  const [stop] = heldStops(s);
  Object.assign(stop, { status: 'FILLED', executedQty: stop.origQty });
  s.positions.ETHUSDT.positionAmt = '1';
  await due(s, i.id);
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'no take-profit against the user\'s own ETH');
  assert.equal(r.exits_missing_since, null); assert.match(r.error, /own stop-loss or take-profit closed it before its take-profit was placed/);
});

test('#264 review: an exit recorded twice (its client id, then Aster\'s id once read back) is counted once when the copy closes', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.lostExit = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  await due(s, i.id);
  await auto.restoreExits(); // read back: recorded again, with Aster's order id
  const opened = Number((await row(s, i.id)).result.find(x => !x.exit).executedQty);
  // Its stop-loss fills 0.01 of it; the close then takes the rest, not the rest less 0.01 again.
  const [stop] = heldStops(s);
  Object.assign(stop, { status: 'PARTIALLY_FILLED', executedQty: '0.01' });
  s.positions.ETHUSDT.positionAmt = String(Math.round((opened - 0.01) * 1000) / 1000);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  assert.equal((await row(s, c.id)).status, 'done');
  assert.equal(limitOrders(s).at(-1).p.quantity, String(Math.round((opened - 0.01) * 1000) / 1000), 'the rest of the copy closed');
  assert.equal(stop.status, 'CANCELED', 'and the rest of its stop-loss cancelled once');
});

test('#264 review: a retry\'s client id is recorded before it\'s sent, protective, with the grant held (a revoke waits)', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  const usage = require('../src/providers/usage');
  const signerClient = require('../src/signer/client');
  const send = signerClient.asterSend;
  const protective = [];
  signerClient.asterSend = req => { if (String(req.purpose).startsWith('exits:')) protective.push(usage.isProtective()); return send(req); };
  t.after(() => { signerClient.asterSend = send; });
  let recorded = null; let revoking = null; let doneWhileSending = null;
  s.onPost = async () => { // as the retry reaches Aster
    recorded = (await row(s, i.id)).result.find(x => x.attempt);
    revoking = auto.revoke(s.acct);
    let done = false; revoking.then(() => { done = true; });
    await new Promise(r => setTimeout(r, 300));
    doneWhileSending = done;
  };
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(recorded?.clientOrderId, `sl1${i.id.replace(/-/g, '')}`, 'the new id was recorded before it was sent');
  assert.ok(protective.length > 0 && protective.every(Boolean), 'every read and send of the recovery is protective');
  assert.equal(doneWhileSending, false, 'the revoke waited for the stop-loss');
  assert.equal((await revoking).revoked, true);
  assert.equal(heldStops(s).length, 1, 'placed before the revoke took effect');
});

/* CodeRabbit's second review of #264 (6524557012). */

test('#264 review 2: an exit read twice keeps its later read, so a fill between the two reads is counted', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.lostExit = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  await due(s, i.id);
  await auto.restoreExits(); // read back: recorded again, under Aster's order id
  const opened = Number((await row(s, i.id)).result.find(x => !x.exit).executedQty);
  const [stop] = heldStops(s);
  Object.assign(stop, { status: 'PARTIALLY_FILLED', executedQty: '0.01' });
  // Read by its client id, then by Aster's id: it fills 0.01 more between the two.
  s.onQuery = async p => { if (p.orderId === String(stop.orderId) && stop.executedQty === '0.01') stop.executedQty = '0.02'; };
  const left = Math.round((opened - 0.02) * 1000) / 1000;
  s.positions.ETHUSDT.positionAmt = String(left + 1); // with 1 ETH of the user's own: the close isn't capped by the position
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  s.onQuery = null;
  assert.equal((await row(s, c.id)).status, 'done');
  assert.equal(limitOrders(s).at(-1).p.quantity, String(left), 'the rest of the copy, less the later fill');
});

test('#264 review 2: a stop-loss rounded inside the liquidation stays strictly inside it, or is left as asked with a note', { skip }, () => {
  // Aster: a long at 10, liquidation 9.2, a tick of 1: 90% of the way in is 9.28, rounded down to 9 (past the
  // liquidation); up, 10 (the entry). No tick lies between: left as asked, and the user told.
  const intent = { side: 'long', stop_loss_pct: 15 };
  const coarse = auto._exitTrigger(intent, 'STOP_MARKET', 10, { tick: '1' }, 9.2);
  assert.equal(coarse.stopPrice, '8');
  assert.match(coarse.note, /couldn't be brought in: no price the market allows lies between the position's liquidation \(at 9\.2\) and the entry/);
  // A finer tick: rounded up, towards the entry, never onto the liquidation.
  const fine = auto._exitTrigger(intent, 'STOP_MARKET', 10, { tick: '0.1' }, 9.2);
  assert.equal(fine.stopPrice, '9.3');
  assert.ok(Number(fine.stopPrice) > 9.2 && Number(fine.stopPrice) < 10);
  // A short: rounded down, towards the entry.
  const short = auto._exitTrigger({ side: 'short', stop_loss_pct: 15 }, 'STOP_MARKET', 10, { tick: '0.1' }, 10.8);
  assert.equal(short.stopPrice, '10.7');
  // Hyperliquid, CodeRabbit's case: entry 1.5, liquidation 1.4, szDecimals 5 (one decimal): 1.41 rounds to 1.4 (the
  // liquidation) or 1.5 (the entry). Left as asked, with the note.
  const hlAuto = require('../src/hyperliquid/auto');
  const notes = [];
  const hl = { id: '00000000-0000-4000-8000-000000000002', side: 'long', stop_loss_pct: 20, take_profit_pct: null };
  const [sl] = hlAuto._exitOrders(hl, { asset: 1, sz_decimals: 5 }, 1.5, '1', ['sl'], { liq: 1.4, notes });
  assert.equal(sl.t.trigger.triggerPx, '1.2');
  assert.match(notes[0], /couldn't be brought in: no price the market allows lies between the position's liquidation \(at 1\.4\) and the entry/);
  // CodeRabbit's follow-up: liquidation 1.39. Up is 1.5 (the entry), but down, 1.4, is strictly inside: that one.
  const notes2 = [];
  const [sl2] = hlAuto._exitOrders(hl, { asset: 1, sz_decimals: 5 }, 1.5, '1', ['sl'], { liq: 1.39, notes: notes2 });
  assert.equal(sl2.t.trigger.triggerPx, '1.4');
  assert.match(notes2[0], /^(?!.*couldn't be brought)/);
  // The same on Aster: a long at 10, liquidation 8.9, a tick of 1: 9.01 rounds up to 10 (the entry), down to 9, inside.
  assert.equal(auto._exitTrigger(intent, 'STOP_MARKET', 10, { tick: '1' }, 8.9).stopPrice, '9');
  // And a short at 10, liquidation 11.1: 10.99 rounds down to 10 (the entry), up to 11, inside.
  assert.equal(auto._exitTrigger({ side: 'short', stop_loss_pct: 15 }, 'STOP_MARKET', 10, { tick: '1' }, 11.1).stopPrice, '11');
});

test('#264 review 2: the exits are read again just before a missing one is placed: one that filled since leaves none to place', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDownFor = null;
  const [stop] = heldStops(s);
  // The stop-loss fills in full between recovery's first read of it and the read just before the take-profit is sent.
  let reads = 0;
  s.onQuery = async p => { if (p.orderId === String(stop.orderId) || s.orders[p.origClientOrderId] === stop) { if (++reads === 2) Object.assign(stop, { status: 'FILLED', executedQty: stop.origQty }); } };
  s.positions.ETHUSDT.positionAmt = '1'; // the user's own
  await due(s, i.id);
  await auto.restoreExits();
  s.onQuery = null;
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'no take-profit against the user\'s own ETH');
  assert.match((await row(s, i.id)).error, /own stop-loss or take-profit closed it before its take-profit was placed/);
});

test('#264 review 2: a retry still being sent when the copy closes is cancelled, and cancelled again until it can\'t arrive', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  await due(s, i.id);
  await auto.restoreExits(); // the retry gets no answer either: recorded, and possibly still on its way
  s.exitDownFor = null;
  const attempt = (await row(s, i.id)).result.find(x => x.attempt);
  assert.ok(attempt?.at, 'the retry is recorded with when it was sent');
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  let cr = await row(s, c.id);
  assert.equal(cr.status, 'done');
  // The retry is in what's cancelled, though Aster doesn't show it yet, and isn't taken as gone: cancelled again by the
  // next passes, as it may still arrive.
  assert.ok(cr.result.some(x => (x.not_cancelled || []).includes(attempt.clientOrderId)), JSON.stringify(cr.result));
  assert.ok(cr.exits_missing_since);
  // Once it can no longer arrive, Aster's "unknown order" means it's gone: done.
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT jsonb_agg(CASE WHEN e ? 'attempt' THEN e || jsonb_build_object('at', $2::bigint) ELSE e END) FROM jsonb_array_elements(result) e) WHERE id = $1`, [i.id, Date.now() - auto.ATTEMPT_SETTLE_MS - 1000]);
  await due(s, c.id);
  await auto.restoreExits();
  cr = await row(s, c.id);
  assert.equal(cr.exits_missing_since, null);
  assert.match(cr.error, /cancelled after a delay/);
});

test('#264 review 2: the grant hold is checked before each recovery request: lost, nothing more is sent', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  const db = require('../src/config/db');
  const real = db.holdTx;
  // The hold's connection is lost after the stop-loss is sent: the take-profit isn't.
  db.holdTx = fn => real(async (c, alive) => { let n = 0; return fn(c, async () => { if (++n > 2) throw new db.HoldLost(new Error('connection lost')); return alive(); }); });
  t.after(() => { db.holdTx = real; });
  await due(s, i.id);
  await auto.restoreExits();
  db.holdTx = real;
  assert.equal(heldStops(s).length, 1, 'the stop-loss, sent while the hold held');
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'nothing after the hold was lost');
  assert.ok((await row(s, i.id)).exits_missing_since, 'the take-profit is placed by a later pass');
});

test('#264 review 2: Hyperliquid reads the liquidation price for at most a few seconds before placing the exits', { skip }, async () => {
  const hlAuto = require('../src/hyperliquid/auto');
  const markets = require('../src/hyperliquid/markets');
  const real = markets.account;
  markets.account = () => new Promise(() => {}); // never answers
  try {
    const t0 = Date.now();
    assert.equal(await hlAuto._liqOf('0x' + '1'.repeat(40), 'ETH'), null);
    assert.ok(Date.now() - t0 < 5000);
    markets.account = async () => ({ positions_error: 'down' });
    assert.equal(await hlAuto._liqOf('0x' + '1'.repeat(40), 'ETH'), null);
    markets.account = async () => ({ positions: [{ coin: 'ETH', liquidation_px: 2100 }] });
    assert.equal(await hlAuto._liqOf('0x' + '1'.repeat(40), 'ETH'), 2100);
  } finally { markets.account = real; }
});

const posts = (s, type) => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === type).length;

test('#264 review 3: what the user sold before the open filled is their own: the open\'s missing exits are still placed', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  const entry = (await row(s, i.id)).result.find(x => !x.exit && Number(x.executedQty) > 0);
  // Queued ten minutes ago; the user sold some of their own ETH five minutes ago; the open filled a minute ago.
  await s.db.query(`UPDATE aster_auto_intents SET created_at = now() - interval '10 minutes' WHERE id = $1`, [i.id]);
  s.trades = [
    { symbol: 'ETHUSDT', id: 1, orderId: 777001, side: 'SELL', qty: '0.5', price: '3000', time: Date.now() - 5 * 60000 },
    { symbol: 'ETHUSDT', id: 2, orderId: Number(entry.orderId), side: 'BUY', qty: entry.executedQty, price: entry.avgPrice, time: Date.now() - 60000 },
  ];
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(heldStops(s).length, 1, 'placed: nothing reduced the position since the open filled');
  assert.match((await row(s, i.id)).error, /stop-loss was placed after a delay/);
});

test('#264 review 3: a position closed and opened again just before a missing exit is placed is another one: none is placed on it', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  const amt = s.positions.ETHUSDT.positionAmt;
  const db = require('../src/config/db');
  const real = db.holdTx;
  // The user closes it and opens the same again on the Aster page, just before the grant is held to place the exit.
  db.holdTx = fn => {
    db.holdTx = real;
    s.trades = [
      { symbol: 'ETHUSDT', id: 1, orderId: 777002, side: 'SELL', qty: amt, price: '3000', time: Date.now() },
      { symbol: 'ETHUSDT', id: 2, orderId: 777003, side: 'BUY', qty: amt, price: '3000', time: Date.now() },
    ];
    return real(fn);
  };
  t.after(() => { db.holdTx = real; });
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(heldStops(s).length, 0, 'no stop-loss from the old fill price on the new position');
  const r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /reduced or closed since it opened, so they would no longer match it/);
});

test('#264 review 3: a retry still on its way is waited for, never sent again under another id beside it', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  await due(s, i.id);
  await auto.restoreExits(); // the retry gets no answer: it may still reach Aster
  s.exitDownFor = null;
  const n = posts(s, 'TAKE_PROFIT_MARKET');
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(posts(s, 'TAKE_PROFIT_MARKET'), n, 'not sent again while the retry may still arrive');
  assert.ok((await row(s, i.id)).exits_missing_since, 'still to place');
  // Once it can no longer arrive, the next one is sent.
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT jsonb_agg(CASE WHEN e ? 'attempt' THEN e || jsonb_build_object('at', $2::bigint) ELSE e END) FROM jsonb_array_elements(result) e) WHERE id = $1`, [i.id, Date.now() - auto.ATTEMPT_SETTLE_MS - 1000]);
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(posts(s, 'TAKE_PROFIT_MARKET'), n + 1);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 1);
});

test('#264 review 3: a copy\'s close read back as filled marks its exits to cancel in the same write, so a stop between the two loses none', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = heldStops(s);
  s.answer = 'lost';
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  assert.equal((await row(s, c.id)).status, 'unknown');
  s.answer = 'result';
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]);
  // The service stops right after recording the close, before its copy's stop-loss is looked for.
  const db = require('../src/config/db');
  const real = db.query;
  let stopped = false;
  db.query = function (sql, ...rest) {
    if (!stopped && /^SELECT result FROM aster_auto_intents WHERE id = \$1/.test(sql)) { stopped = true; throw new Error('the service stopped'); }
    return real.call(this, sql, ...rest);
  };
  t.after(() => { db.query = real; });
  await auto.reconcile().catch(() => {});
  db.query = real;
  assert.ok(stopped);
  let r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.ok(r.exits_missing_since, 'marked in the same write: the next passes cancel its exits');
  assert.equal(stop.status, 'NEW');
  await due(s, c.id);
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.equal(stop.status, 'CANCELED', 'cancelled by the next pass');
  assert.equal(r.exits_missing_since, null);
  await due(s, c.id);
  await auto.restoreExits(); // nothing more to do
  assert.equal(cancels(s).length, 1);
});

test('#264 review 3: a brought-in stop-loss\'s note is kept when the take-profit after it fails', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.liq = { ETHUSDT: 2800 };
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 5, stop_loss_pct: 15, take_profit_pct: 10 });
  await auto.tick();
  const r = await row(s, i.id);
  assert.equal(stops(s)[0].p.stopPrice, '2821.5');
  assert.match(r.error, /stop-loss was placed at 2821\.5, not 2562\.7/);
  assert.match(r.error, /isn't placed yet: RektBull is placing it/);
});

test('#264 review 3: the liquidation price is read only for a stop-loss, and for at most a few seconds', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const reads = () => s.sent.filter(x => x.path === '/fapi/v3/positionRisk').length;
  let n = reads();
  await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, take_profit_pct: 10 });
  await auto.tick();
  const tpOnly = reads() - n;
  n = reads();
  await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  assert.equal(tpOnly, reads() - n - 1, 'a take-profit alone waits for no position read');
  // A position read that doesn't answer in time: the stop-loss is placed as asked, without waiting for it.
  s.onPost = p => { if (p.type === 'LIMIT') s.onPositions = () => new Promise(resolve => setTimeout(resolve, 5000)); };
  s.positions = {}; // the user closed those
  const t0 = Date.now();
  await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'short', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  assert.ok(Date.now() - t0 < 4500, `${Date.now() - t0} ms`);
  assert.equal(stops(s).at(-1).p.side, 'BUY');
  s.onPositions = null;
  await new Promise(resolve => setTimeout(resolve, 5000)); // the late read finishes before the next test
});

test('#264 review 4: a stop-loss that fills while the position and trades are read is counted: no take-profit against the user\'s own', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDownFor = null;
  const [stop] = heldStops(s);
  s.positions.ETHUSDT.positionAmt = '1'; // the user's own
  // The stop-loss fills in full as the position is read the second time (inside the grant hold).
  let reads = 0;
  s.onPositions = async () => { if (++reads === 2) Object.assign(stop, { status: 'FILLED', executedQty: stop.origQty }); };
  await due(s, i.id);
  await auto.restoreExits();
  s.onPositions = null;
  assert.equal(reads, 2);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'no take-profit against the user\'s own ETH');
  assert.match((await row(s, i.id)).error, /own stop-loss or take-profit closed it before its take-profit was placed/);
});

test('#264 review 4: a copy\'s close that finds no position cancels its exits, one a later pass placed too', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDownFor = null;
  await due(s, i.id);
  await auto.restoreExits(); // the take-profit placed by a later pass, under its attempt's id
  const tp = Object.values(s.orders).find(o => o.type === 'TAKE_PROFIT_MARKET');
  assert.ok(tp && tp.clientOrderId !== undefined);
  const [stop] = heldStops(s);
  delete s.positions.ETHUSDT; // the user closed it themselves; the exits still rest
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  const r = await row(s, c.id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /There is no ETHUSDT position to close/);
  assert.deepEqual([stop.status, tp.status], ['CANCELED', 'CANCELED'], 'neither can close a position the user opens later');
  assert.equal(r.exits_missing_since, null);
});

test('#264 review 4: a copy\'s close with nothing left to close marks its exits to cancel in the write that fails it', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const [stop] = heldStops(s);
  const tp = Object.values(s.orders).find(o => o.type === 'TAKE_PROFIT_MARKET');
  Object.assign(stop, { status: 'FILLED', executedQty: stop.origQty }); // the copy's own stop-loss closed it
  s.cancelDown = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  // The service stops right after the close is failed.
  const db = require('../src/config/db');
  const real = db.query;
  let stopNext = false;
  db.query = function (sql, params, ...rest) {
    if (stopNext) { stopNext = false; db.query = real; return Promise.reject(new Error('the service stopped')); }
    const out = real.call(this, sql, params, ...rest);
    if (/status = 'failed'/.test(String(sql)) && params?.[0] === c.id) stopNext = true;
    return out;
  };
  t.after(() => { db.query = real; });
  await auto.tick().catch(() => {});
  db.query = real;
  s.cancelDown = false;
  let r = await row(s, c.id);
  assert.equal(r.status, 'failed', r.error);
  assert.ok(r.exits_missing_since, 'marked in that same write');
  assert.equal(tp.status, 'NEW');
  await due(s, c.id);
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.equal(tp.status, 'CANCELED', 'cancelled by the next pass');
  assert.equal(r.exits_missing_since, null);
});

test('#264 review 4: a brought-in stop-loss\'s note is kept when only its take-profit is placed later', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.liq = { ETHUSDT: 2800 };
  s.exitDownFor = new Set(['TAKE_PROFIT_MARKET']);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 5, stop_loss_pct: 15, take_profit_pct: 10 });
  await auto.tick();
  s.exitDownFor = null;
  await due(s, i.id);
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /take-profit was placed after a delay/);
  assert.match(r.error, /stop-loss was placed at 2821\.5, not 2562\.7/, 'the page still shows the stop-loss as asked: the note stays');
});

test('#264 review 4: a close marked to sweep with no key left to read with is handed to the user after 30 minutes', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  // As if the service stopped before the sweep: its marker recorded, its exits not looked for yet.
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(result) e WHERE NOT (e ? 'sweep' OR e ? 'swept'))
      || '[{"exit": true, "sweep": true}]'::jsonb, exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [c.id]);
  // No key reads for the account any more: the grant ended, and its key's hour of reads is over.
  await s.db.query(`UPDATE aster_auto_grants SET status = 'revoked'`);
  await s.db.query(`UPDATE aster_agent_keys SET status = 'ended', reads_until = now() - interval '1 minute'`);
  await auto.restoreExits();
  const r = await row(s, c.id);
  assert.equal(r.exits_missing_since, null, 'handed back, not retried for ever');
  assert.match(r.error, /whether its stop-loss or take-profit is still resting couldn't be checked within 30 minutes: cancel it on the Aster page/);
});

test('#264 review 5: restoring both exits, one that fills as soon as it\'s placed leaves the other nothing to close', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  s.positions.ETHUSDT.positionAmt = '1'; // the user's own besides
  // The stop-loss fills in full as soon as it's placed, before the take-profit is sent.
  s.onExit = async o => { if (o.type === 'STOP_MARKET') Object.assign(o, { status: 'FILLED', executedQty: o.origQty }); };
  await due(s, i.id);
  await auto.restoreExits();
  s.onExit = null;
  assert.equal(heldStops(s).length, 1);
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'no take-profit against the user\'s own ETH');
});

test('#264 review 5: a copy\'s close that finds the position on the other side cancels the copy\'s exits', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const [stop] = heldStops(s);
  const tp = Object.values(s.orders).find(o => o.type === 'TAKE_PROFIT_MARKET');
  s.positions.ETHUSDT.positionAmt = '-2'; // the user turned it into a short of their own
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  const r = await row(s, c.id);
  assert.equal(r.status, 'failed'); assert.match(r.error, /position is a short, and the copy was a long/);
  assert.deepEqual([stop.status, tp.status], ['CANCELED', 'CANCELED'], 'neither can close a long the user opens later');
  assert.equal(s.positions.ETHUSDT.positionAmt, '-2', 'the user\'s short is left as it is');
});

test('#264 review 5: a copy closed in full is recorded, with its sweep marker, before its exits are cancelled', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.answer = 'result';
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = heldStops(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  let atCancel = null;
  s.onCancel = async () => { atCancel = await row(s, c.id); };
  await auto.tick();
  assert.ok(atCancel, 'a cancel was sent');
  assert.equal(atCancel.status, 'done', 'recorded first: a stop now leaves the next pass to cancel');
  assert.ok(atCancel.exits_missing_since && atCancel.result.some(x => x.sweep));
  const r = await row(s, c.id);
  assert.equal(stop.status, 'CANCELED');
  assert.equal(r.exits_missing_since, null);
});

test('#264 review 5: a resumed sweep cancels only with the grant held: a revoke meanwhile waits for it', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = heldStops(s);
  s.cancelDown = true; // the close's own cancel gets no answer
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  s.cancelDown = false;
  // As if the service stopped before the sweep: its marker recorded, its exits not looked for yet.
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(result) e WHERE NOT (e ? 'sweep' OR e ? 'swept' OR e ? 'not_cancelled'))
      || '[{"exit": true, "sweep": true}]'::jsonb, exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [c.id]);
  let revoking = null; let doneWhileSending = null;
  s.onCancel = async () => {
    revoking = auto.revoke(s.acct);
    let done = false; revoking.then(() => { done = true; });
    await new Promise(r => setTimeout(r, 300));
    doneWhileSending = done;
  };
  await auto.restoreExits();
  assert.ok(revoking, 'the sweep sent its cancel');
  assert.equal(doneWhileSending, false, 'the revoke waited for the cancel');
  assert.equal((await revoking).revoked, true);
  assert.equal(stop.status, 'CANCELED');
});

test('#264 review 6: a restored stop-loss brought inside the liquidation that fills at once keeps its note', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.liq = { ETHUSDT: 2800 };
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 5, stop_loss_pct: 15, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  s.onExit = async o => { if (o.type === 'STOP_MARKET') Object.assign(o, { status: 'FILLED', executedQty: o.origQty }); };
  await due(s, i.id);
  await auto.restoreExits();
  s.onExit = null;
  const r = await row(s, i.id);
  assert.match(r.error, /stop-loss was placed at 2821\.5, not 2562\.7: at 2562\.7 the position's liquidation \(at 2800\) would come first/);
  assert.match(r.error, /before its take-profit was placed: none is needed now/);
  assert.doesNotMatch(r.error, /before its stop-loss/, 'the stop-loss was placed');
});

test('#264 review 6: a sweep never looked for within 30 minutes sends nothing: the user is told', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = heldStops(s);
  s.cancelDown = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  s.cancelDown = false;
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(result) e WHERE NOT (e ? 'sweep' OR e ? 'swept' OR e ? 'not_cancelled'))
      || '[{"exit": true, "sweep": true}]'::jsonb, exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [c.id]);
  const before = cancels(s).length;
  await auto.restoreExits();
  assert.equal(cancels(s).length, before, 'no cancel after the 30 minutes');
  assert.equal(stop.status, 'NEW');
  const r = await row(s, c.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /couldn't be checked within 30 minutes: cancel it on the Aster page if it is/);
});

test('#264 review 7: a hold lost while a recovery request\'s key and terms are read sends nothing', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  const db = require('../src/config/db');
  const keys = require('../src/aster/agentKeys');
  const realHold = db.holdTx; const realKey = keys.keyFor;
  let lost = false;
  // The hold's connection is lost while the stop-loss's own key is read, after the hold was last checked.
  keys.keyFor = (g, o) => { if (!o?.read) lost = true; return realKey(g, o); };
  db.holdTx = fn => realHold(async (c, alive) => fn(c, async () => { if (lost) throw new db.HoldLost(new Error('connection lost')); return alive(); }));
  t.after(() => { db.holdTx = realHold; keys.keyFor = realKey; });
  await due(s, i.id);
  await auto.restoreExits();
  db.holdTx = realHold; keys.keyFor = realKey;
  assert.ok(lost, 'the stop-loss\'s key was read');
  assert.equal(heldStops(s).length, 0, 'nothing handed to the signing service once the hold was lost');
  assert.ok((await row(s, i.id)).exits_missing_since, 'placed by a later pass');
});

test('#264 review 7: a stop-loss brought in from the buffer before the liquidation says so, not that it would never fire', () => {
  const long = { entry: 3000, liq: 2800, long: true };
  // 2810 is before the liquidation, but within its last tenth (2820 to 2800): brought in, and the note says why.
  assert.equal(liqStop.stopInside(2810, long), 2820);
  assert.equal(liqStop.past(2810, long), false);
  assert.match(liqStop.broughtIn(2810, 2820, 2800, true), /placed at 2820, not 2810: 2810 is within the last 10% of the way from the entry to the position's liquidation \(at 2800\), where a stop that triggers may not close the position before the liquidation does\./);
  assert.doesNotMatch(liqStop.broughtIn(2810, 2820, 2800, true), /never trigger/);
  // Past it: never fires.
  assert.match(liqStop.broughtIn(2550, 2820, 2800, true), /at 2550 the position's liquidation \(at 2800\) would come first, so the stop would never trigger/);
  assert.match(liqStop.broughtIn(2800, 2820, 2800, true), /never trigger/, 'at it');
  // A short: the liquidation above.
  assert.match(liqStop.broughtIn(108, 109, 110, false), /108 is within the last 10%/);
  assert.match(liqStop.broughtIn(112, 109, 110, false), /never trigger/);
  // No room: placed as asked, said as it is.
  assert.match(liqStop.noRoom(2810, 2800, true), /placed as asked, at 2810, where it may not close the position before the liquidation does/);
  assert.match(liqStop.noRoom(2550, 2800, true), /placed as asked, at 2550, where the liquidation comes first/);
  const hlAuto = require('../src/hyperliquid/auto');
  const notes = [];
  hlAuto._exitOrders({ id: '00000000-0000-4000-8000-000000000001', side: 'long', stop_loss_pct: 6.5, take_profit_pct: null }, { asset: 1, sz_decimals: 2 }, 3000, '0.1', ['sl'], { liq: 2800, notes });
  assert.match(notes[0], /placed at 2820, not 2805: 2805 is within the last 10%/);
});

/* CodeRabbit's eighth review of #264 (6535269254). */

test('#264 review 8: a stop-loss brought in past the mark is placed as asked where that still waits, and the user told', { skip }, () => {
  // Aster: a long from 3000, liquidated at 2800; asked at 2805 (6.5%), brought in to 2820. With the mark at 2810, 2820
  // would trigger at once (Aster refuses it), where 2805 still waits: placed as asked.
  const intent = { side: 'long', stop_loss_pct: 6.5 };
  const t = auto._exitTrigger(intent, 'STOP_MARKET', 3000, { tick: '0.1', mark: 2810 }, 2800);
  assert.equal(t.stopPrice, '2805');
  assert.match(t.note, /couldn't be brought in: the price \(2810\) is already past where it would be brought to \(2820\), so it was placed as asked, at 2805, where it may not close the position before the liquidation does/);
  // The mark above both: brought in, as before. Below both: brought in too (neither waits; recovery says it passed).
  assert.equal(auto._exitTrigger(intent, 'STOP_MARKET', 3000, { tick: '0.1', mark: 2990 }, 2800).stopPrice, '2820');
  assert.equal(auto._exitTrigger(intent, 'STOP_MARKET', 3000, { tick: '0.1', mark: 2801 }, 2800).stopPrice, '2820');
  // A short from 3000, liquidated at 3200: asked 3195, brought in to 3180, the mark at 3190.
  const s = auto._exitTrigger({ side: 'short', stop_loss_pct: 6.5 }, 'STOP_MARKET', 3000, { tick: '0.1', mark: 3190 }, 3200);
  assert.equal(s.stopPrice, '3195');
  assert.match(s.note, /already past where it would be brought to \(3180\)/);
  // Hyperliquid the same.
  const hlAuto = require('../src/hyperliquid/auto');
  const notes = [];
  const [sl] = hlAuto._exitOrders({ id: '00000000-0000-4000-8000-000000000003', side: 'long', stop_loss_pct: 6.5, take_profit_pct: null }, { asset: 1, sz_decimals: 2, mark_px: 2810 }, 3000, '0.1', ['sl'], { liq: 2800, notes });
  assert.equal(sl.t.trigger.triggerPx, '2805');
  assert.match(notes[0], /already past where it would be brought to \(2820\), so it was placed as asked, at 2805/);
});

test('#264 review 8: a missing exit for what\'s left under Aster\'s lot size says so, never that it\'s still being placed', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  assert.match((await row(s, i.id)).error, /RektBull is placing it/);
  s.positions.ETHUSDT.positionAmt = '0.0004'; // under the 0.001 lot size
  await due(s, i.id);
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(heldStops(s).length, 0, 'nothing can be placed for it');
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /What's left of the copy \(0\.0004\) is less than Aster's smallest ETHUSDT order \(0\.001\), so its stop-loss couldn't be placed for it/);
});

test('#264 review 8: queued closes are sent before missing exits are restored (one account\'s recovery never holds up another\'s close)', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const b = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3 });
  await auto.tick();
  s.exitDown = true;
  const e = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  s.exitDown = false;
  await due(s, e.id);
  await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'close' }, { closeOf: b.id });
  const from = s.sent.length;
  await auto.tick();
  const sent = s.sent.slice(from);
  const close = sent.findIndex(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.symbol === 'BTCUSDT');
  const stop = sent.findIndex(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type === 'STOP_MARKET');
  assert.ok(close >= 0 && stop >= 0, 'both sent');
  assert.ok(close < stop, 'the close first');
});

test('#264 review 8: a copy\'s close left unknown says its copy\'s stop-loss or take-profit may still rest', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  // Sent, then the service stopped before recording it.
  await s.db.query(`UPDATE aster_auto_intents SET status = 'sending', created_at = now() - interval '11 minutes' WHERE id = $1`, [c.id]);
  await auto.tick();
  const r = await row(s, c.id);
  assert.equal(r.status, 'unknown');
  assert.match(r.error, /trade service stopped while sending this.*If it closed the copy, the copy's stop-loss or take-profit may still be resting on Aster: .*cancel it on the Aster page, or it could close part of your own ETHUSDT position\./);
  // An open left unknown isn't told that.
  const o = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3 });
  await s.db.query(`UPDATE aster_auto_intents SET status = 'sending', created_at = now() - interval '11 minutes' WHERE id = $1`, [o.id]);
  await auto.tick();
  assert.doesNotMatch((await row(s, o.id)).error, /If it closed the copy/);
});

test('#264 review 8: a position closed and opened again while the first missing exit is placed gets no second one', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  const amt = s.positions.ETHUSDT.positionAmt;
  // As the stop-loss is placed, the user closes the position and opens the same again on the Aster page.
  s.onExit = async o => {
    if (o.type !== 'STOP_MARKET') return;
    s.onExit = null;
    s.trades = [
      { symbol: 'ETHUSDT', id: 1, orderId: 777012, side: 'SELL', qty: amt, price: '3000', time: Date.now() },
      { symbol: 'ETHUSDT', id: 2, orderId: 777013, side: 'BUY', qty: amt, price: '3000', time: Date.now() },
    ];
  };
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(heldStops(s).length, 1, 'the stop-loss, placed before the change');
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 0, 'no take-profit from the old fill on the new position');
  const r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /Its stop-loss was placed, but the position changed while the rest was being placed: check on the Aster page/);
  assert.match(r.error, /take-profit couldn't be placed: the position was reduced or closed since it opened/);
  assert.doesNotMatch(r.error, /though the answer was lost/);
});

test('#264 review 8: a missing exit\'s attempt is timed from just before its own hand-off, not from before the reads', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  // The reads inside the hold take long: the take-profit's attempt is recorded only once they're done. (20 seconds, inside
  // the pass's recovery time, RECOVERY_MS: past that the take-profit is left to the next pass, #268 review 3.)
  let reads = 0; const real = Date.now;
  t.after(() => { Date.now = real; });
  s.onPositions = async () => { if (++reads === 2) { const at = real() + 20000; Date.now = () => at; } };
  await due(s, i.id);
  const start = real();
  await auto.restoreExits();
  s.onPositions = null;
  const tp = (await row(s, i.id)).result.find(x => x.exit === 'TAKE_PROFIT_MARKET' && x.attempt);
  assert.ok(tp, 'recorded');
  assert.ok(Number(tp.at) >= start + 20000, 'timed after the reads, so it counts as on its way for the whole time it may be sent');
});

test('#264 review 8: a resumed sweep whose 30 minutes run out while it reads sends no cancel', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const [stop] = heldStops(s);
  s.cancelDown = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' }, { closeOf: i.id });
  await auto.tick();
  s.cancelDown = false;
  await s.db.query(`UPDATE aster_auto_intents SET result = (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(result) e WHERE NOT (e ? 'sweep' OR e ? 'swept' OR e ? 'not_cancelled'))
      || '[{"exit": true, "sweep": true}]'::jsonb, exits_missing_since = now() - interval '29 minutes 50 seconds' WHERE id = $1`, [c.id]);
  // Just inside the 30 minutes when it starts; past them by the time the exits are read.
  const real = Date.now;
  t.after(() => { Date.now = real; });
  s.onQuery = async () => { s.onQuery = null; const at = real() + 20000; Date.now = () => at; };
  const before = cancels(s).length;
  await auto.restoreExits();
  Date.now = real;
  assert.equal(cancels(s).length, before, 'nothing sent past the 30 minutes');
  assert.equal(stop.status, 'NEW');
  // The next pass, past the 30 minutes: the user is told.
  await s.db.query(`UPDATE aster_auto_intents SET exits_missing_since = now() - interval '31 minutes' WHERE id = $1`, [c.id]);
  await auto.restoreExits();
  assert.equal(cancels(s).length, before);
  const r = await row(s, c.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /couldn't be cancelled: cancel it on the Aster page/);
});

/* CodeRabbit's ninth review of #264. */

test('#264 review 9: a read Aster refuses while missing exits are restored is tried again next pass, never taken for an exit refused', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  // The position read inside the hold, just before the first exit, is refused (a clock out of Aster's window).
  let reads = 0;
  s.onPositions = async () => (++reads === 2 ? { status: 400, data: { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' } } : null);
  await due(s, i.id);
  await auto.restoreExits();
  s.onPositions = null;
  let r = await row(s, i.id);
  assert.ok(r.exits_missing_since, 'still to be restored');
  assert.equal(heldStops(s).length, 0, 'nothing placed this pass');
  assert.doesNotMatch(r.error || '', /couldn't be placed/);
  await due(s, i.id);
  await auto.restoreExits();
  r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.equal(heldStops(s).length, 1, 'placed on the next pass');
  assert.equal(Object.values(s.orders).filter(o => o.type === 'TAKE_PROFIT_MARKET').length, 1);
});

test('#264 review 9: an exit Aster rate-limits as it\'s sent is tried again next pass, never taken for a refusal', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true;
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  s.limitExit = true;
  await due(s, i.id);
  await auto.restoreExits();
  assert.equal(s.limitExit, false, 'the stop-loss was sent and rate-limited');
  let r = await row(s, i.id);
  assert.ok(r.exits_missing_since, 'still to be restored');
  assert.doesNotMatch(r.error || '', /couldn't be placed/);
  // Once its attempt has had its time to settle (read back: not taken), it's sent again.
  const real = Date.now; const later = real() + 3 * 60000;
  Date.now = () => later; t.after(() => { Date.now = real; });
  await due(s, i.id);
  await auto.restoreExits();
  r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.equal(heldStops(s).length, 1, 'placed on the next pass');
});
