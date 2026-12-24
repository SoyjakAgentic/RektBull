/**
 * The graduation sniper (src/trade/sniper.js, docs/SNIPER.md), end to end on the real database with a stand-in
 * chain: a budget placed and confirmed; a curve near graduation becoming a candidate; its checks (passed, and one
 * that fails); its migration fired: re-checked, bought for the budget straight on PumpSwap (signed by the executor
 * only, the coins to the user's hold); a coin above the budget's ceiling and one whose insiders sold, skipped; the buy
 * confirmed from the program's event; a take-profit sold by the exit settings even with the emergency stop on; the
 * exits changed without a signature, never below the onchain rule; cancelling and withdrawing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const k = require('@solana/kit');

const DB = process.env.TEST_DATABASE_URL;
Object.assign(process.env, { DATABASE_URL: DB || '', JWT_SECRET: 'test-secret' });
const env = require('../src/config/env');
const op = require('../src/trade/solanaOrderProgram');
const ps = require('../src/trade/pumpSwap');
const ex = require('../src/trade/solanaExecutor');
const { encode: b58 } = require('../src/lib/base58');

const PROGRAM = 'CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ';
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
const SOL = 1_000_000_000n;
const SUPPLY = 1_000_000_000_000_000n;
const key = a => Buffer.from(k.getAddressEncoder().encode(k.address(a)));
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const addr = () => b58(crypto.randomBytes(32));

function tokenAccountData({ mint, owner, amount, delegate = null, delegated = 0n }) {
  const b = Buffer.alloc(165);
  b.set(key(mint), 0); b.set(key(owner), 32); b.writeBigUInt64LE(BigInt(amount), 64);
  if (delegate) { b.writeUInt32LE(1, 72); b.set(key(delegate), 76); }
  b[108] = 1; b.writeBigUInt64LE(BigInt(delegated), 121);
  return b;
}
function decodeTx(base64) {
  const t = k.getTransactionDecoder().decode(Buffer.from(base64, 'base64'));
  const m = k.getCompiledTransactionMessageDecoder().decode(t.messageBytes);
  return { t, m, ixs: m.instructions.map(i => ({ program: m.staticAccounts[i.programAddressIndex], accounts: (i.accountIndices || []).map(x => m.staticAccounts[x]), data: Buffer.from(i.data || []) })) };
}
/** A budget account as the program writes it, from a place_budget instruction's data. */
function budgetFromPlace(ix) {
  const d = ix.data;
  const [owner] = ix.accounts;
  return Buffer.concat([op.DISC.budget, key(owner), d.subarray(16, 48), d.subarray(48, 72), d.subarray(72, 73), d.subarray(73, 81), u64(0), d.subarray(81, 97), d.subarray(97, 99), Buffer.alloc(512), d.subarray(8, 16), Buffer.from([255]), d.subarray(99, 131), d.subarray(131, 139)]);
}
function positionData({ owner, budget, executor, mint, cost, amount, maxLossBps = 5000 }) {
  return Buffer.concat([op.DISC.position, key(owner), key(budget), key(executor), key(executor), key(mint), Buffer.from([maxLossBps & 0xff, maxLossBps >> 8]), u64(cost), u64(amount), i64(Math.floor(Date.now() / 1000)), Buffer.from([254]), Buffer.alloc(32)]); // no checker
}
function poolData({ mint, poolBase, poolQuote, cashback = false }) {
  return Buffer.concat([ps.DISC.pool, Buffer.from([254]), Buffer.alloc(2), key(addr()), key(mint), key(op.WSOL), key(addr()), key(poolBase), key(poolQuote), u64(1), key(addr()), Buffer.from([0, cashback ? 1 : 0]), Buffer.alloc(16), Buffer.alloc(40)]);
}
function mintData(supply) { const m = Buffer.alloc(82); m.writeBigUInt64LE(BigInt(supply), 36); m[44] = 6; m[45] = 1; return m; }

