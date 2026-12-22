/**
 * Polymarket copy trading's live feed (polymarket/copyStream.js), against a stand-in Polygon log connection: the filters
 * it asks for, which logs start a read of a trader, how reads are spaced, when the feed counts as live, the day's limit
 * on logs, and (with TEST_DATABASE_URL) the planning pass: who leads, and no connection while nobody is followed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, {
  DATABASE_URL: DB || '', POLYMARKET_ENABLED: 'true', POLYMARKET_COPY_ENABLED: 'true', POLYMARKET_COPY_STREAM_WS: 'wss://polygon.example/stand-in-key',
});
const env = require('../src/config/env');
const evmStream = require('../src/providers/evmStream');
const copy = require('../src/polymarket/copy');
const stream = require('../src/polymarket/copyStream');
const { C } = require('../src/polymarket/contracts');

const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const L1 = '0x' + '11'.repeat(20);
const L2 = '0x' + '22'.repeat(20);
const L3 = '0x' + '33'.repeat(20);
const OTHER = '0x' + '99'.repeat(20);
const pad = a => ethers.zeroPadValue(a, 32);
let txn = 0;
const fill = (maker, over = {}) => ({
  address: C.exchangeNegRisk, topics: [stream.ORDER_FILLED, '0x' + 'aa'.repeat(32), pad(maker), pad(OTHER)], data: '0x',
  transactionHash: `0x${(++txn).toString(16).padStart(64, '0')}`, blockNumber: '0x1', removed: false, ...over,
});

/** A stand-in connection: what was synced and whether it's closed; status set by the test. */
function fakeConn(url) {
  const c = { url, syncs: [], closed: false, s: { connected: true, since: new Date().toISOString(), last_message_at: Date.now(), subscriptions: 0, reconnects: 0 } };
  c.sync = async f => { c.syncs.push(f); c.s.subscriptions = Object.keys(f).length; };
  c.close = () => { c.closed = true; c.s.connected = false; };
  c.status = () => ({ ...c.s });
  return c;
}

/** Stand-ins for the connection and the read; what they were asked. */
function stubs(t, { hold = false } = {}) {
  const reads = [];
  const conns = [];
  const saved = { connect: evmStream.connect, readNow: copy.readNow, whyOff: copy.whyOff, gap: env.polymarketCopyStreamGapMs, cap: env.polymarketCopyStreamReadsPerMinute, day: env.polymarketCopyStreamDailyLogs };
  evmStream.connect = (chain, url, opts) => { const c = fakeConn(url); c.chain = chain; c.opts = opts; conns.push(c); return c; };
  let release = () => {};
  const held = new Promise(r => { release = r; });
  copy.readNow = async (leader, txs) => { reads.push({ leader, txs: [...txs].sort() }); if (hold) await held; return 1; };
  copy.whyOff = () => null;
  t.after(() => {
    release();
    Object.assign(evmStream, { connect: saved.connect });
    Object.assign(copy, { readNow: saved.readNow, whyOff: saved.whyOff });
    Object.assign(env, { polymarketCopyStreamGapMs: saved.gap, polymarketCopyStreamReadsPerMinute: saved.cap, polymarketCopyStreamDailyLogs: saved.day });
    stream._reset();
  });
  return { reads, conns, release };
}

/** A leading instance following `leaders`, with its connection made and subscribed (as a plan would). */
function leading(leaders) {
  stream._reset();
  const st = stream._state();
  Object.assign(st, { leading: true, leaders: new Set(leaders) });
  st.day.reserved = Number.MAX_SAFE_INTEGER; // as if a block of the day's logs were added ahead (planOnce),
  st.next = { date: '9999-12-31', reserved: 0 }; // and the next day's
  st.conn = evmStream.connect('polygon', env.polymarketCopyStreamWs, {});
  const f = stream.filters();
  st.expected = Object.keys(f).length;
  st.conn.sync(f);
  return st;
}

