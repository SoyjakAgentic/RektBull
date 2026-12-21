/**
 * Copy trading's trades feed (hyperliquid/copyStream.js), against a stand-in WebSocket: which trades start a read of a
 * trader, how reads are spaced, when the feed counts as live, and (with TEST_DATABASE_URL) the planning pass: who
 * leads, which markets are subscribed, and no connection while nobody is followed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', HL_NETWORK: 'testnet', HL_AUTO_HIP3_DEXES: '', HL_WEIGHT_PER_MINUTE: '100000' });
const env = require('../src/config/env');
const hl = require('../src/providers/hyperliquid');
const copy = require('../src/hyperliquid/copy');
const auto = require('../src/hyperliquid/auto');
const asterAuto = require('../src/aster/auto');
const stream = require('../src/hyperliquid/copyStream');

class FakeSocket {
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeSocket.all.push(this); setImmediate(() => { this.readyState = 1; this.onopen?.(); }); }
  send(m) { this.sent.push(JSON.parse(m)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; setImmediate(() => this.onclose?.()); }
  push(m) { this.onmessage?.({ data: JSON.stringify(m) }); }
  confirm(coin) { this.push({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: { type: 'trades', coin } } }); }
  trades(coin, list) { this.push({ channel: 'trades', data: list.map(([users, time]) => ({ coin, side: 'B', px: '1', sz: '1', time, hash: '0x', tid: 1, users })) }); }
}
FakeSocket.all = [];
const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const L1 = '0x' + '11'.repeat(20);
const L2 = '0x' + '22'.repeat(20);
const L3 = '0x' + '33'.repeat(20);
const OTHER = '0x' + '99'.repeat(20);

/** Stand-ins for the read and the sends; what they were asked. */
function stubs(t) {
  const reads = [];
  let sends = 0;
  const saved = { readNow: copy.readNow, whyOff: copy.whyOff, hl: auto.sendNow, aster: asterAuto.sendNow };
  copy.readNow = async (leader, times) => { reads.push({ leader, times: Object.fromEntries(times || []) }); return true; };
  copy.whyOff = () => null;
  auto.sendNow = async () => { sends++; return { sent: 0 }; };
  asterAuto.sendNow = async () => ({ skipped: 'off' });
  stream._setSocket(url => new FakeSocket(url));
  t.after(() => { Object.assign(copy, { readNow: saved.readNow, whyOff: saved.whyOff }); auto.sendNow = saved.hl; asterAuto.sendNow = saved.aster; stream._setSocket(null); stream._reset(); });
  return { reads, sends: () => sends };
}

/** A leading instance with a connection open on these markets, every subscription confirmed. */
async function connected(coins = ['BTC', 'xyz:NVDA'], leaders = [L1]) {
  stream._reset();
  FakeSocket.all = [];
  const st = stream._state();
  Object.assign(st, { leading: true, coins, leaders: new Set(leaders) });
  stream._open();
  await tick();
  const ws = FakeSocket.all.at(-1);
  return { st, ws };
}

test('the trades feed: subscriptions, the snapshot, which trades start a read, and when it counts as live', async t => {
  const { reads, sends } = stubs(t);
  const { st, ws } = await connected();
  assert.equal(ws.url, stream.URLS.testnet);
  assert.deepEqual(ws.sent, [
    { method: 'subscribe', subscription: { type: 'trades', coin: 'BTC' } },
    { method: 'subscribe', subscription: { type: 'trades', coin: 'xyz:NVDA' } },
  ], 'one subscription per market, naming markets only, never a trader');
  ws.confirm('BTC');
  assert.equal(stream.live(), false, 'not live until every market is subscribed');
  ws.confirm('xyz:NVDA');
  assert.equal(stream.live(), true);
  assert.ok(st.liveSince > 0);
  assert.equal(await stream.coveredSince(), st.liveSince);

  // Each subscription's first message, right after it's confirmed, is a snapshot of past trades: skipped.
  const now = Date.now();
  ws.trades('BTC', [[[L1, OTHER], now - 1000]]);
  // A trade by someone nobody follows, and one too old to act on: nothing.
  ws.trades('BTC', [[[OTHER, '0x' + '98'.repeat(20)], now]]);
  ws.trades('BTC', [[[OTHER, L1], now - 11_000]]);
  await sleep(400);
  assert.deepEqual(reads, []);

  // The trader's fills in two markets, as the buyer and as the seller (in any letter case): one read, with the first
  // trade's time in each. xyz:NVDA's first message, right after its confirmation, is its snapshot: skipped.
  ws.trades('xyz:NVDA', [[[OTHER, L1], now - 50]]);
  ws.trades('BTC', [[['0x' + L1.slice(2).toUpperCase(), OTHER], now - 30], [[L1, OTHER], now - 20]]);
  ws.trades('xyz:NVDA', [[[OTHER, L1], now - 10]]);
  await sleep(400);
  await stream._drain();
  assert.equal(reads.length, 1);
  assert.equal(reads[0].leader, L1);
  assert.equal(reads[0].times.BTC, now - 30);
  assert.equal(reads[0].times['xyz:NVDA'], now - 10, 'xyz:NVDA\'s first message was its snapshot, so skipped');
  assert.equal(sends(), 1, 'the copies are sent at once');

  // The connection drops: no longer live, and traders go back to the poll's pace until it's back and subscribed again.
  ws.close();
  await tick(); await tick();
  assert.equal(stream.live(), false);
  assert.equal(st.liveSince, null);
  assert.equal(await stream.coveredSince(), null);
  assert.ok(st.reconnect, 'it reconnects');
  await sleep(1100);
  const again = FakeSocket.all.at(-1);
  assert.notEqual(again, ws);
  assert.equal(again.sent.length, 2, 'subscribed again');
  again.confirm('BTC'); again.confirm('xyz:NVDA');
  assert.equal(stream.live(), true);
  assert.ok(st.liveSince > now, 'live again, from now: traders read before this are read at the poll\'s pace until read again');
});

