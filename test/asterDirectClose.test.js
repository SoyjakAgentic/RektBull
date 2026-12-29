/**
 * A close the user asks for directly through Aster automatic trading (POST /v1/aster/auto/orders, side close), against
 * Postgres (TEST_DATABASE_URL) and the stand-in Aster of test/helpers/asterStandIn.js. Once it closes the whole position,
 * the stop-losses and take-profits of the automatic opens it closed (the user's own and the ones RektBull decided, as a
 * copy's) are cancelled, as a copy's close cancels its copy's: left resting, they could close part of a position the user
 * opens later. One that takes only part of the position leaves them. Each test failed before the fix (#264 review 6's
 * finding, left for its own PR).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
const { WRAP_KEY } = require('./helpers/fakeKms');
const { BUILDER, IPS, setup } = require('./helpers/asterStandIn');
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', PUBLIC_URL: 'https://rektbull.test', DATABASE_URL: DB || '',
  ASTER_ENABLED: 'true', ASTER_AUTO_ENABLED: 'true', ASTER_AGENT_IP_WHITELIST: IPS, KMS_AGENT_WRAP_KEY: WRAP_KEY,
  ASTER_BUILDER_ADDRESS: BUILDER, ASTER_BUILDER_FEE_RATE: '0.0001', HL_COPY_ENABLED: 'true', HL_NETWORK: 'testnet',
});
const auto = require('../src/aster/auto');

const skip = !DB && 'set TEST_DATABASE_URL to run';
const LIMITS = { max_trade_usd: 200, max_day_usd: 1000, max_leverage: 5, markets: null };
const row = async (s, id) => (await s.db.query('SELECT * FROM aster_auto_intents WHERE id = $1', [id])).rows[0];
const due = (s, id) => s.db.query(`UPDATE aster_auto_intents SET exits_missing_since = now() - interval '2 minutes' WHERE id = $1`, [id]);
// An open's exits as the stand-in Aster holds them, by the order ids the open recorded (Aster sees the signing service's ids).
const exitsOf = async (s, id) => {
  const ids = new Set(((await row(s, id)).result || []).filter(x => x.exit && x.orderId).map(x => String(x.orderId)));
  return Object.values(s.orders).filter(o => o.type !== 'LIMIT' && ids.has(String(o.orderId)));
};
const statuses = async (s, ...ids) => (await Promise.all(ids.map(id => exitsOf(s, id)))).flat().map(o => o.status);
const cancels = s => s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'DELETE');

test.after(() => DB && require('../src/config/db').getPool().end());

/** Two automatic longs in ETHUSDT with exits (the user's own, and one RektBull decided), and one in BTCUSDT. */
async function opened(s) {
  const mine = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const decided = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 }, { source: 'agent' });
  await auto.tick();
  const other = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  for (const i of [mine, decided, other]) assert.equal((await row(s, i.id)).status, 'done');
  assert.equal((await exitsOf(s, mine.id)).length, 2); assert.equal((await exitsOf(s, decided.id)).length, 1);
  return { mine, decided, other };
}

test('a direct close of the whole position cancels the exits of the automatic opens it closed, and no others', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided, other } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  const r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.equal(s.positions.ETHUSDT, undefined, 'the whole position closed');
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED'],
    'none left to close part of a long the user opens later');
  assert.deepEqual(await statuses(s, other.id), ['NEW'], 'another market\'s position keeps its stop-loss');
  assert.ok(r.result.some(x => x.covers?.side === 'long') && r.result.some(x => x.swept));
  assert.equal(r.exits_missing_since, null);
  assert.equal(r.error, null, 'nothing for the user to do');
});

test('a direct close that takes only part of the position leaves the exits: they protect what\'s left', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  s.partial = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  const r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.ok(Number(s.positions.ETHUSDT.positionAmt) > 0, 'part of the long is left');
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['NEW', 'NEW', 'NEW']);
  assert.equal(cancels(s).length, 0);
  assert.ok(!r.result.some(x => x.sweep), 'nothing to sweep');
  assert.equal(r.exits_missing_since, null);
});