test('the filters: OrderFilled on the exchanges RektBull signs for, the followed traders as the maker, 100 to a filter', () => {
  assert.equal(stream.ORDER_FILLED, ethers.id('OrderFilled(bytes32,address,address,uint8,uint256,uint256,uint256,uint256,bytes32,bytes32)'));
  assert.equal(stream.ORDER_FILLED, '0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee', 'the topic Polymarket\'s exchanges log (seen onchain, 19 December 2026)');
  assert.deepEqual(stream.EXCHANGES.sort(), [C.exchangeCtf, C.exchangeNegRisk, C.exchangeV2].map(a => a.toLowerCase()).sort());
  const many = Array.from({ length: 205 }, (_, i) => '0x' + i.toString(16).padStart(40, '0'));
  const f = stream.filters(many);
  assert.deepEqual(Object.keys(f), ['fills:0', 'fills:1', 'fills:2']);
  assert.equal(f['fills:0'].topics[2].length, 100);
  assert.equal(f['fills:2'].topics[2].length, 5);
  assert.equal(f['fills:0'].topics[0], stream.ORDER_FILLED);
  assert.equal(f['fills:0'].topics[1], null, 'any order');
  assert.equal(f['fills:0'].topics[2][0], pad(many[0]).toLowerCase());
  assert.deepEqual(f['fills:0'].address, stream.EXCHANGES);
});

test('the live feed: which logs start a read, one read for a burst of fills, and when it counts as live', async t => {
  const { reads, conns } = stubs(t);
  const st = leading([L1, L2]);
  assert.equal(conns[0].url, 'wss://polygon.example/stand-in-key');
  assert.equal(conns[0].chain, 'polygon');
  assert.equal(stream.live(), true);

  // Not a followed trader's fill: another maker, another event, another contract, or a block that was undone.
  stream._onLog(fill(OTHER));
  stream._onLog({ ...fill(L1), topics: [ethers.id('Transfer(address,address,uint256)'), pad(L1), pad(OTHER)] });
  stream._onLog(fill(L1, { address: OTHER }));
  stream._onLog(fill(L1, { removed: true }));
  await sleep(400); await stream._drain();
  assert.deepEqual(reads, []);
  assert.equal(st.counts.removed, 1);

  // Three of the trader's fills in two transactions, in any letter case: one read with both transactions.
  const a = fill(L1); const b = fill(L1, { address: C.exchangeCtf.toUpperCase().replace('0X', '0x') });
  stream._onLog(a); stream._onLog({ ...b, topics: b.topics.map(x => x.toUpperCase().replace('0X', '0x')) }); stream._onLog(fill(L1, { transactionHash: a.transactionHash }));
  stream._onLog(fill(L2));
  await sleep(400); await stream._drain();
  assert.equal(reads.length, 2);
  const r1 = reads.find(r => r.leader === L1);
  assert.deepEqual(r1.txs, [a.transactionHash, b.transactionHash].sort());
  assert.ok(reads.find(r => r.leader === L2));
  assert.equal(st.counts.logs, 8, 'every pushed log counted (each is billed)');

  // Quiet past 5½ minutes (no answer to the node checks), or not every filter subscribed: not live.
  conns[0].s.last_message_at = Date.now() - 6 * 60_000;
  assert.equal(stream.live(), false);
  conns[0].s.last_message_at = Date.now();
  conns[0].s.subscriptions = 0;
  assert.equal(stream.live(), false);
  conns[0].s.subscriptions = 1;
  assert.equal(stream.live(), true);
  // The connection drops: no longer live, and the poll's pace until it's back.
  st.liveSince = Date.now() - 1000;
  conns[0].s.connected = false;
  conns[0].opts.onStatus?.({ connected: false, last_error: 'gone' });
  assert.equal(stream.live(), false);
  assert.equal(await stream.coveredSince(), null);
});

test('a fill\'s log says what filled: passed to the read, and the read not held back by the gap', async t => {
  const { reads } = stubs(t);
  const got = [];
  copy.readNow = async (leader, txs, opts) => { got.push({ leader, txs, fills: opts?.fills || [] }); reads.push(leader); return 1; };
  env.polymarketCopyStreamGapMs = 5000;
  const st = leading([L1]);
  const data = ethers.AbiCoder.defaultAbiCoder().encode(stream.FILL_DATA, [0, 12345n, 30_000_000n, 60_000_000n, 150_000n, ethers.ZeroHash, ethers.ZeroHash]);
  const a = fill(L1, { data, logIndex: '0x5', blockTimestamp: '0x6b000000' });
  stream._onLog(a);
  stream._onLog(a); // the same log again: one fill
  await sleep(400); await stream._drain();
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].fills, [{ key: `${a.transactionHash}:0x5`, tx: a.transactionHash, side: 0, token: '12345', making: '30000000', taking: '60000000', at: 0x6b000000 }]);
  // The trader again at once: copied from the fill, so not spaced by the gap since their last read.
  stream._onLog(fill(L1, { data, logIndex: '0x1' }));
  await sleep(400); await stream._drain();
  assert.equal(got.length, 2, 'read without waiting the 5-second gap');
  assert.ok(Math.abs(got[1].fills[0].at - Date.now() / 1000) < 5, 'no block time in the log: when it arrived');
  // A log that can't be read: still a read (the Data API has the say), spaced as before.
  stream._onLog(fill(L1));
  await sleep(400); await stream._drain();
  assert.equal(got.length, 2, 'spaced by the gap');
  assert.equal(st.counts.unread, 1);
  env.polymarketCopyFromFills = false;
  try {
    stream._reset(); leading([L2]);
    stream._onLog(fill(L2, { data }));
    await sleep(400); await stream._drain();
    assert.equal(got.length, 3);
    stream._onLog(fill(L2, { data }));
    await sleep(400); await stream._drain();
    assert.equal(got.length, 3, 'with POLYMARKET_COPY_FROM_FILLS false, every read is spaced');
  } finally { env.polymarketCopyFromFills = true; }
});