test('the trades feed spaces its reads: one trader at most every HL_COPY_STREAM_GAP_MS, and a cap a minute in all', async t => {
  const { reads } = stubs(t);
  const saved = { gap: env.hlCopyStreamGapMs, cap: env.hlCopyStreamReadsPerMinute };
  t.after(() => { env.hlCopyStreamGapMs = saved.gap; env.hlCopyStreamReadsPerMinute = saved.cap; });
  env.hlCopyStreamGapMs = 1000;
  env.hlCopyStreamReadsPerMinute = 2;
  const { st } = await connected(['BTC'], [L1, L2, L3]);
  const trade = (leader, ms = 0) => stream._onTrade({ coin: 'BTC', time: Date.now() - ms, users: [leader, OTHER] });
  trade(L1);
  await sleep(400); await stream._drain();
  assert.equal(reads.length, 1);
  // The same trader again at once: read only once the gap has passed since their last read.
  trade(L1);
  await sleep(400); await stream._drain();
  assert.equal(reads.length, 1, 'not yet');
  // The gap ends 1000 ms after the first read (at about 300 ms, after the debounce): about 1300 ms in. Checked well after
  // that, at about 1700 ms, so a slow machine's timers don't land the read just after the check.
  await sleep(900); await stream._drain();
  assert.equal(reads.length, 2);
  // Two more traders: the minute's allowance (2) is used, so the third read waits its turn rather than being dropped.
  trade(L2);
  await sleep(400); await stream._drain();
  assert.equal(reads.length, 2);
  assert.equal(st.counts.waited, 1);
  assert.ok(st.due.has(L2), 'still due');
});

test('the planning pass: leads, subscribes the markets Hyperliquid lists, and holds no connection while nobody is followed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  stubs(t);
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const meta = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperliquid', 'metaAndAssetCtxs.json'), 'utf8'));
  hl._reset();
  hl.setTransport(async (_p, body) => { if (body.type === 'metaAndAssetCtxs') return meta; throw new Error(`not stubbed: ${body.type}`); });
  stream._reset();
  FakeSocket.all = [];

  assert.deepEqual(await stream.plan(), { traders: 0 });
  assert.equal(FakeSocket.all.length, 0, 'nobody followed: no connection');
  assert.equal(stream._state().leading, true);

  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, ['0x' + 'aa'.repeat(20)]);
  await db.query(`INSERT INTO hl_copy_leaders (leader) VALUES ($1)`, [L1]);
  await db.query(`INSERT INTO hl_copy_follows (id, account_id, leader, trade_usd, max_leverage, stop_loss_pct, status) VALUES (gen_random_uuid(), $1, $2, 100, 3, 5, 'active')`, [a.id, L1]);
  const r = await stream.plan();
  const listed = meta[0].universe.filter(u => !u.isDelisted).map(u => u.name);
  assert.equal(r.traders, 1);
  assert.equal(r.markets, listed.length);
  await tick();
  const ws = FakeSocket.all.at(-1);
  assert.deepEqual(ws.sent.map(m => m.subscription.coin).sort(), [...listed].sort(), 'every listed market, none delisted');
  assert.ok(!ws.sent.some(m => m.subscription.coin === 'MATIC'), 'MATIC is delisted in the fixture');
  for (const c of listed) ws.confirm(c);
  assert.equal(stream.live(), true);
  // Its state is shared, for another instance's poll and the admin panel.
  await stream.plan();
  const h = await stream.health();
  assert.equal(h.state, 'live');
  assert.equal(h.traders, 1);

  // Another instance doesn't lead while this one does.
  const other = await db.getPool().connect();
  assert.equal((await other.query('SELECT pg_try_advisory_lock($1) AS ok', [stream.LOCK_ID])).rows[0].ok, false);
  other.release();

  // Everyone stops following: the connection is closed.
  await db.query(`UPDATE hl_copy_follows SET status = 'stopped'`);
  assert.deepEqual(await stream.plan(), { traders: 0 });
  assert.equal(ws.readyState, 3);
  assert.equal(stream.live(), false);
});