test('a direct close whose answer was lost says the exits may rest, and cancels them once it\'s read back as filled', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  s.answer = 'lost';
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  let r = await row(s, c.id);
  assert.equal(r.status, 'unknown');
  assert.match(r.error, /If it closed the whole position, a stop-loss or take-profit RektBull placed on it may still be resting on Aster: .*cancel it on the Aster page, or it could close part of a ETHUSDT position you open later\./);
  assert.deepEqual(await statuses(s, mine.id), ['NEW', 'NEW'], 'not cancelled before the close is known');
  s.answer = 'result';
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]); // read back once it's had time
  await auto.reconcile();
  r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.ok(r.exits_missing_since && r.result.some(x => x.sweep), 'marked in the write that records it');
  await auto.restoreExits(); // the pass's recovery, after its queued closes (#268 review)
  r = await row(s, c.id);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
  assert.equal(r.exits_missing_since, null);
});

test('what a direct close covers is recorded before it\'s sent: a stop while sending still leaves its exits to the read-back', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  let atPost = null;
  s.onPost = async () => { atPost = await row(s, c.id); };
  s.answer = 'lost';
  await auto.tick();
  assert.equal(atPost?.status, 'sending');
  assert.ok(atPost.result.some(x => x.exit && x.covers?.side === 'long' && x.covers.before), 'recorded before the hand-off');
  // The service stopped while sending it: the row as it was when the close went out.
  await s.db.query(`UPDATE aster_auto_intents SET status = 'sending', result = $2, error = NULL, created_at = now() - interval '11 minutes' WHERE id = $1`,
    [c.id, JSON.stringify(atPost.result)]);
  s.answer = 'result';
  await auto.tick(); // left unknown
  let r = await row(s, c.id);
  assert.equal(r.status, 'unknown');
  assert.match(r.error, /trade service stopped while sending this.*If it closed the whole position, a stop-loss or take-profit RektBull placed on it may still be resting/);
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]);
  await auto.reconcile(); // read back from Aster
  await auto.restoreExits(); // then the pass's recovery sweeps it
  r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.deepEqual(await statuses(s, mine.id), ['CANCELED', 'CANCELED']);
});

test('a direct close whose cancel gets no answer keeps trying, and tells the user once they\'re cancelled', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine } = await opened(s);
  s.cancelDown = true;
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  let r = await row(s, c.id);
  assert.equal(r.status, 'done'); assert.ok(r.exits_missing_since);
  assert.match(r.error, /Your ETHUSDT position was closed, but a stop-loss or take-profit RektBull placed on it couldn't be cancelled: cancel it on the Aster page, or it could close part of a ETHUSDT position you open later\. RektBull keeps trying for 30 minutes\./);
  s.cancelDown = false;
  await due(s, c.id);
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.deepEqual(await statuses(s, mine.id), ['CANCELED', 'CANCELED']);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /Your ETHUSDT position was closed, and the stop-loss and take-profit RektBull placed on it were cancelled after a delay\./);
});

test('a later direct close reads back only the opens since the last one that swept', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const first = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  assert.deepEqual(await statuses(s, first.id), ['CANCELED']);
  const second = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const from = s.sent.length;
  await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  assert.deepEqual(await statuses(s, second.id), ['CANCELED']);
  const [firstStop] = await exitsOf(s, first.id);
  const reads = s.sent.slice(from).filter(x => x.path === '/fapi/v3/order' && x.method === 'GET');
  assert.ok(reads.length >= 1);
  assert.ok(!reads.some(x => x.p.orderId === String(firstStop.orderId)), 'the first open\'s stop-loss isn\'t read again');
});

test('#268 review: a sweep by another wallet\'s direct close doesn\'t hide this wallet\'s older opens', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const mine = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  // Since then, an earlier grant of this account for another wallet swept a direct close of the same market and side.
  const { rows: [key] } = await s.db.query(
    `INSERT INTO aster_agent_keys (id, account_id, key_id, status) VALUES (gen_random_uuid(), $1, 'aster-agent-' || repeat('ab', 16), 'ended') RETURNING id`, [s.acct.id]);
  const { rows: [other] } = await s.db.query(
    `INSERT INTO aster_auto_grants SELECT (jsonb_populate_record(NULL::aster_auto_grants, to_jsonb(g)
       || jsonb_build_object('id', gen_random_uuid(), 'wallet', $2::text, 'status', 'expired', 'agent_key_id', $3::uuid))).*
     FROM aster_auto_grants g WHERE id = $1 RETURNING id`, [s.grant.id, '0x' + 'bb'.repeat(20), key.id]);
  await s.db.query(
    `INSERT INTO aster_auto_intents (id, account_id, grant_id, symbol, side, source, status, result, finished_at)
     VALUES (gen_random_uuid(), $1, $2, 'ETHUSDT', 'close', 'user', 'done', $3, now())`,
    [s.acct.id, other.id, JSON.stringify([{ exit: true, covers: { side: 'long', before: new Date().toISOString() } }, { exit: true, sweep: true }, { exit: true, swept: true }])]);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  assert.equal((await row(s, c.id)).status, 'done');
  assert.deepEqual(await statuses(s, mine.id), ['CANCELED'], 'this wallet\'s open is still covered');
});