test('the reads are spaced: one trader at most every POLYMARKET_COPY_STREAM_GAP_MS, a cap a minute, and four at once', async t => {
  const { reads, release } = stubs(t, { hold: true });
  env.polymarketCopyStreamGapMs = 1000;
  env.polymarketCopyStreamReadsPerMinute = 5;
  const many = Array.from({ length: 6 }, (_, i) => '0x' + 'ab'.repeat(19) + (i + 16).toString(16));
  const st = leading([L1, L2, L3, ...many]);
  stream._onLog(fill(L1));
  await sleep(400);
  assert.equal(reads.length, 1);
  // The same trader again at once: read only once the gap has passed since their last read.
  stream._onLog(fill(L1));
  await sleep(400);
  assert.equal(reads.length, 1, 'not yet');
  // The gap ends 1000 ms after the first read (at about 300 ms, after the debounce): about 1300 ms in, which is where
  // this used to check (a slow machine's timers land the read just after it; #207's CI). Checked at about 1700 ms (the
  // reads are held here, so there's nothing to drain).
  await sleep(900);
  assert.equal(reads.length, 2);
  // Four reads at once at most (each may take a while): the rest wait their turn rather than being dropped.
  for (const l of [L2, L3, many[0]]) stream._onLog(fill(l));
  await sleep(400);
  assert.equal(st.active, 4);
  assert.equal(reads.length, 4);
  assert.ok(st.due.has(many[0]), 'still due');
  release();
  await sleep(400);
  assert.equal(reads.length, 5);
  // The minute's allowance (5) used: the next waits for it.
  stream._onLog(fill(many[1]));
  await sleep(400);
  assert.equal(reads.length, 5);
  assert.ok(st.counts.waited >= 1);
  assert.ok(st.due.has(many[1]));
});

test('past the day\'s limit on logs, the feed closes and the poll reads everyone', async t => {
  const { conns } = stubs(t);
  env.polymarketCopyStreamDailyLogs = 3;
  const st = leading([L1]);
  stream._onLog(fill(OTHER)); stream._onLog(fill(OTHER));
  assert.equal(st.overBudget, false);
  stream._onLog(fill(OTHER));
  assert.equal(st.overBudget, true);
  assert.equal(conns[0].closed, true);
  assert.equal(st.conn, null);
  assert.equal(stream.live(), false);
  assert.match(st.status.last_error, /POLYMARKET_COPY_STREAM_DAILY_LOGS/);
});

test('switched off: no URL, or POLYMARKET_COPY_STREAM=false', async t => {
  stubs(t);
  const saved = { ws: env.polymarketCopyStreamWs, on: env.polymarketCopyStream };
  t.after(() => Object.assign(env, { polymarketCopyStreamWs: saved.ws, polymarketCopyStream: saved.on }));
  env.polymarketCopyStreamWs = '';
  assert.deepEqual(await stream.plan(), { off: true });
  assert.match((await stream.health()).note, /Off there unless POLYMARKET_COPY_STREAM_WS is set on it/);
  env.polymarketCopyStreamWs = 'ws://polygon.example/key'; // not TLS, and not this machine: never used
  assert.equal(stream.configured(), false);
  env.polymarketCopyStreamWs = saved.ws;
  env.polymarketCopyStream = false;
  assert.equal(stream.configured(), false);
  assert.match((await stream.health()).note, /POLYMARKET_COPY_STREAM is 'false'/);
});

