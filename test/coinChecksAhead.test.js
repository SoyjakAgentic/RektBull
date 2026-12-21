/**
 * Coin checks ahead of time (src/checks/ahead.js, docs/SNIPER.md "Checked ahead of time"): callers asking the cache for
 * the same key at once share one fetch; a coin check starts every read at once and still judges them in order; the
 * trade service warms the coins followed wallets bought lately, only on chains with an open copy budget, within its
 * hourly runs, and tells the checks service; the checks service takes a hint only for coins it can check, within its own
 * runs (a copy's one coin aside).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });

const env = require('../src/config/env');
const cache = require('../src/lib/cache');
const ahead = require('../src/checks/ahead');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const RUN = Date.now().toString(36); // keys and coins of this run only: the cache keeps others in the database
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const mint = n => `${[...`${RUN}${n}`].map(c => B58[parseInt(c, 36) % 58]).join('')}`.padEnd(40, 'x') + 'pump';

/** Replaces obj[key] for the test, put back after. */
function stub(t, obj, key, fn) {
  const was = obj[key];
  obj[key] = fn;
  t.after(() => { obj[key] = was; });
}

test('callers asking for the same key at once share one fetch, and a failed fetch is asked again', async () => {
  cache._memory.clear();
  let calls = 0;
  const slow = async () => { calls++; await sleep(30); return { v: calls }; };
  const [a, b] = await Promise.all([cache.cached(`ahead:k1:${RUN}`, 60, slow), cache.cached(`ahead:k1:${RUN}`, 60, slow)]);
  assert.equal(calls, 1, 'one fetch for both');
  assert.deepEqual(a, b);
  assert.equal(cache._inflight.size, 0, 'nothing left waiting');
  let fails = 0;
  const bad = async () => { fails++; await sleep(10); throw new Error('down'); };
  const both = await Promise.allSettled([cache.cached(`ahead:k2:${RUN}`, 60, bad), cache.cached(`ahead:k2:${RUN}`, 60, bad)]);
  assert.deepEqual(both.map(x => x.status), ['rejected', 'rejected']);
  assert.equal(fails, 1);
  await assert.rejects(cache.cached(`ahead:k2:${RUN}`, 60, bad), /down/);
  assert.equal(fails, 2, 'a failure isn\'t kept: the next caller fetches again');
});