test('#268 review: a direct close\'s sweep runs after the pass\'s queued closes, never ahead of them', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const eth = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  const btc = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const from = s.sent.length;
  await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'close' });
  await auto.tick();
  const after = s.sent.slice(from);
  const lastClose = after.findLastIndex(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.reduceOnly === 'true' && x.p.type === 'LIMIT');
  const firstRead = after.findIndex(x => x.path === '/fapi/v3/order' && x.method === 'GET');
  assert.ok(lastClose >= 0 && firstRead > lastClose, 'both closes went out before any exit was read back');
  assert.deepEqual(await statuses(s, eth.id, btc.id), ['CANCELED', 'CANCELED', 'CANCELED'], 'and swept in the same pass');
});

test('#268 review: a sweep out of time for its reads leaves the rest to the next pass', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  // Each exit read takes 25 seconds (Aster slow to answer): after the first, this pass is out of time.
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  t.after(() => { Date.now = realNow; });
  s.onQuery = async () => { shift += 25000; };
  await auto.tick();
  let r = await row(s, c.id);
  assert.equal(r.status, 'done');
  assert.ok(r.exits_missing_since && !r.result.some(x => x.swept), 'not swept yet: left to the next pass');
  const reads = s.sent.filter(x => x.path === '/fapi/v3/order' && x.method === 'GET').length;
  s.onQuery = null;
  Date.now = realNow;
  await auto.tick();
  r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
  assert.ok(reads >= 1);
});

/** Each exit read takes `ms` (Aster slow to answer), as the trade service's clock sees it. */
function slowReads(t, s, ms) {
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  s.onQuery = async () => { shift += ms; };
  const restore = () => { Date.now = realNow; s.onQuery = null; };
  t.after(restore);
  return restore;
}
const reads = (s, from = 0) => s.sent.slice(from).filter(x => x.path === '/fapi/v3/order' && x.method === 'GET');

test('#268 review 2: a sweep out of time keeps what it found, and sends no cancel past its time', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const [gone] = await exitsOf(s, decided.id);
  gone.status = 'CANCELED'; // the user cancelled it on the Aster page
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  const restore = slowReads(t, s, 25000);
  await auto.tick(); // two reads (the cancelled one, then one still resting), then out of time
  let r = await row(s, c.id);
  assert.equal(cancels(s).length, 0, 'no cancel started past the pass\'s time');
  assert.ok(r.result.some(x => x.partial) && !r.result.some(x => x.swept) && r.exits_missing_since);
  assert.ok(r.result.some(x => x.checked?.includes(String(gone.orderId))), 'what it found gone is kept');
  assert.equal(r.error, null, 'nothing for the user yet');
  restore();
  const from = s.sent.length;
  await auto.tick();
  r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id), ['CANCELED', 'CANCELED']);
  assert.ok(!reads(s, from).some(x => x.p.orderId === String(gone.orderId)), 'the one found gone isn\'t read again');
});

test('#268 review 2: a pass\'s recovery takes on no more rows once it\'s out of time', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const eth = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const btc = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5 });
  await auto.tick();
  const c1 = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  const c2 = await auto.queue(s.acct, { symbol: 'BTCUSDT', side: 'close' });
  const from = s.sent.length;
  const restore = slowReads(t, s, 35000);
  await auto.tick(); // both closes, then one read uses all of recovery's time
  assert.equal(reads(s, from).length, 1, 'one read, then no other row taken on');
  const rows = [await row(s, c1.id), await row(s, c2.id)];
  assert.ok(rows.every(x => x.status === 'done' && !x.result.some(y => y.swept)), 'neither swept yet');
  restore();
  await auto.tick();
  assert.ok((await row(s, c1.id)).result.some(x => x.swept) && (await row(s, c2.id)).result.some(x => x.swept));
  assert.deepEqual(await statuses(s, eth.id, btc.id), ['CANCELED', 'CANCELED']);
});

