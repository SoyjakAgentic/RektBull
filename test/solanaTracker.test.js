/**
 * The Wallet Tracker on Solana (src/services/solanaTracker.js): trades read
 * from a transaction's own balances before and after; followed wallets on the
 * one Yellowstone subscription, ahead of Meme Watch's insiders; each trade
 * recorded once and alerted to its followers like the EVM tracker's. The
 * Yellowstone client, DexScreener and prices are stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getAddressEncoder } = require('@solana/kit');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const yellowstone = require('../src/providers/yellowstone');
const st = require('../src/services/solanaTracker');

const W = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const OTHER = '8sNW9oXSdyMZSHHRrRwnXGgS7WhW1gMTFSuUWhMkMvD5';
const TOKEN = 'Ce9JBbxPQx2cAJjhFi9NEkmqGJGTVFBTHmYSGFTwpump';
const TOKEN2 = 'Cx3BiUwpVNYTN8QWFQXSBqHG2yKzYWg2PczbvYeDpump';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const SOL = 1000000000n;
const bal = (owner, mint, pre, post, decimals = 6) => ({ owner, mint, pre: BigInt(pre), post: BigInt(post), decimals });
// A transaction W signed and paid the fee for (5,000 lamports), with its SOL balance going from pre to post.
const tx = ({ balances = [], pre = 5n * SOL, post = 5n * SOL, keys = [W], failed = false } = {}) => ({
  signature: 'sig', slot: '1', failed, keys, signers: [keys[0]], fee: 5000n, balances,
  lamports: keys.map((address, i) => (i === 0 ? { address, pre, post } : { address, pre: 0n, post: 0n })),
});
const watched = new Set([W]);
const one = t => st.tradesIn(t, watched).map(x => [x.side, x.token, Number(x.amount_raw) / 10 ** x.decimals, x.other.symbol, Math.round(x.other.amount * 1e6) / 1e6]);

test('trades from a transaction\'s own balances: a buy, a sale, and what isn\'t a trade', () => {
  // Paid about 1 SOL (including a new token account's rent) for 1,000 TOKEN; the 5,000-lamport fee is added back.
  assert.deepEqual(one(tx({ post: 5n * SOL - 1002045000n, balances: [bal(W, TOKEN, 0, 1000000000)] })), [['buy', TOKEN, 1000, 'SOL', 1.00204]]);
  // Sold 500 TOKEN for 0.6 SOL.
  assert.deepEqual(one(tx({ post: 5n * SOL + 600000000n - 5000n, balances: [bal(W, TOKEN, 1000000000, 500000000)] })), [['sell', TOKEN, 500, 'SOL', 0.6]]);
  // Paid in USDC, or in wrapped SOL (Jupiter's way, its account closed for a rent refund).
  assert.deepEqual(one(tx({ balances: [bal(W, TOKEN, 0, 1000000), bal(W, USDC, 80000000, 30000000)] })), [['buy', TOKEN, 1, 'USDC', 50]]);
  assert.deepEqual(one(tx({ post: 5n * SOL + 2039280n - 5000n, balances: [bal(W, TOKEN, 0, 1000000), bal(W, WSOL, 1000000000, 0, 9)] })), [['buy', TOKEN, 1, 'SOL', 0.997961]]);
  // One token for another: a buy of what came in and a sale of what went out.
  assert.deepEqual(one(tx({ post: 5n * SOL - 5000n, balances: [bal(W, TOKEN, 7000000, 0), bal(W, TOKEN2, 0, 3000000)] })).map(x => x.slice(0, 3)), [['buy', TOKEN2, 3], ['sell', TOKEN, 7]]);
  // Not trades: an airdrop (only in), a transfer (only out), the fee alone, a failed transaction, someone else.
  assert.deepEqual(one(tx({ keys: [OTHER, W], balances: [bal(W, TOKEN, 0, 1000000)] })), [], 'an airdrop');
  assert.deepEqual(one(tx({ post: 5n * SOL - 5000n, balances: [bal(W, TOKEN, 1000000, 0)] })), [], 'a transfer out, paying only the fee');
  assert.deepEqual(one(tx({ post: 5n * SOL - 5000n })), []);
  assert.deepEqual(one(tx({ failed: true, post: 4n * SOL, balances: [bal(W, TOKEN, 0, 1000000)] })), []);
  assert.deepEqual(st.tradesIn(tx({ post: 4n * SOL, balances: [bal(W, TOKEN, 0, 1000000)] }), new Set([OTHER])), []);
});

test('the stream\'s transactions carry SOL balances, the signers, the fee and each token\'s decimals', () => {
  const key = a => Uint8Array.from(getAddressEncoder().encode(a));
  const tb = (owner, amount) => ({ accountIndex: 1, mint: TOKEN, owner, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const r = yellowstone.readTransaction({ slot: '5', transaction: {
    signature: new Uint8Array(64).fill(2),
    transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [key(W), key(OTHER)], instructions: [] } },
    meta: { fee: '5000', preBalances: ['5000000000', '0'], postBalances: ['3997955000', '0'], preTokenBalances: [], postTokenBalances: [tb(W, 1000000000)], logMessages: [], innerInstructions: [] },
  } });
  assert.deepEqual(r.signers, [W]);
  assert.equal(r.fee, 5000n);
  assert.deepEqual(r.lamports[0], { address: W, pre: 5000000000n, post: 3997955000n });
  assert.deepEqual(r.balances, [{ owner: W, mint: TOKEN, pre: 0n, post: 1000000000n, decimals: 6 }]);
});

test('following Solana wallets: only with the stream; their trades alerted to followers within seconds', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const ps = require('../src/services/pumpStream');
  const wt = require('../src/services/walletTracker');
  t.after(async () => { ps.halt(); yellowstone._reset(); Object.assign(env, { yellowstoneGrpcUrl: '', yellowstoneGrpcToken: '' }); await db.getPool().end(); });
  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ('0x${'ab'.repeat(20)}') RETURNING id`);

  // Without the stream: refused, saying why.
  await assert.rejects(wt.follow(acct, { address: W }), err => err.status === 503 && /needs RektBull's Solana stream/.test(err.message));
  Object.assign(env, { yellowstoneGrpcUrl: 'https://yellowstone.example:443', yellowstoneGrpcToken: 'test-token' });
  const listed = await wt.follow(acct, { address: W, label: 'whale' });
  assert.deepEqual(listed.wallets.map(w => [w.address, w.family, w.label]), [[W, 'solana', 'whale']]);
  assert.ok(listed.chains.includes('Solana'));

  // Stand-ins: the token's symbol (DexScreener), SOL's price, and the checks a buy alert carries.
  require('../src/providers/dexscreener').pairs = async (chain, mints) => Object.fromEntries(mints.filter(m => m === TOKEN).map(m => [m, { symbol: 'BULL', name: 'Bull' }]));
  require('../src/providers/prices').usdPrice = async () => 150;
  const checked = [];
  wt.checksFor = async (chain, token) => { checked.push([chain, token]); return { verdict: 'ok', bundle: 'ok', reasons: [{ text: 'RektBull\'s token check: ok', source: 'test' }] }; };

  // The streams: the shared one (pump.fun, then the followed wallet's filter, at "confirmed"), and the followed wallets'
  // own, at "processed".
  const opens = [];
  class Client {
    async connect() {}
    async subscribeWithReconnect(request) { const o = { request: JSON.parse(JSON.stringify(request)), stream: Object.assign(new EventEmitter(), { writes: [], write(r) { this.writes.push(JSON.parse(JSON.stringify(r))); }, end() {} }) }; opens.push(o); return o.stream; }
  }
  yellowstone._setClient(() => ({ default: Client, CommitmentLevel: { PROCESSED: 0, CONFIRMED: 1 } }));
  assert.equal(await ps.start(), true);
  const until = async fn => { for (let i = 0; i < 100 && !(await fn()); i++) await new Promise(r => setTimeout(r, 30)); };
  await until(() => opens.length === 2 && opens[0].stream.writes.some(w => w.transactions['follow-0']));
  const [shared, own] = [opens.find(o => o.request.transactions.pumpfun), opens.find(o => !o.request.transactions.pumpfun)];
  assert.equal(shared.request.commitment, 1, 'the shared stream at "confirmed"');
  const sent = shared.stream.writes.find(w => w.transactions['follow-0']);
  assert.deepEqual(Object.keys(sent.transactions), ['pumpfun', 'follow-0'], 'the shared stream still carries them: the backup');
  assert.deepEqual(sent.transactions['follow-0'].accountInclude, [W]);
  assert.equal(own.request.commitment, 0, 'their own stream at "processed"');
  assert.deepEqual(Object.keys(own.request.transactions), ['follow-0']);
  assert.deepEqual(own.request.transactions['follow-0'].accountInclude, [W]);
  assert.equal(st.summary().own_stream.commitment, 'processed');

  // W buys 1,000 BULL for about 1 SOL.
  const key = a => Uint8Array.from(getAddressEncoder().encode(a));
  const tb = (owner, amount) => ({ accountIndex: 1, mint: TOKEN, owner, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  const buy = sig => ({ type: 'Update', update: { filters: ['follow-0'], transaction: { slot: '300000002', transaction: {
    signature: new Uint8Array(64).fill(sig), transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [key(W), key(TOKEN)], instructions: [] } },
    meta: { err: undefined, fee: '5000', preBalances: ['5000000000', '0'], postBalances: ['3997955000', '0'], preTokenBalances: [], postTokenBalances: [tb(W, 1000000000)], logMessages: [], innerInstructions: [] },
  } } } });
  own.stream.emit('data', buy(9)); // seen first at "processed"
  own.stream.emit('data', buy(9)); // a reconnect's resend
  shared.stream.emit('data', buy(9)); // then the shared stream has it, at "confirmed"
  await until(async () => (await db.query('SELECT count(*)::int AS n FROM monitor_alerts')).rows[0].n >= 1);
  await st._drain();
  const { rows: trades } = await db.query('SELECT chain, wallet, side, token, symbol, amount::float8, other, usd::float8 FROM wallet_trades');
  assert.deepEqual(trades.map(x => [x.chain, x.wallet, x.side, x.token, x.symbol, x.amount, x.other.symbol, x.usd]), [['solana', W, 'buy', TOKEN, 'BULL', 1000, 'SOL', 150.31]], 'recorded once, from both streams');
  const { rows: alerts } = await db.query('SELECT kind, severity, title, detail FROM monitor_alerts');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].title, 'whale bought BULL on Solana');
  assert.match(alerts[0].detail.reasons[0].text, /^whale bought 1,000 BULL for 1\.002 SOL \(about \$150\.31\)$/);
  assert.match(alerts[0].detail.reasons[0].source, /on Solana, read from the chain \(its balances before and after\)/);
  assert.equal(alerts[0].detail.link, `/trade?chain=solana&token=${TOKEN}&side=buy#trade-card`);
  assert.match(alerts[0].detail.tx_url, /^https:\/\/solscan\.io\/tx\//);
  assert.deepEqual(checked, [['solana', TOKEN]], 'the token check runs before the alert');
  const mine = await wt.list(acct);
  assert.deepEqual(mine.trades.map(x => [x.chain_name, x.side, x.symbol]), [['Solana', 'buy', 'BULL']]);

  // How many the streams carry: their own (live now) takes 20 filters of 200; without it, only the shared stream's room.
  assert.equal(yellowstone.status('wallets').live, true);
  const many = Array.from({ length: 4100 }, (_, i) => `w${i}`);
  st._setFollowed(many, 19);
  assert.deepEqual([st.summary().watched, st.summary().overflow, st.summary().backup], [4000, 100, 3800]);
  st._setFollowed([W], 18);

  // W's sales. One its own stream sees ("processed") sells the copies that sell with W only once its block is confirmed.
  const soldWith = [];
  const bounds = [];
  wt.copySold = async (d, only) => { soldWith.push(d.tx); bounds.push(only ?? null); return 0; };
  const rpc = require('../src/providers/rpc');
  const origRpc = rpc.solanaRpc;
  t.after(() => { rpc.solanaRpc = origRpc; });
  const statuses = new Map(); // signature -> the statuses the RPC gives, one per call (the last repeats)
  const asked = [];
  rpc.solanaRpc = async (method, params) => {
    assert.equal(method, 'getSignatureStatuses');
    return { value: params[0].map(sig => { asked.push(sig); const list = statuses.get(sig) || [null]; return list.length > 1 ? list.shift() : list[0]; }) };
  };
  Object.assign(st.CONFIRM, { everyMs: 10, waitMs: 400 });
  const sale = sig => ({ type: 'Update', update: { filters: ['follow-0'], transaction: { slot: '300000003', transaction: {
    signature: new Uint8Array(64).fill(sig), transaction: { message: { header: { numRequiredSignatures: 1 }, accountKeys: [key(W), key(TOKEN)], instructions: [] } },
    meta: { err: undefined, fee: '5000', preBalances: ['4000000000', '0'], postBalances: ['4499995000', '0'], preTokenBalances: [tb(W, 1000000000)], postTokenBalances: [tb(W, 500000000)], logMessages: [], innerInstructions: [] },
  } } } });
  const sigOf = n => require('@solana/kit').getBase58Decoder().decode(new Uint8Array(64).fill(n));
  // 1: processed, then confirmed by the RPC: sold with it then, once.
  statuses.set(sigOf(21), [{ confirmationStatus: 'processed', err: null }, { confirmationStatus: 'confirmed', err: null }]);
  own.stream.emit('data', sale(21));
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21)]);
  assert.ok(asked.filter(x => x === sigOf(21)).length >= 2, 'it waited for the confirmation');
  assert.deepEqual(bounds, [{ positions: [], orders: [] }], 'only the copies open when it was seen (none here)');
  // 2: the RPC hasn't seen it, but the shared stream brings it at "confirmed": that confirms it, once.
  own.stream.emit('data', sale(22));
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(soldWith, [sigOf(21)], 'not before it is confirmed');
  shared.stream.emit('data', sale(22));
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22)]);
  // 3: not confirmed within the quick wait: kept (not only in memory), and fired once it is, by the sweep (#203 review).
  own.stream.emit('data', sale(23));
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22)], 'nothing sold before it is confirmed');
  statuses.set(sigOf(23), [{ confirmationStatus: 'confirmed', err: null }]);
  await st.sweep();
  await st.sweep();
  shared.stream.emit('data', sale(23)); // and the shared stream brings it later: not again
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22), sigOf(23)], 'confirmed late: sold with it, once');
  // 3b: never confirmed (its block dropped): recorded and alerted, but nothing sells with it.
  own.stream.emit('data', sale(26));
  await st._drain();
  await db.query(`UPDATE solana_pending_sales SET seen_at = now() - interval '10 minutes' WHERE tx = $1`, [sigOf(26)]);
  await st.sweep();
  assert.match((await db.query('SELECT dropped_why FROM solana_pending_sales WHERE tx = $1', [sigOf(26)])).rows[0].dropped_why, /never confirmed/);
  statuses.set(sigOf(26), [{ confirmationStatus: 'confirmed', err: null }]);
  await st.sweep();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22), sigOf(23)], 'a sale that was never confirmed sells nothing');
  // 3c: one an earlier leader was waiting for when it stopped: fired by this one's sweep, with the copies it bound.
  const bound = [{ id: 7, opened_at: '2026-12-21T10:00:00.123456+00:00' }];
  await db.query(`INSERT INTO solana_pending_sales (tx, wallet, token, sale, positions, orders) VALUES ($1, $2, $3, $4, $5, '{8}')`,
    [sigOf(27), W, TOKEN, JSON.stringify({ chain: 'solana', wallet: W, token: TOKEN, tx: sigOf(27), side: 'sell' }), JSON.stringify(bound)]);
  statuses.set(sigOf(27), [{ confirmationStatus: 'finalized', err: null }]);
  // Its exits not requested (a database write failed): it stays pending, and the next sweep fires it (#206 review).
  const real = wt.copySold;
  wt.copySold = async () => { throw new Error('a write failed'); };
  await st.sweep();
  assert.equal((await db.query('SELECT fired_at FROM solana_pending_sales WHERE tx = $1', [sigOf(27)])).rows[0].fired_at, null, 'still pending');
  wt.copySold = real;
  await st.sweep();
  assert.deepEqual(soldWith.at(-1), sigOf(27));
  assert.deepEqual(bounds.at(-1), { positions: bound, orders: [8] }, 'each position with the opened_at it had then');
  // The trade and its pending sale are written together: a failure writing the pending one records neither, so the
  // same sale seen again is kept pending then (#206 review).
  await db.query('ALTER TABLE solana_pending_sales RENAME TO solana_pending_sales_away');
  own.stream.emit('data', sale(28));
  await st._drain();
  await db.query('ALTER TABLE solana_pending_sales_away RENAME TO solana_pending_sales');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM wallet_trades WHERE tx_hash = $1`, [sigOf(28)])).rows[0].n, 0, 'not recorded without its pending exits');
  own.stream.emit('data', sale(28));
  await st._drain();
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM solana_pending_sales WHERE tx = $1`, [sigOf(28)])).rows[0].n, 1, 'kept pending the second time');
  await db.query(`UPDATE solana_pending_sales SET dropped_at = now() WHERE tx = $1`, [sigOf(28)]);
  soldWith.pop();
  // 3d: a copy opened while the sale's symbols and price were read (after it arrived) isn't bound to it; one open before
  // is (#206 review).
  const { rows: [bud] } = await db.query(`INSERT INTO sol_budgets (account_id, owner, address, program, nonce, executor, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, max_loss_bps, valid_until, state)
    VALUES ($1, 'owner-a', 'budget-a', 'prog', 1, 'exec', 1, 1, 60, 1, 1, 1, 5000, now() + interval '1 day', 'open') RETURNING id`, [acct]);
  const position = owner => db.query(`INSERT INTO sol_budget_positions (budget_id, account_id, owner, mint, address, token_program, decimals, copy_wallet, venue)
    VALUES ($1, $2, $3, $4, $3 || '-pos', 'tp', 6, $5, 'pumpswap') RETURNING id, opened_at`, [bud.id, acct, owner, TOKEN, W]).then(r => r.rows[0]);
  const openBefore = await position('owner-before');
  const cache = require('../src/lib/cache');
  const realGet = cache.get;
  let reading;
  const held = new Promise(r => { reading = r; });
  let release;
  const gate = new Promise(r => { release = r; });
  cache.get = async k => { if (k === `tracker:sol:sym:${TOKEN}`) { reading(); await gate; } return realGet.call(cache, k); };
  try {
    own.stream.emit('data', sale(29));
    await held;
    await position('owner-during');
    release();
    await st._drain();
  } finally { cache.get = realGet; }
  const { rows: [kept] } = await db.query('SELECT positions FROM solana_pending_sales WHERE tx = $1', [sigOf(29)]);
  assert.deepEqual(kept.positions.map(x => Number(x.id)), [Number(openBefore.id)], 'only the copy open when it arrived');
  await db.query(`UPDATE solana_pending_sales SET dropped_at = now() WHERE tx = $1`, [sigOf(29)]);
  // The database's clock not read as it arrived: this process's clock then, never a later reading (#206 review).
  await db.query(`DELETE FROM sol_budget_positions WHERE owner = 'owner-during'`);
  const realQuery = db.query;
  let release2;
  const gate2 = new Promise(r => { release2 = r; });
  let reading2;
  const held2 = new Promise(r => { reading2 = r; });
  db.query = function (sql, ...rest) { return /^SELECT now\(\) AS at$/.test(sql) ? Promise.reject(new Error('read failed')) : realQuery.call(this, sql, ...rest); };
  cache.get = async k => { if (k === `tracker:sol:sym:${TOKEN}`) { reading2(); await gate2; } return realGet.call(cache, k); };
  try {
    own.stream.emit('data', sale(30));
    await held2;
    await new Promise(r => setTimeout(r, 20)); // its database clock a little later than the clock it fell back to
    await position('owner-during');
    release2();
    await st._drain();
  } finally { cache.get = realGet; db.query = realQuery; }
  const { rows: [kept2] } = await db.query('SELECT positions FROM solana_pending_sales WHERE tx = $1', [sigOf(30)]);
  assert.deepEqual(kept2.positions.map(x => Number(x.id)), [Number(openBefore.id)], 'only the copy open when it arrived, by this clock');
  await db.query(`UPDATE solana_pending_sales SET dropped_at = now() WHERE tx = $1`, [sigOf(30)]);
  await db.query('DELETE FROM sol_budgets WHERE id = $1', [bud.id]);
  // 4: failed after all: nothing either.
  statuses.set(sigOf(24), [{ confirmationStatus: 'confirmed', err: { InstructionError: [0, 'Custom'] } }]);
  own.stream.emit('data', sale(24));
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22), sigOf(23)]);
  // 5: seen first by the shared stream ("confirmed"): sold with it at once, without asking the RPC.
  const before = asked.length;
  shared.stream.emit('data', sale(25));
  await st._drain();
  assert.deepEqual(soldWith, [sigOf(21), sigOf(22), sigOf(23), sigOf(25)]);
  assert.equal(bounds.at(-1), null, 'seen at "confirmed": the copies open now');
  assert.equal(asked.length, before);
  const { rows: [{ n: sales }] } = await db.query(`SELECT count(*)::int AS n FROM wallet_trades WHERE side = 'sell'`);
  assert.equal(sales, 9, 'every sale recorded, once');
});

test('their own stream: one that finishes opening after it was stopped is closed, never kept', async t => {
  t.after(() => { st.stopStream(); yellowstone._reset(); Object.assign(env, { yellowstoneGrpcUrl: '', yellowstoneGrpcToken: '' }); });
  Object.assign(env, { yellowstoneGrpcUrl: 'https://yellowstone.example:443', yellowstoneGrpcToken: 'test-token' });
  let release;
  const gate = new Promise(r => { release = r; });
  const opened = [];
  class Client {
    async connect() { await gate; }
    async subscribeWithReconnect() { const s = Object.assign(new EventEmitter(), { ended: false, write() {}, end() { this.ended = true; } }); opened.push(s); return s; }
  }
  yellowstone._setClient(() => ({ default: Client, CommitmentLevel: { PROCESSED: 0, CONFIRMED: 1 } }));
  st._walletsWatched(async () => [W]);
  t.after(() => st._walletsWatched(null));
  const starting = st.startStream();
  await new Promise(r => setTimeout(r, 20)); // opening: connect() is waiting
  st.stopStream(); // the worker lost its lock meanwhile
  release();
  await starting;
  await new Promise(r => setTimeout(r, 20));
  assert.equal(opened.length, 0, 'never subscribed: it was stopped before connect() finished');
  assert.equal(yellowstone.status('wallets').why, 'not started (it runs in the worker)');
  assert.equal(st.summary().own_stream, null);
});