test('a Solana coin check starts every read at once, judges them in order, and keeps the symbol a day', async t => {
  cache._memory.clear();
  const started = [];
  let release;
  const gate = new Promise(r => { release = r; });
  stub(t, require('../src/services/dueDiligence'), 'quickCheck', async () => { started.push('risk'); await gate; return { verdict: 'low', flags: [] }; });
  stub(t, require('../src/services/launches'), 'forTrade', async () => { started.push('bundle'); return { young: false, risk: 'ok', detail: 'its first pool opened 9 days ago (DexScreener)' }; });
  let mintBad = false;
  stub(t, require('../src/services/solanaLaunches'), 'mintFlags', async ([m]) => { started.push('mint'); return { [m]: { flags: [mintBad ? { level: 'bad', text: 'Its issuer can freeze any holder\'s tokens' } : { level: 'ok', text: 'No mint or freeze authority left' }] } }; });
  let symbolReads = 0;
  stub(t, require('../src/providers/dexscreener'), 'pairs', async (_c, [m]) => { started.push('symbol'); symbolReads++; return { [m]: { symbol: 'AHEAD' } }; });
  const sniper = require('../src/trade/sniper');
  const m = mint(1);
  const p = sniper.checkCoin(m);
  for (let i = 0; i < 200 && started.length < 4; i++) await sleep(10); // the token check is held back meanwhile
  assert.deepEqual(started.sort(), ['bundle', 'mint', 'risk', 'symbol'], 'all four started before the token check answered');
  release();
  const r = await p;
  assert.equal(r.passed, true);
  assert.deepEqual(r.checks.map(c => c.check), ['token_risk', 'bundle', 'mint'], 'the same checks, in the same order');
  assert.equal(r.symbol, 'AHEAD');
  await sniper.checkCoin(m);
  assert.equal(symbolReads, 1, 'the symbol is kept');
  // The first that fails is the reason, as before: a token risk before the mint's authority.
  mintBad = true;
  stub(t, require('../src/services/dueDiligence'), 'quickCheck', async () => ({ verdict: 'high', flags: [{ severity: 'critical', title: 'Honeypot' }] }));
  const f = await sniper.checkCoin(mint(2));
  assert.equal(f.passed, false);
  assert.match(f.reason, /critical risk: Honeypot/);
  assert.deepEqual(f.checks.map(c => c.check), ['token_risk']);
  // A bundle check that throws fails the coin with its reason, never the copy.
  stub(t, require('../src/services/dueDiligence'), 'quickCheck', async () => ({ verdict: 'low', flags: [] }));
  stub(t, require('../src/services/launches'), 'forTrade', async () => { throw new Error('RPC down'); });
  const u = await sniper.checkCoin(mint(3));
  assert.equal(u.passed, false);
  assert.match(u.reason, /bundle check couldn't run .*RPC down/);
});

test('the checks service takes a hint only for coins it can check, within its own runs; a copy\'s one coin doesn\'t count', async t => {
  ahead._reset();
  const checked = [];
  stub(t, require('../src/checks/service'), 'coinChecks', async (chain, coin) => { checked.push(`${chain}:${coin}`); return { passed: true, checks: [] }; });
  stub(t, env, 'coinChecksAheadPerHour', 2);
  const evm = n => `0x${String(n).repeat(40)}`;
  assert.throws(() => ahead.accept({ coins: Array.from({ length: 21 }, (_, i) => ({ chain: 'base', coin: evm(i % 10) })) }), /at most 20/);
  assert.throws(() => ahead.accept({ signal: true, coins: [{ chain: 'base', coin: evm(1) }, { chain: 'base', coin: evm(2) }] }), /at most 1/);
  const r = ahead.accept({ coins: [
    { chain: 'nowhere', coin: evm(1) }, { chain: 'base', coin: 'not-an-address' }, { chain: 'solana', coin: evm(1) },
    { chain: 'base', coin: evm(1).toUpperCase().replace('0X', '0x') }, { chain: 'base', coin: evm(1) }, { chain: 'base', coin: evm(2) }, { chain: 'base', coin: evm(3) },
  ] });
  assert.equal(r.queued, 2, 'the unknown chain and bad addresses dropped, the duplicate once, and only the hour\'s two runs');
  await sleep(10);
  assert.deepEqual(checked, [`base:${evm(1)}`, `base:${evm(2)}`]);
  assert.equal(ahead.accept({ coins: [{ chain: 'base', coin: evm(3) }] }).queued, 0, 'the hour\'s runs are used up');
  assert.equal(ahead.accept({ signal: true, coins: [{ chain: 'base', coin: evm(3) }] }).queued, 1, 'a copy\'s coin is checked anyway');
  assert.equal(ahead.accept({ signal: true, coins: [{ chain: 'base', coin: evm(3) }] }).queued, 0, 'and not again while it\'s fresh');
  stub(t, env, 'coinChecksAheadPerHour', 0);
  ahead._reset();
  assert.equal(ahead.accept({ coins: [{ chain: 'base', coin: evm(4) }] }).queued, 0, 'off: no hints taken');
  assert.equal(ahead.accept({ signal: true, coins: [{ chain: 'base', coin: evm(4) }] }).queued, 0, 'nor a copy\'s coin: off is off (#205 review)');
});

test('the trade service warms the coins followed wallets bought lately, only where a copy budget is open, and tells the checks service', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await require('../src/config/migrate').migrate();
  // Only this test's budgets and buys: others' are set aside, and this test's removed after it.
  const quiet = () => Promise.all([
    db.query(`UPDATE sol_budgets SET state = 'cancelled' WHERE state = 'open'`), db.query(`UPDATE meme_budgets SET state = 'cancelled' WHERE state = 'open'`),
    db.query(`UPDATE dex_budgets SET state = 'cancelled' WHERE state = 'open'`),
  ]);
  await quiet();
  await db.query(`DELETE FROM wallet_trades WHERE seen_at > now() - interval '3 hours'`);
  t.after(async () => { await quiet(); await db.query(`DELETE FROM wallet_trades WHERE wallet LIKE '0xw_'`); });
  ahead._reset();
  const checked = [];
  stub(t, require('../src/checks/service'), 'coinChecks', async (chain, coin) => { checked.push(`${chain}:${coin}`); return { passed: true, checks: [] }; });
  const hints = [];
  stub(t, require('../src/checks/client'), 'ahead', async body => { hints.push(body); return { queued: body.coins.length }; });
  stub(t, env, 'checksServiceUrl', 'https://checks.example');
  stub(t, env, 'coinChecksAheadPerHour', 3);
  const weth = require('../src/trade/dexBudgets').quotesOf('base')[0].address;
  const coin = n => `0x${String(n).repeat(40)}`;
  const buy = (wallet, token, ago = '1 minute', chain = 'base') => db.query(
    `INSERT INTO wallet_trades (chain, wallet, tx_hash, block, side, token, seen_at) VALUES ($1, $2, $3, 1, 'buy', $4, now() - $5::interval)`,
    [chain, wallet, `0x${Math.random().toString(16).slice(2)}`, token, ago]);
  await buy('0xw1', coin(1)); await buy('0xw2', coin(2)); await buy('0xw3', coin(2)); // coin 2: two wallets
  await buy('0xw1', weth); // a quote asset: never copied
  await buy('0xw1', coin(3), '2 hours'); // too long ago
  await buy('0xw1', coin(4), '1 minute', 'arbitrum'); // no copy budget there
  assert.deepEqual(await ahead.tick(), [], 'nothing while no copy budget is open');
  assert.deepEqual(checked, []);

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet) VALUES ($1) RETURNING id`, [`0x${RUN.padStart(40, 'c')}`]);
  await db.query(
    `INSERT INTO dex_budgets (account_id, chain, contract, owner, executor, checker, quote, quote_symbol, quote_decimals, per_trade, period_max, period_secs, max_buys, total_max, max_mcap, min_liquidity, max_impact_bps, max_loss_bps, valid_until, state)
     VALUES ($1, 'base', '0xc', '0xo', '0xe', '0xk', $2, 'WETH', 18, 1, 1, 3600, 1, 1, 1, 1, 100, 5000, now() + interval '1 day', 'open')`, [acct, weth]);
  assert.deepEqual(await ahead.copyChains(), ['base']);
  assert.deepEqual((await ahead.candidates()).map(c => c.coin), [coin(2), coin(1)], 'most buyers first; the quote asset, the old buy and the other chain left out');
  const done = await ahead.tick();
  assert.deepEqual(done.map(d => d.coin).sort(), [coin(1), coin(2)]);
  assert.deepEqual(checked.sort(), [`base:${coin(1)}`, `base:${coin(2)}`]);
  assert.deepEqual(hints, [{ coins: [{ chain: 'base', coin: coin(2) }, { chain: 'base', coin: coin(1) }], signal: false }], 'the checks service told the same coins');
  assert.deepEqual(await ahead.tick(), [], 'fresh: not warmed again before COIN_CHECKS_AHEAD_REFRESH_S');
  // Past the refresh time, within the hour's runs: one more (three runs an hour here).
  for (const k of ahead._warmed.keys()) ahead._warmed.set(k, Date.now() - env.coinChecksAheadRefreshS * 1000 - 1);
  assert.equal((await ahead.tick()).length, 1, 'only the hour\'s last run');
  assert.deepEqual(await ahead.tick(), []);
  // A copy's coin, told to the checks service at once, as one coin.
  ahead.hint([{ chain: 'base', coin: coin(5) }], { signal: true });
  assert.deepEqual(hints.at(-1), { coins: [{ chain: 'base', coin: coin(5) }], signal: true });
  // With no checks service URL (one process runs every role), nothing is sent.
  stub(t, env, 'checksServiceUrl', '');
  const n = hints.length;
  ahead.hint([{ chain: 'base', coin: coin(6) }], { signal: true });
  assert.equal(hints.length, n);
});