test('#268 review 3: restoring an open\'s exits starts nothing past the pass\'s recovery time, and finishes next pass', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true; // its stop-loss and take-profit not taken, no answer
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  assert.ok((await row(s, i.id)).exits_missing_since, 'marked for the next passes');
  await due(s, i.id);
  const exitPosts = (from = 0) => s.sent.slice(from).filter(x => x.path === '/fapi/v3/order' && x.method === 'POST' && x.p.type !== 'LIMIT');
  let from = s.sent.length;
  const restore = slowReads(t, s, 35000);
  await auto.restoreExits(); // the first read uses all of recovery's time
  assert.equal(exitPosts(from).length, 0, 'no exit sent past the pass\'s time');
  let r = await row(s, i.id);
  assert.ok(r.exits_missing_since, 'still to be restored');
  assert.doesNotMatch(r.error || '', /couldn't be placed|placed after a delay/, 'nothing told yet');
  restore();
  from = s.sent.length;
  await auto.restoreExits();
  r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.equal(exitPosts(from).length, 2, 'both placed next pass');
  assert.match(r.error, /placed after a delay/);
});

test('#268 review 4: restoring an open\'s exits starts no read past the pass\'s recovery time, inside its read loops too', { skip }, async t => {
  const s = await setup(t, LIMITS);
  s.exitDown = true; // its stop-loss and take-profit not taken, no answer
  const i = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'long', size_usd: 100, leverage: 3, stop_loss_pct: 5, take_profit_pct: 10 });
  await auto.tick();
  s.exitDown = false;
  await due(s, i.id);
  // Each order read takes 35 seconds: the deadline (30 seconds) passes inside the reads of the open's exits, before its
  // trades are read.
  const realNow = Date.now;
  let shift = 0; const starts = [];
  Date.now = () => realNow() + shift;
  t.after(() => { Date.now = realNow; });
  s.onQuery = async () => { starts.push(shift); shift += 35000; };
  const from = s.sent.length;
  await auto.restoreExits();
  const after = s.sent.slice(from);
  assert.ok(starts.every(at => at <= 30000), `no order read started past the deadline (${starts})`);
  assert.equal(after.filter(x => x.path.includes('userTrades')).length, 0, 'its trades not read past the deadline');
  assert.equal(after.filter(x => x.path === '/fapi/v3/order' && x.method === 'POST').length, 0, 'no exit sent');
  assert.ok((await row(s, i.id)).exits_missing_since, 'still to be restored');
  Date.now = realNow; s.onQuery = null;
  await auto.restoreExits();
  const r = await row(s, i.id);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /placed after a delay/);
});

test('#268 review 5: an exit recorded twice (attempt, then placed) whose cancel waited is still cancelled next pass', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  // The attempt recorded by its client id, ahead of the entry Aster placed (a placing whose answer was read back).
  const res = (await row(s, mine.id)).result;
  const at = res.findIndex(x => x.exit && x.orderId);
  res.splice(at, 0, { exit: res[at].exit, clientOrderId: res[at].clientOrderId });
  await s.db.query('UPDATE aster_auto_intents SET result = $2 WHERE id = $1', [mine.id, JSON.stringify(res)]);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  // Every exit is read, the last slowly: out of time for the cancels, left to the next pass.
  const realNow = Date.now;
  let shift = 0; let n = 0;
  Date.now = () => realNow() + shift;
  t.after(() => { Date.now = realNow; });
  s.onQuery = async () => { if (++n === 4) shift += 60000; };
  await auto.tick();
  let r = await row(s, c.id);
  assert.equal(cancels(s).length, 0);
  assert.ok(r.result.some(x => x.partial) && !r.result.some(x => x.swept));
  s.onQuery = null;
  Date.now = realNow;
  await auto.tick();
  r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED'], 'the one recorded twice too');
});

test('#268 review 5: a sweep whose reads would take all its time still cancels some each pass', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  slowReads(t, s, 11000); // three exits at 11 seconds a read: more than a pass's time
  await auto.tick();
  assert.ok(cancels(s).length >= 1, 'the first pass cancels what it found');
  for (let i = 0; i < 3 && !(await row(s, c.id)).result.some(x => x.swept); i++) await auto.tick();
  const r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
});

test('#268 review 6: a sweep that warned and then finishes on a later pass says the exits were cancelled', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  // The first cancel gets no answer, and it takes the rest of the pass's time: the others are left to the next pass.
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  t.after(() => { Date.now = realNow; });
  s.onCancel = async () => { s.cancelDown = true; shift += 60000; };
  await auto.tick();
  let r = await row(s, c.id);
  assert.match(r.error || '', /couldn't be cancelled/);
  assert.ok(r.result.some(x => x.partial) && !r.result.some(x => x.swept));
  s.cancelDown = false;
  Date.now = realNow;
  await due(s, c.id);
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
  assert.doesNotMatch(r.error || '', /couldn't be cancelled|keeps trying/, 'the warning isn\'t left standing');
  assert.match(r.error || '', /were cancelled after a delay/);
});

