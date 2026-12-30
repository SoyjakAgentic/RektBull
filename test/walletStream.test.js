/**
 * The Wallet Tracker, pushed (src/services/walletStream.js) and on every Trade desk chain (src/services/walletTracker.js):
 * what's paid in on the other chains (Arc's native USDC with no wrapped form); the filters, URLs and settings; then on
 * the real database with a stand-in chain and a stand-in WebSocket: the followed wallets subscribed; a pushed Transfer
 * read from its transaction's receipt (every Transfer in it, nothing else), recorded and alerted once; the chain read
 * itself only as a backstop while it's streamed, at once after a connection opens, every run while it's down; the
 * daily budget; the switch.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret', PUBLIC_URL: 'https://rektbull.test' });
const env = require('../src/config/env');
const evmStream = require('../src/providers/evmStream');

const sockets = [];
let subN = 0;
let unsubAnswer = true; // false: the provider doesn't confirm an unsubscribe
let subSilent = 0; // subscribes the provider makes but doesn't answer
class FakeSocket {
  constructor(url) {
    this.url = url; this.readyState = 0; this.subs = new Map();
    sockets.push(this);
    setImmediate(() => { this.readyState = 1; this.onopen?.(); });
  }
  send(text) {
    const m = JSON.parse(text);
    let result = null;
    if (m.method === 'eth_subscribe') {
      result = `0xs${++subN}`; this.subs.set(result, m.params[1]);
      if (subSilent > 0) { subSilent--; return; } // made, but no answer
    }
    if (m.method === 'eth_unsubscribe') { if (unsubAnswer) this.subs.delete(m.params[0]); result = unsubAnswer; }
    setImmediate(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) }));
  }
  push(sub, log) { this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: sub, result: log } }) }); }
  subFor(pred) { return [...this.subs.entries()].find(([, f]) => pred(f))?.[0]; }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
}
// A write of the day's count (a query string, or a config with its own read deadline).
const usedWrite = (sql, params) => {
  const text = typeof sql === 'string' ? sql : sql?.text;
  return /^\s*INSERT INTO cache/.test(text || '') && String((params ?? sql?.values)?.[0]).startsWith('wallet:stream:used:');
};
// The lock's own connection, whose saves (the stop's) are stubbed: returns the undo.
const onLockSaves = (lk, fn) => {
  lk.query = (sql, ...rest) => (usedWrite(sql, rest[0]) ? fn() : Object.getPrototypeOf(lk).query.call(lk, sql, ...rest));
  return () => { delete lk.query; };
};
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };

const T = n => '0x' + n.toString(16).padStart(40, '0');
const H = n => '0x' + n.toString(16).padStart(64, '0');
const W = T(0xaa01), POOL = T(0xcc03), ROUTER = T(0xdd04), MEME = T(0xee05);
const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const APPROVAL = ethers.id('Approval(address,address,uint256)');
const pad = a => '0x' + a.slice(2).padStart(64, '0');
let idx = 0;
const log = (tx, token, from, to, amount, block = 100, topic = TRANSFER) => ({ address: token, transactionHash: tx, logIndex: '0x' + (idx++).toString(16), blockNumber: '0x' + block.toString(16), topics: [topic, pad(from), pad(to)], data: ethers.toBeHex(amount, 32) });

test('wallet tracker on every Trade desk chain: what trades are paid in, from the Trade desk\'s own bases', async () => {
  env.databaseUrl = '';
  const wt = require('../src/services/walletTracker');
  const { TRADE_CHAINS } = require('../src/trade/chains');
  assert.deepEqual(wt.CHAINS, Object.keys(TRADE_CHAINS), 'every chain the Trade desk trades on');
  assert.deepEqual(wt.NATIVE.robinhood, { symbol: 'ETH', wrapped: '0x0bd7d308f8e1639fab988df18a8011f41eacad73' });
  assert.deepEqual(wt.NATIVE.polygon, { symbol: 'POL', wrapped: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270' });
  assert.deepEqual(wt.NATIVE.hyperevm, { symbol: 'HYPE', wrapped: '0x5555555555555555555555555555555555555555' });
  assert.deepEqual(wt.NATIVE.arc, { symbol: 'USDC', wrapped: null, priced: '0x3600000000000000000000000000000000000000' }, 'Arc\'s native coin is USDC, priced as its ERC-20');
  assert.deepEqual(Object.values(wt.QUOTE.robinhood).sort(), ['USDG', 'WETH']);
  assert.deepEqual(Object.values(wt.QUOTE.monad).sort(), ['USDC', 'USDT0', 'WMON']);
  assert.equal(wt.QUOTE.base['0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b'], 'VIRTUAL', 'the first four keep their own lists');

  // On Polygon, MEME bought with WPOL is a buy paid in WPOL; WPOL is never the thing traded.
  const WPOL = '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270';
  const none = async () => null;
  const poly = await wt.tradesIn('polygon', [log(H(1), WPOL, W, POOL, 10n ** 18n), log(H(1), MEME, POOL, W, 5n)], new Set([W]), async () => ({ from: W, to: ROUTER, value: '0x0' }), none);
  assert.deepEqual(poly.map(t => [t.side, t.token, t.other.token]), [['buy', MEME, WPOL]]);
  // On Arc a coin sent out with nothing back in the logs: no wrapped coin to have been unwrapped, so not a sale (and no error).
  const arc = await wt.tradesIn('arc', [log(H(2), MEME, W, POOL, 5n)], new Set([W]), none, async () => ({ from: W, to: ROUTER, logs: [] }));
  assert.deepEqual(arc, []);

  // Which chains are read: the four with keyless log endpoints, and another once its own endpoint is set.
  assert.deepEqual(wt.tracked(), ['base', 'ethereum', 'arbitrum', 'bsc']);
  process.env.RPC_URLS_ROBINHOOD = 'https://node.example/robinhood-key';
  try {
    assert.deepEqual(wt.tracked(), ['base', 'ethereum', 'arbitrum', 'bsc', 'robinhood']);
  } finally { delete process.env.RPC_URLS_ROBINHOOD; }
});

test('wallet stream: filters per 100 wallets, the URLs, the settings', () => {
  const ws = require('../src/services/walletStream');
  const wallets = Array.from({ length: 150 }, (_, i) => T(0x1000 + i));
  const f = ws.filtersFor(wallets);
  assert.deepEqual(Object.keys(f), ['out:0', 'in:0', 'out:1', 'in:1']);
  assert.equal(f['out:0'].topics[1].length, 100);
  assert.deepEqual(f['in:1'].topics.slice(0, 2), [TRANSFER, null]);
  assert.equal(f['in:1'].topics[2].length, 50);
  // A transaction's pushed logs are gathered 250 ms on chains with sub-second blocks, 750 ms elsewhere.
  assert.deepEqual(['base', 'arbitrum', 'bsc', 'ethereum'].map(ws.flushMs), [250, 250, 250, 750]);
  assert.equal(f['out:0'].topics[1][0], pad(T(0x1000)));

  const saved = { base: env.memeStreamWsBase, bsc: env.memeStreamWsBsc };
  try {
    env.memeStreamWsBase = ''; env.memeStreamWsBsc = '';
    assert.equal(ws.configured(), false);
    env.memeStreamWsBsc = 'wss://node.example/bsc-key';
    env.memeStreamWsBase = 'wss://node.example/base-key';
    assert.equal(ws.configured(), false, 'the order triggers\' URLs are never used: the tracker has its own, set on purpose');
    process.env.RPC_WS_ETHEREUM = 'wss://node.example/eth-key';
    process.env.RPC_WS_ROBINHOOD = 'wss://node.example/robinhood-key'; // no RPC_URLS_ROBINHOOD: not a chain the tracker reads
    process.env.RPC_WS_ARBITRUM = 'https://not-a-websocket';
    process.env.RPC_WS_BSC = 'ws://node.example/bsc-key'; // the key in the clear: never used
    assert.deepEqual(ws.urls(), { ethereum: 'wss://node.example/eth-key' }, 'only its own, and only over TLS');
    process.env.RPC_WS_BASE = 'ws://127.0.0.1:8546';
    assert.equal(ws.urls().base, 'ws://127.0.0.1:8546', 'plain ws:// only to a node on this machine');
  } finally {
    Object.assign(env, { memeStreamWsBase: saved.base, memeStreamWsBsc: saved.bsc });
    for (const k of ['RPC_WS_ETHEREUM', 'RPC_WS_ROBINHOOD', 'RPC_WS_ARBITRUM', 'RPC_WS_BSC', 'RPC_WS_BASE']) delete process.env[k];
  }
  assert.deepEqual(ws.check({ on: 0, daily_budget: 50000, backstop_s: 30 }), { on: false, daily_budget: 50000, backstop_s: 30 });
  assert.throws(() => ws.check({ backstop_s: 90 }), /backstop_s must be a whole number from 10 to 60/, 'a minute of retries left within the tracker\'s two minutes');
  assert.throws(() => ws.check({ poll_s: 1 }), /poll_s must be a whole number from 5 to 60/);

  // The alert budget is one object, reset in place: a pass still recording under the last window charges the same one.
  const wt = require('../src/services/walletTracker');
  const first = wt.alertWindow(1e12);
  first.left = 0;
  const next = wt.alertWindow(1e12 + 6000);
  assert.equal(next, first);
  assert.equal(next.left, wt.ALERTS_PER_TICK);
});

test('evm stream: an unsubscribe the provider doesn\'t confirm reconnects with only what\'s wanted', async () => {
  sockets.length = 0;
  evmStream._setSocket(url => new FakeSocket(url));
  const c = evmStream.connect('base', 'wss://node.example/k', { onLog: () => {} });
  try {
    await settle();
    await c.sync({ a: { topics: ['0x01'] }, b: { topics: ['0x02'] } });
    assert.equal(sockets[0].subs.size, 2);
    unsubAnswer = false;
    await c.sync({ a: { topics: ['0x01'] } });
    assert.equal(sockets[0].readyState, 3, 'closed: the provider may still hold b, pushing and billing');
    for (let i = 0; i < 40 && sockets.length < 2; i++) await new Promise(res => setTimeout(res, 100));
    await settle();
    assert.equal(sockets.length, 2, 'reconnected');
    assert.deepEqual([...sockets[1].subs.values()], [{ topics: ['0x01'] }], 'with only what\'s wanted');
  } finally { unsubAnswer = true; c.close(); evmStream._setSocket(null); }
});

test('evm stream: a subscribe the provider made but didn\'t answer reconnects with only what\'s wanted', async () => {
  sockets.length = 0;
  evmStream._setSocket(url => new FakeSocket(url));
  evmStream._setRequestMs(100);
  const awake = setInterval(() => {}, 1000); // the adapter's timers don't hold the process open
  const c = evmStream.connect('base', 'wss://node.example/k', { onLog: () => {} });
  try {
    await settle();
    subSilent = 1;
    await c.sync({ a: { topics: ['0x01'] }, b: { topics: ['0x02'] } });
    assert.equal(sockets[0].readyState, 3, 'closed: the provider may hold a filter under an id never learned');
    assert.equal(sockets[0].subs.size, 1, '(it does, here)');
    for (let i = 0; i < 40 && sockets.length < 2; i++) await new Promise(res => setTimeout(res, 100));
    await settle();
    assert.equal(sockets.length, 2, 'reconnected');
    assert.deepEqual([...sockets[1].subs.values()], [{ topics: ['0x01'] }, { topics: ['0x02'] }], 'each wanted filter once');
    assert.equal(c.status().subscriptions, 2);
  } finally { clearInterval(awake); subSilent = 0; evmStream._setRequestMs(null); c.close(); evmStream._setSocket(null); }
});

test('evm stream: a sync while another runs (a reconnect\'s and the caller\'s) subscribes each filter once', async () => {
  sockets.length = 0;
  evmStream._setSocket(url => new FakeSocket(url));
  const c = evmStream.connect('base', 'wss://node.example/k', { onLog: () => {} });
  try {
    const f = { a: { topics: ['0x01'] }, b: { topics: ['0x02'] } };
    await c.sync(f); // not connected yet: only what's wanted
    await new Promise(res => setImmediate(res)); // opened: its own sync is under way
    await c.sync(f); // the caller's, meanwhile
    await settle();
    assert.equal(sockets[0].subs.size, 2, 'each filter once at the provider: none it has no id for');
    assert.equal(c.status().subscriptions, 2);
  } finally { c.close(); evmStream._setSocket(null); }
});

test('evm stream: a filter dropped while a subscribe waits for its answer is never sent', async () => {
  sockets.length = 0;
  evmStream._setSocket(url => new FakeSocket(url));
  const c = evmStream.connect('base', 'wss://node.example/k', { onLog: () => {} });
  try {
    await c.sync({}); // not connected yet
    await settle(); // opened, its own sync done
    const sent = [];
    const send = sockets[0].send.bind(sockets[0]);
    sockets[0].send = text => { const m = JSON.parse(text); if (m.method === 'eth_subscribe') sent.push(m.params[1]); send(text); };
    const first = c.sync({ a: { topics: ['0x01'] }, b: { topics: ['0x02'] } }); // a's subscribe goes out, its answer due
    await new Promise(res => setImmediate(res));
    const second = c.sync({ a: { topics: ['0x01'] }, c: { topics: ['0x03'] } }); // b dropped meanwhile, c added
    await Promise.all([first, second]); await settle();
    assert.deepEqual(sent.map(f => f.topics[0]), ['0x01', '0x03'], 'b never sent');
    assert.equal(sockets[0].subs.size, 2);
  } finally { c.close(); evmStream._setSocket(null); }
});

test('wallet stream, end to end: pushed, read from the receipt, alerted once; the backstop; reconnects; the budget; the switch', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  env.databaseUrl = DB;
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const cache = require('../src/lib/cache');
  const admin = require('../src/admin/settings');
  const wt = require('../src/services/walletTracker');
  const stream = require('../src/services/walletStream');
  const saved = { base: env.memeStreamWsBase, bsc: env.memeStreamWsBsc };
  Object.assign(env, { memeStreamWsBase: '', memeStreamWsBsc: '' });
  process.env.RPC_WS_BASE = 'wss://node.example/base-key';
  sockets.length = 0;
  evmStream._setSocket(url => new FakeSocket(url));

  const rpc = require('../src/providers/rpc');
  const prices = require('../src/providers/prices');
  const orig = { rpc: rpc.evmRpc, logs: rpc.evmTopicLogs, usd: prices.usdPrices, scan: require('../src/services/tokenRisk').scanToken, forTrade: require('../src/services/launches').forTrade };
  t.after(async () => {
    stream.halt();
    rpc.evmRpc = orig.rpc; rpc.evmTopicLogs = orig.logs; prices.usdPrices = orig.usd;
    require('../src/services/tokenRisk').scanToken = orig.scan; require('../src/services/launches').forTrade = orig.forTrade;
    evmStream._setSocket(null); Object.assign(env, saved); delete process.env.RPC_WS_BASE;
    await db.getPool().end();
  });

  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const ERC20 = new ethers.Interface(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
  let head = 1000;
  const receipts = {};
  const asked = { receipts: 0, logs: [] };
  let priced = 0;
  rpc.evmRpc = async (chain, method, params) => {
    if (method === 'eth_blockNumber') return '0x' + (chain === 'base' ? head : 50).toString(16);
    if (method === 'eth_getTransactionReceipt') { asked.receipts++; return receipts[params[0]] || null; }
    if (method === 'eth_getTransactionByHash') return { from: W, to: ROUTER, value: '0x0' };
    if (method === 'eth_getBlockByNumber') return { timestamp: '0x' + (Number(params[0]) * 2).toString(16) };
    if (method === 'eth_call') {
      const sel = params[0].data.slice(0, 10);
      if (sel === ERC20.getFunction('symbol').selector) return ERC20.encodeFunctionResult('symbol', [params[0].to === MEME ? 'MEME' : 'X']);
      return ERC20.encodeFunctionResult('decimals', [18]);
    }
    throw new Error(`unexpected ${method}`);
  };
  let blockLogs = [];
  rpc.evmTopicLogs = async (chain, filter) => {
    asked.logs.push(chain);
    if (chain !== 'base') return [];
    const dir = filter.topics[1] ? 1 : 2;
    return blockLogs.filter(x => filter.topics[dir].includes(x.topics[dir]));
  };
  prices.usdPrices = async ids => { priced++; return Object.fromEntries(ids.filter(id => id.endsWith(USDC)).map(id => [id, 1])); };
  require('../src/services/tokenRisk').scanToken = async () => ({ verdict: 'low', flags: [] });
  require('../src/services/launches').forTrade = async () => ({ young: false });

  const { rows: [a] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'ab'.repeat(20)}') RETURNING id`);
  await wt.follow(a.id, { address: W, label: 'Smart money' });

  // 1. The plan: Base's URL is set, so Base is streamed; W in both its filters.
  await stream.plan(); await settle();
  const sock = sockets[0];
  assert.equal(sock.url, 'wss://node.example/base-key');
  assert.equal(sock.subs.size, 2);
  const outSub = sock.subFor(f => f.topics[1]?.includes(pad(W)));
  const inSub = sock.subFor(f => f.topics[1] === null && f.topics[2].includes(pad(W)));
  assert.ok(outSub && inSub, 'Transfers from W and to W');

  // 2. Just connected: Base is read at once (the catch-up); the others every run, as before.
  assert.deepEqual(await stream.paces(['base', 'ethereum']), { base: 0, ethereum: 5 });
  let r = await wt.tick();
  assert.deepEqual(r.find(x => x.chain === 'base'), { chain: 'base', blocks: 1, trades: 0 });
  assert.deepEqual(await stream.paces(['base', 'ethereum']), { base: 60, ethereum: 5 }, 'caught up: a backstop read once a minute');
  asked.logs.length = 0;
  r = await wt.tick();
  assert.equal(r.find(x => x.chain === 'base'), undefined, 'Base isn\'t read again within the minute');
  assert.ok(r.find(x => x.chain === 'ethereum') && !asked.logs.includes('base'), 'Ethereum (not streamed) still is');

  // 3. W swaps 100 USDC for MEME. Its two Transfers are pushed (one to each filter): one receipt, read for every
  // Transfer in it and nothing else (W's approval of the router in the same transaction is no trade).
  const swap = [log(H(42), USDC, W, POOL, 100_000000n, 1001), log(H(42), MEME, POOL, W, 5000n * 10n ** 18n, 1001), log(H(42), USDC, W, ROUTER, 10n ** 30n, 1001, APPROVAL)];
  receipts[H(42)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x3e9', logs: swap };
  sock.push(outSub, swap[0]);
  sock.push(inSub, swap[1]);
  await stream._drain();
  assert.equal(asked.receipts, 1, 'one receipt for the transaction');
  let { rows: trades } = await db.query('SELECT * FROM wallet_trades');
  assert.deepEqual(trades.map(x => [x.side, x.token, Number(x.amount), x.other.token, x.other.amount, Number(x.usd)]), [['buy', MEME, 5000, USDC, 100, 100]]);
  let { rows: alerts } = await db.query('SELECT * FROM monitor_alerts');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, 'Smart money bought MEME on Base');

  // Pushed again (a reconnect resubscribing), a block undone, a reverted transaction: nothing new.
  sock.push(inSub, swap[1]);
  sock.push(inSub, { ...log(H(43), MEME, POOL, W, 7n, 1002), removed: true });
  receipts[H(44)] = { status: '0x0', from: W, to: ROUTER, logs: [log(H(44), USDC, W, POOL, 5n, 1002), log(H(44), MEME, POOL, W, 7n, 1002)] };
  sock.push(inSub, receipts[H(44)].logs[1]);
  await stream._drain();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM monitor_alerts')).rows[0].n, 1);

  // A transaction from further back than two minutes (60 blocks here; a provider replaying an old one, never recorded)
  // isn't a signal: left out, as the tracker's own reads leave it.
  const oldSwap = [log(H(90), USDC, W, POOL, 100_000000n, head - 500), log(H(90), MEME, POOL, W, 5n * 10n ** 18n, head - 500)];
  receipts[H(90)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x' + (head - 500).toString(16), logs: oldSwap };
  sock.push(inSub, oldSwap[1]);
  await stream._drain();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, 1, 'the old swap isn\'t recorded');

  // A receipt the node doesn't have yet: asked again on the next plan, and the trade is recorded then.
  stream._state.retryMs = 10;
  const late = [log(H(45), USDC, W, POOL, 50_000000n, 1002), log(H(45), MEME, POOL, W, 2500n * 10n ** 18n, 1002)];
  sock.push(inSub, late[1]);
  await stream._drain();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, 1, 'not yet');
  receipts[H(45)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x3ea', logs: late };
  await stream.plan(); await stream._drain();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, 2, 'read on the next plan');
  assert.equal(stream._state.retry.size, 0);
  await db.query(`DELETE FROM wallet_trades WHERE tx_hash = $1`, [H(45)]);
  await db.query(`DELETE FROM monitor_alerts WHERE detail->>'tx' = $1`, [H(45)]);

  // 4. The backstop, a minute later, reads the same blocks: the trade is known, so it isn't described (priced) or alerted again.
  head = 1002;
  blockLogs = swap.slice(0, 2);
  wt._lastRead.set('base', Date.now() - 61_000);
  const pricedBefore = priced;
  r = await wt.tick();
  assert.deepEqual(r.find(x => x.chain === 'base'), { chain: 'base', blocks: 2, trades: 0 });
  assert.equal(priced, pricedBefore, 'a known trade isn\'t described again');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM monitor_alerts')).rows[0].n, 1);

  // 5. A new followed wallet joins the filters on the next plan.
  await wt.follow(a.id, { address: T(0x5001) });
  await stream.plan(); await settle();
  assert.ok(sock.subFor(f => f.topics[1]?.includes(pad(T(0x5001)))), 'subscribed');

  // 6. The connection drops: Base is read every run until it's back, then at once, then once a minute.
  sock.close();
  assert.equal((await stream.paces(['base'])).base, 5);
  for (let i = 0; i < 40 && sockets.length < 2; i++) await new Promise(res => setTimeout(res, 100));
  await settle();
  assert.equal(sockets.length, 2, 'reconnected');
  assert.equal((await stream.paces(['base'])).base, 0, 'catching up');
  await wt.tick();
  assert.equal((await stream.paces(['base'])).base, 60);

  // 7. The health view.
  await stream.plan(); await settle();
  let h = await stream.health();
  assert.equal(h.state, 'live');
  assert.match(h.note, /2 followed wallets/);
  assert.match(h.note, /base: live \(read itself every 60 s\)/);

  // 8. The daily budget: once used, mid-burst, the connection is closed (ending every subscription at the provider,
  // which an unsubscribe can't promise), and Base is read every run until tomorrow.
  const sock2 = sockets[1];
  await admin.set('wallet_stream', { daily_budget: 1000 }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle(); // the plan takes the new budget
  const live2 = sock2.subFor(f => f.topics[1] === null);
  for (let i = 0; i < 1000; i++) sock2.push(live2, { removed: true });
  await settle();
  assert.equal(sock2.readyState, 3, 'over budget mid-burst: closed at once, not at the next plan');
  await stream.plan(); await settle();
  assert.equal(sockets.length, 2, 'and no new connection today');
  assert.equal((await stream.paces(['base'])).base, 5);
  h = await stream.health();
  assert.equal(h.state, 'over budget');
  assert.match(h.note, /Over budget: every chain is read every few seconds until tomorrow/);

  // Switching it off and on (or a restart, or another worker taking over) doesn't give the day's budget back, even
  // when this process's in-memory copy of the count is an older one.
  await admin.set('wallet_stream', { on: false, daily_budget: 1000 }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();
  stream._state.used = { date: null, n: 0 }; // as a fresh process would start: only the shared count to go on
  cache._memSet(`wallet:stream:used:${new Date().toISOString().slice(0, 10)}`, 1, 3600); // a stale local copy
  await admin.set('wallet_stream', { on: true, daily_budget: 1000 }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();
  assert.equal(sockets.length, 2, 'still over today\'s budget: no connection');
  assert.ok(stream._state.used.n >= 1000, 'the count from the database');

  // A bigger budget: streaming again, and the new connection asks for a catch-up read.
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();
  assert.equal(sockets.length, 3, 'connected again');
  assert.equal((await stream.paces(['base'])).base, 0);

  // A read that started before a reconnect answers only the catch-up it started under; the reconnect's own stays.
  const before = stream.mark('base');
  assert.ok(before > 0);
  stream._state.catchUp.set('base', before + 1); // the connection dropped and came back while the chain was read
  stream.read('base', before);
  assert.equal((await stream.paces(['base'])).base, 0, 'the reconnect\'s catch-up is still to come');
  stream.read('base', stream.mark('base'));
  assert.equal((await stream.paces(['base'])).base, 60);

  // The saved setting is what counts, not this process's copy of it (a worker that just started has none).
  const sock3 = sockets[2];
  await db.query(`UPDATE admin_settings SET value = '{"on": false}' WHERE key = 'wallet_stream'`);
  assert.equal(stream.get().on, true, 'the in-memory copy still says on');
  await stream.plan(); await settle();
  assert.equal(sock3.readyState, 3, 'closed: the database says off');
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();
  assert.equal(sockets.length, 4, 'on again');

  // The saved setting can't be read (the database down): the stream stops, since its permission can't be checked,
  // and the pass fails; the tracker polls.
  const readSetting = admin.read;
  admin.read = async () => { throw new Error('database down'); };
  try {
    await assert.rejects(stream.plan(), /database down/);
  } finally { admin.read = readSetting; }
  await settle();
  assert.equal(sockets[3].readyState, 3, 'closed');
  assert.equal(stream._state.leading, false, 'and the lead let go');
  assert.equal((await stream.paces(['base'])).base, 5);
  await stream.plan(); await settle();
  assert.equal(sockets.length, 5, 'back once it reads');

  // Taking the lead, the day's count can't be read: it doesn't lead (a count it can't check could reopen
  // subscriptions over the budget), and leads once it can.
  stream._stopAll(); await settle();
  const query = db.query;
  db.query = async (sql, params) => { if (/SELECT value FROM cache/.test(sql)) throw new Error('count unreadable'); return query.call(db, sql, params); };
  try {
    await assert.rejects(stream.plan(), /count unreadable/);
  } finally { db.query = query; }
  assert.equal(stream._state.leading, false);
  assert.equal(sockets.length, 5, 'no connection');
  await stream.plan(); await settle();
  assert.equal(stream._state.leading, true);
  assert.equal(sockets.length, 6);

  // Passes run one at a time; one the stream was stopped under (the lock lost, the switch) opens nothing more.
  const watched = wt.walletsWatched;
  let release, calls = 0;
  const gate = new Promise(res => { release = res; });
  wt.walletsWatched = async () => { calls++; await gate; return watched(); };
  let p1, p2;
  try {
    p1 = stream.plan(); p2 = stream.plan();
    for (let i = 0; i < 100 && !calls; i++) await new Promise(res => setTimeout(res, 10));
    await new Promise(res => setTimeout(res, 50));
    assert.equal(calls, 1, 'the second pass waits for the first');
    stream._stopAll(); // stopped while the first pass waits
    assert.equal(sockets[4].readyState, 3);
    release();
    assert.deepEqual(await p1, { stale: true }, 'it opens nothing');
    assert.equal(sockets.length, 6);
    await p2; await settle();
    assert.equal(calls, 2, 'then the next pass, which decides afresh');
    assert.equal(sockets.length, 7);
  } finally { release(); wt.walletsWatched = watched; await Promise.allSettled([p1, p2]); }

  // A pushed trade still being read when the stream stops isn't recorded or alerted by it: the tracker's own reads
  // (its cursor never moved for it) do that.
  const sock7 = sockets[6];
  const tradesBefore = (await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n;
  const caught = [log(H(46), USDC, W, POOL, 70_000000n, 1003), log(H(46), MEME, POOL, W, 3000n * 10n ** 18n, 1003)];
  receipts[H(46)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x3eb', logs: caught };
  const evm = rpc.evmRpc;
  let hold;
  const held = new Promise(res => { hold = res; });
  let reading = false;
  rpc.evmRpc = async (c, m, p) => { if (m === 'eth_getTransactionReceipt' && p[0] === H(46)) { reading = true; await held; } return evm(c, m, p); };
  try {
    sock7.push(sock7.subFor(f => f.topics[1] === null), caught[1]);
    for (let i = 0; i < 50 && !reading; i++) await new Promise(res => setTimeout(res, 50));
    assert.ok(reading, 'its receipt is being read');
    stream._stopAll();
    hold();
    await stream._drain();
  } finally { hold(); rpc.evmRpc = evm; }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, tradesBefore, 'not recorded by the stopped stream');
  await stream.plan(); await settle();
  assert.equal(sockets.length, 8, 'streaming again');

  // Halted while a pass reads the saved setting: that pass (and any queued behind it) opens nothing.
  stream._stopAll(); await settle();
  const readNow = admin.read;
  let letRead;
  const reading2 = new Promise(res => { letRead = res; });
  admin.read = async key => { await reading2; return readNow(key); };
  let halted;
  try {
    halted = stream.plan();
    await new Promise(res => setTimeout(res, 20));
    stream.halt();
    letRead();
    assert.deepEqual(await halted, { stale: true });
    assert.deepEqual(await stream.plan(), { off: true }, 'queued after the halt: nothing');
  } finally { letRead(); admin.read = readNow; }
  await settle();
  assert.equal(sockets.length, 8, 'no connection after the halt');
  assert.equal(stream._state.leading, false);
  stream._state.halted = false; // as start() does
  await stream.plan(); await settle();
  assert.equal(sockets.length, 9);

  // A partial change from the admin panel is merged with the saved value under its lock, not with this process's copy.
  await db.query(`UPDATE admin_settings SET value = '{"on": false}' WHERE key = 'wallet_stream'`); // switched off elsewhere
  assert.equal(stream.get().on, true, 'this process\'s copy still says on');
  const out = await admin.set('wallet_stream', before => ({ ...(before || {}), daily_budget: 2000 }), { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  assert.deepEqual(out.after, { on: false, daily_budget: 2000 }, 'still off');
  assert.equal(stream.get().on, false);
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();

  // The budget's save and a stop, in either order: the lock is let go only after every save, and no save comes after.
  const usedRow = async () => Number((await db.query(`SELECT value FROM cache WHERE key = $1`, [`wallet:stream:used:${new Date().toISOString().slice(0, 10)}`])).rows[0]?.value);
  const lockFree = async () => {
    const other = await db.getPool().connect();
    try {
      const { rows: [r] } = await other.query('SELECT pg_try_advisory_lock(727041) AS ok');
      if (r.ok) await other.query('SELECT pg_advisory_unlock(727041)');
      return r.ok;
    } finally { other.release(); }
  };
  const tripBudget = async (beforePush = () => {}) => {
    await stream.plan(); await settle();
    const s = sockets[sockets.length - 1];
    await admin.set('wallet_stream', { on: true, daily_budget: stream._state.used.n + 3 }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
    await stream.plan(); await settle();
    const sub = s.subFor(f => f.topics[1] === null);
    beforePush();
    for (let i = 0; i < 5; i++) s.push(sub, { removed: true });
    return s;
  };
  // (a) Stopped before the budget's deferred close runs: it does nothing, and a new leader's count stays.
  await tripBudget();
  const q0 = db.query;
  const isSave = (sql, params) => usedWrite(sql, params);
  // The count's writes stubbed alike, through the pool (the budget's, the timer's) or the lock's own connection (the
  // stop's). Returns the undo.
  const onSaves = fn => {
    const lk = stream._state.lock, lq = lk && lk.query;
    db.query = (sql, params) => (isSave(sql, params) ? fn(() => q0.call(db, sql, params)) : q0.call(db, sql, params));
    if (lk) lk.query = (sql, ...rest) => (isSave(sql, rest[0]) ? fn(() => lq.call(lk, sql, ...rest)) : lq.call(lk, sql, ...rest));
    return () => { db.query = q0; if (lk) delete lk.query; };
  };
  let savesAfterStop = 0;
  let undo = onSaves(go => { savesAfterStop++; return go(); });
  try {
    stream._stopAll();
    await settle();
    await stream._state.unlocking;
    await stream._state.saving;
  } finally { undo(); }
  assert.equal(savesAfterStop, 1, 'only the stop\'s own save: the budget\'s deferred one never runs after it');
  assert.ok(await lockFree(), 'let go');
  const counted = await usedRow();
  await db.query(`UPDATE cache SET value = $2 WHERE key = $1`, [`wallet:stream:used:${new Date().toISOString().slice(0, 10)}`, JSON.stringify(counted + 500)]); // the next leader's
  await settle();
  assert.equal(await usedRow(), counted + 500, 'no late save over the next leader\'s count');
  // (b) The budget's save under way when the stop comes: the lock waits for it.
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  let letSave, block = false;
  const saving = new Promise(res => { letSave = res; });
  db.query = async (sql, params) => { if (block && isSave(sql, params)) await saving; return q0.call(db, sql, params); };
  try {
    await tripBudget(() => { block = true; }); // only the budget's save waits
    await settle(); // the deferred close ran and its save waits
    stream._stopAll();
    await new Promise(res => setTimeout(res, 30));
    assert.equal(await lockFree(), false, 'held while the save is under way');
    letSave();
    await stream._state.unlocking;
    assert.ok(await lockFree(), 'then let go');
  } finally { letSave(); db.query = q0; }
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();

  // The final count is a real database write, tried again if it fails, before the lock is let go; and a stored count
  // is never lowered.
  const stored = await usedRow();
  stream._state.used.n = stored + 7;
  let fails = 2;
  const failing = async go => { if (fails > 0) { fails--; throw new Error('write failed'); } return go(); };
  undo = onSaves(failing);
  try {
    stream._stopAll();
    await stream._state.unlocking;
  } finally { undo(); }
  assert.equal(fails, 0, 'failed twice');
  assert.equal(await usedRow(), stream._state.used.n, 'then saved, before the lock went');
  assert.ok(stream._state.used.n >= stored + 7);
  assert.ok(await lockFree());
  await stream.plan(); await settle();
  const high = await usedRow();
  assert.ok(high >= stored + 7);
  stream._state.used.n = 1; // a lower count than what's stored
  await stream._stopAll(); await stream._state.unlocking;
  assert.equal(await usedRow(), high, 'never lowered');
  await stream.plan(); await settle();

  // Failing more often than the stop's tries: the lock is kept (no worker streams) until the count is saved.
  stream._state.saveRetryMs = 5;
  stream._state.used.n = high + 3;
  fails = 8;
  undo = onSaves(failing);
  try {
    stream._stopAll();
    for (let i = 0; i < 100 && fails > 2; i++) await new Promise(res => setTimeout(res, 10));
    assert.equal(await lockFree(), false, 'held past the stop\'s five tries');
    await stream._state.unlocking;
  } finally { undo(); stream._state.saveRetryMs = 500; }
  assert.equal(fails, 0);
  assert.equal(await usedRow(), stream._state.used.n, 'saved, then let go');
  assert.ok(await lockFree());

  // The lock's connection stops answering while the count can't be saved: the hold ends at the check's deadline, and
  // the lock is let go (unlocked, or its connection closed), not kept hanging.
  await stream.plan(); await settle();
  const lk = stream._state.lock;
  stream._state.saveRetryMs = 5; stream._state.lockCheckMs = 100;
  stream._state.used.n += 3;
  lk.query = (sql, ...rest) => (sql === 'SELECT 1' ? new Promise(() => {}) : isSave(sql, rest[0]) ? Promise.reject(new Error('write failed')) : Object.getPrototypeOf(lk).query.call(lk, sql, ...rest));
  try {
    stream._stopAll();
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 2000))]);
    assert.ok(await lockFree(), 'let go at the deadline');
  } finally { delete lk.query; stream._state.saveRetryMs = 500; stream._state.lockCheckMs = 10_000; }
  await stream.plan(); await settle();
  await stream._stopAll(); await stream._state.unlocking;
  assert.ok(await lockFree());

  // A write of the count that never answers: it counts as failed at its deadline, so the hold still checks the lock's
  // connection, and lets go once that's gone.
  await stream.plan(); await settle();
  const lk2 = stream._state.lock;
  stream._state.saveRetryMs = 5; stream._state.lockCheckMs = 100; stream._state.saveWriteMs = 100;
  stream._state.used.n += 3;
  let gone = false;
  lk2.query = (sql, ...rest) => (isSave(sql, rest[0]) ? new Promise(() => {}) : gone && sql === 'SELECT 1' ? Promise.reject(new Error('gone')) : Object.getPrototypeOf(lk2).query.call(lk2, sql, ...rest));
  try {
    stream._stopAll();
    await new Promise(res => setTimeout(res, 300));
    assert.equal(await lockFree(), false, 'held while its connection answers');
    gone = true;
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 2000))]);
    assert.ok(await lockFree(), 'let go: the hung write didn\'t stall it');
  } finally { delete lk2.query; stream._state.saveRetryMs = 500; stream._state.lockCheckMs = 10_000; stream._state.saveWriteMs = 10_000; }

  // The stop's writes that really hang (another connection holds the count's row): they wait one after another on the
  // lock's own connection, so retries never take the pool's connections from everything else; once the row is free,
  // it's saved.
  await stream.plan(); await settle();
  const { Client } = require('pg');
  const blocker = new Client({ connectionString: DB });
  await blocker.connect();
  const usedKeyNow = `wallet:stream:used:${new Date().toISOString().slice(0, 10)}`;
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM cache WHERE key = $1 FOR UPDATE', [usedKeyNow]);
  stream._state.saveRetryMs = 5; stream._state.saveWriteMs = 150;
  stream._state.used.n += 3;
  try {
    stream._stopAll();
    await new Promise(res => setTimeout(res, 2500)); // more retries than the pool has connections
    const t0 = Date.now();
    await Promise.race([db.query('SELECT 1'), new Promise((res, rej) => setTimeout(() => rej(new Error('pool exhausted')), 1000))]);
    assert.ok(Date.now() - t0 < 1000, 'the pool still answers');
    assert.equal(await lockFree(), false, 'held: the count isn\'t saved');
  } finally {
    await blocker.query('COMMIT').catch(() => {}); await blocker.end();
    stream._state.saveRetryMs = 500;
  }
  await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 8000))]); // (slack for a slow CI runner)
  stream._state.saveWriteMs = 10_000;
  assert.ok(await lockFree(), 'saved once the row was free, then let go');
  assert.ok(await usedRow() >= stream._state.used.n);

  // Halted while the stop's write is held up the same way: the stop gives up, but the lock isn't let go while that
  // write could still land. It goes once the write has ended (here, saved), so a next leader never reads a lower count
  // and has it raised under it later.
  await stream.plan(); await settle();
  const blocker2 = new Client({ connectionString: DB });
  await blocker2.connect();
  await blocker2.query('BEGIN');
  await blocker2.query('SELECT 1 FROM cache WHERE key = $1 FOR UPDATE', [usedKeyNow]);
  stream._state.saveRetryMs = 5; stream._state.saveWriteMs = 100; stream._state.lockCheckMs = 100;
  stream._state.used.n += 3;
  try {
    stream._state.halted = true;
    stream._stopAll();
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 3000))]);
    await new Promise(res => setTimeout(res, 200));
    assert.equal(await lockFree(), false, 'given up, but held while the write is under way');
    assert.ok(await usedRow() < stream._state.used.n, 'not saved yet');
  } finally {
    await blocker2.query('COMMIT').catch(() => {}); await blocker2.end();
    stream._state.halted = false; stream._state.saveRetryMs = 500; stream._state.saveWriteMs = 10_000; stream._state.lockCheckMs = 10_000;
  }
  for (let i = 0; i < 150 && !(await lockFree()); i++) await new Promise(res => setTimeout(res, 20));
  assert.ok(await lockFree(), 'let go once the write ended');
  assert.equal(await usedRow(), stream._state.used.n, 'which landed first');

  // The budget closed the connections and its one save failed: the stop still saves, before letting go.
  fails = 0;
  db.query = async (sql, params) => { if (isSave(sql, params) && fails > 0) { fails--; throw new Error('write failed'); } return q0.call(db, sql, params); };
  try {
    await tripBudget(() => { fails = 1; });
    await settle();
    assert.equal(fails, 0, 'the budget\'s save failed');
    assert.equal(Object.keys(stream._state.conns).length, 0, 'the budget closed the connections');
    assert.ok(await usedRow() < stream._state.used.n);
    stream._stopAll();
    await stream._state.unlocking;
  } finally { db.query = q0; }
  assert.equal(await usedRow(), stream._state.used.n, 'saved by the stop');
  assert.ok(await lockFree());
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });

  // A slow pass reads the setting again before it opens a connection: switched off meanwhile, it opens nothing.
  const n0 = sockets.length;
  const readSaved = admin.read;
  let reads = 0;
  stream._state.recheckMs = 0;
  admin.read = async () => (++reads === 1 ? { on: true } : { on: false });
  try {
    assert.deepEqual(await stream.plan(), { off: true });
  } finally { admin.read = readSaved; stream._state.recheckMs = 5000; }
  await settle();
  assert.equal(reads, 2);
  assert.equal(sockets.length, n0, 'no connection on the old reading');
  assert.equal(stream._state.leading, false);
  await stream.plan(); await settle();
  assert.equal(sockets.length, n0 + 1);

  // The budget lowered since the pass read the setting: it applies before the next connection (none opened).
  stream._stopAll(); await stream._state.unlocking; await settle();
  const n1 = sockets.length;
  reads = 0;
  stream._state.recheckMs = 0;
  admin.read = async () => (++reads === 1 ? { on: true } : { on: true, daily_budget: 1000 });
  let r1;
  try { r1 = await stream.plan(); } finally { admin.read = readSaved; stream._state.recheckMs = 5000; }
  await settle();
  assert.equal(r1.over_budget, true);
  assert.equal(sockets.length, n1, 'no connection over the new budget');
  assert.equal(stream._state.budget, 1000);
  // The budget used by a pushed log while the setting was read again: no connection either.
  stream._stopAll(); await stream._state.unlocking; await settle();
  reads = 0;
  stream._state.recheckMs = 0;
  admin.read = async () => { if (++reads === 2) stream._state.overBudget = true; return { on: true }; };
  try { r1 = await stream.plan(); } finally { admin.read = readSaved; stream._state.recheckMs = 5000; }
  await settle();
  assert.equal(r1.over_budget, true);
  assert.equal(sockets.length, n1, 'no connection once the budget is used');
  stream._state.overBudget = false;
  await stream.plan(); await settle();
  assert.equal(sockets.length, n1 + 1);

  // A lead that never streamed (the lock taken, then the count unreadable) owes no save: it lets go at once, even
  // while writes fail.
  stream._stopAll(); await stream._state.unlocking; await settle();
  const q1 = db.query;
  db.query = async (sql, params) => {
    if (/SELECT value FROM cache/.test(sql)) throw new Error('count unreadable');
    if (usedWrite(sql, params)) throw new Error('write failed');
    return q1.call(db, sql, params);
  };
  try {
    await assert.rejects(stream.plan(), /count unreadable/);
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 1000))]);
    assert.ok(await lockFree(), 'let go at once');
  } finally { db.query = q1; }
  await stream.plan(); await settle();
  assert.equal(stream._state.leading, true);

  // A pushed trade whose age can't be checked yet (the node didn't answer): asked again on the next plan, recorded then.
  const sockA = sockets[sockets.length - 1];
  const fresh = [log(H(91), USDC, W, POOL, 30_000000n, 1003), log(H(91), MEME, POOL, W, 1000n * 10n ** 18n, 1003)];
  receipts[H(91)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x3eb', logs: fresh };
  const tradesNow = (await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n;
  const cachedNow = cache.cached;
  cache.cached = (key, ttl, fn) => (key.startsWith('tracker:head:') ? Promise.reject(new Error('node down')) : cachedNow(key, ttl, fn));
  try {
    sockA.push(sockA.subFor(f => f.topics[1] === null), fresh[1]);
    await stream._drain();
  } finally { cache.cached = cachedNow; }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, tradesNow, 'not yet');
  assert.ok(stream._state.retry.has(`base|${H(91)}`), 'kept to ask again');
  // Still unchecked on the next plan: the time it was first asked stays, so two minutes on it's dropped.
  const firstAsked = Date.now() - 60_000;
  stream._state.retry.set(`base|${H(91)}`, firstAsked);
  cache.cached = (key, ttl, fn) => (key.startsWith('tracker:head:') ? Promise.reject(new Error('node down')) : cachedNow(key, ttl, fn));
  try { await stream.plan(); await stream._drain(); } finally { cache.cached = cachedNow; }
  assert.equal(stream._state.retry.get(`base|${H(91)}`), firstAsked, 'not renewed');
  // Expired by a plan while a retry's age check is still under way: that retry never adds it back.
  let failHead;
  const pendingHead = new Promise((res, rej) => { failHead = () => rej(new Error('node down')); });
  pendingHead.catch(() => {});
  stream._state.retry.set(`base|${H(91)}`, Date.now() - 119_800);
  cache.cached = (key, ttl, fn) => (key.startsWith('tracker:head:') ? pendingHead : cachedNow(key, ttl, fn));
  try {
    await stream.plan(); // starts the retry, whose age check waits
    await new Promise(res => setTimeout(res, 300));
    stream._state.retry.delete(`base|${H(91)}`); // the next plan expired it meanwhile
    failHead();
    await stream._drain();
  } finally { cache.cached = cachedNow; }
  assert.equal(stream._state.retry.has(`base|${H(91)}`), false, 'not added back');
  stream._state.retry.set(`base|${H(91)}`, Date.now()); // pushed again, say: asked on the next plan
  await stream.plan(); await stream._drain();
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, tradesNow + 1, 'recorded on the next plan');

  // A count already saved isn't owed again: stopping lets go at once, even while writes fail.
  await stream.plan(); await settle();
  assert.equal(stream._state.leading, true);
  const q2 = db.query;
  db.query = async (sql, params) => {
    if (usedWrite(sql, params)) throw new Error('write failed');
    return q2.call(db, sql, params);
  };
  const undo2 = onLockSaves(stream._state.lock, () => Promise.reject(new Error('write failed')));
  try {
    stream._stopAll();
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 1000))]);
    assert.ok(await lockFree(), 'let go at once: nothing counted since the last save');
  } finally { db.query = q2; undo2(); }
  await stream.plan(); await settle();

  // A new lead (a fresh process: no save of its own) counts what it read from the database as saved: only what it
  // counted since (its own subscriptions, here) is owed before it lets go, its saves failing.
  stream._stopAll(); await stream._state.unlocking; await settle();
  stream._state.saved = { date: null, n: 0 };
  const dbCount = await usedRow();
  const q3 = db.query;
  db.query = async (sql, params) => {
    if (usedWrite(sql, params)) throw new Error('write failed');
    return q3.call(db, sql, params);
  };
  let unlocked, undo3 = () => {};
  try {
    await stream.plan(); await settle();
    assert.equal(stream._state.leading, true);
    assert.deepEqual(stream._state.saved, { date: new Date().toISOString().slice(0, 10), n: dbCount }, 'what the database holds is saved');
    undo3 = onLockSaves(stream._state.lock, () => Promise.reject(new Error('write failed')));
    stream._stopAll();
    unlocked = stream._state.unlocking;
    await new Promise(res => setTimeout(res, 300));
    assert.equal(await lockFree(), false, 'kept until what it counted since is saved');
  } finally { db.query = q3; undo3(); }
  await unlocked;
  assert.ok(await lockFree(), 'let go once saved');
  await stream.plan(); await settle();

  // A check from a stream that has stopped (its age check answered after the stop) neither settles nor asks again a
  // retry that a new stream holds for the same transaction.
  const sockB = sockets[sockets.length - 1];
  const fresh2 = [log(H(92), USDC, W, POOL, 30_000000n, 1003), log(H(92), MEME, POOL, W, 1000n * 10n ** 18n, 1003)];
  receipts[H(92)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x3eb', logs: fresh2 };
  for (const answer of ['ok', 'fails']) {
    let release, asked;
    const gate = new Promise(res => { release = res; });
    const askedHead = new Promise(res => { asked = res; });
    cache.cached = (key, ttl, fn) => (key.startsWith('tracker:head:')
      ? (asked(), gate.then(() => (answer === 'ok' ? cachedNow(key, ttl, fn) : Promise.reject(new Error('node down')))))
      : cachedNow(key, ttl, fn));
    try {
      const sock = answer === 'ok' ? sockB : sockets[sockets.length - 1];
      sock.push(sock.subFor(f => f.topics[1] === null), fresh2[1]);
      await askedHead; // its age check waits
      stream._stopAll(); await stream._state.unlocking;
      if (answer === 'ok') stream._state.retry.set(`base|${H(92)}`, Date.now()); // the new stream's own retry
      release();
      await stream._drain();
    } finally { cache.cached = cachedNow; }
    if (answer === 'ok') assert.ok(stream._state.retry.has(`base|${H(92)}`), 'the new stream\'s retry kept');
    else assert.equal(stream._state.retry.has(`base|${H(92)}`), false, 'not asked again by a stream that\'s gone');
    stream._state.retry.clear();
    await stream.plan(); await settle();
    assert.equal(stream._state.leading, true);
  }

  // An age check answered with something that isn't a number (no newest block, a block with no time) checks
  // nothing: the transaction isn't recorded, and is asked again.
  const replay = [log(H(93), USDC, W, POOL, 40_000000n, head - 500), log(H(93), MEME, POOL, W, 900n * 10n ** 18n, head - 500)];
  receipts[H(93)] = { status: '0x1', from: W, to: ROUTER, blockNumber: '0x' + (head - 500).toString(16), logs: replay };
  const tradesPre = (await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n;
  const wtMod = require('../src/services/walletTracker');
  const paceNow = wtMod.secondsPerBlock;
  for (const bad of ['head', 'pace']) {
    if (bad === 'head') cache.cached = (key, ttl, fn) => (key.startsWith('tracker:head:') ? Promise.resolve(null) : cachedNow(key, ttl, fn));
    else wtMod.secondsPerBlock = async () => NaN;
    try {
      const sock = sockets[sockets.length - 1];
      sock.push(sock.subFor(f => f.topics[1] === null), replay[1]);
      await stream._drain();
    } finally { cache.cached = cachedNow; wtMod.secondsPerBlock = paceNow; }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM wallet_trades')).rows[0].n, tradesPre, `not recorded (${bad})`);
    assert.ok(stream._state.retry.has(`base|${H(93)}`), `asked again (${bad})`);
    stream._state.retry.clear();
  }
  // And a pace the node gives no block times for is never kept.
  const getBlock = rpc.evmRpc;
  rpc.evmRpc = async (chain, method, params) => (method === 'eth_getBlockByNumber' ? {} : getBlock(chain, method, params));
  try {
    await assert.rejects(wtMod.secondsPerBlock('polygon', 5000), /block times unreadable/);
  } finally { rpc.evmRpc = getBlock; }

  // A stop while a save of the same count is under way: once that save goes through, nothing is owed, so the lock is
  // let go at once, though every later write fails.
  let gateWrite, reached;
  const writeGate = new Promise(res => { gateWrite = res; });
  const writeReached = new Promise(res => { reached = res; });
  let writes = 0;
  const q4 = db.query;
  db.query = async (sql, params) => {
    if (usedWrite(sql, params)) {
      if (++writes === 1) { reached(); await writeGate; return q4.call(db, sql, params); } // the plan's save, held
      throw new Error('write failed');
    }
    return q4.call(db, sql, params);
  };
  const undo4 = onLockSaves(stream._state.lock, () => { writes++; return Promise.reject(new Error('write failed')); });
  try {
    stream._state.used.n += 3; // counted since the last save
    const planning = stream.plan();
    await writeReached;
    stream._stopAll();
    gateWrite();
    await planning;
    await Promise.race([stream._state.unlocking, new Promise(res => setTimeout(res, 1000))]);
    assert.ok(await lockFree(), 'let go once the save under way went through');
    assert.equal(writes, 1, 'not written again');
  } finally { db.query = q4; undo4(); }
  await stream.plan(); await settle();

  // Two admins' first changes to the setting at once (no row yet to lock): both kept.
  await db.query(`DELETE FROM admin_settings WHERE key = 'wallet_stream'`);
  await Promise.all([
    admin.set('wallet_stream', b => ({ ...(b || {}), on: false }), { wallet: 'a1', action: 'wallet_stream', reason: 'test' }),
    admin.set('wallet_stream', b => ({ ...(b || {}), daily_budget: 2000 }), { wallet: 'a2', action: 'wallet_stream', reason: 'test' }),
  ]);
  assert.deepEqual(await admin.read('wallet_stream'), { on: false, daily_budget: 2000 });
  await admin.set('wallet_stream', { on: true }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();

  // 9. Switched off: the connection closes, and every chain is read every run.
  const sock4 = sockets[sockets.length - 1];
  await admin.set('wallet_stream', { on: false }, { wallet: 'admin', action: 'wallet_stream', reason: 'test' });
  await stream.plan(); await settle();
  assert.equal(sock4.readyState, 3, 'closed');
  assert.equal((await stream.paces(['base'])).base, 5);
  assert.equal((await stream.health()).state, 'off');

  // The panel runs on the web role, which doesn't hold the worker's URLs: whether they're set comes from the worker.
  delete process.env.RPC_WS_BASE;
  h = await stream.health();
  assert.equal(h.state, 'off', 'the worker said Base is set, though this process has no URL');
  assert.deepEqual(h.configured_chains, ['base']);
  await cache.set('wallet:stream:state', { written_at: new Date().toISOString(), configured: [], on: true, chains: {} }, 40);
  h = await stream.health();
  assert.equal(h.state, 'not set');
  assert.match(h.note, /on the worker/);
  await cache.set('unused', 1, 1); // the cache still answers
});