test('the graduation sniper: a budget, a candidate checked, bought at migration for the budget, skipped above the ceiling or after insider sales, confirmed, sold by its exits, cancelled and withdrawn', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const user = ex.fromSeed(Buffer.alloc(32, 7));
  const exec = ex.fromSeed(Buffer.alloc(32, 9));
  const saved = { ...env };
  Object.assign(env, {
    sniperEnabled: true, solanaOrdersEnabled: true, solanaOrdersProgramId: PROGRAM, solanaOrdersExecutor: exec.address, solanaOrdersFeeWallet: FEE_WALLET,
    devSolanaExecutorKey: Buffer.alloc(32, 9).toString('hex'), kmsSolanaExecutorKeyVersion: '', nodeEnv: 'test', solanaJitoUrl: '',
    sniperCheckAtPct: 85, sniperMinPoolSol: 20, sniperInsiderDropPct: 10, sniperSlippageBps: 1500, sniperMaxChecksPerHour: 60, sniperFreshMinutes: 180,
  });
  ex._reset();
  const sniper = require('../src/trade/sniper');
  const rpc = require('../src/providers/rpc');
  const stubs = {
    dd: require('../src/services/dueDiligence'), launches: require('../src/services/launches'), safety: require('../src/services/launchSafety'),
    sl: require('../src/services/solanaLaunches'), dex: require('../src/providers/dexscreener'), prices: require('../src/providers/prices'),
  };
  const orig = { rpc: rpc.solanaRpc, qc: stubs.dd.quickCheck, ft: stubs.launches.forTrade, check: stubs.safety.check, holds: stubs.safety.holdingsNow, mf: stubs.sl.mintFlags, pg: stubs.sl.pumpGlobal, pairs: stubs.dex.pairs, usd: stubs.prices.usdPrice };
  t.after(async () => {
    rpc.solanaRpc = orig.rpc; stubs.dd.quickCheck = orig.qc; stubs.launches.forTrade = orig.ft; stubs.safety.check = orig.check; stubs.safety.holdingsNow = orig.holds;
    stubs.sl.mintFlags = orig.mf; stubs.sl.pumpGlobal = orig.pg; stubs.dex.pairs = orig.pairs; stubs.prices.usdPrice = orig.usd;
    Object.assign(env, saved); ex._reset();
    await db.getPool().end();
  });

  const { rows: [{ id: acct }] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ('0x${'ab'.repeat(20)}', $1) RETURNING id`, [user.address]);
  const account = { id: acct, wallet: `0x${'ab'.repeat(20)}`, solana_wallet: user.address };
  const delegate = await op.delegateOf(PROGRAM);
  const transit = await op.transitOf(PROGRAM, user.address);
  const hold = await op.holdOf(PROGRAM, user.address);
  const wsol = await op.ataOf(user.address, op.P.token, op.WSOL);

  // The stand-in chain.
  const chain = new Map();
  const put = (address, data, owner = op.P.token, lamports = 2_039_280) => chain.set(address, { data: [Buffer.from(data).toString('base64'), 'base64'], owner, lamports, executable: false });
  chain.set(user.address, { data: ['', 'base64'], owner: op.P.system, lamports: Number(5n * SOL), executable: false });
  const g = Buffer.alloc(949); const buyback = addr(); key(buyback).copy(g, ps.BUYBACK_AT);
  put((await ps.fixed()).globalConfig, g, ps.AMM);
  const sent = [];
  const notFound = new Set(); // signatures the chain doesn't have yet
  let landedLogs = [];
  let rpcDown = false;
  rpc.solanaRpc = async (method, params) => {
    switch (method) {
      case 'getAccountInfo': return { value: params[0] === PROGRAM ? { executable: true, data: { parsed: { info: { programData: 'PD' } } } } : { data: { parsed: { info: { authority: null } } } } };
      case 'getGenesisHash': return 'devnet-genesis';
      case 'getMultipleAccounts': return { value: params[0].map(a => chain.get(a) || null) };
      case 'getLatestBlockhash': return { value: { blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi', lastValidBlockHeight: 500 } };
      case 'getBlockHeight': return 400;
      case 'getRecentPrioritizationFees': return [{ prioritizationFee: 1000 }];
      case 'simulateTransaction': {
        const { ixs } = decodeTx(params[0]);
        const place = ixs.find(i => i.program === PROGRAM && i.data.subarray(0, 8).equals(op.DISC.placeBudget));
        return { value: { err: null, unitsConsumed: 50_000, logs: [], accounts: place ? [{ data: [budgetFromPlace(place).toString('base64'), 'base64'] }] : [] } };
      }
      case 'sendTransaction': if (rpcDown) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); sent.push(params[0]); return 'ok';
      case 'getSignatureStatuses': return { value: params[0].map(sig => (notFound.has(sig) ? null : { confirmationStatus: 'confirmed', err: null })) };
      case 'getTransaction': return { meta: { err: null, logMessages: landedLogs } };
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  stubs.prices.usdPrice = async () => 150;
  stubs.dex.pairs = async (_c, mints) => Object.fromEntries(mints.map(m => [m, { symbol: 'GRAD' }]));
  stubs.sl.pumpGlobal = async () => ({ initial_real_token_reserves: '793100000000000' });
  stubs.sl.mintFlags = async mints => Object.fromEntries(mints.map(m => [m, { flags: [{ level: 'ok', text: 'No mint or freeze authority left', source: 'Solana RPC (the mint)' }] }]));
  const groupWallet = addr();
  stubs.safety.check = async () => ({ groups: [{ funder: 'F1', wallets: [{ address: groupWallet }], holds_pct: 4 }] });
  let holdsNow = 4;
  stubs.safety.holdingsNow = async () => ({ F1: holdsNow });
  const bad = new Set();
  stubs.dd.quickCheck = async ({ token }) => ({ verdict: bad.has(token) ? 'high' : 'low', flags: bad.has(token) ? [{ severity: 'high', title: 'Its top wallet holds 40%' }] : [] });
  stubs.launches.forTrade = async () => ({ young: true, risk: 'ok', detail: 'no bundled launch found' });

  // 1. The budget: the defaults, a ceiling (no graduations measured yet to suggest one), the worst case in SOL and dollars.
  const d = await sniper.defaults();
  assert.deepEqual([d.buy_sol, d.day_sol, d.buys_per_day, d.total_sol, d.days, d.max_loss_pct, d.take_profit_x, d.max_hold_hours], [0.1, 0.5, 5, 1, 7, 50, 2, 24], 'the defaults agreed with the owner');
  assert.equal(d.ceiling_sol, null);
  await assert.rejects(sniper.prepare(account, {}), /Enter a market-cap ceiling/);
  const p = await sniper.prepare(account, { ceiling_sol: 600 });
  assert.match(p.disclosure.worst_case, /The most you can lose is your budget: 1 SOL \(about \$150\) in all, at most 0\.5 SOL \(about \$75\) in any 24 hours, 0\.1 SOL a buy\. Trading is risky: only use money you can afford to lose\.$/);
  assert.match(p.disclosure.checks_rule, /only buy coins that passed RektBull's checks.*That rule is RektBull's service, not the contract/s);
  assert.match(p.disclosure.contract, /no sale for less than what the coins cost less 50%/);
  const placed = decodeTx(p.solana.transaction);
  assert.deepEqual(Object.keys(placed.t.signatures), [user.address], 'only the user signs it');
  const approve = placed.ixs.find(i => i.program === op.P.token && i.data[0] === 13);
  assert.equal(approve.data.readBigUInt64LE(1), SOL, 'the delegate approved for the budget\'s total');
  assert.equal(approve.accounts[2], delegate);
  const place = placed.ixs.find(i => i.program === PROGRAM);
  assert.ok(placed.ixs.some(i => i.program === op.P.pumpAmm && i.data.equals(op.DISC.initVolume)), 'PumpSwap\'s volume account for their order address, once, paid by them');
  // Only one sniper budget at a time.
  put(p.budget.address, budgetFromPlace(place), PROGRAM);
  assert.equal((await sniper.confirm(account, p.budget.id)).state, 'open');
  await assert.rejects(sniper.prepare(account, { ceiling_sol: 600 }), /already have a graduation sniper budget/);
  put(wsol, tokenAccountData({ mint: op.WSOL, owner: user.address, amount: SOL, delegate, delegated: SOL }));

  // 2. A curve 90% sold becomes a candidate; one 50% sold doesn't. The checks: one passes, one has a high risk.
  const [mint, risky, pricey, sold] = [addr(), addr(), addr(), addr()];
  bad.add(risky);
  for (const m of [mint, risky, pricey, sold]) await sniper.onEvent({ type: 'trade', mint: m, real_token_reserves: 79_310_000_000_000n });
  await sniper.onEvent({ type: 'trade', mint: addr(), real_token_reserves: 396_550_000_000_000n });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM snipe_candidates')).rows[0].n, 4);
  await sniper.tick();
  const cand = async m => (await db.query('SELECT * FROM snipe_candidates WHERE mint = $1', [m])).rows[0];
  assert.equal((await cand(mint)).state, 'passed');
  assert.ok((await cand(mint)).checks.every(c => c.ok && c.source), 'each check passed and names its source');
  assert.equal((await cand(risky)).state, 'failed');
  assert.match((await cand(risky)).reason, /The token check found a high risk: Its top wallet holds 40%/);

  // 3. It graduates: the pool (100 SOL against 20% of the supply: a 500 SOL market cap, under the 600 ceiling).
  const graduate = async (m, quoteSol) => {
    const [pool, poolBase, poolQuote] = [addr(), addr(), addr()];
    put(pool, poolData({ mint: m, poolBase, poolQuote }), ps.AMM);
    put(poolBase, tokenAccountData({ mint: m, owner: pool, amount: SUPPLY / 5n }));
    put(poolQuote, tokenAccountData({ mint: op.WSOL, owner: pool, amount: BigInt(quoteSol) * SOL }));
    put(m, mintData(SUPPLY));
    await sniper.onEvent({ type: 'migrate', mint: m, pool });
    return { pool, poolBase, poolQuote };
  };
  const g1 = await graduate(mint, 100);
  assert.ok((await cand(mint)).migrated_at, 'the stream recorded its migration');
  const r = await sniper.fire(mint);
  assert.equal(r.sent, 1, JSON.stringify(r.results));
  assert.equal((await cand(mint)).state, 'sniped');
  assert.equal((await cand(mint)).mcap_at_migration, String(500n * SOL));
  const buy = decodeTx(sent.at(-1));
  assert.deepEqual(Object.keys(buy.t.signatures), [exec.address], 'only RektBull\'s executor signs a buy');
  const bb = buy.ixs.find(i => i.program === PROGRAM);
  assert.deepEqual(bb.data.subarray(0, 8), op.DISC.budgetBuy);
  assert.equal(bb.data.readBigUInt64LE(8), SOL / 10n, 'the budget\'s per-buy amount');
  assert.equal(bb.accounts[1], p.budget.address);
  assert.equal(bb.accounts[12], await op.ataOf(hold, op.P.token, mint), 'the coins to the user\'s hold');
  assert.equal(bb.accounts[17], op.P.pumpAmm, 'straight on PumpSwap');
  assert.equal(await sniper.fire(mint).then(x => x.skipped), 'not a passed candidate that migrated, or already taken', 'each graduation fires once');

  // 4. Above the budget's ceiling (250 SOL against 20%: 1,250 SOL), and after insider sales: nothing sent.
  for (const m of [pricey, sold]) await db.query(`UPDATE snipe_candidates SET state = 'passed', checked_at = now(), groups = $2 WHERE mint = $1`, [m, JSON.stringify([{ funder: 'F1', wallets: [{ address: groupWallet }], holds_pct: 4 }])]);
  await graduate(pricey, 250);
  const before = sent.length;
  const r2 = await sniper.fire(pricey);
  assert.match(r2.results[0].skipped, /above the budget's ceiling/);
  holdsNow = 2; // the group sold half
  await graduate(sold, 100);
  const r3 = await sniper.fire(sold);
  assert.match(r3.skipped, /Launch-bundle wallets sold since the coin was checked/);
  assert.match((await cand(sold)).recheck.checks.find(c => c.check === 'insiders').detail, /holds? at least 10% less than at the check/);
  assert.equal(sent.length, before, 'nothing sent for either');

  // 5. The buy lands: the program's event, and the position read back from the chain.
  const position = await op.positionOf(PROGRAM, user.address, mint);
  const ev = Buffer.concat([op.DISC.budgetBought, key(p.budget.address), key(user.address), key(mint), key(position), u64(SOL / 10n), u64(SOL / 10n), u64(SOL / 1000n), u64(190_000_000_000n), u64(SUPPLY)]);
  landedLogs = [`Program ${PROGRAM} invoke [1]`, `Program data: ${ev.toString('base64')}`, `Program ${PROGRAM} success`]; // as the runtime logs it: inside the program's own invocation
  put(position, positionData({ owner: user.address, budget: p.budget.address, executor: exec.address, mint, cost: SOL / 10n, amount: 190_000_000_000n }), PROGRAM);
  await sniper.tick();
  const [pos] = (await db.query('SELECT * FROM sol_budget_positions')).rows;
  assert.deepEqual([pos.amount, pos.cost, pos.state], ['190000000000', String(SOL / 10n), 'open']);
  assert.equal((await db.query(`SELECT result->>'delivered' AS d FROM sol_budget_trades WHERE side = 'buy'`)).rows[0].d, '190000000000');
  // Each trade keeps the transaction the executor signed (the usual way here: Jito and Sender are off in tests).
  const { rows: [bt] } = await db.query(`SELECT raw_tx, sent_via, tip, public_at FROM sol_budget_trades WHERE side = 'buy'`);
  assert.deepEqual([sent.includes(bt.raw_tx), bt.sent_via, bt.tip, bt.public_at], [true, 'public', null, null]);
  // One sent privately that hasn't landed: within the grace period, left alone; after it, the same signed transaction
  // the usual way, once (the same signature, so it lands once at most).
  await db.query(`INSERT INTO sol_budget_trades (budget_id, side, mint, amount_in, min_out, signature, last_valid_block_height, sent_via, raw_tx, tip)
    VALUES ($1, 'buy', $2, 1, 1, 'PRIVATESIG', 500, 'jito+sender', 'PRIVATERAW', 10000)`, [p.budget.id, mint]);
  notFound.add('PRIVATESIG');
  const sentBefore = sent.length;
  await sniper.confirmTrades();
  assert.equal(sent.length, sentBefore, 'within the grace period: Jito and Sender only');
  await db.query(`UPDATE sol_budget_trades SET created_at = now() - interval '20 seconds' WHERE signature = 'PRIVATESIG'`);
  const publicAt = async sig => (await db.query(`SELECT public_at FROM sol_budget_trades WHERE signature = $1`, [sig])).rows[0].public_at;
  const stops = require('../src/admin/stops');
  const services = require('../src/admin/services');
  // An RPC that can't be reached: not noted as sent, so the next pass sends it.
  rpcDown = true;
  await sniper.confirmTrades();
  rpcDown = false;
  assert.equal(await publicAt('PRIVATESIG'), null, 'not noted: the RPC never took it');
  await sniper.confirmTrades();
  await sniper.confirmTrades();
  assert.deepEqual(sent.slice(sentBefore), ['PRIVATERAW'], 'sent the usual way once');
  assert.ok(await publicAt('PRIVATESIG'));
  // Never a buy under the emergency stop or the sniper's pause (broadcasting it isn't confirming it), and not once
  // they're lifted either: a row can't tell whether a relay ever had it (#204 review). It's still confirmed if one did.
  const rawOf = async sig => (await db.query(`SELECT state, raw_tx FROM sol_budget_trades WHERE signature = $1`, [sig])).rows[0];
  const pending = async (sig, side, positionId = null) => {
    await db.query(`INSERT INTO sol_budget_trades (budget_id, position_id, side, mint, amount_in, min_out, signature, last_valid_block_height, sent_via, raw_tx, tip, created_at)
      VALUES ($1, $2, $3, $4, 1, 1, $5, 500, 'jito', $6, 10000, now() - interval '20 seconds')`, [p.budget.id, positionId, side, mint, sig, `${sig}-RAW`]);
    notFound.add(sig);
  };
  await pending('STOPPEDBUY', 'buy');
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'a test' });
  await sniper.confirmTrades();
  await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'a test' });
  await pending('PAUSEDBUY', 'buy');
  await services.set('sniper', 'paused', { wallet: '0xadmin', reason: 'a test' });
  await sniper.confirmTrades();
  await services.set('sniper', 'on', { wallet: '0xadmin', reason: 'a test' });
  await sniper.confirmTrades();
  assert.deepEqual(sent.slice(sentBefore), ['PRIVATERAW'], 'neither held buy sent the usual way, during or after');
  assert.deepEqual([await rawOf('STOPPEDBUY'), await rawOf('PAUSEDBUY')], [{ state: 'sent', raw_tx: null }, { state: 'sent', raw_tx: null }], 'left to be confirmed');
  // A sale is sent the usual way under the stop all the same (exits run under it), but only for the position it was
  // decided for: not once that position was opened again since (#204 review).
  await pending('PRIVATESELL', 'sell', pos.id);
  await pending('STALESELL', 'sell', pos.id);
  await db.query(`UPDATE sol_budget_trades SET created_at = now() - interval '2 hours' WHERE signature = 'STALESELL'`);
  const { rows: [{ opened_at: openedAt }] } = await db.query('SELECT opened_at FROM sol_budget_positions WHERE id = $1', [pos.id]);
  await db.query(`UPDATE sol_budget_positions SET opened_at = now() - interval '1 hour' WHERE id = $1`, [pos.id]);
  await stops.set('auto_trading', true, { wallet: '0xadmin', reason: 'a test' });
  await sniper.confirmTrades();
  await stops.set('auto_trading', false, { wallet: '0xadmin', reason: 'a test' });
  await db.query('UPDATE sol_budget_positions SET opened_at = $2 WHERE id = $1', [pos.id, openedAt]);
  assert.deepEqual([sent.at(-1), !!(await publicAt('PRIVATESELL'))], ['PRIVATESELL-RAW', true], 'a sale isn\'t held');
  assert.deepEqual([sent.includes('STALESELL-RAW'), (await rawOf('STALESELL')).raw_tx], [false, null], 'nor sent for a position opened again since');
  await db.query(`DELETE FROM sol_budget_trades WHERE signature IN ('PRIVATESIG', 'PRIVATESELL', 'STALESELL', 'STOPPEDBUY', 'PAUSEDBUY')`);
  notFound.clear();

  // 6. The exits can be changed without a signature, never below the onchain rule.
  await assert.rejects(sniper.setExits(account, p.budget.id, { stop_loss_pct: 60 }), /stop_loss_pct must be between 1 and 50/);
  assert.equal((await sniper.setExits(account, p.budget.id, { take_profit_x: 3, max_hold_hours: 'off' })).budget.max_hold_hours, null);
  await sniper.setExits(account, p.budget.id, { take_profit_x: 2, max_hold_hours: 24 });

  // 7. The coin doubles (the pool's SOL from 100 to 400 against the same coins): a take-profit, sold even with the
  //    emergency stop for automatic trading on (exits are never blocked).
  put(g1.poolQuote, tokenAccountData({ mint: op.WSOL, owner: g1.pool, amount: 400n * SOL }));
  await require('../src/admin/stops').set('auto_trading', true, { wallet: '0xadmin', reason: 'a test' });
  const n = sent.length;
  await sniper.tick();
  assert.equal(sent.length, n + 1, 'the exit was sent');
  const sale = decodeTx(sent.at(-1));
  assert.deepEqual(Object.keys(sale.t.signatures), [exec.address]);
  const bs = sale.ixs.find(i => i.program === PROGRAM);
  assert.deepEqual(bs.data.subarray(0, 8), op.DISC.budgetSell);
  assert.equal(bs.data.readBigUInt64LE(8), 190_000_000_000n, 'all of the position');
  assert.ok(bs.data.readBigUInt64LE(16) >= SOL / 20n, 'never below the rule\'s floor (half the cost)');
  assert.equal(bs.accounts[2], user.address, 'the SOL to the user');
  assert.equal((await db.query('SELECT exit_reason FROM sol_budget_positions')).rows[0].exit_reason, 'take_profit');
  // It lands: the position is gone from the chain, so it's closed.
  chain.delete(position);
  landedLogs = [];
  await sniper.tick();
  assert.deepEqual((await db.query('SELECT state, exit_reason FROM sol_budget_positions')).rows[0], { state: 'closed', exit_reason: 'take_profit' });
  // With the stop on, no new snipes: a passed migrated candidate is left for later.
  const later = addr();
  await db.query(`INSERT INTO snipe_candidates (mint, state, checked_at, groups) VALUES ($1, 'passed', now(), '[]')`, [later]);
  await graduate(later, 100);
  assert.match((await sniper.fire(later)).skipped, /emergency stop/);
  await require('../src/admin/stops').set('auto_trading', false, { wallet: '0xadmin', reason: 'a test' });

  // 7b. Automatic copies (docs/SNIPER.md, "Copy buys"): a followed Solana wallet set to copy automatically, a copy budget.
  const followed = addr();
  const { rows: [fw] } = await db.query(`INSERT INTO followed_wallets (account_id, address, family) VALUES ($1, $2, 'solana') RETURNING id`, [acct, followed]);
  const wt = require('../src/services/walletTracker');
  await assert.rejects(wt.setAutoCopy(acct, 999999, true), /not found/);
  assert.equal((await wt.setAutoCopy(acct, fw.id, true)).wallets.find(w => w.address === followed).auto_copy, true);
  assert.equal(await sniper.onFollowedBuy(followed, addr(), 'sig-before-budget'), null, 'no copy budget yet: no signal');
  await assert.rejects(sniper.prepare(account, { kind: 'copy' }), /the highest market cap a copied buy may pay/);
  const cp = await sniper.prepare(account, { kind: 'copy', ceiling_sol: 1000 });
  assert.equal(cp.budget.kind, 'copy');
  assert.match(cp.disclosure.checks_rule, /the moment the wallet you follow buys.*A copy also sells when that wallet sells/s);
  const cplaced = decodeTx(cp.solana.transaction);
  assert.deepEqual(cplaced.ixs.filter(i => i.data.equals(op.DISC.initVolume)).map(i => i.program).sort(), [op.P.pumpAmm, op.P.pumpFun].sort(), 'copies buy on the curve too: pump.fun\'s volume account as well');
  put(cp.budget.address, budgetFromPlace(cplaced.ixs.find(i => i.program === PROGRAM)), PROGRAM);
  await sniper.confirm(account, cp.budget.id);

  // The wallet buys a coin still on pump.fun's curve (30 SOL against the whole supply: a 30 SOL market cap).
  const pcurve = require('../src/trade/pumpCurve');
  const origCurve = { live: pcurve.liveCurve, bb: pcurve.buybackRecipient };
  t.after(() => { pcurve.liveCurve = origCurve.live; pcurve.buybackRecipient = origCurve.bb; });
  const copied = addr();
  put(copied, mintData(SUPPLY));
  let curveLive = true;
  pcurve.liveCurve = async m => (m === copied && curveLive ? { curve: addr(), virtualToken: SUPPLY, virtualQuote: 30n * SOL, realToken: 0n, realQuote: 0n, complete: false, quoteMint: op.WSOL } : null);
  pcurve.buybackRecipient = async () => buyback;
  const sigId = await sniper.onFollowedBuy(followed, copied, 'sig-copy-1');
  assert.ok(sigId, 'a signal for the trade service');
  const before2 = sent.length;
  const cr = await sniper.fireCopy(sigId);
  assert.equal(cr.sent, 1, JSON.stringify(cr.results));
  const cbuy = decodeTx(sent.at(-1));
  assert.deepEqual(Object.keys(cbuy.t.signatures), [exec.address]);
  const cbb = cbuy.ixs.find(i => i.program === PROGRAM);
  assert.equal(cbb.data[24], 1, 'paid in native SOL: pump.fun\'s curve (unwrap_in)');
  assert.equal(cbb.accounts[17], op.P.pumpFun, 'straight on pump.fun\'s curve');
  assert.equal(cbb.accounts[1], cp.budget.address, 'with the copy budget');
  assert.equal(sent.length, before2 + 1, 'the sniper budget doesn\'t copy');
  const { rows: [cpos] } = await db.query('SELECT * FROM sol_budget_positions WHERE mint = $1', [copied]);
  assert.deepEqual([cpos.venue, cpos.copy_wallet, cpos.pool], ['curve', followed, null]);
  assert.equal((await db.query('SELECT state FROM copy_signals WHERE id = $1', [sigId])).rows[0].state, 'bought');
  assert.match((await sniper.fireCopy(sigId)).skipped, /already taken/, 'each signal fires once');
  // A late signal is no copy.
  const { rows: [late] } = await db.query(`INSERT INTO copy_signals (wallet, mint, signature, created_at) VALUES ($1, $2, 'sig-late', now() - interval '2 minutes') RETURNING id`, [followed, addr()]);
  assert.match((await sniper.fireCopy(late.id)).skipped, /over 90 seconds old/);

  // It lands; then the wallet sells: the copy sells too, on the curve, the SOL to the user, by the rule's floor.
  const cposAddr = await op.positionOf(PROGRAM, user.address, copied);
  put(cposAddr, positionData({ owner: user.address, budget: cp.budget.address, executor: exec.address, mint: copied, cost: SOL / 10n, amount: 3_200_000_000_000n }), PROGRAM);
  landedLogs = [];
  await sniper.tick();
  assert.equal((await db.query('SELECT amount FROM sol_budget_positions WHERE mint = $1', [copied])).rows[0].amount, '3200000000000');
  assert.equal(await sniper.copySellSignal(followed, copied), 1);
  const before3 = sent.length;
  await sniper.tick();
  assert.equal(sent.length, before3 + 1, 'the copy\'s sale was sent');
  const csale = decodeTx(sent.at(-1)).ixs.find(i => i.program === PROGRAM);
  assert.deepEqual(csale.data.subarray(0, 8), op.DISC.budgetSell);
  assert.equal(csale.accounts[13], op.P.pumpFun, 'sold on pump.fun\'s curve');
  assert.equal(csale.accounts[9], PROGRAM, 'no wrapped-SOL account: the curve pays native SOL');
  assert.ok(csale.data.readBigUInt64LE(16) >= SOL / 20n, 'never below the rule\'s floor');
  assert.equal((await db.query('SELECT exit_reason FROM sol_budget_positions WHERE mint = $1', [copied])).rows[0].exit_reason, 'copy_sell');
  curveLive = false;

  // 8. Cancelling and withdrawing: transactions only the user signs, never blocked.
  const c = await sniper.cancel(account, p.budget.id);
  const cancelTx = decodeTx(c.solana.transaction);
  assert.deepEqual(Object.keys(cancelTx.t.signatures), [user.address]);
  assert.deepEqual(cancelTx.ixs[0].data, op.DISC.cancelBudget);
  const w = await sniper.withdraw(account, pos.id);
  const wtx = decodeTx(w.solana.transaction);
  assert.deepEqual(Object.keys(wtx.t.signatures), [user.address]);
  assert.ok(wtx.ixs.some(i => i.program === PROGRAM && i.data.equals(op.DISC.withdrawPosition)));
  // The budget gone from the chain: cancelled.
  chain.delete(p.budget.address);
  await sniper.tick();
  assert.equal((await db.query('SELECT state FROM sol_budgets WHERE id = $1', [p.budget.id])).rows[0].state, 'cancelled');
  // Measured every 10 minutes, and read empty at the start: forgotten, so it's measured again now.
  require('../src/lib/cache')._memory.delete('sniper:migration-mcap');
  await db.query(`DELETE FROM cache WHERE key = 'sniper:migration-mcap'`);
  const listed = await sniper.list(account);
  assert.equal(listed.positions.find(x => x.mint === mint).state, 'closed');
  assert.deepEqual(listed.budgets.map(b => b.kind).sort(), ['copy', 'snipe'], 'both budgets listed, each with its kind');
  // Two graduations read (500 and 1,250 SOL; the third's checks failed first): their median, and 1.5× it as the suggested ceiling.
  assert.equal(listed.defaults.migration_mcap.median_sol, 875, 'the migration market cap it measured');
  assert.equal(listed.defaults.ceiling_sol, 1312.5);
});

test('the sniper is off until it is switched on, with a plain reason', async () => {
  const sniper = require('../src/trade/sniper');
  const was = env.sniperEnabled;
  env.sniperEnabled = false;
  try {
    assert.match(sniper.config().off, /audited and deployed/);
    assert.deepEqual(await sniper.tick(), { skipped: sniper.config().off });
    await sniper.onEvent({ type: 'trade', mint: 'x', real_token_reserves: 1n }); // does nothing, throws nothing
  } finally { env.sniperEnabled = was; }
});