test('#268 review 6: a pause that lands during a sweep\'s cancels stops the rest until it ends', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const adminStops = require('../src/admin/stops');
  t.after(() => adminStops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' }).catch(() => {}));
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  s.onCancel = () => adminStops.set('auto_trading', true, { wallet: '0xadmin', reason: 'test' }); // as the first cancel reaches Aster
  await auto.tick();
  assert.equal(cancels(s).length, 1, 'no cancel sent once paused');
  await due(s, c.id);
  await auto.restoreExits();
  assert.equal(cancels(s).length, 1, 'none while paused');
  await adminStops.set('auto_trading', false, { wallet: '0xadmin', reason: 'test' });
  await due(s, c.id);
  await auto.restoreExits();
  const r = await row(s, c.id);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
  assert.equal(r.exits_missing_since, null);
});

test('#268 review 7: a sweep that warned, whose exits the user then cancelled on Aster, doesn\'t leave the warning standing', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  t.after(() => { Date.now = realNow; });
  s.onCancel = async () => { s.cancelDown = true; shift += 60000; }; // no answer, and out of time for the rest
  await auto.tick();
  let r = await row(s, c.id);
  assert.match(r.error || '', /couldn't be cancelled/);
  s.cancelDown = false;
  Date.now = realNow;
  for (const o of [...await exitsOf(s, mine.id), ...await exitsOf(s, decided.id)]) o.status = 'CANCELED'; // the user, on the Aster page
  const n = cancels(s).length;
  await due(s, c.id);
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.equal(cancels(s).length, n, 'nothing left to cancel');
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.doesNotMatch(r.error || '', /couldn't be cancelled|keeps trying/);
  assert.match(r.error || '', /no longer resting/);
});

test('#268 review 7: a cancel that went through on a later pass keeps the rest of what the user was told', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  s.answer = 'lost';
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  s.answer = 'result';
  await s.db.query(`UPDATE aster_auto_intents SET finished_at = now() - interval '5 minutes' WHERE id = $1`, [c.id]);
  await auto.reconcile();
  let r = await row(s, c.id);
  assert.match(r.error, /Its answer was lost; Aster shows it FILLED\./);
  s.cancelDown = true; // every cancel of the sweep gets no answer
  await auto.restoreExits();
  r = await row(s, c.id);
  assert.match(r.error, /couldn't be cancelled/);
  s.cancelDown = false;
  await due(s, c.id);
  await auto.restoreExits(); // the cancels sent again (retryCancels) go through
  r = await row(s, c.id);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED']);
  assert.equal(r.exits_missing_since, null);
  assert.match(r.error, /Its answer was lost; Aster shows it FILLED\./, 'the read-back\'s note is kept');
  assert.match(r.error, /were cancelled after a delay/);
  assert.doesNotMatch(r.error, /couldn't be cancelled|keeps trying/);
});

test('#268 review 8: opens that filled nothing don\'t crowd an older open\'s exits out of a direct close\'s sweep', { skip }, async t => {
  const s = await setup(t, LIMITS);
  const { mine, decided } = await opened(s);
  // 60 later automatic opens in ETHUSDT that filled nothing (immediate-or-cancel, the price moved): no exits placed.
  await s.db.query(`INSERT INTO aster_auto_intents
     SELECT (jsonb_populate_record(NULL::aster_auto_intents, to_jsonb(i) || jsonb_build_object('id', gen_random_uuid(), 'result', '[]'::jsonb,
       'filled_usd', 0, 'finished_at', now() + make_interval(secs => n / 1000.0), 'created_at', now()))).*
     FROM aster_auto_intents i, generate_series(1, 60) n WHERE i.id = $1`, [decided.id]);
  await new Promise(r => setTimeout(r, 50));
  const c = await auto.queue(s.acct, { symbol: 'ETHUSDT', side: 'close' });
  await auto.tick();
  await auto.restoreExits();
  const r = await row(s, c.id);
  assert.ok(r.result.some(x => x.swept) && r.exits_missing_since === null);
  assert.deepEqual(await statuses(s, mine.id, decided.id), ['CANCELED', 'CANCELED', 'CANCELED'], 'the filled opens\' exits are cancelled');
});