test('the planning pass: leads, subscribes the followed traders, and holds no connection while nobody is followed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const { conns } = stubs(t);
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  stream._reset();

  assert.deepEqual(await stream.plan(), { traders: 0, over_budget: false });
  assert.equal(conns.length, 0, 'nobody followed: no connection');
  assert.equal(stream._state().leading, true);

  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, ['0x' + 'aa'.repeat(20)]);
  for (const l of [L1, L2]) await db.query(`INSERT INTO polymarket_copy_follows (id, account_id, leader, order_usd) VALUES (gen_random_uuid(), $1, $2, 25)`, [a.id, l]);
  const r = await stream.plan();
  assert.deepEqual(r, { traders: 2, filters: 1, live: true });
  assert.equal(conns.length, 1);
  assert.deepEqual(conns[0].syncs.at(-1)['fills:0'].topics[2], [pad(L1), pad(L2)]);
  // Its state is shared, for another instance's poll and the admin panel.
  const h = await stream.health();
  assert.equal(h.state, 'live');
  assert.equal(h.traders, 2);
  // The web service has no feed URL of its own: the admin panel still reads the streaming service's state (#203 review).
  const url = env.polymarketCopyStreamWs;
  env.polymarketCopyStreamWs = '';
  try { assert.equal((await stream.health()).state, 'live'); } finally { env.polymarketCopyStreamWs = url; }
  const st = stream._state();
  st.leading = false; // as another instance sees it: from the shared cache
  assert.equal(await stream.coveredSince(), st.liveSince);
  st.leading = true;

  // Another instance doesn't lead while this one does.
  const other = await db.getPool().connect();
  assert.equal((await other.query('SELECT pg_try_advisory_lock($1) AS ok', [stream.LOCK_ID])).rows[0].ok, false);
  other.release();

  // A quiet connection is opened again; everyone stops following: it's closed.
  conns[0].s.last_message_at = Date.now() - 6 * 60_000;
  await stream.plan();
  assert.equal(conns[0].closed, true);
  assert.equal(conns.length, 2);
  await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped'`);
  assert.deepEqual(await stream.plan(), { traders: 0, over_budget: false });
  assert.equal(conns[1].closed, true);
  assert.equal(stream.live(), false);

  // The day's logs outlast a restart or a new leader: it starts from the count the last one wrote, and a spent day stays
  // spent until the next UTC day (#203 review).
  const cache = require('../src/lib/cache');
  const day = new Date().toISOString().slice(0, 10);
  const relead = async () => { stream._reset(); await new Promise(r => setTimeout(r, 200)); }; // the lock given back
  stream._state().day.logs = 7;
  await stream.plan(); // written with the pass's state
  await relead();
  assert.equal(stream._state().day.logs, 0);
  await stream.plan();
  assert.equal(stream._state().day.logs, 7, 'the new leader counts on from the last one');
  // Logs counted after the last pass are saved as the lead is given up, not lost to the next leader (#206 review).
  stream._state().day.logs = 9;
  await relead();
  await stream.plan();
  assert.equal(stream._state().day.logs, 9, 'what it counted since its last pass, saved on stopping');
  // The shared count is kept ahead of the logs (#206 review): a block (1% of the day's limit, at least 50) is added to
  // it before the block is used, and with none left the feed closes until one is added.
  const block = Math.max(50, Math.floor(env.polymarketCopyStreamDailyLogs / 100));
  const shared = () => cache.readCount(`pm:copy:stream:logs:${day}`, 'logs');
  await db.query(`UPDATE polymarket_copy_follows SET status = 'active'`);
  const raise = cache.raiseCount;
  const failing = async () => { throw new Error('the database is busy'); };
  cache.raiseCount = failing;
  stream._state().day.logs = stream._state().day.reserved; // the block used up
  assert.deepEqual(await stream.plan(), { usage_unsaved: true });
  assert.equal(stream._state().conn, null, 'not opened without a block');
  cache.raiseCount = raise;
  await stream.plan();
  assert.ok(stream._state().conn, 'opened once one is added');
  assert.equal(stream._state().day.reserved, stream._state().day.logs + block);
  assert.equal(await shared(), stream._state().day.reserved, 'the shared count is ahead of the logs');
  stream._state().day.logs = stream._state().day.reserved - Math.ceil(block / 2); // half of it used
  stream._onLog({});
  await stream._state().reserving;
  assert.equal(stream._state().day.reserved, stream._state().day.logs + block, 'the next block added as the logs come');
  assert.ok(stream._state().conn);
  cache.raiseCount = failing;
  stream._state().day.logs = stream._state().day.reserved - 1;
  stream._onLog({});
  assert.equal(stream._state().conn, null, 'closed the moment the block is used up, none added');
  await stream._state().reserving;
  cache.raiseCount = raise;
  // A leader that stops without giving its block back leaves it counted: the next leader takes it as used, so however
  // often the lead changes, the day's allowance is never exceeded.
  const ahead = stream._state().day.reserved;
  stream._state().restored = false; // stopped as if it died: nothing given back
  await relead();
  await stream.plan();
  assert.equal(stream._state().day.logs, ahead, 'the next leader counts the unused block as used');
  assert.equal(stream._state().day.reserved, ahead + block);
  // The next day's first block is added too, from the start of each day, not only in its last minutes (#206 review):
  // the new day's from its first log, even for a process held up across midnight.
  const tomorrow = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const realNow = Date.now;
  stream._state().next = null;
  await cache.set(`pm:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
  Date.now = () => Date.parse(`${day}T00:00:30Z`);
  try { await stream.plan(); } finally { Date.now = realNow; }
  assert.deepEqual(stream._state().next, { date: tomorrow, reserved: block });
  assert.equal(await cache.readCount(`pm:copy:stream:logs:${tomorrow}`, 'logs'), block);
  // In the day's last minute the feed is open only with the next day's block: with none (its write failing), it closes
  // over midnight, so no log after it is counted with no block for it.
  stream._state().next = null;
  cache.raiseCount = failing;
  Date.now = () => Date.parse(`${day}T23:59:30Z`);
  try {
    stream._onLog({});
    assert.equal(stream._state().conn, null, 'closed in the last minute with no block for the next day');
    assert.deepEqual(await stream.plan(), { usage_unsaved: true }, 'and not opened again without it');
    // With no log in that minute and no pass either (one held up), its own timer closes it before midnight (#206 review).
    cache.raiseCount = raise;
    Date.now = () => Date.parse(`${day}T23:58:59.950Z`);
    await stream.plan();
    assert.ok(stream._state().conn && stream._state().next, 'open just before the last minute, with the next day\'s block');
    stream._state().next = null;
    Date.now = () => Date.parse(`${day}T23:59:30Z`);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(stream._state().conn, null, 'closed by its own timer, with no log and no pass');
    cache.raiseCount = raise;
    await stream.plan();
    assert.deepEqual(stream._state().next, { date: tomorrow, reserved: block });
    assert.ok(stream._state().conn, 'opened once it is added');
    // A process held up past midnight runs that timer late (#206 review): with no block for the new day, it closes then.
    stream._state().next = null;
    stream._onLog({}); // closed in the last minute with no block for the next day, as above
    Date.now = () => Date.parse(`${day}T23:58:59.950Z`);
    await stream.plan();
    assert.ok(stream._state().conn && stream._state().next, 'open again just before the last minute');
    const saved = { day: { ...stream._state().day }, next: stream._state().next };
    // Held up until two days on (any day after the timer's will do; the next day's own count is left as it is).
    const later = n => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
    stream._state().next = null;
    Date.now = () => Date.parse(`${later(2)}T00:00:30Z`);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(stream._state().conn, null, 'closed by its timer run late, past midnight, with no block for the new day');
    assert.match(stream._state().status.last_error, /held up past midnight/);
    // And a log handled first, the new day's with no block for it, closes the feed and is saved to the shared count at once.
    await stream.plan();
    assert.ok(stream._state().conn, 'open on the new day\'s own block');
    stream._state().next = null;
    await cache.set(`pm:copy:stream:logs:${later(3)}`, { logs: 0 }, 60); // and none in the shared count either
    Date.now = () => Date.parse(`${later(3)}T00:00:10Z`);
    stream._onLog({});
    assert.equal(stream._state().conn, null, 'closed on the new day\'s first log, with no block for it');
    await stream._state().reserving;
    assert.equal(await cache.readCount(`pm:copy:stream:logs:${later(3)}`, 'logs'), 1, 'that log saved at once');
    Object.assign(stream._state(), saved);
    Date.now = realNow;
    await stream.plan();
    assert.ok(stream._state().conn, 'and open again on today\'s block');
  } finally { Date.now = realNow; cache.raiseCount = raise; }
  const [today, next] = [stream._state().day, stream._state().next];
  Object.assign(stream._state(), { day: { date: '2000-01-01', logs: 5, reserved: 9 }, next: { date: day, reserved: block } });
  stream._onLog({});
  assert.deepEqual(stream._state().day, { date: day, logs: 1, reserved: block }, 'a new day starts on its own block');
  assert.equal(stream._state().next, null);
  assert.ok(stream._state().conn);
  Object.assign(stream._state(), { day: today, next });
  // One that stops cleanly gives back the block it didn't use.
  const used = stream._state().day.logs + 3;
  stream._state().day.logs = used;
  await relead();
  assert.equal(await shared(), used, 'the shared count set back to what was counted');
  assert.equal(await cache.readCount(`pm:copy:stream:logs:${tomorrow}`, 'logs'), 0, 'and the next day\'s block given back');
  // A lead given up while the next day's block is still being written (#209 review): what's given back waits for that
  // write, so the block is given back too, not left counted against the next day.
  {
    await stream.plan();
    await stream._state().reserving;
    assert.ok(stream._state().conn);
    stream._state().next = null;
    await cache.set(`pm:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
    let release, writing = false;
    const gate = new Promise(r => { release = r; });
    cache.raiseCount = async (key, ...a) => { if (key.endsWith(tomorrow)) { writing = true; await gate; } return raise(key, ...a); };
    try {
      stream._state().day.logs = stream._state().day.reserved - 2; // the log leaves one: a block added as the logs come
      stream._onLog({});
      for (let i = 0; !writing && i < 200; i++) await new Promise(r => setTimeout(r, 10));
      assert.ok(writing, 'the next day\'s block being written');
      const counted = stream._state().day.logs;
      stream.halt(); // given up mid-write
      release();
      await new Promise(r => setTimeout(r, 300));
      assert.equal(await shared(), counted, 'the day\'s count set back to what was counted');
      assert.equal(await cache.readCount(`pm:copy:stream:logs:${tomorrow}`, 'logs'), 0, 'and the next day\'s block, written after the stop, given back');
    } finally { cache.raiseCount = raise; }
  }
  // The day turning while the next day's block is written (#209 review): a block for what's now today is today's own,
  // never kept as the next day's (which would let the next night's last minute pass with no block for the day after).
  {
    await relead();
    await stream.plan();
    await stream._state().reserving;
    const realNow = Date.now;
    stream._state().next = null;
    const dayAfter = new Date(Date.parse(tomorrow) + 86_400_000).toISOString().slice(0, 10);
    cache.raiseCount = async (key, ...a) => {
      if (key.endsWith(day)) {
        Date.now = () => Date.parse(`${tomorrow}T00:00:05Z`);
        stream._state().day = { date: tomorrow, logs: 0, reserved: 0 }; // the new day started meanwhile
      }
      return raise(key, ...a);
    };
    try {
      Date.now = () => Date.parse(`${day}T23:58:00Z`);
      stream._state().day.logs = stream._state().day.reserved - 2;
      stream._onLog({});
      await stream._state().reserving;
      assert.equal(stream._state().next, null, 'not kept as the next day\'s block');
      assert.deepEqual(stream._state().day, { date: tomorrow, logs: 0, reserved: block }, 'counted as the new day\'s own');
      cache.raiseCount = raise;
      await stream.plan();
      assert.equal(stream._state().next?.date, dayAfter, 'and the day after\'s block added at the next pass');
    } finally { Date.now = realNow; cache.raiseCount = raise; }
    await cache.set(`pm:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
    await cache.set(`pm:copy:stream:logs:${dayAfter}`, { logs: 0 }, 60);
    await relead();
    await cache.set(`pm:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
  }
  await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped'`);
  await relead();
  await cache.set(`pm:copy:stream:logs:${day}`, { logs: env.polymarketCopyStreamDailyLogs }, 60);
  cache._memSet(`pm:copy:stream:logs:${day}`, { logs: 7 }, 60); // the database's count, not this process's memory (#206 review)
  await db.query(`UPDATE polymarket_copy_follows SET status = 'active'`);
  const opened = conns.length;
  const readCount = cache.readCount;
  cache.readCount = async () => { throw new Error('the database is busy'); };
  assert.deepEqual(await stream.plan(), { usage_unread: true }, 'a count that can\'t be read is never read as none');
  assert.equal(conns.length, opened);
  cache.readCount = readCount;
  assert.equal((await stream.plan()).over_budget, true);
  assert.equal(conns.length, opened, 'no connection on a spent day');
  assert.equal(stream._state().conn, null);
  await db.query(`UPDATE polymarket_copy_follows SET status = 'stopped'`);
  await cache.set(`pm:copy:stream:logs:${day}`, { logs: 0 }, 1);
  await tick();
});
