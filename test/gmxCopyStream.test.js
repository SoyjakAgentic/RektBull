/**
 * Following GMX traders, live (gmx/copyStream.js), against a stand-in Arbitrum log connection: the filters it asks for,
 * which logs start a read, how reads are batched and capped, when the feed counts as live, the day's limit on logs, and
 * (with TEST_DATABASE_URL) the read itself (gmx/copy.readNow: at the log's block or later, never an older state than the
 * last read) and the planning pass: who leads, and no connection while nobody is followed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const RECEIVER = '0x' + 'b1'.repeat(20);
Object.assign(process.env, {
  DATABASE_URL: DB || '', GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, RPC_WS_ARBITRUM: 'wss://arbitrum.example/stand-in-key', JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '',
});
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];
const env = require('../src/config/env');
const evmStream = require('../src/providers/evmStream');
const copy = require('../src/gmx/copy');
const stream = require('../src/gmx/copyStream');
const realReadNow = copy.readNow;
const C = require('../src/gmx/constants');

// Each run starts without what an earlier run against the same database left in the cache: the stream's state (fresh
// for two minutes, which health() reads first) and its daily log counts. A database not migrated yet has no cache.
test.before(async () => {
  if (!DB) return;
  await require('../src/config/db').query(`DELETE FROM cache WHERE key LIKE 'gmx:copy:stream:%'`).catch(err => { if (err.code !== '42P01') throw err; });
});

const tick = () => new Promise(r => setImmediate(r));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const L1 = '0x' + '11'.repeat(20);
const L2 = '0x' + '22'.repeat(20);
const OTHER = '0x' + '99'.repeat(20);
const pad = a => ethers.zeroPadValue(a, 32);
const INCREASE = ethers.id('PositionIncrease');
const DECREASE = ethers.id('PositionDecrease');
const event = (account, over = {}) => ({
  address: C.ADDRESSES.eventEmitter, topics: [stream.EVENT_LOG1, INCREASE, pad(account)], data: '0x',
  transactionHash: '0x' + 'cd'.repeat(32), blockNumber: '0x3e9', removed: false, ...over,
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
  const saved = { connect: evmStream.connect, readNow: copy.readNow, whyOff: copy.whyOff, cap: env.gmxCopyStreamReadsPerMinute, day: env.gmxCopyStreamDailyLogs };
  evmStream.connect = (chain, url, opts) => { const c = fakeConn(url); c.chain = chain; c.opts = opts; conns.push(c); return c; };
  let release = () => {};
  const held = new Promise(r => { release = r; });
  copy.readNow = async due => { reads.push(Object.fromEntries(due)); if (hold) await held; return []; };
  copy.whyOff = () => null;
  t.after(() => {
    release();
    Object.assign(evmStream, { connect: saved.connect });
    Object.assign(copy, { readNow: saved.readNow, whyOff: saved.whyOff });
    Object.assign(env, { gmxCopyStreamReadsPerMinute: saved.cap, gmxCopyStreamDailyLogs: saved.day });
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
  st.conn = evmStream.connect('arbitrum', env.gmxCopyStreamWs, {});
  const f = stream.filters();
  st.expected = Object.keys(f).length;
  st.conn.sync(f);
  return st;
}

test('the filters: EventLog1 from GMX\'s EventEmitter, a position event, the followed traders\' accounts, 100 to a filter', () => {
  assert.equal(stream.EVENT_LOG1, '0x137a44067c8961cd7e1d876f4754a5a3a75989b4552f1843fc69c3b372def160', 'the topic GMX\'s EventEmitter logs (seen onchain, 20 December 2026)');
  assert.equal(stream.EMITTER, '0xc8ee91a54287db53897056e12d9819156d3822fb');
  assert.deepEqual(stream.EVENTS, [INCREASE, DECREASE]);
  const many = Array.from({ length: 205 }, (_, i) => '0x' + i.toString(16).padStart(40, '0'));
  const f = stream.filters(many);
  assert.deepEqual(Object.keys(f), ['positions:0', 'positions:1', 'positions:2']);
  assert.equal(f['positions:0'].topics[2].length, 100);
  assert.equal(f['positions:2'].topics[2].length, 5);
  assert.deepEqual(f['positions:0'].topics.slice(0, 2), [stream.EVENT_LOG1, [INCREASE, DECREASE]]);
  assert.equal(f['positions:0'].topics[2][0], pad(many[0]).toLowerCase());
  assert.equal(f['positions:0'].address, C.ADDRESSES.eventEmitter);
});

test('the live feed: which logs start a read, one read for a burst, the newest block kept, and when it counts as live', async t => {
  const { reads, conns } = stubs(t);
  const st = leading([L1, L2]);
  assert.equal(conns[0].url, 'wss://arbitrum.example/stand-in-key');
  assert.equal(conns[0].chain, 'arbitrum');
  assert.equal(stream.live(), true);

  // Not a followed trader's position: another account, another event, another contract, no block, or a block undone.
  stream._onLog(event(OTHER));
  stream._onLog({ ...event(L1), topics: [stream.EVENT_LOG1, ethers.id('OrderCreated'), pad(L1)] });
  stream._onLog({ ...event(L1), topics: [ethers.id('Transfer(address,address,uint256)'), INCREASE, pad(L1)] });
  stream._onLog(event(L1, { address: OTHER }));
  stream._onLog(event(L1, { blockNumber: null }));
  stream._onLog(event(L1, { removed: true }));
  await sleep(400); await stream._drain();
  assert.deepEqual(reads, []);
  assert.equal(st.counts.removed, 1);

  // Both traders' events in one burst, in any letter case: one read of both, each at the newest block logged for them.
  const up = e => ({ ...e, address: e.address.toUpperCase().replace('0X', '0x'), topics: e.topics.map(x => x.toUpperCase().replace('0X', '0x')) });
  stream._onLog(event(L1, { blockNumber: '0x3e9' }));
  stream._onLog(up(event(L1, { topics: [stream.EVENT_LOG1, DECREASE, pad(L1)], blockNumber: '0x3eb' })));
  stream._onLog(event(L2, { blockNumber: '0x3ea' }));
  await sleep(400); await stream._drain();
  assert.deepEqual(reads, [{ [L1]: 1003, [L2]: 1002 }]);
  assert.equal(st.counts.logs, 9, 'every pushed log counted (each is billed)');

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

test('the reads: one at a time (what comes due meanwhile is read next), and a cap a minute', async t => {
  const { reads, release } = stubs(t, { hold: true });
  env.gmxCopyStreamReadsPerMinute = 2;
  const st = leading([L1, L2]);
  stream._onLog(event(L1));
  await sleep(400);
  assert.equal(reads.length, 1);
  assert.equal(st.reading, true);
  // While that read runs, another trader's event waits for it, then is read: never dropped.
  stream._onLog(event(L2));
  await sleep(400);
  assert.equal(reads.length, 1, 'not yet');
  release();
  await sleep(400);
  assert.deepEqual(reads[1], { [L2]: 1001 });
  // The minute's allowance (2) used: the next waits for it.
  stream._onLog(event(L1));
  await sleep(400);
  assert.equal(reads.length, 2);
  assert.ok(st.counts.waited >= 1);
  assert.ok(st.due.has(L1), 'still due');
});

test('past the day\'s limit on logs, the feed closes and the poll reads everyone', async t => {
  const { conns } = stubs(t);
  env.gmxCopyStreamDailyLogs = 3;
  const st = leading([L1]);
  stream._onLog(event(OTHER)); stream._onLog(event(OTHER));
  assert.equal(st.overBudget, false);
  stream._onLog(event(OTHER));
  assert.equal(st.overBudget, true);
  assert.equal(conns[0].closed, true);
  assert.equal(st.conn, null);
  assert.equal(stream.live(), false);
  assert.match(st.status.last_error, /GMX_COPY_STREAM_DAILY_LOGS/);
});

test('switched off: no URL, or GMX_COPY_STREAM=false', async t => {
  stubs(t);
  const saved = { ws: env.gmxCopyStreamWs, on: env.gmxCopyStream };
  t.after(() => Object.assign(env, { gmxCopyStreamWs: saved.ws, gmxCopyStream: saved.on }));
  env.gmxCopyStreamWs = '';
  assert.deepEqual(await stream.plan(), { off: true });
  assert.match((await stream.health()).note, /Off there unless RPC_WS_ARBITRUM is set on it/);
  env.gmxCopyStreamWs = 'ws://arbitrum.example/key'; // not TLS, and not this machine: never used
  assert.equal(stream.configured(), false);
  env.gmxCopyStreamWs = saved.ws;
  env.gmxCopyStream = false;
  assert.equal(stream.configured(), false);
  assert.match((await stream.health()).note, /GMX_COPY_STREAM is 'false'/);
});

test('the read and the planning pass: at the log\'s block or later, never older than the last read; leading; no connection while nobody is followed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const U = ethers.Wallet.createRandom().address.toLowerCase();
  const { chainState, position, BTC_MARKET, e30 } = require('./helpers/gmxChain').install({ U, RECEIVER });
  const { conns } = stubs(t);
  copy.readNow = realReadNow; // the real read from here on
  const fresh = copy;
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  stream._reset();
  const signals = async () => (await db.query('SELECT * FROM gmx_copy_signals ORDER BY id')).rows;

  assert.deepEqual(await stream.plan(), { traders: 0, over_budget: false });
  assert.equal(conns.length, 0, 'nobody followed: no connection');
  assert.equal(stream._state().leading, true);

  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);
  await fresh.follow(acct, { leader: L1 });
  assert.deepEqual(await stream.plan(), { traders: 1, filters: 1, live: true });
  assert.equal(conns.length, 1);
  assert.deepEqual(conns[0].syncs.at(-1)['positions:0'].topics[2], [pad(L1)]);

  // The first read (the poll's) is the starting point, at block 1000.
  chainState.accounts[L1] = [];
  chainState.block = 1000;
  await fresh.tick();
  assert.equal((await db.query('SELECT read_block FROM gmx_copy_leaders')).rows[0].read_block, '1000');

  // The trader opens a BTC short, logged in block 1002. The node answers from block 1001 first (a block behind the one
  // that pushed the log): read again until it's at 1002, then recorded as seen by the feed.
  const at = BigInt(Math.floor(Date.now() / 1000));
  chainState.accounts[L1] = [position({ account: L1, market: BTC_MARKET, isLong: false, sizeUsd: 10000n * e30, tokens: 16666667n, collateral: 1000n * 10n ** 6n, at })];
  const answers = [1001, 1002];
  chainState.blocks = () => answers.shift() ?? 1002;
  chainState.reads.length = 0;
  stream._onLog(event(L1, { blockNumber: '0x3ea' }));
  await sleep(1200); await stream._drain();
  assert.equal(chainState.reads.length, 2, 'read twice: the first answer was a block behind the log');
  const [open] = await signals();
  assert.deepEqual([open.kind, open.symbol, open.via], ['open', 'BTC', 'feed']);
  assert.equal((await db.query('SELECT read_block FROM gmx_copy_leaders')).rows[0].read_block, '1002');
  const d = await fresh.delays();
  assert.deepEqual(d.seen.map(x => [x.via, x.signals]), [['feed', 1]]);
  assert.ok(d.seen[0].p50_s < 5);

  // A poll that reaches a node behind (block 1001, before the open): never compared, so no "close" from an older state.
  chainState.blocks = null;
  chainState.block = 1001;
  chainState.accounts[L1] = [];
  await db.query('UPDATE gmx_copy_leaders SET checked_at = NULL');
  await fresh.tick();
  assert.equal((await signals()).length, 1, 'an older state is never compared');
  assert.equal((await db.query('SELECT read_block FROM gmx_copy_leaders')).rows[0].read_block, '1002');
  // At a newer block the close is real: recorded by the poll.
  chainState.block = 1003;
  await db.query('UPDATE gmx_copy_leaders SET checked_at = NULL');
  await fresh.tick();
  assert.deepEqual((await signals()).map(s => [s.kind, s.via]), [['open', 'feed'], ['close', 'poll']]);

  // A node that never catches up with the log's block: given up after a few seconds, left to the poll.
  chainState.block = 1003;
  chainState.reads.length = 0;
  await db.query(`UPDATE gmx_copy_leaders SET checked_at = now() - interval '1 hour'`);
  const started = Date.now();
  const none = await fresh.readNow(new Map([[L1, 2000]]));
  assert.deepEqual(none, []);
  assert.ok(chainState.reads.length > 2 && Date.now() - started < 10_000);
  // Reads that never reached the log's block don't count as a check: the poll's backstop isn't put off (#203 review).
  assert.ok((await db.query(`SELECT checked_at < now() - interval '30 minutes' AS old FROM gmx_copy_leaders`)).rows[0].old, 'not checked by reads of an older block');
  await db.query('UPDATE gmx_copy_leaders SET checked_at = now()'); // checked just now (the feed's read at its block)

  // While the feed is live, the poll reads a trader checked since then only every GMX_COPY_BACKSTOP_MS.
  chainState.reads.length = 0;
  await fresh.tick();
  assert.equal(chainState.reads.length, 0, 'checked just now: not due at the backstop\'s pace');
  // Its state is shared, for another instance's poll and the admin panel.
  const h = await stream.health();
  assert.equal(h.state, 'live');
  assert.equal(h.traders, 1);
  // The web service has no feed URL of its own: the admin panel still reads the streaming service's state (#203 review).
  const url = env.gmxCopyStreamWs;
  env.gmxCopyStreamWs = '';
  try { assert.equal((await stream.health()).state, 'live'); } finally { env.gmxCopyStreamWs = url; }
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
  await db.query(`UPDATE gmx_copy_follows SET status = 'stopped'`);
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
  const block = Math.max(50, Math.floor(env.gmxCopyStreamDailyLogs / 100));
  const shared = () => cache.readCount(`gmx:copy:stream:logs:${day}`, 'logs');
  await db.query(`UPDATE gmx_copy_follows SET status = 'active'`);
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
  await cache.set(`gmx:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
  Date.now = () => Date.parse(`${day}T00:00:30Z`);
  try { await stream.plan(); } finally { Date.now = realNow; }
  assert.deepEqual(stream._state().next, { date: tomorrow, reserved: block });
  assert.equal(await cache.readCount(`gmx:copy:stream:logs:${tomorrow}`, 'logs'), block);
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
    await cache.set(`gmx:copy:stream:logs:${later(3)}`, { logs: 0 }, 60); // and none in the shared count either
    Date.now = () => Date.parse(`${later(3)}T00:00:10Z`);
    stream._onLog({});
    assert.equal(stream._state().conn, null, 'closed on the new day\'s first log, with no block for it');
    await stream._state().reserving;
    assert.equal(await cache.readCount(`gmx:copy:stream:logs:${later(3)}`, 'logs'), 1, 'that log saved at once');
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
  assert.equal(await cache.readCount(`gmx:copy:stream:logs:${tomorrow}`, 'logs'), 0, 'and the next day\'s block given back');
  // A lead given up while the next day's block is still being written (#209 review): what's given back waits for that
  // write, so the block is given back too, not left counted against the next day.
  {
    await stream.plan();
    await stream._state().reserving;
    assert.ok(stream._state().conn);
    stream._state().next = null;
    await cache.set(`gmx:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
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
      assert.equal(await cache.readCount(`gmx:copy:stream:logs:${tomorrow}`, 'logs'), 0, 'and the next day\'s block, written after the stop, given back');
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
    await cache.set(`gmx:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
    await cache.set(`gmx:copy:stream:logs:${dayAfter}`, { logs: 0 }, 60);
    await relead();
    await cache.set(`gmx:copy:stream:logs:${tomorrow}`, { logs: 0 }, 60);
  }
  await db.query(`UPDATE gmx_copy_follows SET status = 'stopped'`);
  await relead();
  await cache.set(`gmx:copy:stream:logs:${day}`, { logs: env.gmxCopyStreamDailyLogs }, 60);
  // Read from the database itself, not this process's memory (another leader may have counted more since; #206 review).
  cache._memSet(`gmx:copy:stream:logs:${day}`, { logs: 7 }, 60);
  await db.query(`UPDATE gmx_copy_follows SET status = 'active'`);
  const opened = conns.length;
  // A count that can't be read is never read as none: no connection until it's read.
  const readCount = cache.readCount;
  cache.readCount = async () => { throw new Error('the database is busy'); };
  assert.deepEqual(await stream.plan(), { usage_unread: true });
  assert.equal(conns.length, opened, 'no connection while the day\'s count is unread');
  cache.readCount = readCount;
  assert.equal((await stream.plan()).over_budget, true);
  assert.equal(conns.length, opened, 'no connection on a spent day');
  assert.equal(stream._state().conn, null);
  // A leader that counted less never lowers the shared count.
  await cache.raiseCount(`gmx:copy:stream:logs:${day}`, 'logs', 5, 60);
  cache._memory.delete(`gmx:copy:stream:logs:${day}`);
  assert.equal(await cache.readCount(`gmx:copy:stream:logs:${day}`, 'logs'), env.gmxCopyStreamDailyLogs);
  await db.query(`UPDATE gmx_copy_follows SET status = 'stopped'`);
  await cache.set(`gmx:copy:stream:logs:${day}`, { logs: 0 }, 1);
  await tick();
});
